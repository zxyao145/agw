using System.Text.Json.Nodes;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Definitions.ConfigurationTransfer;

internal static class TransferPackage
{
    internal static byte[] Export(TransferGraph graph, ExportConfigurationRequest request)
    {
        var document = new JsonObject { ["apiVersion"] = "agw/v1", ["kind"] = "Configuration" };
        var roots = new JsonArray();
        var external = new JsonArray();
        var secrets = new Dictionary<string, string>();
        var keys = new Dictionary<string, string>();
        var used = new HashSet<string>(StringComparer.Ordinal);
        var nodes = graph
            .Nodes.Values.Where(n => graph.IsRequired(n.Token))
            .OrderBy(n => n.Token, StringComparer.Ordinal)
            .ToList();
        foreach (var node in nodes)
        {
            var stem =
                node.Kind == "ModelProvider"
                    ? "binding"
                    : node.Data["name"]?.ToString()
                        ?? node.Data["alias"]?.ToString()
                        ?? node.Data["pluginId"]?.ToString()
                        ?? node.Kind;
            stem = stem.Trim().Replace('/', '-');
            if (stem.Length == 0)
                stem = node.Kind;
            var key = stem;
            for (var suffix = 2; !used.Add(node.Kind + "/" + key); suffix++)
                key = $"{stem}-{suffix}";
            keys.Add(node.Token, key);
            if (graph.Roots.Contains(node.Token))
                roots.Add(new JsonObject { ["kind"] = node.Kind, ["key"] = key });
        }
        document["roots"] = roots;
        foreach (var (kind, collection) in TransferGraph.Collections)
        {
            var items = new JsonArray();
            foreach (var node in nodes.Where(n => n.Kind == kind))
            {
                var key = keys[node.Token];
                if (!graph.Selected.Contains(node.Token))
                {
                    var match = new JsonObject();
                    foreach (
                        var field in new[]
                        {
                            "name",
                            "alias",
                            "providerType",
                            "pluginId",
                            "connectorId",
                            "authSchemeId",
                            "transportType",
                            "registrationId",
                            "kind",
                        }
                    )
                        if (node.Data[field] is { } value)
                            match[field] = value.DeepClone();
                    external.Add(
                        new JsonObject
                        {
                            ["kind"] = kind,
                            ["key"] = key,
                            ["match"] = match,
                        }
                    );
                    continue;
                }
                var data = new JsonObject { ["key"] = key };
                foreach (var (name, value) in node.Data)
                    if (name != "$version")
                        data[name] = value?.DeepClone();
                TransferGraph.VisitReferences(node with { Data = data }, (type, id) => keys[type + "/" + id]);
                ExtractSecrets(data, secrets, $"{kind}.{key}");
                items.Add(data);
            }
            if (items.Count == 0)
                continue;
            if (kind is "Installation" or "Connection")
                (document["integrations"] ??= new JsonObject())[collection] = items;
            else
                document[collection] = items;
        }
        if (external.Count > 0)
            document["externalRefs"] = external;
        if (request.CredentialMode == "encrypted" && !string.IsNullOrWhiteSpace(request.Password))
            TransferEncryption.Encrypt(document, secrets, request.Password);
        else if (request.CredentialMode != "omit")
            throw new AgwException(ErrorCodes.InvalidParam, "Enter a password for encrypted export.");
        return TransferYaml.Write(document);
    }

    private static void ExtractSecrets(JsonNode? node, Dictionary<string, string> secrets, string path)
    {
        if (node is JsonArray array)
        {
            for (var i = 0; i < array.Count; i++)
                ExtractSecrets(array[i], secrets, $"{path}[{i}]");
        }
        if (node is not JsonObject data)
            return;
        foreach (var (field, child) in data.ToArray())
        {
            if (child is JsonObject obj && obj["$secret"] is { } value)
            {
                var slot = $"{path}.{field}.{secrets.Count + 1}";
                secrets.Add(slot, value.ToString());
                if (field == "apiKey" && data.ContainsKey("authType"))
                {
                    data.Remove(field);
                    data["secretRef"] = slot;
                }
                else
                    data[field] = new JsonObject { ["secretRef"] = slot };
            }
            else
                ExtractSecrets(child, secrets, $"{path}.{field}");
        }
    }

