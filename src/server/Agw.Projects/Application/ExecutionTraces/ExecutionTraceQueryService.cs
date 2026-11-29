using System.Text.Json;
using Agw.Agents.Contracts.Catalog;
using Agw.Projects.Application.Persistence;
using Agw.Shared.Contracts.Pagination;
using Agw.Shared.Diagnostics;
using Agw.Shared.Exceptions;
using Agw.Shared.Pagination;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Agw.Projects.Application.ExecutionTraces;

public sealed class ExecutionTraceQueryService
{
    private readonly IExecutionTraceTurnStore _turns;
    private readonly IAgentTargetNamesFacade _targetNames;
    private readonly IExecutionTraceReader _traces;
    private readonly ExecutionTraceProjectionOptions _options;
    private readonly ILogger<ExecutionTraceQueryService> _logger;

    public ExecutionTraceQueryService(
        IExecutionTraceTurnStore turns,
        IAgentTargetNamesFacade targetNames,
        IExecutionTraceReader traces,
        IOptions<ExecutionTraceProjectionOptions> options,
        ILogger<ExecutionTraceQueryService> logger
    )
    {
        _turns = turns;
        _targetNames = targetNames;
        _traces = traces;
        _options = options.Value;
        _logger = logger;
    }

    public async Task<PagedResult<ExecutionTraceSummary>> ListAsync(
        ExecutionTraceListQuery query,
        CancellationToken cancellationToken
    )
    {
        PageValidation.Validate(query.PageIndex, query.PageSize);
        if (((long)query.PageIndex - 1) * query.PageSize > int.MaxValue)
            throw new AgwException(ErrorCodes.InvalidParam, "pageIndex is too large for the requested pageSize.");
        if (query.TargetType is not (null or "agent" or "agentflow"))
            throw new AgwException(ErrorCodes.InvalidParam, "Unknown targetType.");
        if (query.AgentflowId.HasValue && query.TargetType != "agentflow")
            throw new AgwException(ErrorCodes.InvalidParam, "agentflowId requires targetType=agentflow.");
        if (query.FromUtc > query.ToUtc)
            throw new AgwException(ErrorCodes.InvalidParam, "fromUtc must precede or equal toUtc.");

        var (turns, total) = await _turns.ListAsync(query, cancellationToken);
        var namesByType = new Dictionary<AgentRuntimeType, IReadOnlyDictionary<Guid, string>>();
        foreach (var group in turns.GroupBy(turn => turn.TargetType))
        {
            namesByType[group.Key] = await _targetNames.GetTargetNamesAsync(
                group.Key,
                group.Select(turn => turn.TargetId).Distinct().ToArray(),
                cancellationToken
            );
        }

        return new PagedResult<ExecutionTraceSummary>
        {
            Items = turns
                .Select(turn => Summarize(turn, namesByType[turn.TargetType].GetValueOrDefault(turn.TargetId)))
                .ToArray(),
            Total = total,
            PageIndex = query.PageIndex,
            PageSize = query.PageSize,
        };
    }

    public async Task<ExecutionTraceDetail> GetDetailAsync(Guid turnId, CancellationToken cancellationToken)
    {
        var turn = await FindTurnAsync(turnId, cancellationToken);
        var names = await _targetNames.GetTargetNamesAsync(turn.TargetType, [turn.TargetId], cancellationToken);
        var summary = Summarize(turn, names.GetValueOrDefault(turn.TargetId));
        var (state, reason, projection) = await ReadProjectionAsync(turn, detailKey: null, cancellationToken);
        return new ExecutionTraceDetail(
            summary,
            JsonNamingPolicy.CamelCase.ConvertName(state.ToString()),
            reason,
            projection?.Tree ?? []
        );
    }

    public async Task<ExecutionTraceNodeDetail> GetNodeAsync(
        Guid turnId,
        string detailKey,
        CancellationToken cancellationToken
    )
    {
        var turn = await FindTurnAsync(turnId, cancellationToken);
        var (state, _, projection) = await ReadProjectionAsync(turn, detailKey, cancellationToken);
        if (state is ExecutionTraceDataState.Unavailable or ExecutionTraceDataState.NotConfigured)
            throw new AgwException(ErrorCodes.ExecutionTraceUnavailable);
        return projection?.GetDetail(detailKey) ?? throw new AgwException(ErrorCodes.ResourceNotFound);
    }

