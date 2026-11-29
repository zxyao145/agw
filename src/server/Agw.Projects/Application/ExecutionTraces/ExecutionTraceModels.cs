using System.Text.Json;

namespace Agw.Projects.Application.ExecutionTraces;

public interface IExecutionTraceReader
{
    Task<ExecutionTraceReadResult> ReadAsync(string traceId, CancellationToken cancellationToken);
}

public enum ExecutionTraceDataState
{
    Available,
    Partial,
    NotFound,
    NotConfigured,
    Unavailable,
}

public sealed record ExecutionTraceReadResult(
    ExecutionTraceDataState State,
    string? Reason,
    IReadOnlyList<ExecutionTraceSpan> Spans
)
{
    internal const string IdentityMismatchReason = "identityMismatch";
}

public sealed record ExecutionTraceSpan(
    string TraceId,
    string SpanId,
    string? ParentSpanId,
    string Name,
    string InstrumentationScopeName,
    long StartTimeUnixNano,
    long EndTimeUnixNano,
    int StatusCode,
    string? StatusDescription,
    IReadOnlyDictionary<string, JsonElement> Attributes
)
{
    public IReadOnlyList<ExecutionTraceEvent> Events { get; init; } = [];
}

public sealed record ExecutionTraceEvent(string Name, IReadOnlyDictionary<string, JsonElement> Attributes);

public sealed class ExecutionTraceProjectionOptions
{
    public const string SectionName = "ExecutionTraces";

    public int MaxTreeNodes { get; set; } = 500;

    public int MaxContentBytes { get; set; } = 256 * 1024;
}
