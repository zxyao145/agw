using System.Globalization;
using System.Text;
using System.Text.Json;
using Agw.Projects.Application.Persistence;
using Agw.Shared.Diagnostics;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.Logging;

namespace Agw.Projects.Application.ExecutionTraces;

public sealed class ExecutionTraceProjectionResult
{
    private readonly IReadOnlyDictionary<string, ExecutionTraceNodeDetail> _details;

    internal ExecutionTraceProjectionResult(
        IReadOnlyList<ExecutionTraceTreeNode> tree,
        bool hasRootSpan,
        bool hasTerminalSpan,
        bool hasUnassignedSpans,
        bool treeTruncated,
        bool contentTruncated,
        IReadOnlyDictionary<string, ExecutionTraceNodeDetail> details
    )
    {
        Tree = tree;
        HasRootSpan = hasRootSpan;
        HasTerminalSpan = hasTerminalSpan;
        HasUnassignedSpans = hasUnassignedSpans;
        TreeTruncated = treeTruncated;
        ContentTruncated = contentTruncated;
        _details = details;
    }

    public IReadOnlyList<ExecutionTraceTreeNode> Tree { get; }

    public bool HasRootSpan { get; }

    public bool HasTerminalSpan { get; }

    public bool HasUnassignedSpans { get; }

    public bool TreeTruncated { get; }

    public bool ContentTruncated { get; }

    public ExecutionTraceNodeDetail? GetDetail(string detailKey) => _details.GetValueOrDefault(detailKey);
}

public static class ExecutionTraceProjection
{
    private const string ExecuteToolOperationName = "execute_tool";
    private const string InvokeAgentOperationName = "invoke_agent";
    private const string SystemInstructionsAttribute = "gen_ai.system_instructions";
    private const string ToolOutcomeNoResult = "no_result";

    public static ExecutionTraceProjectionResult Project(
        IReadOnlyList<ExecutionTraceSpan> spans,
        string? rootSpanId,
        int maxTreeNodes,
        int maxContentBytes,
        string? detailKey = null,
        ILogger? logger = null
    )
    {
        ArgumentNullException.ThrowIfNull(spans);
        if (maxTreeNodes < 1)
            throw new AgwException(ErrorCodes.InvalidParam, "maxTreeNodes must be positive.");
        if (maxContentBytes < 0)
            throw new AgwException(ErrorCodes.InvalidParam, "maxContentBytes must be nonnegative.");

        var uniqueSpans = Deduplicate(spans);
        var hasRootSpan = uniqueSpans.Any(span => IsExpectedRoot(span, rootSpanId));
        var hasTerminalSpan = uniqueSpans.Any(span => IsExpectedTerminal(span, rootSpanId));
        var builder = new ProjectionBuilder(uniqueSpans, rootSpanId, logger);
        builder.Build();

        var flattened = Flatten(builder.Roots);
        var visible = flattened.Take(maxTreeNodes).ToArray();
        var (tree, treeTruncated) = BuildTree(visible, flattened.Count > maxTreeNodes);
        var details = new Dictionary<string, ExecutionTraceNodeDetail>(StringComparer.OrdinalIgnoreCase);
        var selectedGroup = detailKey is null ? null : builder.FindGroup(detailKey);
        if (selectedGroup?.Item.TreeNode is not null && detailKey is not null)
        {
            var detail = builder.CreateDetail(selectedGroup, maxContentBytes);
            details[detailKey] = detail;
            details[selectedGroup.Item.Key] = detail;
            foreach (var alias in selectedGroup.Aliases)
                details[alias] = detail;
        }

        return new ExecutionTraceProjectionResult(
            tree,
            hasRootSpan,
            hasTerminalSpan,
            builder.HasUnassignedSpans,
            treeTruncated,
            details.Values.Any(detail => detail.Truncated),
            details
        );
    }

    private static (List<ExecutionTraceTreeNode> Tree, bool Truncated) BuildTree(
        ProjectedItem[] visible,
        bool treeTruncated
    )
    {
        var tree = new List<ExecutionTraceTreeNode>(visible.Length);

        foreach (var item in visible)
        {
            var labelBudget = new JsonStringBudget(256);
            var label = labelBudget.Take(item.Label, 0);
            treeTruncated |= labelBudget.Truncated;
            var node = new ExecutionTraceTreeNode(
                item.Key,
                item.Parent?.Key,
                item.Kind,
                label ?? string.Empty,
                item.DetailKey,
                item.Status,
                ToUtc(item.StartTimeUnixNano),
                item.DurationMs,
                item.Aliases.Count == 0 ? null : item.Aliases.ToArray()
            );
            item.TreeNode = node;
            tree.Add(node);
        }

        return (tree, treeTruncated);
    }

    private static bool IsExpectedRoot(ExecutionTraceSpan span, string? rootSpanId) =>
        rootSpanId != null
        && IdEquals(span.SpanId, rootSpanId)
        && string.Equals(span.InstrumentationScopeName, AgwTelemetry.ExecutionSourceName, StringComparison.Ordinal)
        && string.Equals(span.Name, AgwTelemetry.TurnSpanName, StringComparison.Ordinal)
        && IsMissingId(span.ParentSpanId);

    private static bool IsExpectedTerminal(ExecutionTraceSpan span, string? rootSpanId) =>
        rootSpanId != null
        && string.Equals(span.InstrumentationScopeName, AgwTelemetry.ExecutionSourceName, StringComparison.Ordinal)
        && string.Equals(span.Name, AgwTelemetry.TurnFinishSpanName, StringComparison.Ordinal)
        && IdEquals(span.ParentSpanId, rootSpanId);

    private static IReadOnlyList<ExecutionTraceSpan> Deduplicate(IReadOnlyList<ExecutionTraceSpan> spans) =>
        spans
            .GroupBy(span => span.SpanId, StringComparer.OrdinalIgnoreCase)
            .Select(group =>
                group
                    .OrderByDescending(span => span.Attributes.Count)
                    .ThenByDescending(span => span.EndTimeUnixNano)
                    .ThenBy(span => span.Name, StringComparer.Ordinal)
                    .First()
            )
            .OrderBy(span => span.StartTimeUnixNano)
            .ThenBy(span => span.SpanId, StringComparer.Ordinal)
            .ToArray();

