using Agw.Agents.Application.Persistence;
using Agw.Infrastructure.Data;
using Agw.Projects.Application.Persistence;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Contracts.Events;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Entities.Events;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;

namespace Agw.Infrastructure.Projects;

public sealed class ProjectDeletionCoordinator : IProjectDeletionCoordinator
{
    private readonly AgwDbContext _dbContext;
    private readonly IApplicationLock _applicationLock;
    private readonly IDurableExecutionScopeMaintenance _scopeMaintenance;
    private readonly TimeProvider _timeProvider;

    public ProjectDeletionCoordinator(
        AgwDbContext dbContext,
        IApplicationLock applicationLock,
        IDurableExecutionScopeMaintenance scopeMaintenance,
        TimeProvider timeProvider
    )
    {
        _dbContext = dbContext;
        _applicationLock = applicationLock;
        _scopeMaintenance = scopeMaintenance;
        _timeProvider = timeProvider;
    }

    public async Task<bool> ClearConversationRecordsAsync(
        ProjectConversationDeletionTarget target,
        CancellationToken cancellationToken = default
    )
    {
        var generation = await _dbContext
            .OwnedProjectConversations(target.ProjectId, target.OwnerUserId)
            .Where(conversation =>
                conversation.Id == target.ConversationId && conversation.ContextId == target.ContextId
            )
            .Select(conversation => (int?)conversation.Generation)
            .SingleOrDefaultAsync(cancellationToken);
        if (generation == null)
            return false;
        var gate = new ConversationExecutionGate(_dbContext, _applicationLock, _timeProvider);
        await using var resetLease = await gate.AcquireAsync(
            target.ConversationId,
            generation.Value,
            cancellationToken
        );
        using var resetCancellation = CancellationTokenSource.CreateLinkedTokenSource(
            cancellationToken,
            resetLease.HandleLostToken
        );
        return await ExecuteProjectAsync(
            target.ProjectId,
            target.OwnerUserId,
            async token =>
            {
                if (!await ConversationExistsAsync(target, token).ConfigureAwait(false))
                    return false;
                if (
                    await _scopeMaintenance.RepairAndCheckActiveExecutionsAsync(
                        target.ProjectId,
                        target.ConversationId,
                        target.OwnerUserId,
                        token
                    )
                )
                {
                    throw new AgwException(ErrorCodes.ConversationSessionConflict);
                }
                var changed = await _dbContext
                    .OwnedProjectConversations(target.ProjectId, target.OwnerUserId)
                    .Where(conversation =>
                        conversation.Id == target.ConversationId
                        && conversation.Generation == generation.Value
                        && conversation.Generation < int.MaxValue
                    )
                    .ExecuteUpdateAsync(
                        setters =>
                            setters.SetProperty(
                                conversation => conversation.Generation,
                                conversation => conversation.Generation + 1
                            ),
                        token
                    );
                if (changed != 1)
                    throw new AgwException(ErrorCodes.ConversationSessionConflict);
                await DeleteConversationDependentsAsync([target.ConversationId], target.OwnerUserId, token);
                await _dbContext
                    .Traces.Where(trace =>
                        trace.ProjectId == target.ProjectId && trace.ConversationId == target.ConversationId
                    )
                    .ExecuteDeleteAsync(token);
                return true;
            },
            resetCancellation.Token
        );
    }

    public Task<bool> DeleteConversationAsync(
        ProjectConversationDeletionTarget target,
        CancellationToken cancellationToken = default
    ) =>
        ExecuteProjectAsync(
            target.ProjectId,
            target.OwnerUserId,
            async token =>
            {
                if (!await ConversationExistsAsync(target, token).ConfigureAwait(false))
                {
                    return false;
                }

                await DeleteDurableExecutionsAsync(target.ProjectId, target.ConversationId, target.OwnerUserId, token)
                    .ConfigureAwait(false);
                await DeleteConversationDependentsAsync([target.ConversationId], target.OwnerUserId, token)
                    .ConfigureAwait(false);
                await _dbContext
                    .Traces.Where(trace =>
                        trace.ProjectId == target.ProjectId && trace.ConversationId == target.ConversationId
                    )
                    .ExecuteDeleteAsync(token)
                    .ConfigureAwait(false);
                await _dbContext
                    .ProjectConversations.Where(conversation =>
                        conversation.Id == target.ConversationId
                        && conversation.ProjectId == target.ProjectId
                        && conversation.CreateBy == target.OwnerUserId
                    )
                    .ExecuteDeleteAsync(token)
                    .ConfigureAwait(false);
                return true;
            },
            cancellationToken
        );

