using System.Text.Json.Nodes;
using Agw.Shared.Contracts.ConfigurationTransfer;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Definitions.ConfigurationTransfer;

internal sealed record ConfigurationImportPlan(
    ConfigurationTransferPreview Preview,
    string TargetVersion,
    List<TransferWrite> Writes,
    List<ImportedConfiguration> Results
);

internal sealed class ImportPlanner
{
    private readonly TransferGraph _graph;
    private readonly IReadOnlyList<TransferNode> _targets;
    private readonly ImportConfigurationOptions _options;
    private readonly IReadOnlyDictionary<string, string> _secrets;
    private readonly Dictionary<string, Guid> _ids = new(StringComparer.Ordinal);
    private readonly Dictionary<string, ImportDecision> _decisions = new(StringComparer.Ordinal);
    internal List<TransferPreviewItem> Items { get; } = [];
    internal List<TransferWrite> Writes { get; } = [];
    internal List<ImportedConfiguration> Results { get; } = [];

    internal ImportPlanner(
        TransferGraph graph,
        IReadOnlyList<TransferNode> targets,
        ImportConfigurationOptions options,
        IReadOnlyDictionary<string, string> secrets
    )
    {
        _graph = graph;
        _targets = targets;
        _options = options;
        _secrets = secrets;
        foreach (var decision in options.Decisions)
        {
            if (decision is null || !_decisions.TryAdd(decision.Kind + "/" + decision.Key, decision))
                throw new AgwException(ErrorCodes.InvalidParam, "Invalid or duplicate import decision.");
        }
    }

    internal void Build()
    {
        // 先确定所有目标 ID，允许 Agent 之间相互引用。Resolve every target ID before binding forward references.
        foreach (
            var item in _graph.Nodes.Values.OrderBy(n =>
                n.Kind switch
                {
                    "Model" or "Provider" => 0,
                    "ModelProvider" => 1,
                    _ => 2,
                }
            )
        )
            PlanItem(item);
        foreach (var write in Writes)
        {
            var source = new TransferNode(write.Kind, write.SourceKey!, write.Data);
            TransferGraph.VisitReferences(source, (kind, key) => _ids.GetValueOrDefault(kind + "/" + key).ToString());
        }
        if (Writes.GroupBy(w => (w.Kind, w.Id)).Any(group => group.Count() > 1))
            throw new AgwException(ErrorCodes.InvalidParam, "Multiple items cannot overwrite the same target.");
        ShowAffectedReferences();
    }

    private void ShowAffectedReferences()
    {
        var changes = Writes.Where(w => w.Overwrite).ToDictionary(w => $"{w.Kind}/{w.Id}");
        if (changes.Count == 0)
            return;
        var references = new Dictionary<string, HashSet<string>>();
        foreach (var target in _targets)
        {
            TransferGraph.VisitReferences(
                target,
                (kind, id) =>
                {
                    var key = kind + "/" + id;
                    if (!references.TryGetValue(key, out var users))
                        references[key] = users = [];
                    users.Add(target.Token);
                    return id;
                }
            );
        }
        var labels = _targets.ToDictionary(t => t.Token, t => $"{t.Kind} · {CandidateLabel(t)}");
        foreach (var (token, write) in changes)
        {
            var affected = new HashSet<string> { token };
            var pending = new Queue<string>();
            pending.Enqueue(token);
            while (pending.TryDequeue(out var key))
                if (references.TryGetValue(key, out var users))
                    foreach (var user in users)
                        if (affected.Add(user))
                            pending.Enqueue(user);
            affected.Remove(token);
            if (affected.Count > 0)
                _graph.Issues.Add(
                    new(
                        write.Kind,
                        write.SourceKey!,
                        "affectedReferences",
                        "Also used by "
                            + string.Join(", ", affected.Select(t => labels[t]).Order(StringComparer.Ordinal)),
                        false
                    )
                );
        }
    }