    private static List<ProjectedItem> Flatten(IReadOnlyList<ProjectedItem> roots)
    {
        var result = new List<ProjectedItem>();
        var pending = new Stack<ProjectedItem>(SortChildren(roots).Reverse());
        while (pending.TryPop(out var item))
        {
            result.Add(item);
            foreach (var child in SortChildren(item.Children).Reverse())
                pending.Push(child);
        }
        return result;
    }

    private static ProjectedItem[] SortChildren(IEnumerable<ProjectedItem> children)
    {
        var ordered = children
            .OrderBy(item => item.StartTimeUnixNano ?? long.MaxValue)
            .ThenBy(item => item.Key[(item.Key.LastIndexOf(':') + 1)..], StringComparer.Ordinal)
            .ThenBy(item => item.SortOrder)
            .ThenBy(item => item.Key, StringComparer.Ordinal)
            .ToArray();
        var indexed = ordered
            .Where(item => item.SortIndex.HasValue)
            .GroupBy(item => item.Kind)
            .ToDictionary(group => group.Key, group => new Queue<ProjectedItem>(group.OrderBy(item => item.SortIndex)));
        // 同类编号节点按序号排列，其他节点保留在按时间确定的位置。
        // Order indexed siblings within their kind, preserving the chronological slots of other items.
        for (var index = 0; index < ordered.Length; index++)
        {
            var item = ordered[index];
            if (item.SortIndex.HasValue)
                ordered[index] = indexed[item.Kind].Dequeue();
        }
        return ordered;
    }

    private static DateTimeOffset? ToUtc(long? nanoseconds) =>
        nanoseconds.HasValue ? DateTimeOffset.UnixEpoch.AddTicks(nanoseconds.Value / 100) : null;

    private static double? DurationMs(ExecutionTraceSpan span) =>
        span.EndTimeUnixNano <= 0 || span.EndTimeUnixNano < span.StartTimeUnixNano
            ? null
            : ((double)span.EndTimeUnixNano - span.StartTimeUnixNano) / 1_000_000d;

    private static double? DurationMs(IReadOnlyList<SpanEntry> spans)
    {
        if (spans.Count == 1)
            return DurationMs(spans[0].Span);

        var intervals = spans
            .Where(entry =>
                entry.Span.EndTimeUnixNano > 0 && entry.Span.EndTimeUnixNano >= entry.Span.StartTimeUnixNano
            )
            .OrderBy(entry => entry.Span.StartTimeUnixNano)
            .ThenBy(entry => entry.Span.EndTimeUnixNano)
            .ToArray();
        if (intervals.Length == 0)
            return null;

        var intervalStart = intervals[0].Span.StartTimeUnixNano;
        var intervalEnd = intervals[0].Span.EndTimeUnixNano;
        double totalNanoseconds = 0;
        foreach (var interval in intervals.Skip(1))
        {
            if (interval.Span.StartTimeUnixNano <= intervalEnd)
            {
                intervalEnd = Math.Max(intervalEnd, interval.Span.EndTimeUnixNano);
                continue;
            }

            totalNanoseconds += (double)intervalEnd - intervalStart;
            intervalStart = interval.Span.StartTimeUnixNano;
            intervalEnd = interval.Span.EndTimeUnixNano;
        }

        totalNanoseconds += (double)intervalEnd - intervalStart;
        return totalNanoseconds / 1_000_000d;
    }

    private static bool IdEquals(string? left, string? right) =>
        left != null && right != null && string.Equals(left, right, StringComparison.OrdinalIgnoreCase);

    private static bool IsMissingId(string? id) => string.IsNullOrEmpty(id) || id.All(character => character == '0');

    private static JsonElement? FindAttribute(ExecutionTraceSpan span, params string[] keys)
    {
        foreach (var key in keys)
        {
            if (span.Attributes.TryGetValue(key, out var value))
                return value;
        }

        return null;
    }

    private static string JsonValueText(JsonElement value) =>
        value.ValueKind == JsonValueKind.String ? value.GetString() ?? string.Empty : value.GetRawText();

