using System.Text.Json;
using Agw.Infrastructure.Data;
using Agw.Projects.Application.Persistence;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Exceptions;
using Agw.Shared.Utils;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace Agw.Infrastructure.Projects;

public sealed class DatabaseExecutionTraceReader : IExecutionTraceReader
{
    private readonly AgwDbContext _dbContext;
    private readonly ILogger<DatabaseExecutionTraceReader> _logger;

    public DatabaseExecutionTraceReader(AgwDbContext dbContext, ILogger<DatabaseExecutionTraceReader> logger)
    {
        _dbContext = dbContext;
        _logger = logger;
    }

    public async Task<ExecutionTraceReadResult> ReadAsync(string traceId, CancellationToken cancellationToken)
    {
        var rows = await _dbContext
            .Traces.AsNoTracking()
            .Where(trace => trace.TraceId == traceId && trace.SpanId != null)
            .ToArrayAsync(cancellationToken)
            .ConfigureAwait(false);
        if (rows.Length == 0)
        {
            return new ExecutionTraceReadResult(ExecutionTraceDataState.NotFound, null, []);
        }

        return new ExecutionTraceReadResult(ExecutionTraceDataState.Available, null, rows.Select(ReadSpan).ToArray());
    }

    private ExecutionTraceSpan ReadSpan(ExecutionTrace trace)
    {
        ExecutionTracePayload? payload;
        try
        {
            payload = JsonSerializer.Deserialize<ExecutionTracePayload>(trace.PayloadJson!, WebJsonOptions.Default);
        }
        catch (JsonException exception)
        {
            _logger.LogWarning(
                exception,
                "Invalid stored payload for execution span {ExecutionTraceId}/{ExecutionSpanId}",
                trace.TraceId,
                trace.SpanId
            );
            throw new AgwException(ErrorCodes.ExecutionTraceUnavailable, exception.Message, exception);
        }

        if (payload is null)
        {
            _logger.LogWarning(
                "Null stored payload for execution span {ExecutionTraceId}/{ExecutionSpanId}",
                trace.TraceId,
                trace.SpanId
            );
            throw new AgwException(ErrorCodes.ExecutionTraceUnavailable);
        }

        return new ExecutionTraceSpan(
            trace.TraceId!,
            trace.SpanId!,
            trace.ParentSpanId,
            trace.Name!,
            trace.Source!,
            ToUnixNanoseconds(trace.StartTimeUtc),
            ToUnixNanoseconds(trace.EndTimeUtc!.Value),
            trace.StatusCode!.Value,
            payload.StatusDescription,
            payload.Attributes ?? new Dictionary<string, JsonElement>()
        )
        {
            Events =
                payload
                    .Events?.Select(item => new ExecutionTraceEvent(
                        item.Name,
                        item.Attributes ?? new Dictionary<string, JsonElement>()
                    ))
                    .ToArray()
                ?? [],
        };
    }

    private static long ToUnixNanoseconds(DateTimeOffset value) =>
        checked((value.UtcTicks - DateTimeOffset.UnixEpoch.UtcTicks) * 100);

    private sealed record ExecutionTracePayload(
        IReadOnlyDictionary<string, JsonElement>? Attributes,
        IReadOnlyList<ExecutionTracePayloadEvent>? Events,
        string? StatusDescription
    );

    private sealed record ExecutionTracePayloadEvent(string Name, IReadOnlyDictionary<string, JsonElement>? Attributes);
}
