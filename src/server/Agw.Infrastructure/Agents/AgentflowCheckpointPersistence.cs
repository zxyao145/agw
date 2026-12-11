using Agw.Agents.Application.Persistence;
using Agw.Infrastructure.Data;
using Agw.Infrastructure.Projects;
using Agw.Projects.Contracts.Execution;
using Agw.Projects.Contracts.History;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;

namespace Agw.Infrastructure.Agents;

public sealed class AgentflowCheckpointPersistence : IAgentflowCheckpointPersistence
{
    private readonly AgwDbContext _dbContext;
    private readonly IDurableExecutionScopeMaintenance _scopeMaintenance;
    private readonly IConversationTurnStore _turns;
    private readonly IProjectProviderSessionFacade _providerSessions;
    private readonly TimeProvider _timeProvider;

    public AgentflowCheckpointPersistence(
        AgwDbContext dbContext,
        IDurableExecutionScopeMaintenance scopeMaintenance,
        IConversationTurnStore turns,
        IProjectProviderSessionFacade providerSessions,
        TimeProvider timeProvider
    )
    {
        _dbContext = dbContext;
        _scopeMaintenance = scopeMaintenance;
        _turns = turns;
        _providerSessions = providerSessions;
        _timeProvider = timeProvider;
    }

    public Task<bool> RepairAndCheckActiveExecutionsAsync(
        Guid projectId,
        Guid conversationId,
        string ownerUserId,
        CancellationToken cancellationToken = default
    ) =>
        _scopeMaintenance.RepairAndCheckActiveExecutionsAsync(
            projectId,
            conversationId,
            ownerUserId,
            cancellationToken
        );

    public async Task<TResult> ExecuteAsync<TResult>(
        Func<
            IAgentflowCheckpointPersistenceSession,
            CancellationToken,
            Task<AgentflowCheckpointPersistenceResult<TResult>>
        > operation,
        CancellationToken cancellationToken = default,
        Guid? conversationId = null,
        int expectedGeneration = 0
    )
    {
        ArgumentNullException.ThrowIfNull(operation);

        // 在执行写入入口的事务中调用时沿用该事务，行锁与租约检查覆盖这些写入。
        // Called inside the execution write guard's transaction, the operation joins it so the row lock and lease check cover these writes.
        await using var transaction =
            _dbContext.Database.CurrentTransaction == null
                ? await _dbContext.Database.BeginTransactionAsync(cancellationToken).ConfigureAwait(false)
                : null;
        var session = new Session(
            _dbContext,
            _turns,
            _providerSessions,
            _timeProvider,
            conversationId,
            expectedGeneration
        );
        var result = await operation(session, cancellationToken).ConfigureAwait(false);
        if (!result.Commit)
        {
            return result.Result;
        }

        if (conversationId.HasValue)
        {
            await _dbContext.SaveConversationChangesAsync(
                conversationId.Value,
                expectedGeneration,
                session.HistoryChanged,
                cancellationToken
            );
        }
        else if (session.HistoryChangedConversationId is { } changedConversationId)
        {
            await _dbContext.IncrementConversationHistoryRevisionAsync(
                changedConversationId,
                session.HistoryChangedGeneration,
                cancellationToken
            );
            await _dbContext.SaveChangesAsync(cancellationToken).ConfigureAwait(false);
        }
        else
        {
            await _dbContext.SaveChangesAsync(cancellationToken).ConfigureAwait(false);
        }
        if (transaction != null)
            await transaction.CommitAsync(cancellationToken).ConfigureAwait(false);
        return result.Result;
    }

    public Task<AgentflowCheckpointRecord?> FindCheckpointAsync(
        Guid occurrenceId,
        CancellationToken cancellationToken = default
    ) =>
        _dbContext
            .AgentflowCheckpoints.AsNoTracking()
            .SingleOrDefaultAsync(item => item.Id == occurrenceId, cancellationToken);

    public Task<bool> ProjectConversationExistsAsync(
        Guid projectId,
        Guid conversationId,
        string contextId,
        string ownerUserId,
        CancellationToken cancellationToken = default
    ) =>
        _dbContext
            .OwnedProjectConversations(projectId, ownerUserId)
            .AnyAsync(
                conversation => conversation.Id == conversationId && conversation.ContextId == contextId,
                cancellationToken
            );

    public Task<bool> HasHistoryAfterAsync(
        Guid conversationId,
        string historyScope,
        long boundarySequence,
        CancellationToken cancellationToken = default
    ) =>
        _dbContext
            .ProjectConversationChatHistories.AsNoTracking()
            .AnyAsync(
                history =>
                    history.ConversationId == conversationId
                    && history.HistoryScope == historyScope
                    && history.ConversationSequence > boundarySequence,
                cancellationToken
            );

