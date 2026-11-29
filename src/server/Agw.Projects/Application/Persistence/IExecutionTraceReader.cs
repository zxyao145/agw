using System.Text.Json;

namespace Agw.Projects.Application.Persistence;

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
    internal const string ResponseTooLargeReason = "responseTooLarge";
    internal const string InvalidResponseReason = "invalidResponse";
    internal const string UpstreamErrorReason = "upstreamError";
    internal const string RequestTimeoutReason = "requestTimeout";
    internal const string InvalidTraceIdReason = "invalidTraceId";
    internal const string QueryEndpointNotConfiguredReason = "queryEndpointNotConfigured";

    internal static ExecutionTraceReadResult Failure(ExecutionTraceDataState state, string? reason) =>
        new(state, reason, []);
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
