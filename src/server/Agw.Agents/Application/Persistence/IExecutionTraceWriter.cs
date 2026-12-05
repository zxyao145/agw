using Agw.Shared.Diagnostics;

namespace Agw.Agents.Application.Persistence;

public sealed record ExecutionTraceWrite
{
    public required ExecutionTraceActivityIdentity Identity { get; init; }

    public required string TraceId { get; init; }

    public required string SpanId { get; init; }

    public string? ParentSpanId { get; init; }

    public required string Name { get; init; }

    public required string Source { get; init; }

    public required DateTimeOffset StartTimeUtc { get; init; }

    public required DateTimeOffset EndTimeUtc { get; init; }

    public required int StatusCode { get; init; }

    public required string PayloadJson { get; init; }
}

public interface IExecutionTraceWriter
{
    Task WriteAsync(IReadOnlyList<ExecutionTraceWrite> spans, CancellationToken cancellationToken = default);
}
