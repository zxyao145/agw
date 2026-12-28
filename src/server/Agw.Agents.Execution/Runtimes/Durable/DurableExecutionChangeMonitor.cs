using System.Data.Common;
using Agw.Agents.Application.Persistence;
using Agw.Shared.Runtime;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Runtimes.Durable;

internal sealed class DurableExecutionChangeMonitor : BackgroundService
{
    private const int MaxPendingConversations = 1024;
    private static readonly TimeSpan ReconnectInterval = TimeSpan.FromSeconds(1);
    private static readonly TimeSpan ReconcileInterval = TimeSpan.FromSeconds(2);
    private readonly IDurableExecutionChangeSource _source;
    private readonly IServerInitializationState _initialization;
    private readonly TimeProvider _timeProvider;
    private readonly ILogger<DurableExecutionChangeMonitor> _logger;
    private readonly DurableSegmentScheduler? _scheduler;
    private readonly Lock _gate = new();
    private readonly Dictionary<Guid, TurnSignal> _turns = [];
    private readonly SemaphoreSlim _discoveryAvailable = new(0, 1);
    private HashSet<Guid> _conversations = [];
    private bool _reconcileAll;
    private int _listening;

    public DurableExecutionChangeMonitor(
        IDurableExecutionChangeSource source,
        IServerInitializationState initialization,
        TimeProvider timeProvider,
        ILogger<DurableExecutionChangeMonitor> logger,
        DurableSegmentScheduler? scheduler = null
    )
    {
        _source = source;
        _initialization = initialization;
        _timeProvider = timeProvider;
        _logger = logger;
        _scheduler = scheduler;
    }

    internal TimeSpan GetPollingInterval(TimeSpan configuredInterval) =>
        Volatile.Read(ref _listening) != 0 && configuredInterval < ReconcileInterval
            ? ReconcileInterval
            : configuredInterval;

    internal WatchedTurn WatchTurn(Guid turnId)
    {
        lock (_gate)
        {
            if (!_turns.TryGetValue(turnId, out var signal))
            {
                signal = new TurnSignal();
                _turns.Add(turnId, signal);
            }
            signal.Readers++;
            return new WatchedTurn(this, turnId, signal);
        }
    }

    internal async Task<IReadOnlySet<Guid>?> WaitForDiscoveriesAsync(
        TimeSpan timeout,
        CancellationToken cancellationToken
    )
    {
        if (!await _discoveryAvailable.WaitAsync(timeout, cancellationToken).ConfigureAwait(false))
            return null;

        lock (_gate)
        {
            var conversations = _reconcileAll ? null : _conversations;
            _reconcileAll = false;
            _conversations = [];
            return conversations;
        }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!_initialization.IsInitialized)
            await Task.Delay(ReconnectInterval, _timeProvider, stoppingToken).ConfigureAwait(false);

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await _source.ListenAsync(() => SetListening(true), OnChange, stoppingToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return;
            }
            catch (Exception exception) when (exception is DbException or IOException or TimeoutException)
            {
                _logger.LogWarning(exception, "Durable execution notifications disconnected.");
            }
            finally
            {
                SetListening(false);
            }

            await Task.Delay(ReconnectInterval, _timeProvider, stoppingToken).ConfigureAwait(false);
        }
    }

    private void SetListening(bool listening)
    {
        var state = listening ? 1 : 0;
        if (Interlocked.Exchange(ref _listening, state) == state)
            return;

        lock (_gate)
        {
            foreach (var signal in _turns.Values)
                signal.Pulse();
            QueueFullReconcile();
        }
        _scheduler?.NotifyWorkAvailable();
    }

    private void OnChange(DurableExecutionChange change)
    {
        if (change.Kind == DurableExecutionChangeKind.EventsCommitted)
        {
            lock (_gate)
            {
                if (_turns.TryGetValue(change.Id, out var signal))
                    signal.Pulse();
            }
            return;
        }

        if (change.Kind == DurableExecutionChangeKind.ConversationAccepted)
        {
            lock (_gate)
                QueueDiscovery(change.Id);
        }
        _scheduler?.NotifyWorkAvailable();
    }

    private void QueueDiscovery(Guid conversationId)
    {
        if (conversationId == Guid.Empty || _conversations.Count >= MaxPendingConversations)
        {
            QueueFullReconcile();
            return;
        }
        if (!_reconcileAll)
            _conversations.Add(conversationId);
        SignalDiscovery();
    }

    private void QueueFullReconcile()
    {
        _reconcileAll = true;
        _conversations.Clear();
        SignalDiscovery();
    }

    private void SignalDiscovery()
    {
        if (_discoveryAvailable.CurrentCount == 0)
            _discoveryAvailable.Release();
    }

    private void ReleaseTurn(Guid turnId, TurnSignal signal)
    {
        lock (_gate)
        {
            if (--signal.Readers == 0)
                _turns.Remove(turnId);
        }
    }

    internal sealed class TurnSignal
    {
        private TaskCompletionSource _next = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public int Readers { get; set; }
        public Task Changed => Volatile.Read(ref _next).Task;

        public void Pulse() =>
            Interlocked
                .Exchange(ref _next, new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously))
                .TrySetResult();
    }

    internal sealed class WatchedTurn : IDisposable
    {
        private DurableExecutionChangeMonitor? _monitor;
        private readonly Guid _turnId;
        private readonly TurnSignal _signal;

        internal WatchedTurn(DurableExecutionChangeMonitor monitor, Guid turnId, TurnSignal signal)
        {
            _monitor = monitor;
            _turnId = turnId;
            _signal = signal;
        }

        public Task Changed => _signal.Changed;

        public void Dispose() => Interlocked.Exchange(ref _monitor, null)?.ReleaseTurn(_turnId, _signal);
    }
}
