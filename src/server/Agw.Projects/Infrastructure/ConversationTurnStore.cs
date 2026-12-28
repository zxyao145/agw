using System.Linq.Expressions;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Agw.Auth.Contracts;
using Agw.Projects.Application.History;
using Agw.Projects.Application.Persistence;
using Agw.Projects.Contracts.History;
using Agw.Projects.Domain.Behaviors;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Diagnostics;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.AI;

namespace Agw.Projects.Infrastructure;

/// <summary>
/// Turn 表与用户输入行的写入：受理、状态推进与结束都使用当前作用域的持久化上下文，调用方的事务与租约检查因此覆盖这些写入。
/// Writes the turn table and the user input row: acceptance, status progress and completion use the current scope's persistence context, so the caller's transaction and lease check cover them.
/// </summary>
public sealed class ConversationTurnStore : IConversationTurnStore
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        TypeInfoResolver = new DefaultJsonTypeInfoResolver(),
    };

    private readonly IProjectsDbContext _dbContext;
    private readonly TimeProvider _timeProvider;

    public ConversationTurnStore(IProjectsDbContext dbContext, TimeProvider timeProvider)
    {
        _dbContext = dbContext;
        _timeProvider = timeProvider;
    }

    public async Task<ConversationTurnAcceptance> AcceptAsync(
        AcceptConversationTurnRequest request,
        CancellationToken cancellationToken,
        Func<CancellationToken, Task>? prepareHistory = null
    )
    {
        ArgumentNullException.ThrowIfNull(request);
        if (request.TurnId == Guid.Empty || request.ConversationId == Guid.Empty || request.TargetId == Guid.Empty)
            throw new AgwException(ErrorCodes.InvalidParam, "turnId, conversationId and targetId are required.");
        var owner = UserInfoUtil.RequiredUserId;
        var existing = await _dbContext
            .ProjectConversationTurns.AsNoTracking()
            .SingleOrDefaultAsync(turn => turn.Id == request.TurnId, cancellationToken)
            .ConfigureAwait(false);
        if (existing != null)
        {
            return new ProjectConversationTurnBehavior(existing).IsSameAcceptance(request.ConversationId)
                ? new ConversationTurnAcceptance(Map(existing), Created: false)
                : throw new AgwException(ErrorCodes.ResourceNotFound);
        }

        var conversation =
            await _dbContext
                .ProjectConversations.SingleOrDefaultAsync(
                    item =>
                        item.Id == request.ConversationId
                        && item.ProjectId == request.ProjectId
                        && item.CreateBy == owner
                        && item.Project!.CreateBy == owner,
                    cancellationToken
                )
                .ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.ResourceNotFound);
        if (conversation.Generation != request.Generation)
            throw new AgwException(ErrorCodes.ConversationSessionConflict);

        var hasActiveTurn = await _dbContext
            .ProjectConversationTurns.AsNoTracking()
            .AnyAsync(
                turn =>
                    turn.ProjectConversationId == request.ConversationId
                    && (
                        turn.Status == ProjectConversationTurnStatus.Accepted
                        || turn.Status == ProjectConversationTurnStatus.Running
                    ),
                cancellationToken
            )
            .ConfigureAwait(false);
        if (hasActiveTurn)
            throw new AgwException(ErrorCodes.ExecutionBusy);

        if (prepareHistory != null)
            await prepareHistory(cancellationToken).ConfigureAwait(false);

        var sequence =
            (
                await _dbContext
                    .ProjectConversationChatHistories.Where(history => history.ConversationId == conversation.Id)
                    .MaxAsync(history => history.ConversationSequence, cancellationToken)
                    .ConfigureAwait(false)
                ?? -1
            ) + 1;
        var now = _timeProvider.GetUtcNow();
        if (request.Input is { } input)
            AddInput(request, conversation, input, sequence, now);

        var turn = new ProjectConversationTurn
        {
            Id = request.TurnId,
            ProjectConversationId = conversation.Id,
            TaskId = request.TaskId,
            TargetId = request.TargetId,
            RuntimeType =
                request.TargetType == ConversationTurnTargetType.Agentflow
                    ? AgentRuntimeType.Agentflow
                    : AgentRuntimeType.Agent,
            InputMessageId = request.Input?.MessageId ?? Guid.Empty,
            Extra = new ProjectConversationTurnExtra
            {
                AgentflowRevision =
                    request.TargetType == ConversationTurnTargetType.Agentflow ? request.AgentflowRevision : 0,
                AgentflowDependencies =
                    request.TargetType == ConversationTurnTargetType.Agentflow
                        ? (request.AgentflowDependencies ?? []).Select(Map).ToArray()
                        : null,
            },
        };
        new ProjectConversationTurnBehavior(turn).Accept(sequence, now, request.TraceParent);
        _dbContext.ProjectConversationTurns.Add(turn);
        await _dbContext
            .SaveConversationChangesAsync(conversation.Id, request.Generation, cancellationToken)
            .ConfigureAwait(false);
        return new ConversationTurnAcceptance(Map(turn), Created: true);
    }

    public async Task<ConversationTurnSnapshot?> GetAsync(Guid turnId, CancellationToken cancellationToken)
    {
        var turn = await _dbContext
            .ProjectConversationTurns.AsNoTracking()
            .SingleOrDefaultAsync(item => item.Id == turnId, cancellationToken)
            .ConfigureAwait(false);
        return turn == null ? null : Map(turn);
    }

    public async Task<IReadOnlyList<AsyncQuestionCard>> ListAsyncQuestionsAsync(
        Guid conversationId,
        CancellationToken cancellationToken
    )
    {
        var extras = await _dbContext
            .ProjectConversationTurns.AsNoTracking()
            .Where(turn => turn.ProjectConversationId == conversationId && turn.RuntimeType == AgentRuntimeType.Agent)
            .Select(turn => turn.Extra)
            .ToListAsync(cancellationToken);
        return extras
            .Where(extra => extra.AsyncQuestions != null)
            .SelectMany(extra => extra.AsyncQuestions!)
            .Select(AsyncQuestionCardMapper.ToContract)
            .ToArray();
    }

    public async Task<IReadOnlyList<ConversationTurnSnapshot>> ListLatestAsync(
        Guid conversationId,
        CancellationToken cancellationToken
    )
    {
        var query = _dbContext
            .ProjectConversationTurns.AsNoTracking()
            .Where(turn => turn.ProjectConversationId == conversationId);
        var turns = await query
            .Where(turn => !query.Any(later => later.FirstSequence > turn.FirstSequence))
            .OrderBy(turn => turn.Id)
            .ToListAsync(cancellationToken)
            .ConfigureAwait(false);
        return turns.Select(Map).ToArray();
    }

    public async Task<IReadOnlyList<ConversationTurnSnapshot>> ListSinceAsync(
        IReadOnlyCollection<ConversationTurnMark> marks,
        CancellationToken cancellationToken
    )
    {
        ArgumentNullException.ThrowIfNull(marks);
        if (marks.Count == 0)
            return [];

        var compareTimestampsInSql = _dbContext.SupportsDateTimeOffsetComparison;
        var turns = await _dbContext
            .ProjectConversationTurns.AsNoTracking()
            .Where(CreateSincePredicate(marks, compareTimestampsInSql))
            .OrderBy(turn => turn.FirstSequence)
            .ThenBy(turn => turn.Id)
            .ToListAsync(cancellationToken)
            .ConfigureAwait(false);
        if (compareTimestampsInSql || marks.All(mark => mark.StartedAfter is null))
            return turns.Select(Map).ToArray();

        // SQLite 的 DateTimeOffset 保留文本列格式，在读取后比较时间。
        // SQLite keeps DateTimeOffset in text columns, so compare timestamps after reading the rows.
        return turns
            .Where(turn =>
                marks.Any(mark =>
                    mark.ConversationId == turn.ProjectConversationId
                    && (turn.FirstSequence >= mark.FirstSequence || turn.StartedAt > mark.StartedAfter)
                )
            )
            .Select(Map)
            .ToArray();
    }

    public async Task MarkRunningAsync(Guid turnId, CancellationToken cancellationToken)
    {
        var turn = await LoadAsync(turnId, cancellationToken).ConfigureAwait(false);
        if (!new ProjectConversationTurnBehavior(turn).TryMarkRunning())
            return;
        await _dbContext.SaveChangesAsync(cancellationToken).ConfigureAwait(false);
    }

    public Task<bool> IsSupersededAsync(Guid turnId, CancellationToken cancellationToken) =>
        _dbContext
            .ProjectConversationTurns.AsNoTracking()
            .Where(turn => turn.Id == turnId)
            .AnyAsync(
                turn =>
                    _dbContext.ProjectConversationTurns.Any(newer =>
                        newer.ProjectConversationId == turn.ProjectConversationId
                        && (
                            newer.FirstSequence > turn.FirstSequence
                            || newer.FirstSequence == turn.FirstSequence && newer.Id.CompareTo(turn.Id) > 0
                        )
                    ),
                cancellationToken
            );

    public async Task<IReadOnlyList<ConversationHistoryEntry>> ReadOutputAsync(
        Guid turnId,
        CancellationToken cancellationToken
    )
    {
        _ = await LoadAsync(turnId, cancellationToken).ConfigureAwait(false);
        var records = await _dbContext
            .ProjectConversationChatHistories.AsNoTracking()
            .Where(record =>
                record.TurnId == turnId
                && record.Purpose != ConversationMessagePurpose.Input
                && record.ConversationPayload != null
            )
            .OrderBy(record => record.ConversationSequence)
            .ToListAsync(cancellationToken)
            .ConfigureAwait(false);
        return records
            .Select(record => new ConversationHistoryEntry(
                record.Id,
                record.ConversationSequence,
                record.ConversationPayload!,
                record.Metadata,
                record.CreateTime
            ))
            .ToArray();
    }

    public async Task CompleteStepAsync(Guid turnId, int stepCount, CancellationToken cancellationToken)
    {
        var turn = await LoadAsync(turnId, cancellationToken).ConfigureAwait(false);
        if (!new ProjectConversationTurnBehavior(turn).TryCompleteStep(stepCount))
            return;
        await _dbContext.SaveChangesAsync(cancellationToken).ConfigureAwait(false);
    }

    public async Task<ConversationTurnFinishTrace?> FinishAsync(
        Guid turnId,
        ConversationTurnStatus status,
        int stepCount,
        string? errorCode,
        DateTimeOffset usageSettlesAt,
        CancellationToken cancellationToken
    )
    {
        var turn = await LoadAsync(turnId, cancellationToken, includeConversation: true).ConfigureAwait(false);
        var lastSequence = await _dbContext
            .ProjectConversationChatHistories.Where(history => history.TurnId == turnId)
            .MaxAsync(history => history.ConversationSequence, cancellationToken)
            .ConfigureAwait(false);
        var finished = new ProjectConversationTurnBehavior(turn).TryFinish(
            (ProjectConversationTurnStatus)status,
            stepCount,
            errorCode,
            _timeProvider.GetUtcNow(),
            usageSettlesAt,
            lastSequence
        );
        if (!finished)
            return null;
        await _dbContext.SaveChangesAsync(cancellationToken).ConfigureAwait(false);
        return turn.TraceParent is { } parent && turn.ProjectConversation is { CreateBy: { } ownerUserId } conversation
            ? new ConversationTurnFinishTrace
            {
                Identity = new ExecutionTraceActivityIdentity
                {
                    ProjectId = conversation.ProjectId,
                    ConversationId = conversation.Id,
                    TurnId = turn.Id,
                    Generation = conversation.Generation,
                    OwnerUserId = ownerUserId,
                },
                TraceParent = parent,
                Status = (ConversationTurnStatus)turn.Status,
                StepCount = turn.StepCount,
                ErrorCode = turn.ErrorCode,
            }
            : null;
    }

    public async Task SettleUsageAsync(Guid turnId, CancellationToken cancellationToken)
    {
        // 清空对话记录会一起删除 Turn 行，这时没有需要结算的 Turn。
        // Clearing the conversation records deletes the turn row, which leaves no turn to settle.
        var turn = await _dbContext
            .ProjectConversationTurns.SingleOrDefaultAsync(item => item.Id == turnId, cancellationToken)
            .ConfigureAwait(false);
        if (turn == null || !new ProjectConversationTurnBehavior(turn).TrySettleUsage(_timeProvider.GetUtcNow()))
            return;
        await _dbContext.SaveChangesAsync(cancellationToken).ConfigureAwait(false);
    }

    private void AddInput(
        AcceptConversationTurnRequest request,
        ProjectConversation conversation,
        ConversationTurnInput input,
        long sequence,
        DateTimeOffset now
    )
    {
        var message =
            JsonSerializer.Deserialize<ChatMessage>(input.Payload, JsonOptions)
            ?? throw new AgwException(ErrorCodes.InvalidParam, "The turn input is not a message.");
        if (!Guid.TryParse(message.MessageId, out var messageId) || messageId != input.MessageId)
            throw new AgwException(ErrorCodes.InvalidParam, "The turn input message ID does not match its row.");
        var metadata = ProjectConversationChatHistoryMetadataFactory.FromMessage(message) ?? [];
        // 输入行记录受理时的对话位置，交接从这里之后继续。
        // The input row records the conversation position at acceptance; handoffs continue after it.
        metadata[ConversationHandoffMetadata.ThroughSequenceKey] = JsonSerializer.SerializeToElement(sequence);
        metadata["producerScopeId"] = JsonSerializer.SerializeToElement(request.TurnId);
        metadata["generation"] = JsonSerializer.SerializeToElement(request.Generation);
        _dbContext.ProjectConversationChatHistories.Add(
            new ProjectConversationChatHistory
            {
                Id = input.MessageId,
                ConversationId = conversation.Id,
                TaskId = request.TurnId,
                Status = TaskExecutionStatus.Succeeded,
                AgentName = input.Author,
                ConversationSequence = sequence,
                ConversationPayload = input.Payload,
                Metadata = metadata,
                TurnId = request.TurnId,
                StepIndex = 0,
                Purpose = ConversationMessagePurpose.Input,
                CreateTime = input.CreatedAt,
                UpdateTime = now,
            }
        );
        new ProjectConversationBehavior(conversation).TryAdoptDerivedTitle(
            string.Concat(message.Contents.OfType<TextContent>().Select(content => content.Text))
        );
    }

    private async Task<ProjectConversationTurn> LoadAsync(
        Guid turnId,
        CancellationToken cancellationToken,
        bool includeConversation = false
    )
    {
        IQueryable<ProjectConversationTurn> query = _dbContext.ProjectConversationTurns;
        if (includeConversation)
            query = query.Include(turn => turn.ProjectConversation);
        return await query.SingleOrDefaultAsync(turn => turn.Id == turnId, cancellationToken).ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.ResourceNotFound);
    }

    private static Expression<Func<ProjectConversationTurn, bool>> CreateSincePredicate(
        IReadOnlyCollection<ConversationTurnMark> marks,
        bool compareTimestampsInSql
    )
    {
        var turn = Expression.Parameter(typeof(ProjectConversationTurn), "turn");
        Expression? predicate = null;
        foreach (var mark in marks)
        {
            var conversationMatches = Expression.Equal(
                Expression.Property(turn, nameof(ProjectConversationTurn.ProjectConversationId)),
                Expression.Constant(mark.ConversationId)
            );
            Expression positionMatches = Expression.GreaterThanOrEqual(
                Expression.Property(turn, nameof(ProjectConversationTurn.FirstSequence)),
                Expression.Constant(mark.FirstSequence)
            );
            if (mark.StartedAfter is { } startedAfter)
                positionMatches = compareTimestampsInSql
                    ? Expression.OrElse(
                        positionMatches,
                        Expression.GreaterThan(
                            Expression.Property(turn, nameof(ProjectConversationTurn.StartedAt)),
                            Expression.Constant(startedAfter)
                        )
                    )
                    : Expression.Constant(true);
            var matches = Expression.AndAlso(conversationMatches, positionMatches);
            predicate = predicate is null ? matches : Expression.OrElse(predicate, matches);
        }

        return Expression.Lambda<Func<ProjectConversationTurn, bool>>(predicate!, turn);
    }

    internal static ConversationTurnSnapshot Map(ProjectConversationTurn turn) =>
        new ConversationTurnSnapshot(
            turn.Id,
            turn.ProjectConversationId,
            turn.TaskId,
            turn.TargetId,
            turn.RuntimeType == AgentRuntimeType.Agentflow
                ? ConversationTurnTargetType.Agentflow
                : ConversationTurnTargetType.Agent,
            (ConversationTurnStatus)turn.Status,
            turn.InputMessageId,
            turn.FirstSequence,
            turn.LastSequence,
            turn.StepCount,
            turn.StartedAt,
            turn.FinishedAt,
            turn.ErrorCode,
            turn.Extra.AgentflowRevision,
            turn.Extra.AgentflowDependencies?.Select(Map).ToArray()
        )
        {
            AsyncQuestions = turn.Extra.AsyncQuestions?.Select(AsyncQuestionCardMapper.ToContract).ToArray(),
        };

    private static ProjectConversationTurnAgentflowDependency Map(AgentflowDependencyRevisionDto dependency) =>
        new(
            dependency.ParentAgentflowId,
            dependency.ParentRevision,
            dependency.ParentNodeId,
            dependency.BlockMemberId,
            dependency.TargetAgentflowId,
            dependency.TargetRevision
        );

    private static AgentflowDependencyRevisionDto Map(ProjectConversationTurnAgentflowDependency dependency) =>
        new(
            dependency.ParentAgentflowId,
            dependency.ParentRevision,
            dependency.ParentNodeId,
            dependency.BlockMemberId,
            dependency.TargetAgentflowId,
            dependency.TargetRevision
        );
}
