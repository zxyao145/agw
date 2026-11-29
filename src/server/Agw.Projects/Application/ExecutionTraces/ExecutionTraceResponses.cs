namespace Agw.Projects.Application.ExecutionTraces;

public sealed record ExecutionTraceSummary(
    Guid TurnId,
    string TraceId,
    Guid ProjectId,
    Guid ConversationId,
    string TargetType,
    Guid TargetId,
    string? TargetName,
    string Status,
    DateTimeOffset StartedAtUtc,
    DateTimeOffset? FinishedAtUtc
);

public sealed record ExecutionTraceDetail(
    ExecutionTraceSummary Summary,
    string TraceDataState,
    string? Reason,
    IReadOnlyList<ExecutionTraceTreeNode> Nodes
);

public sealed record ExecutionTraceTreeNode(
    string Key,
    string? ParentKey,
    string Kind,
    string Label,
    string? DetailKey = null,
    string? Status = null,
    DateTimeOffset? StartedAtUtc = null,
    double? DurationMs = null,
    IReadOnlyList<string>? Aliases = null
);

public sealed record ExecutionTraceNodeDetail(
    ExecutionTraceTreeNode Node,
    IReadOnlyList<ExecutionTraceModelResponse> ModelResponses,
    IReadOnlyList<ExecutionTraceToolCall> ToolCalls,
    bool Truncated = false
);

public sealed record ExecutionTraceModelResponse(
    string Key,
    string InputKey,
    ExecutionTraceModelInput Input,
    string? Model,
    ExecutionTraceContent Response
);

public sealed record ExecutionTraceModelInput(
    string Source,
    ExecutionTraceContent SystemInstructions,
    ExecutionTraceContent SystemMessages,
    ExecutionTraceContent UserMessages
);

public sealed record ExecutionTraceContent(bool Recorded, bool Truncated = false, string? Value = null);

public sealed record ExecutionTraceToolCall(
    string Key,
    string Name,
    string Status,
    double? DurationMs,
    string? CallId,
    ExecutionTraceContent Arguments,
    ExecutionTraceContent Response,
    string? Outcome = null,
    string? ErrorCode = null,
    string? ErrorDescription = null
);
