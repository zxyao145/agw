using Agw.Shared.Data.Entities.Executions;

namespace Agw.Agents.Application.Persistence;

public interface IAgentflowCheckpointPersistence
{
    Task<bool> RepairAndCheckActiveExecutionsAsync(
        Guid projectId,
        Guid conversationId,
        string ownerUserId,
        CancellationToken cancellationToken = default
    );

    Task<TResult> ExecuteAsync<TResult>(
        Func<
            IAgentflowCheckpointPersistenceSession,
            CancellationToken,
            Task<AgentflowCheckpointPersistenceResult<TResult>>
        > operation,
        CancellationToken cancellationToken = default,
        Guid? conversationId = null,
        int expectedGeneration = 0
    );

    Task<AgentflowCheckpointRecord?> FindCheckpointAsync(
        Guid occurrenceId,
        CancellationToken cancellationToken = default
    );

    Task<bool> ProjectConversationExistsAsync(
        Guid projectId,
        Guid conversationId,
        string contextId,
        string ownerUserId,
        CancellationToken cancellationToken = default
    );

    Task<bool> HasHistoryAfterAsync(
        Guid conversationId,
        string historyScope,
        long boundarySequence,
        CancellationToken cancellationToken = default
    );
}

public sealed record AgentflowCheckpointPersistenceResult<TResult>(TResult Result, bool Commit);

public interface IAgentflowCheckpointPersistenceSession
{
    IAgentsDbContext Agents { get; }

    Task<long> GetLastConversationSequenceAsync(Guid conversationId, CancellationToken cancellationToken = default);

    void AddConversationHistory(AgentflowCheckpointHistoryWrite history);

    /// <summary>
    /// 删除边界之后的历史、checkpoint 与 Turn，并更新跨越边界的 Turn 的最大序号。
    /// Deletes history, checkpoints and turns after the boundary and caps the largest sequence for a turn spanning it.
    /// </summary>
    Task TrimAfterCheckpointAsync(
        Guid conversationId,
        long boundarySequence,
        CancellationToken cancellationToken = default
    );

    Task TrimAfterCheckpointAsync(
        Guid conversationId,
        long boundarySequence,
        AgentflowCheckpointMutation mutation,
        CancellationToken cancellationToken = default
    );

    Task TrimAfterCheckpointAsync(
        Guid conversationId,
        long boundarySequence,
        IReadOnlyDictionary<string, long> scopedHistoryBoundaries,
        IReadOnlyList<string> providerBindingSessionKeysToDelete,
        IReadOnlyList<string> agentSessionKeysToDelete,
        IReadOnlyList<AgentflowCheckpointProviderRebind> providerRebinds,
        CancellationToken cancellationToken = default
    );

    /// <summary>
    /// 为 Durable 恢复分支写入 Turn 行，目标是存档所属的 Agentflow。
    /// Writes the turn row of a durable resume branch whose target is the checkpoint's Agentflow.
    /// </summary>
    Task AcceptResumeTurnAsync(
        Guid turnId,
        AgentflowCheckpointRecord checkpoint,
        AgentflowRevisionSnapshot snapshot,
        CancellationToken cancellationToken = default
    );

    Task AcceptResumeTurnAsync(
        Guid turnId,
        AgentflowCheckpointRecord checkpoint,
        AgentflowRevisionSnapshot snapshot,
        AgentflowCheckpointMutation mutation,
        CancellationToken cancellationToken = default
    );
}

public sealed record AgentflowCheckpointHistoryWrite(
    Guid Id,
    Guid ConversationId,
    Guid TaskId,
    string? AgentName,
    long ConversationSequence,
    string ConversationPayload,
    DateTimeOffset Timestamp
)
{
    /// <summary>
    /// 写入存档标记的 Turn；标记是控制消息，没有 Step 序号。
    /// The turn that writes the checkpoint marker; markers are control messages without a Step index.
    /// </summary>
    public Guid? TurnId { get; init; }
}

public sealed record AgentflowCheckpointProviderRebind
{
    public AgentflowCheckpointProviderRebind(
        Guid agentId,
        string sessionKey,
        string expectedThreadId,
        string threadId,
        int retainCount
    )
    {
        AgentId = agentId;
        SessionKey = sessionKey;
        ExpectedThreadId = expectedThreadId;
        ThreadId = threadId;
        RetainCount = retainCount;
    }

    public Guid AgentId { get; init; }
    public string SessionKey { get; init; }
    public string ExpectedThreadId { get; init; }
    public string ThreadId { get; init; }
    public int RetainCount { get; init; }
}

public sealed record AgentflowCheckpointMutation(
    IReadOnlyDictionary<string, long> ScopedHistoryBoundaries,
    IReadOnlyList<string> ProviderBindingSessionKeysToDelete,
    IReadOnlyList<string> AgentSessionKeysToDelete,
    IReadOnlyList<AgentflowCheckpointProviderRebind> ProviderRebinds
);
