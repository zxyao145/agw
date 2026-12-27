using Agw.Auth.Contracts;
using Agw.Projects.Application.History;
using Agw.Projects.Application.Persistence;
using Agw.Projects.Contracts.History;
using Agw.Projects.Domain.Behaviors;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;

namespace Agw.Projects.Infrastructure;

public sealed class AsyncQuestionStore : IAsyncQuestionStore
{
    private readonly IProjectsDbContext _dbContext;
    private readonly IApplicationLock _applicationLock;

    public AsyncQuestionStore(IProjectsDbContext dbContext, IApplicationLock applicationLock)
    {
        _dbContext = dbContext;
        _applicationLock = applicationLock;
    }

    public Task<AsyncQuestionCard> RegisterAsync(Guid conversationId, AsyncQuestionCard card, CancellationToken token)
    {
        ArgumentNullException.ThrowIfNull(card);
        if (
            conversationId == Guid.Empty
            || string.IsNullOrWhiteSpace(card.CardId)
            || card.SourceTurnId == Guid.Empty
            || card.Questions.Count == 0
            || card.Status != "pending"
            || card.Answers != null
            || card.RequestId != null
            || card.NextTurnId != null
            || card.DeliveryId != null
        )
            throw new AgwException(ErrorCodes.InvalidParam);

        return WithConversationHistoryLockAsync(
            conversationId,
            async cancellationToken =>
            {
                var turn = await LoadTurnAsync(conversationId, card.SourceTurnId, cancellationToken)
                    .ConfigureAwait(false);
                var entityCard = AsyncQuestionCardMapper.ToEntity(card);
                var savedCard = new ProjectConversationTurnBehavior(turn).RegisterAsyncQuestionCard(entityCard);
                await _dbContext.SaveChangesAsync(cancellationToken).ConfigureAwait(false);
                return AsyncQuestionCardMapper.ToContract(savedCard);
            },
            token
        );
    }

    public Task<(AsyncQuestionCard Card, bool Accepted)> SubmitAsync(
        Guid conversationId,
        Guid sourceTurnId,
        string cardId,
        Guid requestId,
        IReadOnlyList<string>? answers,
        bool cancelled,
        CancellationToken token
    ) =>
        WithConversationHistoryLockAsync(
            conversationId,
            async cancellationToken =>
            {
                var turn = await LoadTurnAsync(conversationId, sourceTurnId, cancellationToken).ConfigureAwait(false);
                var behavior = new ProjectConversationTurnBehavior(turn);
                Guid? deliveryId = cancelled ? null : Guid.CreateVersion7();
                var (card, accepted) = behavior.SubmitAsyncQuestionCard(
                    cardId,
                    requestId,
                    answers,
                    cancelled,
                    deliveryId
                );
                await _dbContext.SaveChangesAsync(cancellationToken).ConfigureAwait(false);
                return (AsyncQuestionCardMapper.ToContract(card), accepted);
            },
            token
        );

    public Task<AsyncQuestionCard> ReleaseAsync(
        Guid conversationId,
        Guid sourceTurnId,
        string cardId,
        Guid requestId,
        CancellationToken token
    ) =>
        WithConversationHistoryLockAsync(
            conversationId,
            async cancellationToken =>
            {
                var turn = await LoadTurnAsync(conversationId, sourceTurnId, cancellationToken).ConfigureAwait(false);
                var card = new ProjectConversationTurnBehavior(turn).ReleaseAsyncQuestionCard(cardId, requestId);
                await _dbContext.SaveChangesAsync(cancellationToken).ConfigureAwait(false);
                return AsyncQuestionCardMapper.ToContract(card);
            },
            token
        );

    public async Task<AsyncQuestionCard> MarkAnsweredAsync(
        Guid conversationId,
        Guid sourceTurnId,
        string cardId,
        Guid requestId,
        Guid? nextTurnId,
        CancellationToken token
    )
    {
        if (nextTurnId == null)
            return await WithConversationHistoryLockAsync(
                    conversationId,
                    cancellationToken =>
                        MarkAnsweredCoreAsync(
                            conversationId,
                            sourceTurnId,
                            cardId,
                            requestId,
                            nextTurnId,
                            cancellationToken
                        ),
                    token
                )
                .ConfigureAwait(false);

        _ = await LoadOwnedConversationAsync(conversationId, token).ConfigureAwait(false);
        return await MarkAnsweredCoreAsync(conversationId, sourceTurnId, cardId, requestId, nextTurnId, token)
            .ConfigureAwait(false);
    }

    private async Task<AsyncQuestionCard> MarkAnsweredCoreAsync(
        Guid conversationId,
        Guid sourceTurnId,
        string cardId,
        Guid requestId,
        Guid? nextTurnId,
        CancellationToken cancellationToken
    )
    {
        var turn = await LoadTurnAsync(conversationId, sourceTurnId, cancellationToken).ConfigureAwait(false);
        var card = new ProjectConversationTurnBehavior(turn).MarkAsyncQuestionAnswered(cardId, requestId, nextTurnId);
        await _dbContext.SaveChangesAsync(cancellationToken).ConfigureAwait(false);
        return AsyncQuestionCardMapper.ToContract(card);
    }

    private async Task<TResult> WithConversationHistoryLockAsync<TResult>(
        Guid conversationId,
        Func<CancellationToken, Task<TResult>> operation,
        CancellationToken cancellationToken
    )
    {
        if (conversationId == Guid.Empty)
            throw new AgwException(ErrorCodes.InvalidParam);

        var conversation = await LoadOwnedConversationAsync(conversationId, cancellationToken).ConfigureAwait(false);
        await using var lifecycleLease = await _applicationLock
            .AcquireSharedAsync(ProjectLifecycleLock.GetResourceName(conversation.ProjectId), cancellationToken)
            .ConfigureAwait(false);
        await using var historyLease = await _applicationLock
            .AcquireAsync(
                ConversationHistoryLock.GetResourceName(
                    conversation.ProjectId,
                    ContextIdUtil.NormalizeContextId(conversation.ContextId)
                ),
                cancellationToken
            )
            .ConfigureAwait(false);
        using var validation = CancellationTokenSource.CreateLinkedTokenSource(
            cancellationToken,
            lifecycleLease.HandleLostToken,
            historyLease.HandleLostToken
        );
        _ = await LoadOwnedConversationAsync(conversationId, validation.Token).ConfigureAwait(false);
        return await operation(validation.Token).ConfigureAwait(false);
    }

    private async Task<ProjectConversation> LoadOwnedConversationAsync(Guid conversationId, CancellationToken token)
    {
        var owner = UserInfoUtil.RequiredUserId;
        return await _dbContext
                .ProjectConversations.AsNoTracking()
                .SingleOrDefaultAsync(
                    conversation =>
                        conversation.Id == conversationId
                        && conversation.CreateBy == owner
                        && conversation.Project!.CreateBy == owner,
                    token
                )
                .ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.ResourceNotFound);
    }

    private async Task<ProjectConversationTurn> LoadTurnAsync(
        Guid conversationId,
        Guid sourceTurnId,
        CancellationToken token
    ) =>
        await _dbContext
            .ProjectConversationTurns.SingleOrDefaultAsync(
                turn => turn.Id == sourceTurnId && turn.ProjectConversationId == conversationId,
                token
            )
            .ConfigureAwait(false)
        ?? throw new AgwException(ErrorCodes.ResourceNotFound);
}
