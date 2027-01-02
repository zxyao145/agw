using System.Text.Json.Nodes;
using Agw.Shared.Contracts.ConfigurationTransfer;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Definitions.ConfigurationTransfer;

internal sealed record TransferNode(string Kind, string Key, JsonObject Data, bool External = false)
{
    public string Token => Kind + "/" + Key;
    public string Name =>
        Data["name"]?.ToString()
        ?? Data["alias"]?.ToString()
        ?? Data["pluginId"]?.ToString()
        ?? (Kind == "ModelProvider" ? $"{Data["modelRef"]} / {Data["providerRef"]}" : Key);
    public string[] Files =>
        Data["files"] is JsonArray files
            ? files.OfType<JsonObject>().Select(f => f["path"]?.ToString() ?? "").ToArray()
            : [];
    public string? RemoteUrl =>
        Kind switch
        {
            "Skill" => SafeAddress(Data["remoteUrl"]),
            "Agent" => SafeAddress((Data["a2aEndpoint"] as JsonObject)?["cardUrl"]),
            _ => null,
        };

    internal static string? SafeAddress(JsonNode? value)
    {
        if (value is null)
            return null;
        return Uri.TryCreate(value.ToString(), UriKind.Absolute, out var address) && address.Scheme is "https" or "http"
            ? address.GetComponents(UriComponents.SchemeAndServer | UriComponents.Path, UriFormat.UriEscaped)
            : "Invalid address";
    }

    public static TransferNode FromEntry(TransferEntry entry) => new(entry.Kind, entry.Id.ToString(), entry.Data);
}

internal sealed class TransferGraph
{
    internal static readonly Dictionary<string, string> Collections = new()
    {
        ["Provider"] = "providers",
        ["Model"] = "models",
        ["ModelProvider"] = "modelProviders",
        ["McpServer"] = "mcpServers",
        ["Skill"] = "skills",
        ["Installation"] = "installations",
        ["Connection"] = "connections",
        ["Agent"] = "agents",
        ["Agentflow"] = "agentflows",
    };
    private static readonly Dictionary<string, string> RefKinds = new()
    {
        ["providerRef"] = "Provider",
        ["modelRef"] = "Model",
        ["modelProviderRef"] = "ModelProvider",
        ["summaryModelProviderRef"] = "ModelProvider",
        ["managerModelProviderRef"] = "ModelProvider",
        ["mcpServerRefs"] = "McpServer",
        ["skillRefs"] = "Skill",
        ["connectionRefs"] = "Connection",
        ["installationRef"] = "Installation",
        ["agentRef"] = "Agent",
        ["agentflowRef"] = "Agentflow",
        ["allowedAgentRefs"] = "Agent",
    };

    internal Dictionary<string, TransferNode> Nodes { get; } = new(StringComparer.Ordinal);
    internal HashSet<string> Selected { get; } = new(StringComparer.Ordinal);
    internal HashSet<string> Roots { get; } = new(StringComparer.Ordinal);
    internal Dictionary<string, HashSet<string>> RequiredBy { get; } = new(StringComparer.Ordinal);
    internal List<TransferIssue> Issues { get; } = [];

    internal bool IsRequired(string token) => Selected.Contains(token) || RequiredBy.ContainsKey(token);

    internal string[] Parents(string token) =>
        RequiredBy.TryGetValue(token, out var parents) ? parents.Order(StringComparer.Ordinal).ToArray() : [];

    internal TransferGraph(IEnumerable<TransferNode> nodes)
    {
        foreach (var node in nodes)
        {
            if (
                !Collections.ContainsKey(node.Kind)
                || string.IsNullOrWhiteSpace(node.Key)
                || node.Key.Contains('/')
                || !Nodes.TryAdd(node.Token, node)
            )
                throw new AgwException(
                    ErrorCodes.InvalidParam,
                    "Configuration keys must be unique within each type and cannot contain '/'."
                );
        }
    }

    internal void Select(IEnumerable<string> roots, IEnumerable<string> excluded, bool export)
    {
        var omit = excluded.ToHashSet(StringComparer.Ordinal);
        var pending = new Queue<string>();
        foreach (var token in roots)
        {
            if (token is null || !Nodes.TryGetValue(token, out var item))
                throw new AgwException(ErrorCodes.InvalidParam, "Unknown configuration selection.");
            if (item.External || omit.Contains(token) || !Roots.Add(token))
                continue;
            Selected.Add(token);
            pending.Enqueue(token);
        }

        // 仅主动选择的模型或服务提供方展开其余关联。Only explicit selections expand all bindings.
        foreach (var relation in Nodes.Values.Where(n => n.Kind == "ModelProvider" && !n.External))
        {
            foreach (
                var parent in new[] { "Model/" + relation.Data["modelRef"], "Provider/" + relation.Data["providerRef"] }
            )
                if (Roots.Contains(parent) && !omit.Contains(relation.Token))
                    Include(relation.Token, parent);
        }
        while (pending.TryDequeue(out var token))
        {
            var item = Nodes[token];
            VisitReferences(
                item,
                (kind, key) =>
                {
                    Include(kind + "/" + key, token);
                    return key;
                }
            );
        }
        void Include(string dependency, string from)
        {
            var source = Nodes[from];
            if (!Nodes.TryGetValue(dependency, out var target))
            {
                Issues.Add(
                    new(
                        source.Kind,
                        source.Key,
                        "missingDependency",
                        $"A reference required by {source.Name} is missing. Check the source or declare an external reference."
                    )
                );
                return;
            }
            if (!RequiredBy.TryGetValue(dependency, out var parents))
                RequiredBy[dependency] = parents = new(StringComparer.Ordinal);
            if (!parents.Add(from))
                return;
            if (omit.Contains(dependency) || target.External)
            {
                if (export)
                    Issues.Add(
                        new(
                            target.Kind,
                            target.Key,
                            "externalReference",
                            $"{source.Name} will need an existing {target.Kind} for {target.Name}.",
                            false
                        )
                    );
            }
            else if (Selected.Add(dependency))
                pending.Enqueue(dependency);
        }
    }

