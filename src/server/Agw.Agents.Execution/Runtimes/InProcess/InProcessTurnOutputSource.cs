using System.Runtime.CompilerServices;
using Agw.Agents.Execution.Turns;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Execution.Runtimes.InProcess;

internal sealed class InProcessTurnOutputSource : ITurnOutputSource
{
    private readonly TurnBroadcastRegistry _broadcasts;

    public InProcessTurnOutputSource(TurnBroadcastRegistry broadcasts)
    {
        _broadcasts = broadcasts;
    }

    public Task<long?> GetLastSequenceAsync(Guid turnId, string userId, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        return Task.FromResult(_broadcasts.Find(turnId, userId)?.LastSequence);
    }

    public async IAsyncEnumerable<TurnBroadcastEntry> ReadAsync(
        Guid turnId,
        string userId,
        long afterSequence,
        [EnumeratorCancellation] CancellationToken cancellationToken
    )
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(userId);
        ArgumentOutOfRangeException.ThrowIfNegative(afterSequence);

        var broadcast = _broadcasts.Find(turnId, userId);
        if (broadcast is null)
            yield break;

        var sequence = afterSequence;
        while (true)
        {
            var entries = broadcast.ReadAfter(sequence, out var changed);
            foreach (var entry in entries)
            {
                if (entry.Sequence != sequence + 1)
                    throw new AgwException(
                        ErrorCodes.AgentExecutionFailed,
                        "In-process turn output is not contiguous."
                    );

                sequence = entry.Sequence;
                yield return entry;
                if (AgwMessageClassifier.IsTurnFinished(entry.Message))
                    yield break;
            }

            if (broadcast.IsFinished && broadcast.LastSequence <= sequence)
                yield break;

            await changed.WaitAsync(cancellationToken).ConfigureAwait(false);
        }
    }
}