    public Task<bool> DeleteAllConversationsAsync(
        ProjectDeletionTarget target,
        CancellationToken cancellationToken = default
    ) =>
        ExecuteProjectAsync(
            target.ProjectId,
            target.OwnerUserId,
            async token =>
            {
                if (!await ProjectExistsAsync(target, token).ConfigureAwait(false))
                {
                    return false;
                }

                await DeleteDurableExecutionsAsync(target.ProjectId, null, target.OwnerUserId, token)
                    .ConfigureAwait(false);
                await DeleteAllProjectConversationsAsync(target, token).ConfigureAwait(false);
                return true;
            },
            cancellationToken
        );

    public Task<bool> DeleteProjectAsync(ProjectDeletionTarget target, CancellationToken cancellationToken = default) =>
        ExecuteProjectAsync(
            target.ProjectId,
            target.OwnerUserId,
            async token =>
            {
                await DeleteDurableExecutionsAsync(target.ProjectId, null, target.OwnerUserId, token)
                    .ConfigureAwait(false);
                await DeleteEventJobsAsync(target, token).ConfigureAwait(false);
                await _dbContext
                    .EventSubscriptions.Where(subscription =>
                        subscription.ProjectId == target.ProjectId
                        && subscription.CreateBy == target.OwnerUserId
                        && subscription.Enabled
                    )
                    .ExecuteUpdateAsync(
                        setters =>
                            setters
                                .SetProperty(subscription => subscription.Enabled, false)
                                .SetProperty(
                                    subscription => subscription.Version,
                                    subscription => subscription.Version + 1
                                )
                                .SetProperty(subscription => subscription.UpdateBy, target.OwnerUserId)
                                .SetProperty(subscription => subscription.UpdateTime, _timeProvider.GetUtcNow()),
                        token
                    )
                    .ConfigureAwait(false);
                await DeleteAllProjectConversationsAsync(target, token).ConfigureAwait(false);
                await _dbContext
                    .ProjectMemories.Where(memory => memory.ProjectId == target.ProjectId)
                    .ExecuteDeleteAsync(token)
                    .ConfigureAwait(false);
                await _dbContext
                    .ProjectSkillRelations.Where(relation => relation.ProjectId == target.ProjectId)
                    .ExecuteDeleteAsync(token)
                    .ConfigureAwait(false);
                await _dbContext
                    .ProjectMcpToolServers.Where(relation => relation.ProjectId == target.ProjectId)
                    .ExecuteDeleteAsync(token)
                    .ConfigureAwait(false);
                await _dbContext
                    .ProjectConnectionRelations.Where(relation => relation.ProjectId == target.ProjectId)
                    .ExecuteDeleteAsync(token)
                    .ConfigureAwait(false);
                await _dbContext
                    .Projects.Where(project => project.Id == target.ProjectId && project.CreateBy == target.OwnerUserId)
                    .ExecuteDeleteAsync(token)
                    .ConfigureAwait(false);
                return true;
            },
            cancellationToken
        );

    private async Task DeleteEventJobsAsync(ProjectDeletionTarget target, CancellationToken cancellationToken)
    {
        var subscriptions = _dbContext.EventSubscriptions.Where(row =>
            row.ProjectId == target.ProjectId
            && row.CreateBy == target.OwnerUserId
            && row.ManagedBy == EventManagedBy.Job
        );
        var jobKeys = await subscriptions
            .Select(row => row.ManagedKey)
            .ToArrayAsync(cancellationToken)
            .ConfigureAwait(false);
        if (jobKeys.Length == 0)
        {
            return;
        }

        var sources = _dbContext.EventSources.Where(row =>
            row.CreateBy == target.OwnerUserId
            && row.Kind == EventSourceKind.Timer
            && row.ManagedBy == EventManagedBy.Job
            && jobKeys.Contains(row.ManagedKey)
        );
        var sourceIds = await sources.Select(row => row.Id).ToArrayAsync(cancellationToken).ConfigureAwait(false);
        var scheduleKeys = sourceIds.Select(id => $"source:{id}").ToArray();
        var now = _timeProvider.GetUtcNow();
        await CancelJobSchedulesAsync(target.OwnerUserId, scheduleKeys, now, cancellationToken).ConfigureAwait(false);
        await sources
            .ExecuteUpdateAsync(
                setters =>
                    setters
                        .SetProperty(row => row.Enabled, false)
                        .SetProperty(row => row.NextRunAt, (DateTimeOffset?)null)
                        .SetProperty(row => row.DeletedAt, now)
                        .SetProperty(row => row.Version, row => row.Version + 1)
                        .SetProperty(row => row.UpdateBy, target.OwnerUserId)
                        .SetProperty(row => row.UpdateTime, now),
                cancellationToken
            )
            .ConfigureAwait(false);
        await subscriptions.ExecuteDeleteAsync(cancellationToken).ConfigureAwait(false);
    }

