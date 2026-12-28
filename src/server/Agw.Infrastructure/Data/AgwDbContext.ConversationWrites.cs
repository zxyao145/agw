using Agw.Auth.Contracts;
using Agw.Infrastructure.Projects;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;

namespace Agw.Infrastructure.Data;

public partial class AgwDbContext
{
    public Task<int> SetConversationFavoriteAsync(
        Guid projectId,
        Guid conversationId,
        DateTimeOffset? favoritedAt,
        CancellationToken cancellationToken
    ) =>
        this.OwnedProjectConversations(projectId, UserInfoUtil.RequiredUserId)
            .Where(conversation => conversation.Id == conversationId)
            .ExecuteUpdateAsync(
                setters =>
                    setters.SetProperty(
                        conversation => conversation.FavoritedAt,
                        conversation => favoritedAt.HasValue ? conversation.FavoritedAt ?? favoritedAt : null
                    ),
                cancellationToken
            );

    // The conditional root update holds a database row lock through the child writes.
    // Every reset-sensitive write uses its original generation, never a freshly read replacement.
    public Task<int> SaveConversationChangesAsync(
        Guid conversationId,
        int expectedGeneration,
        CancellationToken cancellationToken = default
    ) => SaveConversationChangesAsync(conversationId, expectedGeneration, historyChanged: false, cancellationToken);

    public async Task IncrementConversationHistoryRevisionAsync(
        Guid conversationId,
        int expectedGeneration,
        CancellationToken cancellationToken = default
    )
    {
        var owner = UserInfoUtil.RequiredUserId;
        var updated = await ProjectConversations
            .Where(conversation =>
                conversation.Id == conversationId
                && conversation.CreateBy == owner
                && conversation.Project!.CreateBy == owner
                && conversation.Generation == expectedGeneration
            )
            .ExecuteUpdateAsync(
                setters =>
                    setters.SetProperty(
                        conversation => conversation.HistoryRevision,
                        conversation => conversation.HistoryRevision + 1
                    ),
                cancellationToken
            )
            .ConfigureAwait(false);
        if (updated != 1)
            throw new AgwException(ErrorCodes.ConversationSessionConflict);
    }

    public async Task<int> SaveConversationChangesAsync(
        Guid conversationId,
        int expectedGeneration,
        bool historyChanged,
        CancellationToken cancellationToken = default
    )
    {
        await using var transaction =
            Database.CurrentTransaction == null ? await Database.BeginTransactionAsync(cancellationToken) : null;
        var owner = UserInfoUtil.RequiredUserId;
        var created = ProjectConversations.Local.FirstOrDefault(conversation =>
            conversation.Id == conversationId
            && conversation.CreateBy == owner
            && conversation.Generation == expectedGeneration
            && Entry(conversation).State == EntityState.Added
        );
        var projectId =
            created?.ProjectId
            ?? await ProjectConversations
                .AsNoTracking()
                .Where(conversation => conversation.Id == conversationId && conversation.CreateBy == owner)
                .Select(conversation => (Guid?)conversation.ProjectId)
                .SingleOrDefaultAsync(cancellationToken);
        if (!projectId.HasValue || !await this.LockOwnedProjectSharedAsync(projectId.Value, owner, cancellationToken))
        {
            throw new AgwException(ErrorCodes.ConversationSessionConflict);
        }
        if (created == null)
        {
            var query = ProjectConversations.Where(conversation =>
                conversation.Id == conversationId
                && conversation.CreateBy == owner
                && conversation.Project!.CreateBy == owner
                && conversation.Generation == expectedGeneration
            );
            var locked = historyChanged
                ? await query.ExecuteUpdateAsync(
                    setters =>
                        setters
                            .SetProperty(
                                conversation => conversation.Generation,
                                conversation => conversation.Generation
                            )
                            .SetProperty(
                                conversation => conversation.HistoryRevision,
                                conversation => conversation.HistoryRevision + 1
                            ),
                    cancellationToken
                )
                : await query.ExecuteUpdateAsync(
                    setters =>
                        setters.SetProperty(
                            conversation => conversation.Generation,
                            conversation => conversation.Generation
                        ),
                    cancellationToken
                );
            if (locked != 1)
            {
                throw new AgwException(ErrorCodes.ConversationSessionConflict);
            }
        }

        var result = await SaveChangesAsync(cancellationToken);
        if (transaction != null)
        {
            await transaction.CommitAsync(cancellationToken);
        }
        return result;
    }

    public async Task<int> DeleteConversationTaskHistoryAsync(
        Guid conversationId,
        Guid taskId,
        int expectedGeneration,
        CancellationToken cancellationToken = default
    )
    {
        await using var transaction =
            Database.CurrentTransaction == null ? await Database.BeginTransactionAsync(cancellationToken) : null;
        var owner = UserInfoUtil.RequiredUserId;
        var projectId = await ProjectConversations
            .AsNoTracking()
            .Where(conversation =>
                conversation.Id == conversationId
                && conversation.CreateBy == owner
                && conversation.Project!.CreateBy == owner
                && conversation.Generation == expectedGeneration
            )
            .Select(conversation => (Guid?)conversation.ProjectId)
            .SingleOrDefaultAsync(cancellationToken)
            .ConfigureAwait(false);
        if (!projectId.HasValue || !await this.LockOwnedProjectSharedAsync(projectId.Value, owner, cancellationToken))
            throw new AgwException(ErrorCodes.ConversationSessionConflict);

        var conversation = ProjectConversations.Where(item =>
            item.Id == conversationId
            && item.CreateBy == owner
            && item.Project!.CreateBy == owner
            && item.Generation == expectedGeneration
        );
        var locked = await conversation.ExecuteUpdateAsync(
            setters => setters.SetProperty(item => item.Generation, item => item.Generation),
            cancellationToken
        );
        if (locked != 1)
            throw new AgwException(ErrorCodes.ConversationSessionConflict);

        var hasPayload = await ProjectConversationChatHistories.AnyAsync(
            history =>
                history.ConversationId == conversationId
                && history.TaskId == taskId
                && history.ConversationPayload != null,
            cancellationToken
        );
        var deleted = await ProjectConversationChatHistories
            .Where(history => history.ConversationId == conversationId && history.TaskId == taskId)
            .ExecuteDeleteAsync(cancellationToken)
            .ConfigureAwait(false);
        if (deleted > 0 && hasPayload)
        {
            var bumped = await conversation.ExecuteUpdateAsync(
                setters => setters.SetProperty(item => item.HistoryRevision, item => item.HistoryRevision + 1),
                cancellationToken
            );
            if (bumped != 1)
                throw new AgwException(ErrorCodes.ConversationSessionConflict);
        }

        await SaveChangesAsync(cancellationToken).ConfigureAwait(false);
        if (transaction != null)
            await transaction.CommitAsync(cancellationToken).ConfigureAwait(false);
        return deleted;
    }
}
