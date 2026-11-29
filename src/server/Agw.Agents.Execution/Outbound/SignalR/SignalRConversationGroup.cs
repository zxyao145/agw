using Agw.Agents.Execution.Inbound.SignalR;
using Agw.Shared.Exceptions;
using Microsoft.AspNetCore.SignalR;

namespace Agw.Agents.Execution.Outbound.SignalR;

internal sealed class SignalRConversationGroupFactory : IConversationGroupFactory
{
    private readonly IHubContext<ExecutionHub, IExecutionHubClient> _hubContext;

    public SignalRConversationGroupFactory(IHubContext<ExecutionHub, IExecutionHubClient> hubContext)
    {
        _hubContext = hubContext;
    }

    public IConversationGroup Create(string userId, Guid conversationId)
    {
        if (string.IsNullOrWhiteSpace(userId))
            throw new AgwException(ErrorCodes.InvalidParam, "A user ID is required.");
        if (conversationId == Guid.Empty)
            throw new AgwException(ErrorCodes.InvalidParam, "A conversation ID is required.");

        return new SignalRConversationGroup($"conversation:{userId}:{conversationId:D}", _hubContext);
    }
}

internal sealed class SignalRConversationGroup : IConversationGroup
{
    private readonly string _groupName;
    private readonly IHubContext<ExecutionHub, IExecutionHubClient> _hubContext;

    public SignalRConversationGroup(string groupName, IHubContext<ExecutionHub, IExecutionHubClient> hubContext)
    {
        _groupName = groupName;
        _hubContext = hubContext;
    }

    public Task AddAsync(string connectionId, CancellationToken cancellationToken) =>
        _hubContext.Groups.AddToGroupAsync(connectionId, _groupName, cancellationToken);

    public Task RemoveAsync(string connectionId, CancellationToken cancellationToken) =>
        _hubContext.Groups.RemoveFromGroupAsync(connectionId, _groupName, cancellationToken);

    public Task WriteAsync(AgwMessage message, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        return _hubContext.Clients.Group(_groupName).ReceiveMessage(message);
    }
}