    internal static void VisitReferences(TransferNode item, Func<string, string, string> map)
    {
        // 仅遍历声明的引用位置，保留用户数据中的同名字段。Do not reinterpret arbitrary user dictionaries.
        Visit(item.Data);
        void Visit(JsonNode? node)
        {
            if (node is JsonArray children)
            {
                foreach (var child in children)
                    Visit(child);
                return;
            }
            if (node is not JsonObject obj)
                return;
            foreach (var (field, value) in obj.ToArray())
            {
                if (value is null)
                    continue;
                if (RefKinds.TryGetValue(field, out var kind))
                {
                    if (field.EndsWith("Refs", StringComparison.Ordinal))
                    {
                        if (value is not JsonArray refs)
                            throw new AgwException(ErrorCodes.InvalidParam, $"Invalid reference list in {item.Token}.");
                        for (int i = 0; i < refs.Count; i++)
                            refs[i] = map(kind, Text(refs[i], field));
                    }
                    else
                        obj[field] = map(kind, Text(value, field));
                }
                else if (field is "definition" or "nodes" or "members" or "tools" or "options" or "config" or "block")
                    Visit(value);
            }
        }
    }

    internal static string Text(JsonNode? node, string field) =>
        node is JsonValue scalar && scalar.TryGetValue<string>(out var value) && !string.IsNullOrWhiteSpace(value)
            ? value
            : throw new AgwException(ErrorCodes.InvalidParam, $"A non-empty string is required for {field}.");

    internal static TransferGraph Parse(JsonObject doc, ImportConfigurationOptions options)
    {
        if (doc["apiVersion"]?.ToString() != "agw/v1" || doc["kind"]?.ToString() != "Configuration")
            throw new AgwException(ErrorCodes.InvalidParam, "Expected agw/v1 Configuration.");
        if (
            doc.Any(pair =>
                pair.Key
                    is not ("apiVersion" or "kind" or "roots" or "integrations" or "externalRefs" or "encryptedSecrets")
                && (!Collections.ContainsValue(pair.Key) || pair.Key is "installations" or "connections")
            )
        )
            throw new AgwException(ErrorCodes.InvalidParam, "Unknown top-level configuration field.");
        if (
            doc.ContainsKey("integrations")
            && (
                doc["integrations"] is not JsonObject integrations
                || integrations.Any(p => p.Key is not ("installations" or "connections"))
            )
        )
            throw new AgwException(ErrorCodes.InvalidParam, "Invalid integrations collection.");
        var items = new List<TransferNode>();
        foreach (var (kind, name) in Collections)
        {
            var parent = kind is "Installation" or "Connection" ? doc["integrations"] as JsonObject : doc;
            foreach (var item in Items(parent, name))
            {
                var data = (JsonObject)item.DeepClone();
                var key = Text(data["key"], "key");
                data.Remove("key");
                items.Add(new(kind, key, data));
            }
        }
        foreach (var item in Items(doc, "externalRefs"))
            items.Add(
                new(Text(item["kind"], "kind"), Text(item["key"], "key"), item["match"] as JsonObject ?? new(), true)
            );
        var graph = new TransferGraph(items);
        var roots = Items(doc, "roots").Select(r => Text(r["kind"], "kind") + "/" + Text(r["key"], "key")).ToArray();
        var all = items.Where(i => !i.External).Select(i => i.Token).ToArray();
        graph.Select(options.Selected ?? (roots.Length > 0 ? roots : all), options.Excluded, false);
        if (options.Selected is null && options.Excluded.Length == 0 && all.Any(t => !graph.Selected.Contains(t)))
        {
            var standalone = all.Where(t => !graph.Selected.Contains(t)).ToArray();
            graph = new TransferGraph(items);
            graph.Select(roots.Concat(standalone), [], false);
        }
        return graph;
    }

    private static IEnumerable<JsonObject> Items(JsonObject? parent, string name)
    {
        if (parent is null || !parent.TryGetPropertyValue(name, out var node))
            yield break;
        if (node is not JsonArray array)
            throw new AgwException(ErrorCodes.InvalidParam, $"Expected a list for {name}.");
        foreach (var item in array)
            yield return item as JsonObject
                ?? throw new AgwException(ErrorCodes.InvalidParam, $"Invalid item in {name}.");
    }
}