    private async Task CancelJobSchedulesAsync(
        string ownerUserId,
        string[] scheduleKeys,
        DateTimeOffset now,
        CancellationToken cancellationToken
    )
    {
        await _dbContext
            .EventSchedules.Where(row =>
                row.CreateBy == ownerUserId
                && scheduleKeys.Contains(row.CallerKey)
                && row.State == EventScheduleState.Active
            )
            .ExecuteUpdateAsync(
                setters =>
                    setters
                        .SetProperty(row => row.State, EventScheduleState.Cancelled)
                        .SetProperty(row => row.DueAt, (DateTimeOffset?)null)
                        .SetProperty(row => row.Revision, row => row.Revision + 1)
                        .SetProperty(row => row.Version, row => row.Version + 1)
                        .SetProperty(row => row.UpdateBy, ownerUserId)
                        .SetProperty(row => row.UpdateTime, now),
                cancellationToken
            )
            .ConfigureAwait(false);
    }

    private async Task DeleteAllProjectConversationsAsync(
        ProjectDeletionTarget target,
        CancellationToken cancellationToken
    )
    {
        var conversationIds = await _dbContext
            .ProjectConversations.Where(conversation =>
                conversation.ProjectId == target.ProjectId && conversation.CreateBy == target.OwnerUserId
            )
            .Select(conversation => conversation.Id)
            .ToArrayAsync(cancellationToken)
            .ConfigureAwait(false);
        await DeleteConversationDependentsAsync(conversationIds, target.OwnerUserId, cancellationToken)
            .ConfigureAwait(false);
        await _dbContext
            .Traces.Where(trace => trace.ProjectId == target.ProjectId)
            .ExecuteDeleteAsync(cancellationToken)
            .ConfigureAwait(false);
        await _dbContext
            .AgentflowCheckpoints.Where(checkpoint => checkpoint.ProjectId == target.ProjectId)
            .ExecuteDeleteAsync(cancellationToken)
            .ConfigureAwait(false);
        await _dbContext
            .ProjectConversations.Where(conversation =>
                conversation.ProjectId == target.ProjectId && conversation.CreateBy == target.OwnerUserId
            )
            .ExecuteDeleteAsync(cancellationToken)
            .ConfigureAwait(false);
    }

    private async Task DeleteConversationDependentsAsync(
        IReadOnlyCollection<Guid> conversationIds,
        string ownerUserId,
        CancellationToken cancellationToken
    )
    {
        if (conversationIds.Count == 0)
        {
            return;
        }

        await _dbContext
            .ProjectConversationChatHistories.Where(history => conversationIds.Contains(history.ConversationId))
            .ExecuteDeleteAsync(cancellationToken)
            .ConfigureAwait(false);
        await _dbContext
            .ProjectConversationTurns.Where(turn => conversationIds.Contains(turn.ProjectConversationId))
            .ExecuteDeleteAsync(cancellationToken)
            .ConfigureAwait(false);
        await _dbContext
            .ProjectConversationBindings.Where(binding => conversationIds.Contains(binding.ProjectConversationId))
            .ExecuteDeleteAsync(cancellationToken)
            .ConfigureAwait(false);
        await _dbContext
            .AgentflowNodeModeRequests.Where(request => conversationIds.Contains(request.ProjectConversationId))
            .ExecuteDeleteAsync(cancellationToken)
            .ConfigureAwait(false);
        await _dbContext
            .AgentSessionStates.IgnoreUserScope()
            .Where(session =>
                conversationIds.Contains(session.ProjectConversationId)
                && _dbContext.ProjectConversations.Any(conversation =>
                    conversation.Id == session.ProjectConversationId
                    && conversation.CreateBy == ownerUserId
                    && conversation.Project!.CreateBy == ownerUserId
                )
            )
            .ExecuteDeleteAsync(cancellationToken)
            .ConfigureAwait(false);
        await _dbContext
            .AgentflowCheckpoints.Where(checkpoint => conversationIds.Contains(checkpoint.ProjectConversationId))
            .ExecuteDeleteAsync(cancellationToken)
            .ConfigureAwait(false);
    }