    private sealed class Session : IAgentflowCheckpointPersistenceSession
    {
        private readonly AgwDbContext _dbContext;
        private readonly IConversationTurnStore _turns;
        private readonly IProjectProviderSessionFacade _providerSessions;
        private readonly TimeProvider _timeProvider;
        private readonly Guid? _expectedConversationId;
        private readonly int _expectedGeneration;

        public Guid? HistoryChangedConversationId { get; private set; }
        public bool HistoryChanged => HistoryChangedConversationId.HasValue;
        public int HistoryChangedGeneration { get; private set; }

        public Session(
            AgwDbContext dbContext,
            IConversationTurnStore turns,
            IProjectProviderSessionFacade providerSessions,
            TimeProvider timeProvider,
            Guid? expectedConversationId,
            int expectedGeneration
        )
        {
            _dbContext = dbContext;
            _turns = turns;
            _providerSessions = providerSessions;
            _timeProvider = timeProvider;
            _expectedConversationId = expectedConversationId;
            _expectedGeneration = expectedGeneration;
        }

        private void MarkHistoryChanged(Guid conversationId)
        {
            if (HistoryChangedConversationId is { } changedConversationId)
            {
                if (changedConversationId != conversationId)
                    throw new AgwException(ErrorCodes.ConversationSessionConflict);
                return;
            }

            HistoryChangedConversationId = conversationId;
            HistoryChangedGeneration =
                _expectedConversationId == conversationId
                    ? _expectedGeneration
                    : _dbContext
                        .ProjectConversations.Local.FirstOrDefault(item => item.Id == conversationId)
                        ?.Generation
                        ?? throw new AgwException(ErrorCodes.ConversationSessionConflict);
        }

        public IAgentsDbContext Agents => _dbContext;

        public async Task<long> GetLastConversationSequenceAsync(
            Guid conversationId,
            CancellationToken cancellationToken = default
        ) =>
            await _dbContext
                .ProjectConversationChatHistories.Where(history => history.ConversationId == conversationId)
                .Select(history => history.ConversationSequence)
                .MaxAsync(cancellationToken)
                .ConfigureAwait(false)
            ?? -1;

        public void AddConversationHistory(AgentflowCheckpointHistoryWrite history)
        {
            _dbContext.ProjectConversationChatHistories.Add(
                new ProjectConversationChatHistory
                {
                    Id = history.Id,
                    ConversationId = history.ConversationId,
                    TaskId = history.TaskId,
                    Status = TaskExecutionStatus.Succeeded,
                    AgentName = history.AgentName,
                    ConversationSequence = history.ConversationSequence,
                    ConversationPayload = history.ConversationPayload,
                    TurnId = history.TurnId,
                    Purpose = ConversationMessagePurpose.Message,
                    CreateTime = history.Timestamp,
                    UpdateTime = history.Timestamp,
                }
            );
        }

        public async Task TrimAfterCheckpointAsync(
            Guid conversationId,
            long boundarySequence,
            CancellationToken cancellationToken = default
        ) =>
            await TrimAfterCheckpointAsync(conversationId, boundarySequence, EmptyMutation, cancellationToken)
                .ConfigureAwait(false);

        public async Task TrimAfterCheckpointAsync(
            Guid conversationId,
            long boundarySequence,
            AgentflowCheckpointMutation mutation,
            CancellationToken cancellationToken = default
        )
        {
            ArgumentNullException.ThrowIfNull(mutation);
            await TrimAfterCheckpointAsync(
                    conversationId,
                    boundarySequence,
                    mutation.ScopedHistoryBoundaries,
                    mutation.ProviderBindingSessionKeysToDelete,
                    mutation.AgentSessionKeysToDelete,
                    mutation.ProviderRebinds,
                    cancellationToken
                )
                .ConfigureAwait(false);
        }

