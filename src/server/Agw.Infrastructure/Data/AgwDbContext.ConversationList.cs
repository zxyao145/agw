using Agw.Projects.Application.Persistence;
using Agw.Shared.Data.Entities.Projects;
using Microsoft.EntityFrameworkCore;

namespace Agw.Infrastructure.Data;

public partial class AgwDbContext
{
    public IQueryable<ProjectConversation> OrderFavoriteConversations(IQueryable<ProjectConversation> conversations) =>
        (
            Database.IsSqlite()
                ? conversations.OrderByDescending(c => SqliteUtcTicks.FromTimestamp(c.FavoritedAt!.Value))
                : conversations.OrderByDescending(c => c.FavoritedAt)
        ).ThenByDescending(c => c.Id);

    public IQueryable<ProjectConversation> OrderConversationsByActivity(IQueryable<ProjectConversation> conversations)
    {
        if (!Database.IsSqlite())
            return conversations.OrderByDescending(c => c.UpdateTime ?? c.CreateTime).ThenByDescending(c => c.Id);

        // 小数点会阻止 TrimEnd 继续删除秒数中的零。其他时区先转换为 UTC。
        // The decimal point stops TrimEnd before the whole seconds. Convert other offsets to UTC.
        return conversations
            .Select(c => new { Conversation = c, Timestamp = (c.UpdateTime ?? c.CreateTime).ToString() })
            .OrderByDescending(row =>
                EF.Functions.Like(row.Timestamp, "____-__-__ __:__:__._%+00:00") && row.Timestamp.Length <= 33
                    ? row.Timestamp.TrimEnd('0', ':', '+').TrimEnd('.')
                : EF.Functions.Like(row.Timestamp, "____-__-__ __:__:__+00:00") ? row.Timestamp.Substring(0, 19)
                : SqliteUtcTicks.ToSortableText(row.Timestamp)
            )
            .ThenByDescending(row => row.Conversation.Id)
            .Select(row => row.Conversation);
    }

    public IQueryable<ConversationListAggregate> ConversationListAggregates(Guid[] conversationIds)
    {
        var sqlite = Database.IsSqlite();
        var created = sqlite ? "agw_utc_ticks(create_time)" : "create_time";
        var updated = sqlite
            ? "agw_utc_ticks(coalesce(update_time, create_time))"
            : "coalesce(update_time, create_time)";
        var parameters = string.Join(", ", conversationIds.Select((_, index) => $"{{{index}}}"));
        // 每个会话先选任务，再按该任务内的记录顺序取最后一行。
        // Rank tasks per conversation before choosing the winning task's last record.
        var sql = $"""
            SELECT (
                SELECT h.id FROM project_conversation_chat_history h
                WHERE h.project_conversation_id = ranked.project_conversation_id AND h.task_id = ranked.task_id
                ORDER BY {updated} DESC, {created} DESC, h.id DESC
                LIMIT 1
            ) AS record_id, execution_count, message_count
            FROM (
                SELECT project_conversation_id, task_id,
                    CAST(count(*) OVER (PARTITION BY project_conversation_id) AS integer) AS execution_count,
                    CAST(sum(count(*) FILTER (WHERE conversation_payload IS NOT NULL AND conversation_sequence IS NOT NULL))
                        OVER (PARTITION BY project_conversation_id) AS integer) AS message_count,
                    row_number() OVER (
                        PARTITION BY project_conversation_id
                        ORDER BY max({updated}) DESC, min({created}) DESC, task_id DESC
                    ) AS position
                FROM project_conversation_chat_history
                WHERE project_conversation_id IN ({parameters})
                GROUP BY project_conversation_id, task_id
            ) ranked
            WHERE ranked.position = 1
            """;
        var results = Database.SqlQueryRaw<ConversationCounts>(sql, conversationIds.Cast<object>().ToArray());
        return from counts in results
            join history in ProjectConversationChatHistories.AsNoTracking() on counts.RecordId equals history.Id
            select new ConversationListAggregate(
                history.ConversationId,
                counts.ExecutionCount,
                counts.MessageCount,
                history.Status,
                history.TaskErrorMessage ?? history.Error
            );
    }

    private sealed record ConversationCounts(Guid RecordId, int ExecutionCount, int MessageCount);
}