    private Task<bool> ProjectExistsAsync(ProjectDeletionTarget target, CancellationToken cancellationToken) =>
        _dbContext
            .Projects.AsNoTracking()
            .AnyAsync(
                project => project.Id == target.ProjectId && project.CreateBy == target.OwnerUserId,
                cancellationToken
            );

    private Task<bool> ConversationExistsAsync(
        ProjectConversationDeletionTarget target,
        CancellationToken cancellationToken
    ) =>
        _dbContext
            .OwnedProjectConversations(target.ProjectId, target.OwnerUserId)
            .AnyAsync(
                conversation => conversation.Id == target.ConversationId && conversation.ContextId == target.ContextId,
                cancellationToken
            );

    private async Task DeleteDurableExecutionsAsync(
        Guid projectId,
        Guid? conversationId,
        string ownerUserId,
        CancellationToken cancellationToken
    )
    {
        var executions = _dbContext.DurableExecutions.Where(execution =>
            execution.ScopeBackfilled
            && execution.UserId == ownerUserId
            && execution.ProjectId == projectId
            && (!conversationId.HasValue || execution.ProjectConversationId == conversationId.Value)
        );
        var turnIds = executions.Select(execution => execution.Id);
        await _dbContext
            .DurableExecutionEvents.Where(entry => turnIds.Contains(entry.TurnId))
            .ExecuteDeleteAsync(cancellationToken)
            .ConfigureAwait(false);
        await _dbContext
            .DurableExecutionSteers.Where(steer => turnIds.Contains(steer.TurnId))
            .ExecuteDeleteAsync(cancellationToken)
            .ConfigureAwait(false);
        await _dbContext
            .DurableExecutionInstances.Where(instance => turnIds.Contains(instance.TurnId))
            .ExecuteDeleteAsync(cancellationToken)
            .ConfigureAwait(false);
        await _dbContext
            .DurableExecutionFlowModelCalls.Where(call => turnIds.Contains(call.TurnId))
            .ExecuteDeleteAsync(cancellationToken)
            .ConfigureAwait(false);
        await executions.ExecuteDeleteAsync(cancellationToken).ConfigureAwait(false);
    }

    private async Task<bool> ExecuteProjectAsync(
        Guid projectId,
        string ownerUserId,
        Func<CancellationToken, Task<bool>> operation,
        CancellationToken cancellationToken
    )
    {
        await using var lifecycleLease = await _applicationLock
            .AcquireAsync(ProjectLifecycleLock.GetResourceName(projectId), cancellationToken)
            .ConfigureAwait(false);
        using var mutation = CancellationTokenSource.CreateLinkedTokenSource(
            cancellationToken,
            lifecycleLease.HandleLostToken
        );
        cancellationToken = mutation.Token;
        return await ExecuteAsync(
                async token =>
                {
                    if (!await _dbContext.LockOwnedProjectAsync(projectId, ownerUserId, token))
                        return false;
                    return await operation(token);
                },
                cancellationToken
            )
            .ConfigureAwait(false);
    }

    private async Task<bool> ExecuteAsync(
        Func<CancellationToken, Task<bool>> operation,
        CancellationToken cancellationToken
    )
    {
        await using var transaction = await _dbContext
            .Database.BeginTransactionAsync(cancellationToken)
            .ConfigureAwait(false);
        var result = await operation(cancellationToken).ConfigureAwait(false);
        if (result)
        {
            await transaction.CommitAsync(cancellationToken).ConfigureAwait(false);
        }

        return result;
    }
}
