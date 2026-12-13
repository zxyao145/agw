using System.Data;
using Agw.Projects.Application.Persistence;
using Agw.Shared.Exceptions;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;

namespace Agw.Infrastructure.Data;

public partial class AgwDbContext
{
    public async Task<ConversationHistoryReadSnapshot?> ReadConversationHistoryAsync(
        ConversationHistoryReadRequest request,
        CancellationToken cancellationToken = default
    )
    {
        ArgumentNullException.ThrowIfNull(request);
        if (Database.IsNpgsql())
        {
            await using var transaction = await Database.BeginTransactionAsync(
                IsolationLevel.RepeatableRead,
                cancellationToken
            );
            var result = await ReadConversationHistoryInSnapshotAsync(request, cancellationToken).ConfigureAwait(false);
            await transaction.CommitAsync(cancellationToken).ConfigureAwait(false);
            return result;
        }

        if (Database.IsSqlite())
        {
            await Database.OpenConnectionAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                var connection = (SqliteConnection)Database.GetDbConnection();
                await using var sqliteTransaction = connection.BeginTransaction(deferred: true);
                await using var transaction =
                    Database.UseTransaction(sqliteTransaction)
                    ?? throw new AgwException(
                        ErrorCodes.CannotCreateInstance,
                        "SQLite history read transaction could not be attached to EF Core."
                    );
                var result = await ReadConversationHistoryInSnapshotAsync(request, cancellationToken)
                    .ConfigureAwait(false);
                await transaction.CommitAsync(cancellationToken).ConfigureAwait(false);
                return result;
            }
            finally
            {
                await Database.CloseConnectionAsync().ConfigureAwait(false);
            }
        }

        throw new AgwException(
            ErrorCodes.UnsupportedDatabaseProvider,
            $"Conversation history snapshots are not supported by provider '{Database.ProviderName}'."
        );
    }

    private async Task<ConversationHistoryReadSnapshot?> ReadConversationHistoryInSnapshotAsync(
        ConversationHistoryReadRequest request,
        CancellationToken cancellationToken
    )
    {
        var conversation = await ProjectConversations
            .AsNoTracking()
            .Where(item =>
                item.ProjectId == request.ProjectId
                && item.ContextId == request.ContextId
                && item.CreateBy == request.OwnerUserId
                && item.Project!.CreateBy == request.OwnerUserId
            )
            .Select(item => new
            {
                item.Id,
                item.Generation,
                item.HistoryRevision,
            })
            .SingleOrDefaultAsync(cancellationToken)
            .ConfigureAwait(false);
        if (conversation is null)
            return null;

        var cursor = request.CacheCursor;
        var cursorMatches =
            cursor != null
            && cursor.ConversationId == conversation.Id
            && cursor.Generation == conversation.Generation
            && cursor.Revision == conversation.HistoryRevision;
        var query = ProjectConversationChatHistories
            .AsNoTracking()
            .Where(history =>
                history.ConversationId == conversation.Id
                && history.ConversationPayload != null
                && history.HistoryScope == request.HistoryScope
            );
        if (cursorMatches)
            query = query.Where(history => history.ConversationSequence > cursor!.LastSequence);

        var rows = await query
            .Select(history => new ConversationHistoryReadRow
            {
                Id = history.Id,
                TurnId = history.TurnId,
                Sequence = history.ConversationSequence,
                Payload = history.ConversationPayload!,
                CreateTime = history.CreateTime,
            })
            .ToListAsync(cancellationToken)
            .ConfigureAwait(false);
        var lastSequence = request.IncludeLastSequence
            ? await ProjectConversationChatHistories
                .Where(history => history.ConversationId == conversation.Id)
                .Select(history => history.ConversationSequence)
                .MaxAsync(cancellationToken)
                .ConfigureAwait(false)
                ?? -1
            : -1;
        return new ConversationHistoryReadSnapshot
        {
            ConversationId = conversation.Id,
            Generation = conversation.Generation,
            Revision = conversation.HistoryRevision,
            LastSequence = lastSequence,
            Rows = rows,
        };
    }
}
