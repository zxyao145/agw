namespace Agw.Agents.Execution.Outbound;

internal interface IConversationGroup
{
    Task AddAsync(string connectionId, CancellationToken cancellationToken);

    Task RemoveAsync(string connectionId, CancellationToken cancellationToken);

    Task WriteAsync(AgwMessage message, CancellationToken cancellationToken);
}

internal interface IConversationGroupFactory
{
    IConversationGroup Create(string userId, Guid conversationId);
}