    private static int? ReadInt(ExecutionTraceSpan span, params string[] keys)
    {
        if (FindAttribute(span, keys) is not { } value)
            return null;
        if (value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var number))
            return number;
        return
            value.ValueKind == JsonValueKind.String
            && int.TryParse(value.GetString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out number)
            ? number
            : null;
    }

    private static bool ReadBool(ExecutionTraceSpan span, params string[] keys)
    {
        if (FindAttribute(span, keys) is not { } value)
            return false;
        if (value.ValueKind is JsonValueKind.True or JsonValueKind.False)
            return value.GetBoolean();
        return value.ValueKind == JsonValueKind.String && bool.TryParse(value.GetString(), out var result) && result;
    }

    private static string? StringAttribute(ExecutionTraceSpan span, params string[] keys) =>
        FindAttribute(span, keys) is { } value ? JsonValueText(value) : null;

    private static int? StepIndex(ExecutionTraceSpan span) =>
        ReadInt(span, AgwTelemetry.Attributes.StepIndex) ?? ReadTrailingIndex(span.Name, "step");

    private static int? SuperstepIndex(ExecutionTraceSpan span) =>
        ReadInt(span, AgwTelemetry.Attributes.StepIndex) ?? ReadTrailingIndex(span.Name, "superstep");

    private static int? ReadTrailingIndex(string name, string prefix)
    {
        if (!name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            return null;
        var separator = name.LastIndexOf(' ');
        return
            separator >= 0
            && int.TryParse(
                name.AsSpan(separator + 1),
                NumberStyles.Integer,
                CultureInfo.InvariantCulture,
                out var index
            )
            ? index
            : null;
    }

    private static string SpanNameSuffix(string name, string prefix)
    {
        var suffix = name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ? name[prefix.Length..].Trim() : name;
        return suffix;
    }

    private static (SpanKind Kind, int? Index) Classify(ExecutionTraceSpan span, string? rootSpanId)
    {
        if (IsExpectedRoot(span, rootSpanId))
            return (SpanKind.Root, null);
        if (IsExpectedTerminal(span, rootSpanId))
            return (SpanKind.Terminal, null);

        var source = span.InstrumentationScopeName;
        var hasNodeId = span.Attributes.ContainsKey(AgwTelemetry.Attributes.NodeId);
        var operation = StringAttribute(span, AgwTelemetry.Attributes.OperationName);
        if (source != AgwTelemetry.ExecutionSourceName)
        {
            var isChat = operation == "chat" || span.Name.StartsWith("chat", StringComparison.OrdinalIgnoreCase);
            if (source == AgwTelemetry.GenAISourceName && isChat)
                return (SpanKind.Chat, null);
            if (source == AgwTelemetry.AgentflowExecutionSourceName && hasNodeId)
                return (SpanKind.Node, null);
            return (SpanKind.Unknown, null);
        }

        if (span.Attributes.ContainsKey(AgwTelemetry.Attributes.SegmentIndex))
            return (SpanKind.Segment, ReadInt(span, AgwTelemetry.Attributes.SegmentIndex));
        if (span.Name.StartsWith("superstep", StringComparison.OrdinalIgnoreCase))
            return (SpanKind.Superstep, SuperstepIndex(span));
        if (span.Name.StartsWith("step", StringComparison.OrdinalIgnoreCase))
            return (SpanKind.Step, StepIndex(span));
        var isTool =
            operation == ExecuteToolOperationName
            || span.Name.StartsWith(ExecuteToolOperationName, StringComparison.OrdinalIgnoreCase);
        if (isTool)
            return (SpanKind.Tool, null);
        if (hasNodeId)
            return (SpanKind.Node, null);
        var isBackground =
            operation == InvokeAgentOperationName && !span.Attributes.ContainsKey(AgwTelemetry.Attributes.AgentflowId);
        if (isBackground)
            return (SpanKind.BackgroundAgent, null);

        return (SpanKind.Unknown, null);
    }

    private static bool IsScopeKind(SpanKind kind) =>
        kind is SpanKind.Segment or SpanKind.Superstep or SpanKind.Node or SpanKind.BackgroundAgent;

    private static string CreateSpanKey(string prefix, string spanId) => prefix + ":" + spanId;

    private enum SpanKind
    {
        Unknown,
        Root,
        Terminal,
        Segment,
        Superstep,
        Node,
        BackgroundAgent,
        Step,
        Tool,
        Chat,
        Unassigned,
        ResumedTools,
        ModelCall,
    }

    private sealed class SpanEntry
    {
        public SpanEntry(ExecutionTraceSpan span, SpanKind kind, int? index)
        {
            Span = span;
            Kind = kind;
            Index = index;
        }

        public ExecutionTraceSpan Span { get; }

        public SpanKind Kind { get; }

        public int? Index { get; }

        public ToolOutcome? ToolOutcome { get; init; }
    }

    private sealed class ProjectedItem
    {
        public ProjectedItem(
            string key,
            string kind,
            string label,
            long? startTimeUnixNano,
            int? sortIndex,
            int sortOrder,
            double? durationMs,
            string? status,
            string? detailKey,
            IReadOnlyList<string>? aliases = null
        )
        {
            Key = key;
            Kind = kind;
            Label = label;
            StartTimeUnixNano = startTimeUnixNano;
            SortIndex = sortIndex;
            SortOrder = sortOrder;
            DurationMs = durationMs;
            Status = status;
            DetailKey = detailKey;
            Aliases = aliases?.ToList() ?? [];
        }

        public string Key { get; }

        public string Kind { get; }

        public string Label { get; set; }

        public long? StartTimeUnixNano { get; set; }

        public int? SortIndex { get; }

        public int SortOrder { get; }

        public double? DurationMs { get; set; }

        public string? Status { get; set; }

        public string? DetailKey { get; set; }

        public List<string> Aliases { get; }

        public ProjectedItem? Parent { get; set; }

        public List<ProjectedItem> Children { get; } = [];

        public ProjectionGroup? Group { get; set; }

        public ExecutionTraceTreeNode? TreeNode { get; set; }
    }

    private sealed class ProjectionGroup
    {
        public ProjectionGroup(SpanKind kind, ProjectedItem item, IEnumerable<SpanEntry> spans, int? index)
        {
            Kind = kind;
            Item = item;
            Spans = spans
                .OrderBy(entry => entry.Span.StartTimeUnixNano)
                .ThenBy(entry => entry.Span.SpanId, StringComparer.Ordinal)
                .ToList();
            Index = index;
            item.Group = this;
        }

        public SpanKind Kind { get; }

        public ProjectedItem Item { get; }

        public List<SpanEntry> Spans { get; }

        public int? Index { get; }

        public List<ModelSource> Models { get; } = [];

        public List<SpanEntry> Tools { get; } = [];

        public List<string> Aliases => Item.Aliases;

        public void AddResumedSpan(SpanEntry entry)
        {
            Spans.Add(entry);
            Spans.Sort((left, right) => left.Span.StartTimeUnixNano.CompareTo(right.Span.StartTimeUnixNano));
            Item.StartTimeUnixNano = Spans[0].Span.StartTimeUnixNano;
            Item.DurationMs = DurationMs(Spans);
            Item.Status = Status(Spans);
            Item.Label = Label(Kind, Spans, Index);
        }
    }

    private sealed record ModelSource(SpanEntry Entry, string Source, string InputKey, string ResponseKey);

    private sealed class ProjectionBuilder
    {
        private readonly IReadOnlyList<SpanEntry> _entries;
        private readonly Dictionary<string, SpanEntry> _entriesById;
        private readonly string? _rootSpanId;
        private readonly ILogger? _logger;
        private readonly List<ProjectionGroup> _groups = [];
        private readonly Dictionary<string, ProjectionGroup> _groupsBySpanId = new(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, ProjectionGroup> _groupsByKey = new(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, ProjectedItem> _toolsBySpanId = new(StringComparer.OrdinalIgnoreCase);
        private readonly List<ProjectedItem> _roots = [];
        private ProjectionGroup? _unassigned;

        public ProjectionBuilder(IReadOnlyList<ExecutionTraceSpan> spans, string? rootSpanId, ILogger? logger)
        {
            _rootSpanId = rootSpanId;
            _logger = logger;
            _entries = spans
                .Select(span =>
                {
                    var (kind, index) = Classify(span, rootSpanId);
                    return new SpanEntry(span, kind, index)
                    {
                        ToolOutcome = kind == SpanKind.Tool ? ReadToolStatus(span, logger) : null,
                    };
                })
                .ToArray();
            _entriesById = _entries.ToDictionary(entry => entry.Span.SpanId, StringComparer.OrdinalIgnoreCase);
        }

        public IReadOnlyList<ProjectedItem> Roots => _roots;

        public bool HasUnassignedSpans => _unassigned != null;

        public void Build()
        {
            CreateGroups();
            CreateToolItems();
            AssignGroupParents();
            AssignToolParents();
            AssignChatSpans();
            AddForwardedModelSpans();
        }

        public ProjectionGroup? FindGroup(string key) => _groupsByKey.GetValueOrDefault(key);

        public ExecutionTraceNodeDetail CreateDetail(ProjectionGroup group, int maxContentBytes)
        {
            var budget = new JsonStringBudget(maxContentBytes);
            var node = group.Item.TreeNode ?? CreateTreeNode(group.Item);
            var nodeLabel = budget.Take(node.Label, 384) ?? string.Empty;
            return new ExecutionTraceNodeDetail(
                node with
                {
                    Label = nodeLabel,
                    Aliases = null,
                },
                CreateModelResponses(group, budget),
                CreateToolCalls(group, budget),
                budget.Truncated
            );
        }

        private List<ExecutionTraceModelResponse> CreateModelResponses(ProjectionGroup group, JsonStringBudget budget)
        {
            var models = new List<ExecutionTraceModelResponse>();

            foreach (
                var source in group
                    .Models.OrderBy(source => source.Entry.Span.StartTimeUnixNano)
                    .ThenBy(source => source.Entry.Span.SpanId, StringComparer.Ordinal)
            )
            {
                if (!budget.Reserve(448))
                    break;

                var input = CreateInput(source, budget, _logger);
                var model = budget.Take(StringAttribute(source.Entry.Span, "gen_ai.response.model"), 48);
                var response = CreateResponse(source.Entry.Span, budget, _logger);
                models.Add(
                    new ExecutionTraceModelResponse(source.ResponseKey, source.InputKey, input, model, response)
                );
            }
            return models;
        }

        private static List<ExecutionTraceToolCall> CreateToolCalls(ProjectionGroup group, JsonStringBudget budget)
        {
            var tools = new List<ExecutionTraceToolCall>();
            foreach (
                var tool in group
                    .Tools.OrderBy(entry => entry.Span.StartTimeUnixNano)
                    .ThenBy(entry => entry.Span.SpanId, StringComparer.Ordinal)
            )
            {
                if (!budget.Reserve(320))
                    break;

                tools.Add(CreateToolCall(tool, budget));
            }
            return tools;
        }

        private void CreateGroups()
        {
            foreach (
                var entry in _entries.Where(entry =>
                    entry.Kind is SpanKind.Segment or SpanKind.Superstep or SpanKind.Node or SpanKind.BackgroundAgent
                )
            )
                AddGroup(entry.Kind, [entry], entry.Index);

            var stepsByScope = new Dictionary<(string ScopeId, int? Index), List<ProjectionGroup>>();
            foreach (
                var entry in _entries
                    .Where(entry => entry.Kind == SpanKind.Step)
                    .OrderBy(entry => entry.Span.StartTimeUnixNano)
                    .ThenBy(entry => entry.Span.SpanId, StringComparer.Ordinal)
            )
            {
                var scopeId = entry.Span.ParentSpanId?.ToLowerInvariant() ?? string.Empty;
                var key = (scopeId, entry.Index);
                if (!stepsByScope.TryGetValue(key, out var groups))
                {
                    groups = [];
                    stepsByScope.Add(key, groups);
                }

                var canMerge =
                    ReadBool(entry.Span, AgwTelemetry.Attributes.StepResumed)
                    && entry.Index.HasValue
                    && IsInProcess(entry)
                    && groups.Count == 1
                    && groups[0].Spans.Any(span => !ReadBool(span.Span, AgwTelemetry.Attributes.StepResumed));
                if (canMerge)
                {
                    var previous = groups[0];
                    previous.AddResumedSpan(entry);
                    var alias = CreateSpanKey("step", entry.Span.SpanId);
                    previous.Aliases.Add(alias);
                    _groupsBySpanId.Add(entry.Span.SpanId, previous);
                    _groupsByKey.Add(alias, previous);
                    continue;
                }

                var group = AddGroup(SpanKind.Step, [entry], entry.Index);
                groups.Add(group);
            }
        }

        private ProjectionGroup AddGroup(SpanKind kind, IReadOnlyList<SpanEntry> spans, int? index)
        {
            var ordered = spans
                .OrderBy(entry => entry.Span.StartTimeUnixNano)
                .ThenBy(entry => entry.Span.SpanId, StringComparer.Ordinal)
                .ToArray();
            var primary = ordered[0];
            var key = CreateSpanKey(KeyPrefix(kind), primary.Span.SpanId);
            var item = new ProjectedItem(
                key,
                TreeKind(kind),
                Label(kind, ordered, index),
                primary.Span.StartTimeUnixNano,
                index,
                0,
                DurationMs(ordered),
                Status(ordered),
                key
            );
            var group = new ProjectionGroup(kind, item, ordered, index);
            _groups.Add(group);
            _groupsByKey.Add(key, group);
            foreach (var entry in ordered)
                _groupsBySpanId.Add(entry.Span.SpanId, group);
            return group;
        }

        private void CreateToolItems()
        {
            foreach (var entry in _entries.Where(entry => entry.Kind == SpanKind.Tool))
            {
                var status = entry.ToolOutcome!.Status;
                var item = new ProjectedItem(
                    CreateSpanKey("tool", entry.Span.SpanId),
                    "tool",
                    ToolName(entry.Span),
                    entry.Span.StartTimeUnixNano,
                    null,
                    2,
                    DurationMs(entry.Span),
                    status,
                    null
                );
                _toolsBySpanId.Add(entry.Span.SpanId, item);
            }
        }

        private void AssignGroupParents()
        {
            foreach (var group in _groups.ToArray())
            {
                if (group.Kind == SpanKind.Segment)
                {
                    _roots.Add(group.Item);
                    continue;
                }

                var parent = FindGroupParent(group);
                if (parent == null || WouldCreateCycle(parent, group.Item))
                {
                    var unassigned = EnsureUnassigned();
                    TryAddChild(unassigned.Item, group.Item);
                }
                else
                {
                    TryAddChild(parent, group.Item);
                }
            }
        }

        private void AssignToolParents()
        {
            foreach (var entry in _entries.Where(entry => entry.Kind == SpanKind.Tool))
            {
                var item = _toolsBySpanId[entry.Span.SpanId];
                var parent = FindNearestItem(entry);
                if (parent == null)
                {
                    parent = EnsureUnassigned().Item;
                }
                else if (FindResumedToolScope(entry, parent) is { } scope)
                {
                    parent = EnsureResumedTools(scope, item.StartTimeUnixNano).Item;
                }

                if (!TryAddChild(parent, item))
                {
                    parent = EnsureUnassigned().Item;
                    TryAddChild(parent, item);
                }
                if (FindNearestGroup(parent) is { } detailOwner)
                {
                    item.DetailKey = detailOwner.Item.Key;
                    detailOwner.Tools.Add(entry);
                }
            }
        }

        private ProjectionGroup? FindResumedToolScope(SpanEntry entry, ProjectedItem parent) =>
            !HasStepAncestor(entry)
            && IsDistributed(entry)
            && FindNearestScope(entry) is { } scope
            && parent == scope.Item
                ? scope
                : null;

        private void AssignChatSpans()
        {
            foreach (var entry in _entries.Where(entry => entry.Kind == SpanKind.Chat))
            {
                var parent = FindNearestItem(entry);
                var owner = parent == null ? null : FindNearestGroup(parent);
                if (parent == null || owner == null)
                {
                    var unassigned = EnsureUnassigned();
                    var modelCall = CreateVirtualGroup(
                        SpanKind.ModelCall,
                        CreateSpanKey("model-call", entry.Span.SpanId),
                        "Model call",
                        entry.Span.StartTimeUnixNano,
                        null
                    );
                    TryAddChild(unassigned.Item, modelCall.Item);
                    parent = modelCall.Item;
                    owner = modelCall;
                }

                AddModelLeaves(owner, entry, "chat", parent);
            }
        }

        private void AddForwardedModelSpans()
        {
            foreach (var group in _groups.ToArray())
            {
                if (group.Kind != SpanKind.Step)
                    continue;
                if (group.Models.Count > 0)
                    continue;

                foreach (var entry in group.Spans)
                {
                    var hasInput = entry.Span.Attributes.ContainsKey(AgwTelemetry.Attributes.InputMessages);
                    var hasOutput = entry.Span.Attributes.ContainsKey(AgwTelemetry.Attributes.OutputMessages);
                    var hasToolChild = group.Item.Children.Any(child => child.Kind == "tool");
                    var resumedToolOnly =
                        ReadBool(entry.Span, AgwTelemetry.Attributes.StepResumed)
                        && hasToolChild
                        && !hasInput
                        && !hasOutput;
                    if ((hasInput || hasOutput || IsExternalInvocation(entry)) && !resumedToolOnly)
                        AddModelLeaves(group, entry, "forwarded", group.Item);
                }
            }
        }

        private void AddModelLeaves(ProjectionGroup owner, SpanEntry entry, string source, ProjectedItem parent)
        {
            var inputKey = CreateSpanKey("model-input", entry.Span.SpanId);
            var responseKey = CreateSpanKey("model-response", entry.Span.SpanId);
            owner.Models.Add(new ModelSource(entry, source, inputKey, responseKey));
            TryAddChild(
                parent,
                new ProjectedItem(
                    inputKey,
                    "model-input",
                    "Model input",
                    entry.Span.StartTimeUnixNano,
                    null,
                    0,
                    null,
                    null,
                    owner.Item.Key
                )
            );
            TryAddChild(
                parent,
                new ProjectedItem(
                    responseKey,
                    "model-response",
                    "Model response",
                    entry.Span.StartTimeUnixNano,
                    null,
                    1,
                    null,
                    null,
                    owner.Item.Key
                )
            );
        }

        private ProjectedItem? FindGroupParent(ProjectionGroup child)
        {
            foreach (var ancestor in Ancestors(child.Spans[0]))
            {
                if (_groupsBySpanId.TryGetValue(ancestor.Span.SpanId, out var group))
                {
                    if (CanContain(child.Kind, group.Kind))
                        return group.Item;
                    if (IsBoundary(group.Kind))
                        return null;
                }

                if (_toolsBySpanId.TryGetValue(ancestor.Span.SpanId, out var tool))
                {
                    if (child.Kind == SpanKind.BackgroundAgent)
                        return tool;
                    return null;
                }
            }

            return null;
        }

        private ProjectedItem? FindNearestItem(SpanEntry entry)
        {
            foreach (var ancestor in Ancestors(entry))
            {
                if (_groupsBySpanId.TryGetValue(ancestor.Span.SpanId, out var group))
                    return group.Item;
                if (_toolsBySpanId.TryGetValue(ancestor.Span.SpanId, out var tool))
                    return tool;
            }

            return null;
        }

        private ProjectionGroup? FindNearestGroup(ProjectedItem item)
        {
            for (var current = item; current != null; current = current.Parent)
            {
                if (current.Group != null)
                    return current.Group;
            }

            return null;
        }

        private bool HasStepAncestor(SpanEntry entry)
        {
            foreach (var ancestor in Ancestors(entry))
            {
                if (_groupsBySpanId.TryGetValue(ancestor.Span.SpanId, out var group))
                {
                    if (group.Kind == SpanKind.Step)
                        return true;
                    if (IsScopeKind(group.Kind))
                        return false;
                }

                if (_toolsBySpanId.ContainsKey(ancestor.Span.SpanId))
                    return false;
            }

            return false;
        }

        private ProjectionGroup? FindNearestScope(SpanEntry entry)
        {
            foreach (var ancestor in Ancestors(entry))
            {
                if (_groupsBySpanId.TryGetValue(ancestor.Span.SpanId, out var group))
                {
                    if (group.Kind == SpanKind.Step)
                        return null;
                    if (IsScopeKind(group.Kind))
                        return group;
                }

                if (_toolsBySpanId.ContainsKey(ancestor.Span.SpanId))
                    return null;
            }

            return null;
        }

        private bool IsInProcess(SpanEntry entry) =>
            string.Equals(ExecutionProvider(entry), "in_process", StringComparison.OrdinalIgnoreCase);

        private bool IsDistributed(SpanEntry entry) =>
            string.Equals(ExecutionProvider(entry), "distributed", StringComparison.OrdinalIgnoreCase);

        private string? ExecutionProvider(SpanEntry entry)
        {
            foreach (var ancestor in Ancestors(entry))
            {
                if (_groupsBySpanId.TryGetValue(ancestor.Span.SpanId, out var group) && group.Kind == SpanKind.Segment)
                    return StringAttribute(ancestor.Span, AgwTelemetry.Attributes.ExecutionProvider);
            }

            return null;
        }

        private bool IsExternalInvocation(SpanEntry entry)
        {
            foreach (var ancestor in Ancestors(entry))
            {
                if (!_groupsBySpanId.TryGetValue(ancestor.Span.SpanId, out var group))
                    continue;
                if (group.Kind is not (SpanKind.Node or SpanKind.BackgroundAgent or SpanKind.Segment))
                    continue;
                var engine = StringAttribute(ancestor.Span, AgwTelemetry.Attributes.AgentEngine);
                return engine != null && !string.Equals(engine, "Maf", StringComparison.OrdinalIgnoreCase);
            }

            return false;
        }

        private IEnumerable<SpanEntry> Ancestors(SpanEntry entry)
        {
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var parentId = entry.Span.ParentSpanId;
            while (!IsMissingId(parentId) && seen.Add(parentId!))
            {
                if (!_entriesById.TryGetValue(parentId!, out var parent))
                    yield break;
                yield return parent;
                if (parent.Kind is SpanKind.Root or SpanKind.Terminal)
                    yield break;
                parentId = parent.Span.ParentSpanId;
            }
        }

        private static bool CanContain(SpanKind child, SpanKind parent) =>
            child switch
            {
                SpanKind.Superstep => parent == SpanKind.Segment,
                SpanKind.Node or SpanKind.BackgroundAgent or SpanKind.Step => IsScopeKind(parent),
                _ => false,
            };

        private static bool IsBoundary(SpanKind kind) => IsScopeKind(kind) || kind == SpanKind.Step;

        private ProjectionGroup EnsureUnassigned()
        {
            if (_unassigned != null)
                return _unassigned;

            var key = "unassigned:" + (_rootSpanId ?? "trace");
            _unassigned = CreateVirtualGroup(SpanKind.Unassigned, key, "Unassigned spans", null, null);
            _roots.Add(_unassigned.Item);
            return _unassigned;
        }

        private ProjectionGroup EnsureResumedTools(ProjectionGroup scope, long? startedAt)
        {
            var key = "resumed-tools:" + scope.Item.Key;
            if (_groupsByKey.TryGetValue(key, out var existing))
                return existing;

            var group = CreateVirtualGroup(SpanKind.ResumedTools, key, "Resumed tools", startedAt, null);
            TryAddChild(scope.Item, group.Item);
            return group;
        }

        private ProjectionGroup CreateVirtualGroup(
            SpanKind kind,
            string key,
            string label,
            long? startTimeUnixNano,
            int? index
        )
        {
            var item = new ProjectedItem(key, TreeKind(kind), label, startTimeUnixNano, index, 0, null, null, key);
            var group = new ProjectionGroup(kind, item, [], index);
            _groups.Add(group);
            _groupsByKey.Add(key, group);
            return group;
        }

        private static bool WouldCreateCycle(ProjectedItem parent, ProjectedItem child)
        {
            for (var current = parent; current != null; current = current.Parent)
            {
                if (ReferenceEquals(current, child))
                    return true;
            }

            return false;
        }

        private static bool TryAddChild(ProjectedItem parent, ProjectedItem child)
        {
            if (WouldCreateCycle(parent, child))
                return false;
            child.Parent = parent;
            parent.Children.Add(child);
            return true;
        }

        private static ExecutionTraceTreeNode CreateTreeNode(ProjectedItem item) =>
            new(
                item.Key,
                item.Parent?.Key,
                item.Kind,
                item.Label,
                item.DetailKey,
                item.Status,
                ToUtc(item.StartTimeUnixNano),
                item.DurationMs,
                item.Aliases.Count == 0 ? null : item.Aliases.ToArray()
            );
    }

    private static string KeyPrefix(SpanKind kind) =>
        kind switch
        {
            SpanKind.BackgroundAgent => "agent",
            _ => kind.ToString().ToLowerInvariant(),
        };

    private static string TreeKind(SpanKind kind) =>
        kind switch
        {
            SpanKind.ResumedTools => "tool-group",
            SpanKind.ModelCall => "model-call",
            _ => KeyPrefix(kind),
        };

    private static string Label(SpanKind kind, IReadOnlyList<SpanEntry> spans, int? index)
    {
        var span = spans[0].Span;
        return kind switch
        {
            SpanKind.Segment => index.HasValue
                ? "Segment " + index.Value.ToString(CultureInfo.InvariantCulture)
                : "Segment",
            SpanKind.Superstep => index.HasValue
                ? "Superstep " + index.Value.ToString(CultureInfo.InvariantCulture)
                : "Superstep",
            SpanKind.Step => StepLabel(spans, index),
            SpanKind.Node => StringAttribute(span, AgwTelemetry.Attributes.NodeName)
                ?? StringAttribute(span, AgwTelemetry.Attributes.NodeId)
                ?? "Node",
            SpanKind.BackgroundAgent => "Agent "
                + (
                    StringAttribute(span, AgwTelemetry.Attributes.AgentName)
                    ?? SpanNameSuffix(span.Name, InvokeAgentOperationName)
                ),
            _ => "",
        };
    }

    private static string StepLabel(IReadOnlyList<SpanEntry> spans, int? index)
    {
        var label = index.HasValue ? "Step " + index.Value.ToString(CultureInfo.InvariantCulture) : "Step";
        return spans.Any(entry => ReadBool(entry.Span, AgwTelemetry.Attributes.StepResumed))
            ? label + " · Resumed"
            : label;
    }

    private static string? Status(IReadOnlyList<SpanEntry> spans)
    {
        var outcome = spans
            .Select(entry => StringAttribute(entry.Span, AgwTelemetry.Attributes.SegmentOutcome))
            .FirstOrDefault(value => !string.IsNullOrEmpty(value));
        if (outcome != null)
            return outcome;
        return spans.Any(entry => entry.Span.StatusCode == 2) ? "failed" : null;
    }

    private static string ToolName(ExecutionTraceSpan span) =>
        StringAttribute(span, AgwTelemetry.Attributes.ToolName) ?? SpanNameSuffix(span.Name, ExecuteToolOperationName);

    private static ExecutionTraceModelInput CreateInput(ModelSource source, JsonStringBudget budget, ILogger? logger)
    {
        var span = source.Entry.Span;
        var instructions = source.Source == "chat" ? StringAttribute(span, SystemInstructionsAttribute) : null;
        var systemInstructions = budget.Content(instructions is not null, instructions);
        var missing = new ExecutionTraceContent(false);
        if (FindAttribute(span, AgwTelemetry.Attributes.InputMessages) is not { } input)
            return new ExecutionTraceModelInput(source.Source, systemInstructions, missing, missing);
        if (ParseContent(input, JsonValueKind.Array, span.SpanId, logger) is not { } messages)
            return new ExecutionTraceModelInput("unparsed", systemInstructions, missing, missing);

        return new ExecutionTraceModelInput(
            source.Source,
            systemInstructions,
            budget.Content(true, FilterMessages(messages, "system")),
            budget.Content(true, FilterMessages(messages, "user"))
        );
    }

    private static ExecutionTraceContent CreateResponse(
        ExecutionTraceSpan span,
        JsonStringBudget budget,
        ILogger? logger
    )
    {
        if (FindAttribute(span, AgwTelemetry.Attributes.OutputMessages) is not { } outputMessages)
            return new ExecutionTraceContent(false);

        if (ParseContent(outputMessages, JsonValueKind.Array, span.SpanId, logger) is not { } messages)
            return budget.Content(true, JsonValueText(outputMessages));
        var response = SerializeAssistantText(messages);
        return budget.Content(true, response.Length == 0 ? null : response);
    }

    private static string? FilterMessages(JsonElement messages, string role)
    {
        var selected = messages.EnumerateArray().Where(message => HasRole(message, role)).ToArray();
        return selected.Length == 0 ? null : SerializePromptMessages(selected);
    }

    private static JsonElement? ParseContent(JsonElement value, JsonValueKind kind, string spanId, ILogger? logger)
    {
        if (value.ValueKind == kind)
            return value;
        if (value.ValueKind != JsonValueKind.String)
            return null;
        var raw = value.GetString()!;
        var opening = kind == JsonValueKind.Array ? "[" : "{";
        if (!raw.AsSpan().TrimStart().StartsWith(opening, StringComparison.Ordinal))
            return null;

        try
        {
            return JsonElement.Parse(raw);
        }
        catch (JsonException exception)
        {
            logger?.LogWarning(
                "Recorded trace content could not be parsed for span {SpanId}. {ExceptionType} {StackTrace}",
                spanId,
                exception.GetType().Name,
                exception.StackTrace
            );
            return null;
        }
    }

    private static bool HasRole(JsonElement message, string role) =>
        message.ValueKind == JsonValueKind.Object
        && message.TryGetProperty("role", out var roleValue)
        && roleValue.ValueKind == JsonValueKind.String
        && string.Equals(roleValue.GetString(), role, StringComparison.OrdinalIgnoreCase);

    private static string SerializePromptMessages(IReadOnlyList<JsonElement> messages)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream))
        {
            writer.WriteStartArray();
            foreach (var message in messages)
            {
                writer.WriteStartObject();
                foreach (var property in message.EnumerateObject())
                {
                    if (property.Name is not ("parts" or "contents" or "content"))
                    {
                        property.WriteTo(writer);
                        continue;
                    }

                    writer.WritePropertyName(property.Name);
                    if (property.Value.ValueKind == JsonValueKind.Array)
                    {
                        writer.WriteStartArray();
                        foreach (var part in property.Value.EnumerateArray())
                            WritePromptPart(writer, part);
                        writer.WriteEndArray();
                    }
                    else
                    {
                        WritePromptPart(writer, property.Value);
                    }
                }
                writer.WriteEndObject();
            }
            writer.WriteEndArray();
        }

        return Encoding.UTF8.GetString(stream.ToArray());
    }

    private static void WritePromptPart(Utf8JsonWriter writer, JsonElement part)
    {
        var type = ReadStringProperty(part, "type")?.ToLowerInvariant();
        if (type is not ("blob" or "uri" or "file"))
        {
            part.WriteTo(writer);
            return;
        }

        writer.WriteStartObject();
        writer.WriteString("type", type);
        if ((ReadStringProperty(part, "mime_type") ?? ReadStringProperty(part, "media_type")) is { } mimeType)
            writer.WriteString("mime_type", mimeType);
        if (ReadStringProperty(part, "modality") is { } modality)
            writer.WriteString("modality", modality);
        if (
            type == "uri"
            && ReadStringProperty(part, "uri") is { } uri
            && !uri.StartsWith("data:", StringComparison.OrdinalIgnoreCase)
        )
            writer.WriteString("uri", uri);
        if (type == "file" && ReadStringProperty(part, "file_id") is { } fileId)
            writer.WriteString("file_id", fileId);
        writer.WriteEndObject();
    }

    private static string? ReadStringProperty(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object
        && element.TryGetProperty(name, out var value)
        && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;

    private static string SerializeAssistantText(JsonElement messages)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream))
        {
            writer.WriteStartArray();
            foreach (var message in messages.EnumerateArray())
            {
                if (!HasRole(message, "assistant"))
                    continue;

                var parts = TextParts(message);
                if (parts.Count == 0)
                    continue;

                writer.WriteStartObject();
                writer.WriteString("role", "assistant");
                writer.WriteStartArray("parts");
                foreach (var part in parts)
                    part.WriteTo(writer);
                writer.WriteEndArray();
                writer.WriteEndObject();
            }
            writer.WriteEndArray();
        }

        var json = Encoding.UTF8.GetString(stream.ToArray());
        return json == "[]" ? string.Empty : json;
    }

    private static IReadOnlyList<JsonElement> TextParts(JsonElement message)
    {
        if (message.TryGetProperty("parts", out var parts) && parts.ValueKind == JsonValueKind.Array)
            return parts
                .EnumerateArray()
                .Where(part =>
                    part.ValueKind == JsonValueKind.Object
                    && part.TryGetProperty("type", out var type)
                    && type.ValueKind == JsonValueKind.String
                    && string.Equals(type.GetString(), "text", StringComparison.OrdinalIgnoreCase)
                )
                .ToArray();

        if (message.TryGetProperty("content", out var content) && content.ValueKind == JsonValueKind.String)
        {
            return [JsonSerializer.SerializeToElement(new { type = "text", content = content.GetString() })];
        }

        return [];
    }

    private static ExecutionTraceToolCall CreateToolCall(SpanEntry entry, JsonStringBudget budget)
    {
        var span = entry.Span;
        var arguments = StringAttribute(span, AgwTelemetry.Attributes.ToolCallArguments, "gen_ai.tool.call.args");
        var result = StringAttribute(span, AgwTelemetry.Attributes.ToolCallResult, "gen_ai.tool.call.response");
        var argumentsContent = budget.Content(arguments is not null, arguments);
        var responseContent = budget.Content(result is not null, result);
        var status = entry.ToolOutcome!;

        return new ExecutionTraceToolCall(
            CreateSpanKey("tool", span.SpanId),
            budget.Take(ToolName(span), 64) ?? string.Empty,
            status.Status,
            DurationMs(span),
            budget.Take(StringAttribute(span, AgwTelemetry.Attributes.ToolCallId, "gen_ai.tool.call_id"), 48),
            argumentsContent,
            responseContent,
            budget.Take(StringAttribute(span, AgwTelemetry.Attributes.ToolOutcome), 48),
            budget.Take(status.ErrorCode, 48),
            budget.Take(status.ErrorDescription, 64)
        );
    }

    private static ToolOutcome ReadToolStatus(ExecutionTraceSpan span, ILogger? logger)
    {
        var outcome = StringAttribute(span, AgwTelemetry.Attributes.ToolOutcome);
        if (string.Equals(outcome, ToolOutcomeNoResult, StringComparison.OrdinalIgnoreCase))
            return new ToolOutcome(ToolOutcomeNoResult, null, null);

        var result = FindAttribute(span, AgwTelemetry.Attributes.ToolCallResult, "gen_ai.tool.call.response");
        var resultError = result is { } value ? ReadToolError(value, span.SpanId, logger) : null;
        var errorCode =
            resultError?.Code
            ?? ReadToolErrorEventCode(span)
            ?? StringAttribute(span, AgwTelemetry.Attributes.ErrorType);
        var errorDescription = resultError?.Description ?? span.StatusDescription;
        if (span.StatusCode == 2 || resultError.HasValue)
            return new ToolOutcome("failed", errorCode, errorDescription);
        var status = result.HasValue || span.StatusCode == 1 ? "succeeded" : "unknown";
        return new ToolOutcome(status, errorCode, errorDescription);
    }

    private static string? ReadToolErrorEventCode(ExecutionTraceSpan span)
    {
        foreach (var item in span.Events)
        {
            if (
                item.Name == "agw.tool.error"
                && item.Attributes.TryGetValue("agw.tool.error.code", out var code)
                && code.ValueKind is JsonValueKind.Number or JsonValueKind.String
            )
                return JsonValueText(code);
        }

        return null;
    }

    private static (string? Code, string? Description)? ReadToolError(
        JsonElement result,
        string spanId,
        ILogger? logger
    )
    {
        if (ParseContent(result, JsonValueKind.Object, spanId, logger) is not { } body)
            return null;
        if (!body.TryGetProperty("isError", out var isError) || isError.ValueKind != JsonValueKind.True)
            return null;
        var code = body.TryGetProperty("code", out var codeValue) ? JsonValueText(codeValue) : null;
        var description = body.TryGetProperty("message", out var messageValue) ? JsonValueText(messageValue) : null;
        return (code, description);
    }

    private sealed record ToolOutcome(string Status, string? ErrorCode, string? ErrorDescription);

    private sealed class JsonStringBudget
    {
        private int _remaining;

        public JsonStringBudget(int maxBytes)
        {
            _remaining = maxBytes;
        }

        public bool Truncated { get; private set; }

        public bool Reserve(int bytes)
        {
            if (_remaining < bytes)
            {
                _remaining = 0;
                Truncated = true;
                return false;
            }

            _remaining -= bytes;
            return true;
        }

        public ExecutionTraceContent Content(bool recorded, string? value)
        {
            if (!recorded)
                return new ExecutionTraceContent(false);
            if (value == null)
                return new ExecutionTraceContent(true);

            var (limited, truncated) = Limit(value, 64);
            return new ExecutionTraceContent(true, truncated, limited);
        }

        public string? Take(string? value, int overheadBytes) =>
            value is null ? null : Limit(value, overheadBytes).Value;

        private (string Value, bool Truncated) Limit(string value, int overheadBytes)
        {
            if (!Reserve(overheadBytes))
                return (string.Empty, value.Length > 0);
            var fullSize = JsonSerializer.SerializeToUtf8Bytes(value).Length;
            if (fullSize <= _remaining)
            {
                _remaining -= fullSize;
                return (value, false);
            }

            if (_remaining < 2)
            {
                Truncated = true;
                return (string.Empty, value.Length > 0);
            }

            var prefix = LongestPrefix(value, _remaining);
            _remaining -= JsonSerializer.SerializeToUtf8Bytes(prefix).Length;
            Truncated = true;
            return (prefix, true);
        }

        private static string LongestPrefix(string value, int maxJsonBytes)
        {
            var low = 0;
            var high = value.Length;
            while (low < high)
            {
                var candidateLength = low + (high - low + 1) / 2;
                var splitsPair =
                    candidateLength < value.Length
                    && candidateLength > 0
                    && char.IsHighSurrogate(value[candidateLength - 1])
                    && char.IsLowSurrogate(value[candidateLength]);
                if (splitsPair)
                {
                    var nextBoundary = candidateLength + 1;
                    if (nextBoundary <= high)
                    {
                        var nextPrefix = value[..nextBoundary];
                        if (JsonSerializer.SerializeToUtf8Bytes(nextPrefix).Length <= maxJsonBytes)
                        {
                            low = nextBoundary;
                            continue;
                        }
                    }

                    high = candidateLength - 1;
                    continue;
                }

                var candidate = value[..candidateLength];
                if (JsonSerializer.SerializeToUtf8Bytes(candidate).Length <= maxJsonBytes)
                    low = candidateLength;
                else
                    high = candidateLength - 1;
            }

            var splitsSurrogatePair =
                low > 0
                && low < value.Length
                && char.IsHighSurrogate(value[low - 1])
                && char.IsLowSurrogate(value[low]);
            if (splitsSurrogatePair)
                low--;
            return value[..low];
        }
    }
}