        public async Task TrimAfterCheckpointAsync(
            Guid conversationId,
            long boundarySequence,
            IReadOnlyDictionary<string, long> scopedHistoryBoundaries,
            IReadOnlyList<string> providerBindingSessionKeysToDelete,
            IReadOnlyList<string> agentSessionKeysToDelete,
            IReadOnlyList<AgentflowCheckpointProviderRebind> providerRebinds,
            CancellationToken cancellationToken = default
        )
        {
            foreach (var (historyScope, historyBoundary) in scopedHistoryBoundaries)
            {
                var deleted = await _dbContext
                    .ProjectConversationChatHistories.Where(history =>
                        history.ConversationId == conversationId
                        && history.HistoryScope == historyScope
                        && history.ConversationSequence > historyBoundary
                    )
                    .ExecuteDeleteAsync(cancellationToken)
                    .ConfigureAwait(false);
                if (deleted > 0)
                    MarkHistoryChanged(conversationId);
            }

            var unscopedDeleted = await _dbContext
                .ProjectConversationChatHistories.Where(history =>
                    history.ConversationId == conversationId && history.ConversationSequence > boundarySequence
                )
                .ExecuteDeleteAsync(cancellationToken)
                .ConfigureAwait(false);
            if (unscopedDeleted > 0)
                MarkHistoryChanged(conversationId);
            if (providerBindingSessionKeysToDelete.Count > 0)
            {
                await _dbContext
                    .ProjectConversationBindings.Where(binding =>
                        binding.ProjectConversationId == conversationId
                        && providerBindingSessionKeysToDelete.Contains(binding.AgentflowNodeId)
                    )
                    .ExecuteDeleteAsync(cancellationToken)
                    .ConfigureAwait(false);
            }
            if (agentSessionKeysToDelete.Count > 0)
            {
                await _dbContext
                    .AgentSessionStates.Where(entry =>
                        entry.ProjectConversationId == conversationId
                        && agentSessionKeysToDelete.Contains(entry.AgentflowNodeId)
                    )
                    .ExecuteDeleteAsync(cancellationToken)
                    .ConfigureAwait(false);
            }
            foreach (var rebind in providerRebinds)
            {
                await _providerSessions
                    .ApplyCheckpointRebindAsync(
                        conversationId,
                        new ProjectProviderSessionRebind
                        {
                            AgentId = rebind.AgentId,
                            AgentflowNodeId = rebind.SessionKey,
                            ExpectedProviderSessionId = rebind.ExpectedThreadId,
                            ProviderSessionId = rebind.ThreadId,
                            KeepTurnCount = rebind.RetainCount,
                        },
                        _timeProvider.GetUtcNow(),
                        cancellationToken
                    )
                    .ConfigureAwait(false);
            }
            await _dbContext
                .ProjectConversationTurns.Where(turn =>
                    turn.ProjectConversationId == conversationId && turn.FirstSequence > boundarySequence
                )
                .ExecuteDeleteAsync(cancellationToken)
                .ConfigureAwait(false);
            await _dbContext
                .ProjectConversationTurns.Where(turn =>
                    turn.ProjectConversationId == conversationId && turn.LastSequence > boundarySequence
                )
                .ExecuteUpdateAsync(
                    setters => setters.SetProperty(turn => turn.LastSequence, boundarySequence),
                    cancellationToken
                )
                .ConfigureAwait(false);
            await _dbContext
                .AgentflowCheckpoints.Where(checkpoint =>
                    checkpoint.ProjectConversationId == conversationId && checkpoint.BoundarySequence > boundarySequence
                )
                .ExecuteDeleteAsync(cancellationToken)
                .ConfigureAwait(false);
        }

        public async Task AcceptResumeTurnAsync(
            Guid turnId,
            AgentflowCheckpointRecord checkpoint,
            AgentflowRevisionSnapshot snapshot,
            CancellationToken cancellationToken = default
        ) =>
            await AcceptResumeTurnAsync(turnId, checkpoint, snapshot, EmptyMutation, cancellationToken)
                .ConfigureAwait(false);

        public async Task AcceptResumeTurnAsync(
            Guid turnId,
            AgentflowCheckpointRecord checkpoint,
            AgentflowRevisionSnapshot snapshot,
            AgentflowCheckpointMutation mutation,
            CancellationToken cancellationToken = default
        )
        {
            var generation = await _dbContext
                .ProjectConversations.AsNoTracking()
                .Where(conversation => conversation.Id == checkpoint.ProjectConversationId)
                .Select(conversation => conversation.Generation)
                .SingleAsync(cancellationToken)
                .ConfigureAwait(false);
            await _turns
                .AcceptAsync(
                    new AcceptConversationTurnRequest
                    {
                        TurnId = turnId,
                        ProjectId = checkpoint.ProjectId,
                        ContextId = checkpoint.ContextId,
                        ConversationId = checkpoint.ProjectConversationId,
                        Generation = generation,
                        TaskId = checkpoint.TaskId,
                        TargetId = checkpoint.AgentflowId,
                        TargetType = ConversationTurnTargetType.Agentflow,
                        AgentflowRevision = snapshot.RootRevision,
                        AgentflowDependencies = snapshot
                            .Dependencies.Select(AgentflowDependencyRevisionMapping.ToDto)
                            .ToArray(),
                    },
                    cancellationToken,
                    token =>
                        TrimAfterCheckpointAsync(
                            checkpoint.ProjectConversationId,
                            checkpoint.BoundarySequence,
                            mutation,
                            token
                        )
                )
                .ConfigureAwait(false);
        }

        private static AgentflowCheckpointMutation EmptyMutation { get; } =
            new(new Dictionary<string, long>(StringComparer.Ordinal), [], [], []);
    }
}
