using Agw.Agents.Execution.HumanInteraction.Durable.Contracts;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Turns;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agents.Turns;

internal sealed record AgentExecutionInput
{
    public required IReadOnlyList<ChatMessage> RequestMessages { get; init; }

    public IReadOnlyList<DurableResolvedInteraction>? ResolvedInteractions { get; init; }

    public AgentTurnCheckpoint? RestoredWait { get; init; }

    public AgentRunOptions? HostOptions { get; init; }

    public string? RequestedMode { get; init; }

    public string? HistoryScope { get; init; }

    public long HistoryBoundary { get; init; } = -1;

    public IReadOnlyList<TurnHistoryBoundary> RestoredHistory { get; init; } = [];
}

internal sealed record AgentExecution(IAsyncEnumerable<AgwMessage> Messages, Task<AgentExecutionResult> Result);