    internal static string[] ResolveSecrets(
        TransferNode node,
        TransferNode? existing,
        IReadOnlyDictionary<string, Guid> ids,
        IReadOnlyDictionary<string, string> supplied,
        ICollection<TransferIssue> issues
    )
    {
        var slots = new HashSet<string>(StringComparer.Ordinal);
        JsonObject? prior = existing?.Data;
        if (prior is not null)
        {
            string[] scope = node.Kind switch
            {
                "Provider" => ["endpoint", "providerType"],
                "McpServer" => ["transportType", "command", "arguments", "workingDirectory", "url"],
                "Agent" => ["type", "externalAgentKind"],
                "Installation" or "Connection" =>
                [
                    "pluginId",
                    "connectorId",
                    "authSchemeId",
                    "configuration",
                    "additionalScopes",
                ],
                _ => [],
            };
            if (scope.Length == 0 || scope.Any(k => !JsonNode.DeepEquals(node.Data[k], prior[k])))
                prior = null;
            if (node.Kind == "Agent" && prior is not null)
            {
                var binding = node.Data["modelProviderRef"] is { } reference
                    ? ids.GetValueOrDefault("ModelProvider/" + reference).ToString()
                    : null;
                if (
                    binding != prior["modelProviderRef"]?.ToString()
                    || !SameDestination(node.Data["extra"], prior["extra"])
                    || !SameDestination(node.Data["a2aEndpoint"], prior["a2aEndpoint"])
                )
                    prior = null;
            }
        }
        Resolve(node.Data, prior);
        return slots.ToArray();

        string? Value(JsonNode? reference, JsonNode? old)
        {
            var slot = TransferGraph.Text(reference, "secretRef");
            slots.Add(slot);
            if (supplied.TryGetValue(slot, out var value) && !string.IsNullOrWhiteSpace(value))
                return value;
            if (old is JsonObject marker && marker["$secret"] is { } saved)
                return saved.ToString();
            issues.Add(new(node.Kind, node.Key, "missingCredential", $"Provide a value for {slot}."));
            return null;
        }

        void Resolve(JsonNode? item, JsonNode? old, string parent = "")
        {
            if (item is JsonArray list)
            {
                for (var i = 0; i < list.Count; i++)
                    Resolve(list[i], old is JsonArray previous && i < previous.Count ? previous[i] : null, parent);
            }
            if (item is not JsonObject obj)
                return;
            var previousObject = old as JsonObject;
            if (node.Kind == "Provider" && parent == "authConfigs" && obj.TryGetPropertyValue("secretRef", out var key))
            {
                var same = JsonNode.DeepEquals(obj["authType"], previousObject?["authType"]);
                obj["apiKey"] = Value(key, same ? previousObject?["apiKey"] : null);
                obj.Remove("secretRef");
            }
            foreach (var (field, child) in obj.ToArray())
            {
                if (child is JsonObject { Count: 1 } slot && slot.ContainsKey("secretRef"))
                {
                    // 防止凭据进入名称或提示词。Never substitute secrets into public fields.
                    var allowed = node.Kind switch
                    {
                        "Agent" => AgentConfigurationTransfer.IsSecretDictionary(parent)
                            || AgentConfigurationTransfer.IsSecretSetting(field),
                        "McpServer" => parent is "headers" or "environmentVariables",
                        "Connection" or "Installation" => parent == "secrets",
                        _ => false,
                    };
                    if (!allowed)
                        throw new AgwException(
                            ErrorCodes.InvalidParam,
                            "A credential reference is only allowed in a credential field."
                        );
                    obj[field] = Value(slot["secretRef"], previousObject?[field]);
                }
                else
                    Resolve(child, previousObject?[field], field);
            }
        }
    }

    private static bool SameDestination(JsonNode? incoming, JsonNode? stored)
    {
        if (incoming is JsonObject next && stored is JsonObject previous)
        {
            if (next.Count == 1 && next.ContainsKey("secretRef") && previous.ContainsKey("$secret"))
                return true;
            return next.Count == previous.Count
                && next.All(p => previous.ContainsKey(p.Key) && SameDestination(p.Value, previous[p.Key]));
        }
        if (incoming is JsonArray array && stored is JsonArray prior)
            return array.Count == prior.Count && array.Zip(prior).All(p => SameDestination(p.First, p.Second));
        return JsonNode.DeepEquals(incoming, stored);
    }
}
