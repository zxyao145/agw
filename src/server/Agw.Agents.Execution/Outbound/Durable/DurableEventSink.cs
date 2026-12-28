using System.Runtime.ExceptionServices;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.HumanInteraction.Durable.Contracts;
using Agw.Agents.Execution.Messaging.Durable;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Turns;
using Agw.Projects.Contracts.History;
using Agw.Shared.Contracts.Coordination;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Execution.Outbound.Durable;

/// <summary>
/// 一个 Segment 的事件输出：按批经写入入口提交事件并分配 turnSequence，提交成功后才发布到本实例广播与 Redis 投影。
/// interaction-request 与结束消息在 Segment 结果事务中与状态一起提交，这里不写入。
/// The event output of one segment: commits events in batches through the write guard, assigning turnSequences, and only after a successful commit publishes them to this instance's broadcast and the Redis projection.
/// interaction-request and finish messages commit with the state in the segment result transaction and are not written here.
/// </summary>
internal sealed class DurableEventSink : IExecutionMessageSink, IAsyncDisposable
{
    private readonly IExecutionWriteGuard _writeGuard;
    private readonly DurableLease _lease;
    private readonly int _segmentIndex;
    private readonly TurnBroadcast _broadcast;
    private readonly DurableExecutionEventLog _eventLog;
    private readonly ExecutionEventStreamOptions _options;
    private readonly TimeProvider _clock;
    private readonly CancellationToken _ownershipLost;
    private readonly Action<IReadOnlyList<TurnBroadcastEntry>>? _onInteractions;
    private readonly CancellationTokenSource _stop;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly SemaphoreSlim _signal = new(0, 1);
    private readonly List<PendingExecutionEvent> _pending = [];
    private readonly Task _timer;
    private DateTimeOffset? _flushAt;
    private volatile ExceptionDispatchInfo? _failure;
    private int _closed;

    /// <summary>
    /// 待写批次已经尝试提交过；重试时需要查询其中已经提交的事件。
    /// The pending batch has been attempted; a retry must read the events of it that were committed.
    /// </summary>
    private bool _attempted;

    public DurableEventSink(
        IExecutionWriteGuard writeGuard,
        DurableLease lease,
        int segmentIndex,
        TurnBroadcast broadcast,
        DurableExecutionEventLog eventLog,
        ExecutionEventStreamOptions options,
        TimeProvider timeProvider,
        CancellationToken ownershipLost,
        Action<IReadOnlyList<TurnBroadcastEntry>>? onInteractions = null
    )
    {
        _writeGuard = writeGuard;
        _lease = lease;
        _segmentIndex = segmentIndex;
        _broadcast = broadcast;
        _eventLog = eventLog;
        _options = options;
        _clock = timeProvider;
        _ownershipLost = ownershipLost;
        _onInteractions = onInteractions;
        _stop = CancellationTokenSource.CreateLinkedTokenSource(ownershipLost);
        _timer = _options.WriteIntervalMilliseconds > 0 ? RunTimerAsync() : Task.CompletedTask;
    }

    // 接管同一段时，先通过普通事件流撤回旧租约未提交到历史的输出，确保实时订阅与回放顺序一致。
    // On takeover, retract uncommitted output through the same ordered stream for live subscribers and replay.
    public async Task DiscardInterruptedStepAsync(IServiceProvider services, CancellationToken cancellationToken)
    {
        if (_lease.Epoch <= 1)
            return;
        var first = await DurableExecutionEvents
            .FirstPriorOutputAsync(
                services.GetRequiredService<IAgentsDbContext>(),
                _lease,
                _segmentIndex,
                cancellationToken
            )
            .ConfigureAwait(false);
        if (first == null)
            return;
        var turn = await services
            .GetRequiredService<IConversationTurnStore>()
            .GetAsync(_lease.TurnId, cancellationToken)
            .ConfigureAwait(false);
        if (turn != null)
            await WriteAsync(TurnMessageFactory.CreateStepDiscarded(first.Value, turn.StepCount), cancellationToken)
                .ConfigureAwait(false);
    }

