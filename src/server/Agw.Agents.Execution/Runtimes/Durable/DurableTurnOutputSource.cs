using Agw.Agents.Execution.Turns;

namespace Agw.Agents.Execution.Runtimes.Durable;

internal sealed class DurableTurnOutputSource : ITurnOutputSource
{
    private readonly DurableExecutionCoordinator _coordinator;

    public DurableTurnOutputSource(DurableExecutionCoordinator coordinator)
    {
        _coordinator = coordinator;
    }

    public Task<long?> GetLastSequenceAsync(Guid turnId, string userId, CancellationToken cancellationToken) =>
        _coordinator.GetLastSequenceAsync(turnId, userId, cancellationToken);

    public IAsyncEnumerable<TurnBroadcastEntry> ReadAsync(
        Guid turnId,
        string userId,
        long afterSequence,
        CancellationToken cancellationToken
    ) => _coordinator.ReadAsync(turnId, userId, afterSequence, cancellationToken);
}
