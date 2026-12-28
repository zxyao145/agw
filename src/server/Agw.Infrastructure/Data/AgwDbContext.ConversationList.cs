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
        // SQLite 在 GROUP BY 排序前只保留统计所需的列，避免复制每条消息的正文。
        // Project before SQLite sorts the groups so the sorter never copies the message bodies.
        var materialized = sqlite ? "MATERIALIZED " : "";
        // 每个会话先选任务，再按该任务内的记录顺序取最后一行。
        // Rank tasks per conversation before choosing the winning task's last record.
        var sql = $"""
            WITH history AS {materialized}(
                SELECT project_conversation_id, task_id, update_time, create_time,
                       conversation_payload IS NOT NULL AND conversation_sequence IS NOT NULL AS is_message
                FROM project_conversation_chat_history
                WHERE project_conversation_id IN ({parameters})
            )
            SELECT (
                SELECT h.id FROM project_conversation_chat_history h
                WHERE h.project_conversation_id = ranked.project_conversation_id AND h.task_id = ranked.task_id
                ORDER BY {updated} DESC, {created} DESC, h.id DESC
                LIMIT 1
            ) AS record_id, execution_count, message_count
            FROM (
                SELECT project_conversation_id, task_id,
                    CAST(count(*) OVER (PARTITION BY project_conversation_id) AS integer) AS execution_count,
                    CAST(sum(count(*) FILTER (WHERE is_message))
                        OVER (PARTITION BY project_conversation_id) AS integer) AS message_count,
                    row_number() OVER (
                        PARTITION BY project_conversation_id
                        ORDER BY max({updated}) DESC, min({created}) DESC, task_id DESC
                    ) AS position
                FROM history
                GROUP BY project_conversation_id, task_id
            ) ranked
            WHERE ranked.position = 1
            """;
        return SelectConversationAggregates(sql, conversationIds.Cast<object>().ToArray());
    }

    public async Task<ConversationDetailHistory?> ReadConversationDetailHistoryAsync(
        Guid conversationId,
        CancellationToken cancellationToken
    )
    {
        if (!Database.IsSqlite())
            return await ReadAggregatedHistoryAsync(conversationId, cancellationToken);

        // SQLite 按序号读取一小批摘要，短会话只需一次查询，减少并发准备 SQL 时的锁等待。
        // Read a bounded batch in sequence order so short SQLite histories need only one statement under contention.
        const int localLimit = 32;
        var rows = await ProjectConversationChatHistories
            .AsNoTracking()
            .Where(row => row.ConversationId == conversationId)
            .OrderByDescending(row => row.ConversationSequence)
            .Select(row => new
            {
                row.Id,
                row.TaskId,
                row.Status,
                row.TaskErrorMessage,
                row.Error,
                row.CreateTime,
                row.UpdateTime,
                row.Metadata,
                HasMessage = row.ConversationPayload != null && row.ConversationSequence != null,
            })
            .AsAsyncEnumerable()
            .Take(localLimit + 1)
            .ToListAsync(cancellationToken);
        if (rows.Count == 0)
            return null;
        if (rows.Count > localLimit)
            return await ReadAggregatedHistoryAsync(conversationId, cancellationToken);

        var latest = rows.MaxBy(row => (row.UpdateTime ?? row.CreateTime, row.CreateTime, row.Id))!;
        var summary = new ConversationListAggregate(
            conversationId,
            rows.Select(row => row.TaskId).Distinct().Count(),
            rows.Count(row => row.HasMessage),
            latest.Status,
            latest.TaskErrorMessage ?? latest.Error
        );
        return new ConversationDetailHistory(summary, rows.Select(row => row.Metadata).ToAsyncEnumerable());
    }

    private async Task<ConversationDetailHistory?> ReadAggregatedHistoryAsync(
        Guid conversationId,
        CancellationToken cancellationToken
    )
    {
        var created = HistorySortKey("create_time");
        var updated = HistorySortKey("coalesce(update_time, create_time)");
        // 详情按所有任务的最新记录展示状态，统计和排序的临时结果省略消息正文。
        // Detail uses the latest row across all tasks. Keep payloads out of the shared rows for counting and sorting.
        var sql = $$"""
            WITH history AS MATERIALIZED (
                SELECT id, task_id, update_time, create_time,
                       conversation_payload IS NOT NULL AND conversation_sequence IS NOT NULL AS is_message
                FROM project_conversation_chat_history
                WHERE project_conversation_id = {0}
            )
            SELECT (
                SELECT id FROM history
                ORDER BY {{updated}} DESC, {{created}} DESC, id DESC
                LIMIT 1
            ) AS record_id,
                CAST(count(DISTINCT task_id) AS integer) AS execution_count,
                CAST(count(*) FILTER (WHERE is_message) AS integer) AS message_count
            FROM history
            """;
        var summary = await SelectConversationAggregates(sql, conversationId).FirstOrDefaultAsync(cancellationToken);
        if (summary == null)
            return null;
        var metadata = ConversationResumeCandidates(conversationId)
            .OrderByDescending(row => row.ConversationSequence)
            .Select(row => row.Metadata)
            .AsAsyncEnumerable();
        return new ConversationDetailHistory(summary, metadata);
    }

    private IQueryable<ConversationListAggregate> SelectConversationAggregates(string sql, params object[] parameters)
    {
        // 通过带用户范围过滤的历史行读取状态和计数。
        // Return status and counts only through a history row visible to the current user.
        return from counts in Database.SqlQueryRaw<ConversationCounts>(sql, parameters)
            join history in ProjectConversationChatHistories.AsNoTracking() on counts.RecordId equals history.Id
            select new ConversationListAggregate(
                history.ConversationId,
                counts.ExecutionCount,
                counts.MessageCount,
                history.Status,
                history.TaskErrorMessage ?? history.Error
            );
    }

    // 与会话活动时间的排序规则一致，常用的 UTC 时间由 SQLite 直接处理，其他时区保留完整精度。
    // Match the conversation activity order. SQLite handles UTC directly and preserves full precision for other offsets.
    private string HistorySortKey(string timestamp) =>
        !Database.IsSqlite()
            ? timestamp
            : $"""
                CASE
                    WHEN {timestamp} LIKE '____-__-__ __:__:__+00:00' THEN substr({timestamp}, 1, 19)
                    WHEN {timestamp} LIKE '____-__-__ __:__:__._%+00:00' AND length({timestamp}) <= 33
                        THEN rtrim(rtrim({timestamp}, '0:+'), '.')
                    ELSE agw_utc_sort_text({timestamp})
                END
                """;

    private IQueryable<ProjectConversationChatHistory> ConversationResumeCandidates(Guid conversationId)
    {
        const string fields = """
            metadata -> 'agentMode' IS NOT NULL
            OR (metadata -> 'targetType' IS NOT NULL AND metadata -> 'targetId' IS NOT NULL)
            """;
        // SQLite 的空白元数据由现有 EF 转换器读为 null。
        // Let the existing EF converter read blank SQLite metadata as null.
        var filter = Database.IsSqlite() ? $"CASE WHEN json_valid(metadata) THEN ({fields}) ELSE 1 END" : fields;
        var sql = $$"""
            SELECT * FROM project_conversation_chat_history
            WHERE project_conversation_id = {0} AND metadata IS NOT NULL AND ({{filter}})
            """;
        return ProjectConversationChatHistories.FromSqlRaw(sql, conversationId);
    }

    private sealed record ConversationCounts(Guid RecordId, int ExecutionCount, int MessageCount);
}
