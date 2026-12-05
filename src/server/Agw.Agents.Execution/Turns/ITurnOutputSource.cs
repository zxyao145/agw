namespace Agw.Agents.Execution.Turns;

/// <summary>
/// 读取 Turn 游标之后的输出，直到结束消息。
/// Reads turn output after a cursor through the finish message.
/// </summary>
internal interface ITurnOutputSource
{
    Task<long?> GetLastSequenceAsync(Guid turnId, string userId, CancellationToken cancellationToken);

    IAsyncEnumerable<TurnBroadcastEntry> ReadAsync(
        Guid turnId,
        string userId,
        long afterSequence,
        CancellationToken cancellationToken
    );
}
