using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agents.Turns;

internal enum AgentExecutionStatus
{
    Completed,
    WaitingForHuman,
}

internal sealed record AgentExecutionResult(
    AgentExecutionStatus Status,
    IReadOnlyList<ChatMessage> FinalResponse,
    IReadOnlyList<InteractionRequest> PendingInteractions
);
