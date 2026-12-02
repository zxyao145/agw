namespace Agw.Agents.Execution.Agents.Sessions;

public interface IAgentflowNodeModeRequestStore
{
    Task SaveAsync(
        Guid conversationId,
        Guid agentflowId,
        string nodePath,
        Guid agentId,
        string mode,
        CancellationToken cancellationToken
    );

    Task<string?> TakeAsync(
        Guid conversationId,
        string sessionKey,
        Guid currentAgentId,
        CancellationToken cancellationToken
    );
}