    public async ValueTask WriteAsync(AgwMessage message, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (IsCommittedWithState(message))
            return;
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            _failure?.Throw();
            _ownershipLost.ThrowIfCancellationRequested();
            if (Volatile.Read(ref _closed) != 0)
                return;
            if (_pending.Count == 0)
            {
                _flushAt = _clock.GetUtcNow().AddMilliseconds(_options.WriteIntervalMilliseconds);
                if (_signal.CurrentCount == 0)
                    _signal.Release();
            }

            // 生产者可能在 WriteAsync 返回后继续修改内容；批次保存独立的序列化快照或副本。
            // 同一消息相邻的流式文本增量在提交前并入同一个事件，客户端在提交后才收到它们，合并不增加延迟。
            // Producers may mutate content after WriteAsync returns; the batch keeps an independent serialized snapshot or copy.
            // Adjacent streaming text deltas of one message merge into one event before commit; clients receive them only after the commit, so merging adds no delay.
            if (_pending.Count == 0 || !_pending[^1].TryMerge(message))
                _pending.Add(PendingExecutionEvent.Create(message));
            if (_options.WriteIntervalMilliseconds == 0 || _pending.Count >= _options.WriteBatchSize)
                await FlushCoreAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }
    }

    /// <summary>
    /// 提交全部待写事件；Segment 结果提交前调用，保证事件序号排在结果事件之前。
    /// Commits every pending event; called before the segment result commits so event sequences precede the result events.
    /// </summary>
    public async Task FlushAsync(CancellationToken cancellationToken)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            _failure?.Throw();
            await FlushCoreAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }
    }

    internal async Task CommitInteractionsAsync(
        IReadOnlyList<DurablePendingInteraction> requests,
        AgwMessage? status,
        Func<IServiceProvider, CancellationToken, Task>? updateCheckpoint,
        CancellationToken cancellationToken
    )
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            _failure?.Throw();
            await FlushCoreAsync(cancellationToken).ConfigureAwait(false);
            var committed = await _writeGuard
                .RunAsync(
                    async (services, token) =>
                    {
                        if (updateCheckpoint != null)
                            await updateCheckpoint(services, token).ConfigureAwait(false);
                        var store = services.GetRequiredService<DurableExecutionStore>();
                        var snapshot = await store.GetAsync(_lease.TurnId, token).ConfigureAwait(false);
                        var existing = snapshot
                            .PendingInteractionDetails.Select(item => item.Request.InteractionId)
                            .ToHashSet(StringComparer.Ordinal);
                        await store.AddPendingAsync(_lease.TurnId, requests, token).ConfigureAwait(false);
                        var messages = requests
                            .Where(item => !existing.Contains(item.Request.InteractionId))
                            .Select(item =>
                                InteractionMessageMapper.Create(
                                    item.Request,
                                    Guid.CreateVersion7().ToString("N"),
                                    _lease.TurnId,
                                    snapshot.Manifest.StreamingScopeId ?? _lease.TurnId.ToString("D")
                                )
                            )
                            .ToList();
                        if (messages.Count == 0)
                            return [];
                        if (status != null)
                            messages.Insert(0, status);
                        return await DurableExecutionEvents
                            .AppendAsync(
                                services.GetRequiredService<IAgentsDbContext>(),
                                services.GetRequiredService<IDurableExecutionEventSequence>(),
                                _lease.TurnId,
                                _lease.Epoch,
                                _segmentIndex,
                                messages.Select(PendingExecutionEvent.Create).ToArray(),
                                lookupCommitted: false,
                                token
                            )
                            .ConfigureAwait(false);
                    },
                    cancellationToken
                )
                .ConfigureAwait(false);
            if (committed.Count > 0)
            {
                _broadcast.PublishCommitted(committed);
                _onInteractions?.Invoke(committed);
                await _eventLog.PublishAsync(_lease.TurnId, committed, CancellationToken.None).ConfigureAwait(false);
            }
        }
        finally
        {
            _gate.Release();
        }
    }

    private async Task FlushCoreAsync(CancellationToken cancellationToken)
    {
        if (_pending.Count == 0)
            return;
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, _ownershipLost);
        var batch = _pending.ToArray();
        // 失败的批次保持原事件 ID，重试时查询已提交的部分并返回原序号；第一次提交不需要这次查询。
        // A failed batch keeps its event IDs, so a retry reads any committed part and returns its original sequences; a first attempt skips that read.
        var lookupCommitted = _attempted;
        _attempted = true;
        var committed = await _writeGuard
            .RunAsync(
                (services, token) =>
                    DurableExecutionEvents.AppendAsync(
                        services.GetRequiredService<IAgentsDbContext>(),
                        services.GetRequiredService<IDurableExecutionEventSequence>(),
                        _lease.TurnId,
                        _lease.Epoch,
                        _segmentIndex,
                        batch,
                        lookupCommitted,
                        token
                    ),
                linked.Token
            )
            .ConfigureAwait(false);
        _attempted = false;
        _pending.Clear();
        _flushAt = null;
        _broadcast.PublishCommitted(committed);
        await _eventLog.PublishAsync(_lease.TurnId, committed, CancellationToken.None).ConfigureAwait(false);
    }

    private async Task RunTimerAsync()
    {
        var token = _stop.Token;
        try
        {
            while (true)
            {
                await _signal.WaitAsync(token).ConfigureAwait(false);
                while (true)
                {
                    await _gate.WaitAsync(token).ConfigureAwait(false);
                    TimeSpan delay;
                    try
                    {
                        if (_flushAt == null)
                            break;
                        delay = _flushAt.Value - _clock.GetUtcNow();
                        if (delay <= TimeSpan.Zero)
                        {
                            await FlushCoreAsync(token).ConfigureAwait(false);
                            continue;
                        }
                    }
                    finally
                    {
                        _gate.Release();
                    }

                    await Task.Delay(delay, _clock, token).ConfigureAwait(false);
                }
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception exception)
        {
            _failure = ExceptionDispatchInfo.Capture(exception);
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _closed, 1) != 0)
            return;
        try
        {
            await _stop.CancelAsync().ConfigureAwait(false);
            await _timer.ConfigureAwait(false);
            if (!_ownershipLost.IsCancellationRequested)
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30), _clock);
                await FlushAsync(timeout.Token).ConfigureAwait(false);
            }
        }
        finally
        {
            _pending.Clear();
            _stop.Dispose();
        }
    }

    /// <summary>
    /// interaction-request 与结束消息在状态提交的同一事务中写入，客户端不会回答尚未保存的请求。
    /// interaction-request and finish messages are written in the transaction that commits the state, so clients never answer an unsaved request.
    /// </summary>
    private static bool IsCommittedWithState(AgwMessage message) =>
        AgwMessageClassifier.IsInteractionRequest(message) || AgwMessageClassifier.IsTurnFinished(message);
}
