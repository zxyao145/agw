using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.Diagnostics;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Shared.Contracts.Coordination;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Steering;

/// <summary>
/// Distributed execution 一个 Segment 读取 Turn 待送达输入的入口：取走输入在租约检查事务中把它们记为 Delivered，
/// 失去租约的实例因此不能再取走。之后到达的输入由终态提交在锁定执行行的事务中交还。
/// The access of one Distributed execution segment to the turn's waiting inputs: taking them marks them Delivered in a lease-checked transaction,
/// so an instance that lost its lease can no longer take them. Inputs arriving later are handed back by the terminal commit in the transaction that locks the execution row.
/// </summary>
internal sealed class DurableSteerInbox : ISteerInbox
{
    private readonly IExecutionWriteGuard _guard;
    private readonly Guid _turnId;
    private readonly Guid? _executionId;
    private readonly int _segmentIndex;
    private List<DurableSteerStore.DeliveredSteer>? _replay;

    public DurableSteerInbox(IExecutionWriteGuard guard, Guid turnId, Guid? executionId = null, int segmentIndex = 0)
    {
        ArgumentNullException.ThrowIfNull(guard);
        _guard = guard;
        _turnId = turnId;
        _executionId = executionId;
        _segmentIndex = segmentIndex;
    }

    public ValueTask<IReadOnlyList<SteerEntry>> TakePendingAsync(CancellationToken cancellationToken) =>
        TakeAsync([], closeWhenEmpty: false, cancellationToken);

    internal ValueTask<IReadOnlyList<SteerEntry>> TakePendingForModelAsync(
        IReadOnlyList<ChatMessage> messages,
        CancellationToken cancellationToken
    ) => TakeAsync(messages, closeWhenEmpty: false, cancellationToken);

    public ValueTask<IReadOnlyList<SteerEntry>> TakePendingOrCloseAsync(CancellationToken cancellationToken) =>
        TakeAsync([], closeWhenEmpty: true, cancellationToken);

    private async ValueTask<IReadOnlyList<SteerEntry>> TakeAsync(
        IReadOnlyList<ChatMessage> messages,
        bool closeWhenEmpty,
        CancellationToken cancellationToken
    )
    {
        var stepIndex = (ExecutionScope.Current?.StepIndex ?? 0) + (closeWhenEmpty ? 1 : 0);
        var (replayed, pending) = await _guard
            .RunAsync(
                async (services, token) =>
                {
                    var store = services.GetRequiredService<DurableSteerStore>();
                    _replay ??= (
                        await store
                            .ReadDeliveredOfSegmentAsync(_turnId, _executionId, _segmentIndex, token)
                            .ConfigureAwait(false)
                    ).ToList();
                    var seen = messages
                        .Select(message => message.MessageId)
                        .ToHashSet(StringComparer.OrdinalIgnoreCase);
                    _replay.RemoveAll(delivered => seen.Contains(delivered.Entry.SteerId.ToString("D")));
                    var replay = _replay.Where(item => closeWhenEmpty || item.StepIndex <= stepIndex).ToArray();
                    var pending =
                        closeWhenEmpty && replay.Length == 0 && _executionId is { } id
                            ? await store
                                .TakePendingOrCloseAsync(_turnId, id, stepIndex, _segmentIndex, token)
                                .ConfigureAwait(false)
                            : await store
                                .TakePendingAsync(_turnId, _executionId, stepIndex, _segmentIndex, token)
                                .ConfigureAwait(false);
                    if (replay.Length > 0 || pending.Count > 0)
                    {
                        services
                            .GetRequiredService<ILogger<DurableSteerInbox>>()
                            .LogDebug(
                                "Delivered durable steer entries for turn {TurnId}, execution {ExecutionId}, segment {SegmentIndex}: {ReplayCount} replayed and {PendingCount} newly claimed.",
                                _turnId,
                                _executionId,
                                _segmentIndex,
                                replay.Length,
                                pending.Count
                            );
                    }
                    foreach (var delivered in replay)
                        _replay.Remove(delivered);
                    return (replay.Select(item => item.Entry).ToArray(), pending);
                },
                cancellationToken
            )
            .ConfigureAwait(false);

        foreach (var entry in pending)
            SteerMetrics.RecordDurableTerminal(entry, SteerTerminalOutcome.Delivered);
        return [.. replayed, .. pending];
    }
}
