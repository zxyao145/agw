using System.Diagnostics;
using Agw.Agents.Application.Persistence;
using Agw.Infrastructure.Data;
using Agw.Infrastructure.Projects;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Diagnostics;
using Microsoft.EntityFrameworkCore;

namespace Agw.Infrastructure.Agents;

public sealed class ExecutionTraceWriter : IExecutionTraceWriter
{
    private readonly AgwDbContext _dbContext;
    private readonly IApplicationLock _applicationLock;

    public ExecutionTraceWriter(AgwDbContext dbContext, IApplicationLock applicationLock)
    {
        _dbContext = dbContext;
        _applicationLock = applicationLock;
    }

    public async Task WriteAsync(
        IReadOnlyList<ExecutionTraceWrite> spans,
        CancellationToken cancellationToken = default
    )
    {
        foreach (
            var group in spans.GroupBy(span => new ProjectIdentity(span.Identity.ProjectId, span.Identity.OwnerUserId))
        )
        {
            await WriteProjectBatchAsync(group.Key, group, cancellationToken).ConfigureAwait(false);
        }
    }

    private async Task WriteProjectBatchAsync(
        ProjectIdentity project,
        IEnumerable<ExecutionTraceWrite> spans,
        CancellationToken cancellationToken
    )
    {
        await using var projectLease = await _applicationLock
            .AcquireAsync(ProjectLifecycleLock.GetResourceName(project.ProjectId), cancellationToken)
            .ConfigureAwait(false);
        using var linkedCancellation = CancellationTokenSource.CreateLinkedTokenSource(
            cancellationToken,
            projectLease.HandleLostToken
        );
        var token = linkedCancellation.Token;
        await using var transaction = await _dbContext.Database.BeginTransactionAsync(token).ConfigureAwait(false);
        if (
            await _dbContext
                .Projects.IgnoreUserScope()
                .LockOwnedProjectAsync(project.ProjectId, project.OwnerUserId, token)
                .ConfigureAwait(false)
        )
        {
            var accepted = await GetAcceptedSpansAsync(spans, token).ConfigureAwait(false);
            if (accepted.Length > 0)
            {
                await InsertNewSpansAsync(project.ProjectId, accepted, token).ConfigureAwait(false);
            }
        }

        await transaction.CommitAsync(token).ConfigureAwait(false);
    }

    private async Task<ExecutionTraceWrite[]> GetAcceptedSpansAsync(
        IEnumerable<ExecutionTraceWrite> spans,
        CancellationToken cancellationToken
    )
    {
        var readySpans = new List<ExecutionTraceWrite>();
        foreach (var group in spans.GroupBy(span => (span.Identity, span.TraceId)))
        {
            var (identity, traceId) = group.Key;
            var turn = await _dbContext
                .ProjectConversationTurns.IgnoreUserScope()
                .AsNoTracking()
                .Where(turn =>
                    turn.Id == identity.TurnId
                    && turn.ProjectConversationId == identity.ConversationId
                    && turn.ProjectConversation!.ProjectId == identity.ProjectId
                    && turn.ProjectConversation.CreateBy == identity.OwnerUserId
                    && turn.ProjectConversation.Project!.CreateBy == identity.OwnerUserId
                    && turn.ProjectConversation.Generation == identity.Generation
                )
                .Select(turn => new { turn.TraceParent, turn.Status })
                .SingleOrDefaultAsync(cancellationToken)
                .ConfigureAwait(false);

            if (turn is null || !HasTraceId(turn.TraceParent, traceId))
            {
                continue;
            }

            var completedTurn =
                turn.Status
                is ProjectConversationTurnStatus.Completed
                    or ProjectConversationTurnStatus.Failed
                    or ProjectConversationTurnStatus.Interrupted;
            readySpans.AddRange(group.Where(span => span.Name != AgwTelemetry.TurnFinishSpanName || completedTurn));
        }

        return readySpans
            .GroupBy(span => new ExecutionTraceSpanIdentity(span.TraceId, span.SpanId))
            .Select(group => group.First())
            .ToArray();
    }

    private async Task InsertNewSpansAsync(
        Guid projectId,
        ExecutionTraceWrite[] accepted,
        CancellationToken cancellationToken
    )
    {
        var traceIds = accepted.Select(span => span.TraceId).Distinct(StringComparer.Ordinal).ToArray();
        var spanIds = accepted.Select(span => span.SpanId).Distinct(StringComparer.Ordinal).ToArray();
        var existingSpanIds = await _dbContext
            .Traces.IgnoreUserScope()
            .Where(trace =>
                trace.ProjectId == projectId
                && trace.TraceId != null
                && trace.SpanId != null
                && traceIds.Contains(trace.TraceId)
                && spanIds.Contains(trace.SpanId)
            )
            .Select(trace => new ExecutionTraceSpanIdentity(trace.TraceId!, trace.SpanId!))
            .ToHashSetAsync(cancellationToken)
            .ConfigureAwait(false);

        var newSpans = accepted
            .Where(span => !existingSpanIds.Contains(new ExecutionTraceSpanIdentity(span.TraceId, span.SpanId)))
            .ToArray();
        if (newSpans.Length > 0)
        {
            _dbContext.Traces.AddRange(newSpans.Select(CreateTrace));
            await _dbContext.SaveChangesAsync(cancellationToken).ConfigureAwait(false);
        }
    }

    private static bool HasTraceId(string? traceParent, string traceId) =>
        ActivityContext.TryParse(traceParent, null, out var context)
        && string.Equals(context.TraceId.ToHexString(), traceId, StringComparison.OrdinalIgnoreCase);

    private static ExecutionTrace CreateTrace(ExecutionTraceWrite span) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            ProjectId = span.Identity.ProjectId,
            ConversationId = span.Identity.ConversationId,
            TurnId = span.Identity.TurnId,
            TraceId = span.TraceId,
            SpanId = span.SpanId,
            ParentSpanId = span.ParentSpanId,
            StartTimeUtc = span.StartTimeUtc.ToUniversalTime(),
            EndTimeUtc = span.EndTimeUtc.ToUniversalTime(),
            Name = span.Name,
            Source = span.Source,
            StatusCode = span.StatusCode,
            PayloadJson = span.PayloadJson,
        };

    private sealed record ProjectIdentity(Guid ProjectId, string OwnerUserId);

    private sealed record ExecutionTraceSpanIdentity(string TraceId, string SpanId);
}
