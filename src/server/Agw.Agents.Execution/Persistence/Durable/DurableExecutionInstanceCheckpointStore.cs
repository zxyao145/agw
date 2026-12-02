using Agw.Agents.Execution.Turns;
using Agw.Shared.Contracts.Coordination;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Execution.Persistence.Durable;

internal sealed class DurableExecutionInstanceCheckpointStore(IExecutionWriteGuard guard, Guid executionId)
    : ITurnCheckpointStore
{
    public async ValueTask SaveAsync(AgentTurnCheckpoint checkpoint, CancellationToken cancellationToken) =>
        _ = await guard
            .RunAsync(
                (services, token) =>
                    services
                        .GetRequiredService<DurableExecutionInstanceStore>()
                        .SaveCheckpointAsync(
                            checkpoint.TurnId,
                            executionId,
                            DurableExecutionJson.Serialize(checkpoint),
                            token
                        ),
                cancellationToken
            )
            .ConfigureAwait(false);

    public async ValueTask<AgentTurnCheckpoint?> LoadAsync(Guid turnId, CancellationToken cancellationToken)
    {
        var row = await guard
            .RunAsync(
                (services, token) =>
                    services.GetRequiredService<DurableExecutionInstanceStore>().FindAsync(turnId, executionId, token),
                cancellationToken
            )
            .ConfigureAwait(false);
        return row?.CheckpointJson is { } checkpoint
            ? DurableExecutionJson.DeserializeRequired<AgentTurnCheckpoint>(checkpoint, "node checkpoint")
            : null;
    }
}