    private async Task<ExecutionTraceTurn> FindTurnAsync(Guid turnId, CancellationToken cancellationToken) =>
        await _turns.FindAsync(turnId, cancellationToken) ?? throw new AgwException(ErrorCodes.ResourceNotFound);

    private async Task<(
        ExecutionTraceDataState State,
        string? Reason,
        ExecutionTraceProjectionResult? Projection
    )> ReadProjectionAsync(ExecutionTraceTurn turn, string? detailKey, CancellationToken cancellationToken)
    {
        var context = AgwTelemetry.ParseTraceParent(turn.TraceParent)!.Value;
        var traceId = context.TraceId.ToHexString();
        var rootSpanId = context.SpanId.ToHexString();
        var result = await _traces.ReadAsync(traceId, cancellationToken);
        if (result.State is not (ExecutionTraceDataState.Available or ExecutionTraceDataState.Partial))
            return (result.State, result.Reason, null);
        if (result.Spans.Any(span => !MatchesTurn(span, turn, traceId, rootSpanId)))
            return (ExecutionTraceDataState.Unavailable, ExecutionTraceReadResult.IdentityMismatchReason, null);

        var finished = turn.FinishedAt.HasValue;
        var projection = ExecutionTraceProjection.Project(
            result.Spans,
            rootSpanId,
            _options.MaxTreeNodes,
            _options.MaxContentBytes,
            detailKey,
            _logger
        );
        var reason = result.Reason;
        if (projection.TreeTruncated)
            reason = "treeLimit";
        else if (!projection.HasRootSpan || (finished && !projection.HasTerminalSpan) || projection.HasUnassignedSpans)
            reason ??= "incompleteSpans";
        var isPartial = reason != null || result.State == ExecutionTraceDataState.Partial;
        return (isPartial ? ExecutionTraceDataState.Partial : ExecutionTraceDataState.Available, reason, projection);
    }

    private static bool MatchesTurn(ExecutionTraceSpan span, ExecutionTraceTurn turn, string traceId, string rootSpanId)
    {
        if (!string.Equals(span.TraceId, traceId, StringComparison.Ordinal))
            return false;

        var isRoot = span.SpanId == rootSpanId;
        var isExecution = span.InstrumentationScopeName == AgwTelemetry.ExecutionSourceName;
        var isRootShape =
            isExecution && span.Name == AgwTelemetry.TurnSpanName && string.IsNullOrEmpty(span.ParentSpanId);
        if (isRoot && !isRootShape)
            return false;
        if (!isExecution)
            return true;
        if (span.Name == AgwTelemetry.TurnSpanName && !isRoot)
            return false;
        if (span.Name == AgwTelemetry.TurnFinishSpanName && span.ParentSpanId != rootSpanId)
            return false;
        return MatchesId(span, AgwTelemetry.Attributes.TurnId, turn.TurnId)
            && MatchesId(span, AgwTelemetry.Attributes.ProjectId, turn.ProjectId);
    }

    private static bool MatchesId(ExecutionTraceSpan span, string key, Guid expected) =>
        !span.Attributes.TryGetValue(key, out var value)
        || value.ValueKind == JsonValueKind.String
            && Guid.TryParse(value.GetString(), out var actual)
            && actual == expected;

    private static ExecutionTraceSummary Summarize(ExecutionTraceTurn turn, string? targetName) =>
        new(
            turn.TurnId,
            AgwTelemetry.ParseTraceParent(turn.TraceParent)!.Value.TraceId.ToHexString(),
            turn.ProjectId,
            turn.ConversationId,
            turn.TargetType.ToString().ToLowerInvariant(),
            turn.TargetId,
            targetName,
            turn.Status.ToString().ToLowerInvariant(),
            turn.StartedAt.ToUniversalTime(),
            turn.FinishedAt?.ToUniversalTime()
        );
}
