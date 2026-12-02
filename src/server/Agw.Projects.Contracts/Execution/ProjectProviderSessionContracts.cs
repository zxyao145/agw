namespace Agw.Projects.Contracts.Execution;

public sealed record ProjectProviderSessionReference(
    Guid ProjectId,
    string ContextId,
    Guid AgentId,
    string ExternalAgentName,
    int Generation = 0
)
{
    public string AgentflowNodeId { get; init; } = string.Empty;
}

/// <summary>
/// <para>绑定中记录的 provider turn 与 Agw execution 标识。</para>
/// <para>A provider turn and its Agw execution identity saved in the binding.</para>
/// </summary>
public sealed record ProjectProviderTurn(string ProviderTurnId, Guid ExecutionId);

public sealed record ProjectProviderSessionRebind
{
    public required Guid AgentId { get; init; }
    public required string AgentflowNodeId { get; init; }
    public required string ExpectedProviderSessionId { get; init; }
    public required string ProviderSessionId { get; init; }
    public required int KeepTurnCount { get; init; }
}

public interface IProjectProviderSessionFacade
{
    /// <summary>
    /// 读取绑定组当前生效的 provider session ID；没有生效记录时返回 null。
    /// Reads the binding group's active provider session ID; returns null when there is no active record.
    /// </summary>
    Task<string?> GetProviderSessionIdAsync(
        ProjectProviderSessionReference reference,
        CancellationToken cancellationToken = default
    );

    /// <summary>
    /// 把 provider session ID 保存为绑定组的生效记录，返回保存后的规范化 ID。
    /// Saves the provider session ID as the binding group's active record and returns the saved normalized ID.
    /// </summary>
    Task<string> SaveProviderSessionIdAsync(
        ProjectProviderSessionReference reference,
        string providerSessionId,
        string ownerUserId,
        CancellationToken cancellationToken = default
    );

    /// <summary>
    /// <para>按 provider 返回的顺序追加 turn 记录；相同 turn 的重复通知保持幂等。</para>
    /// <para>Appends a turn in provider order and treats a repeated notification for that turn as idempotent.</para>
    /// </summary>
    Task AppendProviderTurnAsync(
        ProjectProviderSessionReference reference,
        string providerTurnId,
        Guid executionId,
        CancellationToken cancellationToken = default
    );

    /// <summary>
    /// <para>读取当前生效 provider session 的 turn 记录。</para>
    /// <para>Reads the turn records of the currently active provider session.</para>
    /// </summary>
    Task<IReadOnlyList<ProjectProviderTurn>> ReadProviderTurnsAsync(
        ProjectProviderSessionReference reference,
        CancellationToken cancellationToken = default
    );

    /// <summary>
    /// <para>在当前持久化上下文中按预期的活动 session 应用 checkpoint 分支，并由调用方提交事务。</para>
    /// <para>Applies a checkpoint branch in the current persistence context against the expected active session; the caller commits the transaction.</para>
    /// </summary>
    Task ApplyCheckpointRebindAsync(
        Guid conversationId,
        ProjectProviderSessionRebind rebind,
        DateTimeOffset now,
        CancellationToken cancellationToken = default
    );
}