    private void PlanItem(TransferNode source)
    {
        var token = source.Token;
        var selected = _graph.Selected.Contains(token);
        var preview = new TransferPreviewItem(source.Kind, source.Key, source.Name)
        {
            Selected = selected,
            Root = _graph.Roots.Contains(token),
            External = source.External,
            RequiredBy = _graph.Parents(token),
            Files = source.Files,
        };
        if (!_graph.IsRequired(token))
        {
            Items.Add(preview with { Action = "skip" });
            return;
        }
        var choices = _targets.Where(t => t.Kind == source.Kind && Compatible(source, t)).ToList();
        var matches = choices.Where(t => Matches(source, t)).ToList();
        var builtIn = source.Kind == "Skill" && source.Data["kind"]?.ToString() == "BuiltIn";
        var mapping = !selected || builtIn;
        if (!mapping || builtIn)
            choices = matches;
        var decision = _decisions.GetValueOrDefault(token);
        var action =
            decision?.Action
            ?? (
                mapping ? "map"
                : matches.Count > 0 ? "reuse"
                : "create"
            );
        var allowed = new List<string>();
        if (mapping)
            allowed.Add("map");
        else
        {
            if (matches.Count == 0)
                allowed.Add("create");
            else
            {
                allowed.Add("reuse");
                if (matches.Any(t => t.Kind != "Skill" || t.Data["kind"]?.ToString() != "BuiltIn"))
                    allowed.Add("overwrite");
                if (
                    source.Kind is not ("Installation" or "ModelProvider")
                    && source.Data["kind"]?.ToString() != "Remote"
                )
                    allowed.Add("rename");
            }
        }

        void Issue(string reason, string message) => _graph.Issues.Add(new(source.Kind, source.Key, reason, message));
        var target =
            decision?.TargetId is { } chosen ? choices.FirstOrDefault(t => t.Key == chosen.ToString())
            : matches.Count == 1 ? matches[0]
            : null;
        if (!allowed.Contains(action))
        {
            Issue("invalidAction", "The action is no longer available. Choose another action.");
            action = allowed[0];
        }
        if (action is "rename" or "create")
            target = null;
        else if (target is null)
            Issue("missingDependency", $"Choose an existing {source.Kind} for {source.Name}.");
        if (
            target is not null
            && source.Kind == "Agentflow"
            && action is "map" or "reuse"
            && preview.RequiredBy.Length > 0
            && target.Data["published"]?.GetValue<bool>() != true
        )
            Issue("unpublished", "A nested Agentflow must be published.");
        var id = target is null ? Guid.CreateVersion7() : Guid.Parse(target.Key);
        _ids.Add(token, id);
        var data = (JsonObject)source.Data.DeepClone();
        if (action == "rename")
        {
            var name = decision?.NewName?.Trim();
            if (string.IsNullOrEmpty(name) || _targets.Any(t => t.Kind == source.Kind && t.Name == name))
                Issue("newName", "Choose an unused name or alias for the copy.");
            else
                data[source.Kind == "Connection" ? "alias" : "name"] = name;
        }
        var item = source with { Data = data };
        string[] slots = [];
        var write = action is "create" or "rename" or "overwrite";
        if (write)
        {
            if (item.RemoteUrl is not null && !_options.ConfirmRemote)
                Issue("confirmRemote", "Confirm remote sources before connecting.");
            slots = TransferPackage.ResolveSecrets(item, target, _ids, _secrets, _graph.Issues);
            Writes.Add(
                new(source.Kind, id, data, action == "overwrite")
                {
                    SourceKey = source.Key,
                    ConfirmRemote = _options.ConfirmRemote,
                }
            );
        }
        Results.Add(new(source.Kind, source.Key, write ? item.Name : target?.Name ?? source.Name, action, id));
        Items.Add(
            preview with
            {
                Action = action,
                AllowedActions = allowed.ToArray(),
                Candidates = choices.Select(t => new TransferCandidate(Guid.Parse(t.Key), CandidateLabel(t))).ToArray(),
                TargetId = target is null ? null : id,
                Secrets = slots,
                RemoteUrl = write ? item.RemoteUrl : null,
                Differences = Differences(source, target),
            }
        );
    }

    private string CandidateLabel(TransferNode target)
    {
        if (target.Kind != "ModelProvider")
            return target.Name;
        var model = _targets.FirstOrDefault(t => t.Token == "Model/" + target.Data["modelRef"]);
        var provider = _targets.FirstOrDefault(t => t.Token == "Provider/" + target.Data["providerRef"]);
        return $"{model?.Name} / {provider?.Name}";
    }

    private static bool Compatible(TransferNode source, TransferNode target)
    {
        bool Accepts(string field) =>
            source.Data[field] is null || JsonNode.DeepEquals(source.Data[field], target.Data[field]);
        return source.Kind switch
        {
            "Installation" => Accepts("pluginId"),
            "Connection" => Accepts("pluginId") && Accepts("connectorId") && Accepts("authSchemeId"),
            _ => true,
        };
    }

    private bool Matches(TransferNode source, TransferNode target)
    {
        var data = source.Data;
        bool Same(string field) => data[field] is not null && JsonNode.DeepEquals(data[field], target.Data[field]);
        bool Ref(string field, string kind) =>
            _ids.TryGetValue(kind + "/" + data[field], out var id) && id.ToString() == target.Data[field]?.ToString();
        return source.Kind switch
        {
            "Provider" => Same("name") && Same("providerType"),
            "ModelProvider" => Ref("providerRef", "Provider") && Ref("modelRef", "Model"),
            "Installation" => Same("pluginId"),
            "Connection" => string.Equals(
                data["alias"]?.ToString()?.Trim(),
                target.Data["alias"]?.ToString(),
                StringComparison.OrdinalIgnoreCase
            )
                && Same("pluginId")
                && Same("connectorId")
                && Same("authSchemeId"),
            "McpServer" => Same("name") && Same("transportType"),
            "Skill" when data["kind"]?.ToString() == "BuiltIn" => Same("registrationId") && Same("kind"),
            "Skill" when data["kind"]?.ToString() == "Remote" => Same("kind") && (Same("remoteUrl") || Same("name")),
            "Skill" => Same("name") && Same("kind"),
            _ => Same("name"),
        };
    }

    internal static string[] Differences(TransferNode source, TransferNode? target)
    {
        var fields = new List<string>();
        if (target is not null)
        {
            foreach (var (key, value) in source.Data)
            {
                var previous = target.Data[key];
                if (JsonNode.DeepEquals(value, previous))
                    continue;
                if (
                    key
                        is "maxContextWindowTokens"
                            or "maxOutputTokens"
                            or "inputPrice"
                            or "outputPrice"
                            or "rpsLimit"
                            or "cacheRead"
                            or "cacheWrite"
                            or "enable"
                            or "enabled"
                            or "published"
                    && value is JsonValue
                    && previous is JsonValue
                )
                    fields.Add($"{key}: {previous} → {value}");
                else
                    fields.Add(key);
            }
        }
        if (TransferNode.SafeAddress(source.Data["url"] ?? source.Data["endpoint"]) is { } address)
            fields.Add(address);
        if (source.Kind == "McpServer" && source.Data["command"] is { } command)
            fields.Add("Command: " + command.ToString().Split(' ', 2)[0]);
        return fields.ToArray();
    }
}
