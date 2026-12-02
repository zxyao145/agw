using Microsoft.Agents.AI;

namespace Agw.Agents.Execution.Agents.Contracts;

internal interface IUserReplyAwaitingAgent
{
    Task AbandonUserReplyAsync(AgentSession session);

    Task<UserReplyReconciliation> ReconcileUserReplyAsync(AgentSession session, CancellationToken cancellationToken);
}

internal enum UserReplyReconciliation
{
    NotReceived,
    Received,
}
