namespace Agw.Agents.Application.Persistence;

public enum DurableExecutionChangeKind
{
    WorkAvailable,
    ConversationAccepted,
    EventsCommitted,
}

public readonly record struct DurableExecutionChange(DurableExecutionChangeKind Kind, Guid Id = default);

/// <summary>
/// 监听执行记录提交后的通知，调用方从数据库读取对应变化。
/// Listens for post-commit execution notifications so callers can read the changes from the database.
/// </summary>
public interface IDurableExecutionChangeSource
{
    Task ListenAsync(Action connected, Action<DurableExecutionChange> changed, CancellationToken cancellationToken);
}
