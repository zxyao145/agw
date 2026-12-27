using System.Security.Claims;
using System.Threading.Channels;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Steering;
using Agw.Auth.Contracts;
using Agw.Projects.Contracts.History;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Turns;

internal sealed class ConversationBroadcast
{
    private static readonly IComparer<ConversationTurnSnapshot> TurnOrder = Comparer<ConversationTurnSnapshot>.Create(
        static (left, right) =>
        {
            var sequence = left.FirstSequence.CompareTo(right.FirstSequence);
            return sequence != 0 ? sequence : left.TurnId.CompareTo(right.TurnId);
        }
    );

    private readonly string _userId;
    private readonly Guid _conversationId;
    private readonly IConversationGroup _group;
    private readonly IServiceScopeFactory _scopeFactory;
    private readonly ITurnOutputSource _outputSource;
    private readonly ILogger<ConversationBroadcast> _logger;
    private readonly bool _waitForDiscovery;
    private readonly SemaphoreSlim _deliveryGate = new(1, 1);
    private readonly SemaphoreSlim _turnTransitionGate = new(1, 1);
    private readonly object _turnGate = new();
    private readonly HashSet<Guid> _queuedTurnIds = [];
    private readonly HashSet<Guid> _knownLatestTurnIds = [];
    private readonly SortedSet<ConversationTurnSnapshot> _pendingTurns = new(TurnOrder);
    private readonly Dictionary<Guid, long> _turnHighWaters = [];
    private readonly Channel<bool> _turnAvailable = Channel.CreateBounded<bool>(
        new BoundedChannelOptions(1)
        {
            SingleReader = true,
            SingleWriter = false,
            FullMode = BoundedChannelFullMode.DropWrite,
        }
    );
    private readonly Dictionary<string, Subscriber> _subscribers = new(StringComparer.Ordinal);
    private readonly object _readerGate = new();
    private long? _latestFirstSequence;
    private DateTimeOffset? _latestStartedAt;
    private bool _discoveryInitialized;
    private int _subscriberCount;
    private Guid? _currentTurnId;
    private long _currentTurnFirstSequence;
    private long _currentTurnHighWater;
    private long _lastSentSequence;
    private long _lastGroupSequenceSent;
    private bool _readerStarted;
    private bool _currentTurnFinished;
    private long _lastAttemptedSequence;
    private Task? _readerTask;
    private CancellationTokenSource? _readerCancellation;

    public ConversationBroadcast(
        string userId,
        Guid conversationId,
        IConversationGroup group,
        IServiceScopeFactory scopeFactory,
        ITurnOutputSource outputSource,
        ILogger<ConversationBroadcast> logger,
        bool waitForDiscovery
    )
    {
        _userId = userId;
        _conversationId = conversationId;
        _group = group;
        _scopeFactory = scopeFactory;
        _outputSource = outputSource;
        _logger = logger;
        _waitForDiscovery = waitForDiscovery;
    }

    public int SubscriberCount => Volatile.Read(ref _subscriberCount);

    public async Task<ConversationSubscription> SubscribeAsync(
        string connectionId,
        IExecutionMessageSink sink,
        ConversationResume? resume,
        Func<Guid, CancellationToken, Task<IReadOnlyList<string>>> onTurnStartedAsync,
        Func<Guid, CancellationToken, Task> onTurnFinishedAsync,
        CancellationToken cancellationToken
    )
    {
        var resumeSequence = resume is null ? 0 : ConversationResume.ParseCursor(resume.Cursor);
        await _turnTransitionGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await _deliveryGate.WaitAsync(cancellationToken).ConfigureAwait(false);
            var completed = false;
            try
            {
                using var owner = PushUser(_userId);
                try
                {
                    await RemoveSubscriberAsync(connectionId, CancellationToken.None).ConfigureAwait(false);

                    var latestTurns = await ReadLatestAsync(cancellationToken).ConfigureAwait(false);
                    var activeTurn = FindActiveTurn(latestTurns);
                    var initializeDiscovery = InitializeDiscovery(latestTurns);
                    foreach (var turn in latestTurns)
                        RememberTurnHighWater(turn.TurnId, 0);

                    if (resume is not null && resume.TurnId != activeTurn?.TurnId)
                    {
                        await RunOutsideDeliveryGateAsync(async () =>
                            {
                                await ReplayTerminalTurnAsync(resume.TurnId, resumeSequence, sink, cancellationToken)
                                    .ConfigureAwait(false);
                                return true;
                            })
                            .ConfigureAwait(false);
                    }

                    if (activeTurn is null)
                    {
                        await ReplayQuestionsAsync(sink, cancellationToken);
                        var drainingTurnId = _currentTurnFinished ? null : _currentTurnId;
                        var subscriber = new Subscriber(
                            connectionId,
                            sink,
                            _currentTurnId,
                            _currentTurnFirstSequence,
                            _lastSentSequence,
                            onTurnStartedAsync,
                            onTurnFinishedAsync
                        );
                        subscriber.DeferredTurnId = drainingTurnId;
                        _subscribers.Add(connectionId, subscriber);
                        Volatile.Write(ref _subscriberCount, _subscribers.Count);
                        if (drainingTurnId is null)
                            await JoinGroupAsync(subscriber, cancellationToken).ConfigureAwait(false);
                        StartReaderIfNeeded();
                        completed = true;
                        return new ConversationSubscription(null, 0, []);
                    }

                    var afterSequence =
                        resume is { TurnId: var resumeTurnId } && resumeTurnId == activeTurn.TurnId
                            ? resumeSequence
                            : 0;
                    var highWater = await _outputSource
                        .GetLastSequenceAsync(activeTurn.TurnId, _userId, cancellationToken)
                        .ConfigureAwait(false);
                    var hasOutput = highWater is not null;
                    var availableSequence = highWater ?? 0;
                    RememberTurnHighWater(activeTurn.TurnId, availableSequence);
                    if (IsActive(activeTurn.Status) && (_waitForDiscovery ? initializeDiscovery : hasOutput))
                        QueueTurn(activeTurn);

                    var replayThrough = availableSequence;
                    if (_currentTurnId == activeTurn.TurnId)
                        replayThrough = Math.Max(replayThrough, _lastGroupSequenceSent);
                    var replay = (Sequence: afterSequence, Finished: false);
                    if (afterSequence < replayThrough)
                    {
                        replay = await RunOutsideDeliveryGateAsync(() =>
                                ReplayThroughAsync(
                                    sink,
                                    activeTurn.TurnId,
                                    afterSequence,
                                    replayThrough,
                                    cancellationToken
                                )
                            )
                            .ConfigureAwait(false);
                    }

                    if (!replay.Finished)
                    {
                        var finalHighWater = await _outputSource
                            .GetLastSequenceAsync(activeTurn.TurnId, _userId, cancellationToken)
                            .ConfigureAwait(false);
                        var finalReplayThrough = finalHighWater ?? 0;
                        if (_currentTurnId == activeTurn.TurnId)
                            finalReplayThrough = Math.Max(finalReplayThrough, _lastGroupSequenceSent);
                        RememberTurnHighWater(activeTurn.TurnId, finalHighWater ?? 0);
                        if (replay.Sequence < finalReplayThrough)
                            replay = await ReplayThroughAsync(
                                    sink,
                                    activeTurn.TurnId,
                                    replay.Sequence,
                                    finalReplayThrough,
                                    cancellationToken
                                )
                                .ConfigureAwait(false);
                    }

                    await ReplayQuestionsAsync(sink, cancellationToken);
                    if (replay.Finished)
                    {
                        var finishedSubscriber = new Subscriber(
                            connectionId,
                            sink,
                            activeTurn.TurnId,
                            activeTurn.FirstSequence,
                            replay.Sequence,
                            onTurnStartedAsync,
                            onTurnFinishedAsync
                        )
                        {
                            DeferredTurnId = activeTurn.TurnId,
                            ParkedForTurn = _currentTurnId != activeTurn.TurnId,
                        };
                        _subscribers.Add(connectionId, finishedSubscriber);
                        Volatile.Write(ref _subscriberCount, _subscribers.Count);
                        if (_currentTurnId == activeTurn.TurnId && _currentTurnFinished)
                        {
                            finishedSubscriber.TurnId = null;
                            finishedSubscriber.FirstSequence = 0;
                            finishedSubscriber.Sequence = 0;
                            finishedSubscriber.DeferredTurnId = null;
                            await JoinGroupAsync(finishedSubscriber, cancellationToken).ConfigureAwait(false);
                        }
                        StartReaderIfNeeded();
                        completed = true;
                        return new ConversationSubscription(null, 0, []);
                    }

                    var activeSequence = Math.Max(afterSequence, replay.Sequence);
                    var awaitDiscovery =
                        _currentTurnId != activeTurn.TurnId
                        && !IsQueued(activeTurn.TurnId)
                        && (_waitForDiscovery || !hasOutput);
                    var activeSubscriber = new Subscriber(
                        connectionId,
                        sink,
                        activeTurn.TurnId,
                        activeTurn.FirstSequence,
                        activeSequence,
                        onTurnStartedAsync,
                        onTurnFinishedAsync
                    );
                    activeSubscriber.ParkedForTurn = awaitDiscovery || _currentTurnId != activeTurn.TurnId;
                    _subscribers.Add(connectionId, activeSubscriber);
                    Volatile.Write(ref _subscriberCount, _subscribers.Count);
                    activeSubscriber.TrackedTurnId = activeTurn.TurnId;
                    var pendingInteractionIds = await onTurnStartedAsync(activeTurn.TurnId, cancellationToken)
                        .ConfigureAwait(false);

                    if (!awaitDiscovery && (_currentTurnId is null || _currentTurnFinished))
                        await StartTurnAsync(activeTurn, cancellationToken).ConfigureAwait(false);
                    else if (!awaitDiscovery && _currentTurnId == activeTurn.TurnId && !_readerStarted)
                        InitializeReaderPosition(activeTurn.TurnId);

                    var throughSequence = activeSubscriber.Sequence;
                    if (!awaitDiscovery && _currentTurnId == activeTurn.TurnId)
                        throughSequence = await AlignSubscriberAsync(activeSubscriber, cancellationToken)
                            .ConfigureAwait(false);

                    StartReaderIfNeeded();
                    completed = true;
                    return new ConversationSubscription(activeTurn.TurnId, throughSequence, pendingInteractionIds);
                }
                finally
                {
                    if (!completed)
                        await RemoveSubscriberAsync(connectionId, CancellationToken.None).ConfigureAwait(false);
                }
            }
            finally
            {
                _deliveryGate.Release();
            }
        }
        finally
        {
            _turnTransitionGate.Release();
        }
    }

    // 卡片状态独立于轮次游标，订阅和更新不能交错。Card updates are outside the turn cursor and must not race subscription.
    public async Task PublishQuestionAsync(AsyncQuestionCard card)
    {
        await _turnTransitionGate.WaitAsync();
        try
        {
            await _deliveryGate.WaitAsync();
            try
            {
                var message = AsyncQuestionDelivery.CreateUpdate(_conversationId, card);
                await _group.WriteAsync(message, CancellationToken.None);
                foreach (var subscriber in _subscribers.Values)
                    if (!subscriber.Joined)
                        await subscriber.Sink.WriteAsync(message, CancellationToken.None);
            }
            finally
            {
                _deliveryGate.Release();
            }
        }
        finally
        {
            _turnTransitionGate.Release();
        }
    }

    private async Task ReplayQuestionsAsync(IExecutionMessageSink sink, CancellationToken cancellationToken)
    {
        if (_waitForDiscovery)
            return;
        await using var scope = _scopeFactory.CreateAsyncScope();
        var cards = await scope
            .ServiceProvider.GetRequiredService<IConversationTurnStore>()
            .ListAsyncQuestionsAsync(_conversationId, cancellationToken);
        foreach (var card in cards)
            await sink.WriteAsync(AsyncQuestionDelivery.CreateUpdate(_conversationId, card), cancellationToken);
    }

    public async Task JoinAsync(
        string connectionId,
        IExecutionMessageSink sink,
        Func<Guid, CancellationToken, Task<IReadOnlyList<string>>> onTurnStartedAsync,
        Func<Guid, CancellationToken, Task> onTurnFinishedAsync,
        CancellationToken cancellationToken
    )
    {
        using var owner = PushUser(_userId);
        await _turnTransitionGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await _deliveryGate.WaitAsync(cancellationToken).ConfigureAwait(false);
            var completed = false;
            try
            {
                if (_subscribers.ContainsKey(connectionId))
                {
                    completed = true;
                    return;
                }

                var latestTurns = await ReadLatestAsync(cancellationToken).ConfigureAwait(false);
                InitializeDiscovery(latestTurns);

                var subscriber = new Subscriber(
                    connectionId,
                    sink,
                    _currentTurnId,
                    _currentTurnFirstSequence,
                    _lastSentSequence,
                    onTurnStartedAsync,
                    onTurnFinishedAsync
                );
                _subscribers.Add(connectionId, subscriber);
                Volatile.Write(ref _subscriberCount, _subscribers.Count);
                var activeTurn = FindActiveTurn(latestTurns);
                if (activeTurn is { } currentTurn && currentTurn.TurnId == _currentTurnId)
                {
                    subscriber.TrackedTurnId = currentTurn.TurnId;
                    await onTurnStartedAsync(currentTurn.TurnId, cancellationToken).ConfigureAwait(false);
                }
                await JoinGroupAsync(subscriber, cancellationToken).ConfigureAwait(false);
                StartReaderIfNeeded();
                completed = true;
            }
            finally
            {
                if (!completed && _subscribers.ContainsKey(connectionId))
                    await RemoveSubscriberAsync(connectionId, CancellationToken.None).ConfigureAwait(false);
                _deliveryGate.Release();
            }
        }
        finally
        {
            _turnTransitionGate.Release();
        }
    }

    public async Task UnsubscribeAsync(string connectionId, CancellationToken cancellationToken)
    {
        using var owner = PushUser(_userId);
        await _turnTransitionGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await _deliveryGate.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                await RemoveSubscriberAsync(connectionId, cancellationToken).ConfigureAwait(false);
            }
            finally
            {
                _deliveryGate.Release();
            }
        }
        finally
        {
            _turnTransitionGate.Release();
        }
    }

    public Task TurnAcceptedAsync(ConversationTurnSnapshot turn)
    {
        if (!_waitForDiscovery)
        {
            QueueTurn(turn);
            StartReaderIfNeeded();
        }
        return Task.CompletedTask;
    }

    public Task TurnDiscoveredAsync(IReadOnlyList<ConversationTurnSnapshot> turns)
    {
        var queued = false;
        lock (_turnGate)
        {
            foreach (var turn in turns.OrderBy(turn => turn.FirstSequence).ThenBy(turn => turn.TurnId))
            {
                RememberStartedAtUnderLock(turn.StartedAt);
                RememberDiscoveredTurnUnderLock(turn);
                _turnHighWaters.TryAdd(turn.TurnId, 0);
                if (_queuedTurnIds.Add(turn.TurnId))
                {
                    _pendingTurns.Add(turn);
                    queued = true;
                }
            }
        }

        if (queued)
            _turnAvailable.Writer.TryWrite(true);
        StartReaderIfNeeded();
        return Task.CompletedTask;
    }

    public ConversationDiscoveryMark? GetDiscoveryMark()
    {
        if (SubscriberCount == 0)
            return null;

        lock (_turnGate)
        {
            if (!_discoveryInitialized)
                return null;

            return new ConversationDiscoveryMark(
                _userId,
                new ConversationTurnMark(_conversationId, _latestFirstSequence ?? 0, _latestStartedAt),
                _knownLatestTurnIds.ToArray()
            );
        }
    }

    private async Task<IReadOnlyList<ConversationTurnSnapshot>> ReadLatestAsync(CancellationToken cancellationToken)
    {
        using var userScope = PushUser(_userId);
        await using var scope = _scopeFactory.CreateAsyncScope();
        return await scope
            .ServiceProvider.GetRequiredService<IConversationTurnStore>()
            .ListLatestAsync(_conversationId, cancellationToken)
            .ConfigureAwait(false);
    }

    private async Task<ConversationTurnSnapshot?> ReadTurnAsync(Guid turnId, CancellationToken cancellationToken)
    {
        using var userScope = PushUser(_userId);
        await using var scope = _scopeFactory.CreateAsyncScope();
        var turn = await scope
            .ServiceProvider.GetRequiredService<IConversationTurnStore>()
            .GetAsync(turnId, cancellationToken)
            .ConfigureAwait(false);
        return turn?.ConversationId == _conversationId ? turn : null;
    }

    private async Task<bool> IsSupersededAsync(Guid turnId, CancellationToken cancellationToken)
    {
        using var userScope = PushUser(_userId);
        await using var scope = _scopeFactory.CreateAsyncScope();
        return await scope
            .ServiceProvider.GetRequiredService<IConversationTurnStore>()
            .IsSupersededAsync(turnId, cancellationToken)
            .ConfigureAwait(false);
    }

    private async Task ReplayTerminalTurnAsync(
        Guid turnId,
        long afterSequence,
        IExecutionMessageSink sink,
        CancellationToken cancellationToken
    )
    {
        var turn = await ReadTurnAsync(turnId, cancellationToken).ConfigureAwait(false);
        if (turn is null || IsActive(turn.Status))
            return;

        var highWater = await _outputSource
            .GetLastSequenceAsync(turnId, _userId, cancellationToken)
            .ConfigureAwait(false);
        if (highWater is null || highWater == 0 && afterSequence == 0)
        {
            await WriteFinishedToSinkAsync(turn, turnId, afterSequence, sink, cancellationToken).ConfigureAwait(false);
            return;
        }

        if (afterSequence >= highWater)
            return;

        var replay = await ReplayThroughAsync(sink, turnId, afterSequence, highWater.Value, cancellationToken)
            .ConfigureAwait(false);
        if (replay.Finished || !IsTerminal(turn.Status))
            return;

        await WriteFinishedToSinkAsync(
                turn,
                turnId,
                Math.Max(replay.Sequence, highWater.Value),
                sink,
                cancellationToken
            )
            .ConfigureAwait(false);
    }

    private async Task WriteFinishedToSinkAsync(
        ConversationTurnSnapshot turn,
        Guid turnId,
        long throughSequence,
        IExecutionMessageSink sink,
        CancellationToken cancellationToken
    )
    {
        var finish = TurnBroadcast.Stamp(CreateFinished(turn), turnId, checked(throughSequence + 1));
        finish = await MarkLifecycleSupersededAsync(finish, turnId, cancellationToken).ConfigureAwait(false);
        await sink.WriteAsync(finish, cancellationToken).ConfigureAwait(false);
    }

    private async Task<string[]> TrackTurnAsync(Subscriber subscriber, Guid turnId, CancellationToken cancellationToken)
    {
        if (subscriber.TrackedTurnId == turnId)
            return [];

        subscriber.TrackedTurnId = turnId;
        return [.. await subscriber.OnTurnStartedAsync(turnId, cancellationToken).ConfigureAwait(false)];
    }

    private async Task StartTurnAsync(ConversationTurnSnapshot turn, CancellationToken cancellationToken)
    {
        var previousTurnFinished = _currentTurnFinished;
        _currentTurnId = turn.TurnId;
        _currentTurnFirstSequence = turn.FirstSequence;
        _currentTurnHighWater = GetTurnHighWater(turn.TurnId);
        RemoveTurnHighWater(turn.TurnId);
        _lastSentSequence = 0;
        _lastGroupSequenceSent = 0;
        _readerStarted = false;
        _currentTurnFinished = false;

        foreach (var subscriber in _subscribers.Values)
        {
            if (subscriber.TurnId == turn.TurnId)
            {
                subscriber.ParkedForTurn = false;
                continue;
            }

            if (subscriber.ParkedForTurn)
            {
                if (subscriber.Joined)
                    await LeaveGroupAsync(subscriber, cancellationToken).ConfigureAwait(false);
                continue;
            }

            if (!previousTurnFinished && IsAfter(subscriber, turn))
            {
                if (subscriber.Joined)
                    await LeaveGroupAsync(subscriber, cancellationToken).ConfigureAwait(false);
                continue;
            }

            subscriber.TurnId = turn.TurnId;
            subscriber.FirstSequence = turn.FirstSequence;
            subscriber.Sequence = 0;
        }

        InitializeReaderPosition(turn.TurnId);
        foreach (var subscriber in _subscribers.Values)
        {
            if (subscriber.TurnId == turn.TurnId && subscriber.Sequence == _lastSentSequence)
                await JoinGroupAsync(subscriber, cancellationToken).ConfigureAwait(false);
            else if (subscriber.Joined)
                await LeaveGroupAsync(subscriber, cancellationToken).ConfigureAwait(false);
        }
    }

    private void InitializeReaderPosition(Guid turnId)
    {
        if (_readerStarted || _currentTurnId != turnId)
            return;

        var positions = _subscribers
            .Values.Where(subscriber => subscriber.TurnId == turnId)
            .Select(subscriber => Math.Min(subscriber.Sequence, _currentTurnHighWater))
            .ToArray();
        if (positions.Length > 0)
            _lastSentSequence = positions.Min();
    }

    private async Task<long> AlignSubscriberAsync(Subscriber subscriber, CancellationToken cancellationToken)
    {
        if (subscriber.Sequence < _lastSentSequence)
        {
            await ReplayThroughAsync(
                    subscriber.Sink,
                    subscriber.TurnId!.Value,
                    subscriber.Sequence,
                    _lastSentSequence,
                    cancellationToken
                )
                .ConfigureAwait(false);
            subscriber.Sequence = _lastSentSequence;
        }

        if (subscriber.Sequence == _lastSentSequence)
            await JoinGroupAsync(subscriber, cancellationToken).ConfigureAwait(false);

        return subscriber.Sequence;
    }

    private async Task<TResult> RunOutsideDeliveryGateAsync<TResult>(Func<Task<TResult>> action)
    {
        _deliveryGate.Release();
        try
        {
            return await action().ConfigureAwait(false);
        }
        finally
        {
            await _deliveryGate.WaitAsync(CancellationToken.None).ConfigureAwait(false);
        }
    }

    private async Task<(long Sequence, bool Finished)> ReplayThroughAsync(
        IExecutionMessageSink sink,
        Guid turnId,
        long afterSequence,
        long throughSequence,
        CancellationToken cancellationToken
    )
    {
        var sequence = afterSequence;
        var finished = false;
        if (afterSequence >= throughSequence)
            return (sequence, finished);

        await foreach (
            var entry in _outputSource
                .ReadAsync(turnId, _userId, afterSequence, cancellationToken)
                .ConfigureAwait(false)
        )
        {
            if (entry.Sequence > throughSequence)
                break;
            if (entry.Sequence != sequence + 1)
                throw new AgwException(
                    ErrorCodes.AgentExecutionFailed,
                    "Conversation replay output is not contiguous."
                );

            var message = await MarkLifecycleSupersededAsync(entry.Message, turnId, cancellationToken)
                .ConfigureAwait(false);
            await sink.WriteAsync(message, cancellationToken).ConfigureAwait(false);
            sequence = entry.Sequence;
            finished = AgwMessageClassifier.IsTurnFinished(message);
            if (finished || sequence == throughSequence)
                break;
        }

        if (sequence < throughSequence)
            throw new AgwException(
                ErrorCodes.AgentExecutionFailed,
                "Conversation replay ended before reaching its cursor."
            );
        return (sequence, finished);
    }

    private async Task FeedTurnAsync(ConversationTurnSnapshot turn, CancellationToken cancellationToken)
    {
        long afterSequence;
        await _turnTransitionGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await _deliveryGate.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                if (_currentTurnId != turn.TurnId || _currentTurnFinished)
                    await StartTurnAsync(turn, cancellationToken).ConfigureAwait(false);
                else
                    InitializeReaderPosition(turn.TurnId);

                _readerStarted = true;
                afterSequence = _lastSentSequence;
                _logger.LogDebug(
                    "Conversation turn output reader started for {ConversationId} and {TurnId} at {TurnSequence}.",
                    _conversationId,
                    turn.TurnId,
                    afterSequence
                );
            }
            finally
            {
                _deliveryGate.Release();
            }
        }
        finally
        {
            _turnTransitionGate.Release();
        }

        var finished = false;
        var sequence = afterSequence;
        await foreach (
            var entry in _outputSource
                .ReadAsync(turn.TurnId, _userId, afterSequence, cancellationToken)
                .ConfigureAwait(false)
        )
        {
            await _deliveryGate.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                if (_currentTurnId != turn.TurnId || _subscribers.Count == 0)
                    return;

                if (entry.Sequence <= _lastSentSequence)
                    continue;
                if (entry.Sequence != _lastSentSequence + 1)
                    throw new AgwException(
                        ErrorCodes.AgentExecutionFailed,
                        "Conversation turn output is not contiguous."
                    );

                await WriteEntryAsync(entry, cancellationToken).ConfigureAwait(false);
                sequence = entry.Sequence;
                finished = AgwMessageClassifier.IsTurnFinished(entry.Message);
            }
            finally
            {
                _deliveryGate.Release();
            }

            if (finished)
                break;
        }

        if (!finished)
        {
            var currentTurn = await ReadTurnAsync(turn.TurnId, cancellationToken).ConfigureAwait(false);
            if (currentTurn is null || !IsTerminal(currentTurn.Status))
                throw new AgwException(
                    ErrorCodes.AgentExecutionFailed,
                    "Conversation turn output ended before its finish message."
                );

            var highWater = await _outputSource
                .GetLastSequenceAsync(turn.TurnId, _userId, cancellationToken)
                .ConfigureAwait(false);
            var needsFinish =
                highWater is null
                || highWater == 0 && afterSequence == 0
                || highWater is { } availableSequence && afterSequence < availableSequence;
            if (needsFinish)
            {
                if (highWater is { } tail && tail > sequence + 1)
                    throw new AgwException(
                        ErrorCodes.AgentExecutionFailed,
                        "Conversation output ended before its committed tail."
                    );

                var finishSequence =
                    highWater is { } lastSequence && lastSequence > sequence ? lastSequence : checked(sequence + 1);
                var finish = TurnBroadcast.Stamp(CreateFinished(currentTurn), turn.TurnId, finishSequence);
                await _deliveryGate.WaitAsync(cancellationToken).ConfigureAwait(false);
                try
                {
                    await WriteEntryAsync(new TurnBroadcastEntry(finishSequence, finish), cancellationToken)
                        .ConfigureAwait(false);
                }
                finally
                {
                    _deliveryGate.Release();
                }
            }
            else if (sequence < highWater)
            {
                throw new AgwException(
                    ErrorCodes.AgentExecutionFailed,
                    "Conversation output ended before its committed tail."
                );
            }

            finished = true;
        }

        await _deliveryGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (_currentTurnId == turn.TurnId)
            {
                _currentTurnFinished = true;
                _readerStarted = false;
                foreach (var subscriber in _subscribers.Values)
                {
                    if (subscriber.DeferredTurnId != turn.TurnId)
                        continue;

                    subscriber.DeferredTurnId = null;
                    subscriber.TurnId = null;
                    subscriber.FirstSequence = 0;
                    subscriber.Sequence = 0;
                    await JoinGroupAsync(subscriber, cancellationToken).ConfigureAwait(false);
                }
                _logger.LogDebug(
                    "Conversation turn output reader finished for {ConversationId}, {TurnId}, and {TurnSequence}.",
                    _conversationId,
                    turn.TurnId,
                    _lastSentSequence
                );
            }
        }
        finally
        {
            _deliveryGate.Release();
        }
    }

    private async Task WriteEntryAsync(TurnBroadcastEntry entry, CancellationToken cancellationToken)
    {
        var message = entry.Message;
        var isStarted = AgwMessageClassifier.IsTurnStart(message);
        var isFinished = AgwMessageClassifier.IsTurnFinished(message);
        var turnId = _currentTurnId!.Value;

        if (isStarted)
        {
            foreach (var subscriber in _subscribers.Values)
            {
                if (subscriber.TurnId == turnId)
                    await TrackTurnAsync(subscriber, turnId, cancellationToken).ConfigureAwait(false);
            }
        }

        if (isFinished)
        {
            foreach (var subscriber in _subscribers.Values)
            {
                if (subscriber.TrackedTurnId != turnId)
                    continue;

                subscriber.TrackedTurnId = null;
                await subscriber.OnTurnFinishedAsync(turnId, cancellationToken).ConfigureAwait(false);
            }
        }

        message = await MarkLifecycleSupersededAsync(message, turnId, cancellationToken).ConfigureAwait(false);
        _lastAttemptedSequence = entry.Sequence;
        await _group.WriteAsync(message, cancellationToken).ConfigureAwait(false);
        _lastSentSequence = entry.Sequence;
        _lastGroupSequenceSent = entry.Sequence;
        foreach (var subscriber in _subscribers.Values)
        {
            if (subscriber.Joined && subscriber.TurnId == turnId && subscriber.Sequence < entry.Sequence)
                subscriber.Sequence = entry.Sequence;
        }

        foreach (var subscriber in _subscribers.Values)
        {
            if (
                !subscriber.Joined
                && subscriber.TurnId == turnId
                && subscriber.Sequence == _lastSentSequence
                && subscriber.DeferredTurnId != turnId
            )
                await JoinGroupAsync(subscriber, cancellationToken).ConfigureAwait(false);
        }

        if (isFinished)
            _currentTurnFinished = true;
    }

    private async Task<AgwMessage> MarkLifecycleSupersededAsync(
        AgwMessage message,
        Guid turnId,
        CancellationToken cancellationToken
    )
    {
        if (!AgwMessageClassifier.IsTurnStart(message) && !AgwMessageClassifier.IsTurnFinished(message))
            return message;

        return await IsSupersededAsync(turnId, cancellationToken).ConfigureAwait(false)
            ? TurnMessageFactory.MarkSuperseded(message)
            : message;
    }

    private async Task JoinGroupAsync(Subscriber subscriber, CancellationToken cancellationToken)
    {
        if (subscriber.Joined)
            return;

        subscriber.Joined = true;
        await _group.AddAsync(subscriber.ConnectionId, cancellationToken).ConfigureAwait(false);
    }

    private async Task LeaveGroupAsync(Subscriber subscriber, CancellationToken cancellationToken)
    {
        if (!subscriber.Joined)
            return;

        await _group.RemoveAsync(subscriber.ConnectionId, cancellationToken).ConfigureAwait(false);
        subscriber.Joined = false;
    }

    private async Task RemoveSubscriberAsync(string connectionId, CancellationToken cancellationToken)
    {
        if (!_subscribers.TryGetValue(connectionId, out var subscriber))
            return;

        await LeaveGroupAsync(subscriber, cancellationToken).ConfigureAwait(false);
        _subscribers.Remove(connectionId);
        Volatile.Write(ref _subscriberCount, _subscribers.Count);
        if (subscriber.TrackedTurnId is { } turnId)
        {
            subscriber.TrackedTurnId = null;
            await subscriber.OnTurnFinishedAsync(turnId, cancellationToken).ConfigureAwait(false);
        }

        if (_subscribers.Count != 0)
            return;

        StopReader();
        lock (_turnGate)
        {
            _pendingTurns.Clear();
            _queuedTurnIds.Clear();
        }
        while (_turnAvailable.Reader.TryRead(out _)) { }
        _currentTurnId = null;
        _currentTurnFirstSequence = 0;
        _currentTurnHighWater = 0;
        _lastSentSequence = 0;
        _lastGroupSequenceSent = 0;
        _readerStarted = false;
        _currentTurnFinished = false;
    }

    private bool InitializeDiscovery(IReadOnlyList<ConversationTurnSnapshot> turns)
    {
        lock (_turnGate)
        {
            foreach (var turn in turns)
                RememberStartedAtUnderLock(turn.StartedAt);

            if (_discoveryInitialized)
                return false;

            foreach (var turn in turns)
                RememberDiscoveredTurnUnderLock(turn);
            _discoveryInitialized = true;
            return true;
        }
    }

    private void RememberDiscoveredTurnUnderLock(ConversationTurnSnapshot turn)
    {
        if (_latestFirstSequence is null || turn.FirstSequence > _latestFirstSequence)
        {
            _latestFirstSequence = turn.FirstSequence;
            _knownLatestTurnIds.Clear();
            _knownLatestTurnIds.Add(turn.TurnId);
        }
        else if (turn.FirstSequence == _latestFirstSequence)
        {
            _knownLatestTurnIds.Add(turn.TurnId);
        }
    }

    private void RememberStartedAtUnderLock(DateTimeOffset startedAt)
    {
        if (_latestStartedAt is null || startedAt > _latestStartedAt.Value)
            _latestStartedAt = startedAt;
    }

    private void RememberTurnHighWater(Guid turnId, long highWater)
    {
        lock (_turnGate)
            _turnHighWaters[turnId] = highWater;
    }

    private long GetTurnHighWater(Guid turnId)
    {
        lock (_turnGate)
            return _turnHighWaters.GetValueOrDefault(turnId);
    }

    private void RemoveTurnHighWater(Guid turnId)
    {
        lock (_turnGate)
            _turnHighWaters.Remove(turnId);
    }

    private bool IsQueued(Guid turnId)
    {
        lock (_turnGate)
            return _queuedTurnIds.Contains(turnId);
    }

    private static bool IsAfter(Subscriber subscriber, ConversationTurnSnapshot turn)
    {
        if (subscriber.TurnId is not { } subscriberTurnId)
            return false;

        var sequence = subscriber.FirstSequence.CompareTo(turn.FirstSequence);
        return sequence > 0 || sequence == 0 && subscriberTurnId.CompareTo(turn.TurnId) > 0;
    }

    private void QueueTurn(ConversationTurnSnapshot turn)
    {
        lock (_turnGate)
        {
            if (!_queuedTurnIds.Add(turn.TurnId))
                return;

            _pendingTurns.Add(turn);
        }

        _turnAvailable.Writer.TryWrite(true);
    }

    private async Task<ConversationTurnSnapshot> TakeNextTurnAsync(CancellationToken cancellationToken)
    {
        while (true)
        {
            lock (_turnGate)
            {
                if (_pendingTurns.Count > 0)
                {
                    var turn = _pendingTurns.Min!;
                    _pendingTurns.Remove(turn);
                    return turn;
                }
            }

            await _turnAvailable.Reader.ReadAsync(cancellationToken).ConfigureAwait(false);
        }
    }

    private void StartReaderIfNeeded()
    {
        if (SubscriberCount == 0 || !HasPendingTurns())
            return;

        lock (_readerGate)
        {
            if (_readerTask is { IsCompleted: false } || SubscriberCount == 0)
                return;

            _readerCancellation = new CancellationTokenSource();
            var cancellation = _readerCancellation;
            _readerTask = Task.Run(() => RunReaderAsync(cancellation));
        }
    }

    private async Task RunReaderAsync(CancellationTokenSource cancellation)
    {
        using var owner = PushUser(_userId);
        var failed = false;
        ConversationTurnSnapshot? turn = null;
        try
        {
            while (!cancellation.IsCancellationRequested)
            {
                turn = await TakeNextTurnAsync(cancellation.Token).ConfigureAwait(false);
                if (SubscriberCount == 0)
                    return;

                await FeedTurnAsync(turn, cancellation.Token).ConfigureAwait(false);
                lock (_turnGate)
                    _queuedTurnIds.Remove(turn.TurnId);
                turn = null;
            }
        }
        catch (OperationCanceledException) when (cancellation.IsCancellationRequested) { }
        catch (Exception exception)
        {
            failed = true;
            _logger.LogError(
                exception,
                "Conversation broadcast stopped for {ConversationId}, {TurnId}, and {TurnSequence} for user {UserId}.",
                _conversationId,
                turn?.TurnId ?? _currentTurnId,
                _lastAttemptedSequence,
                _userId
            );
        }
        finally
        {
            lock (_readerGate)
            {
                if (ReferenceEquals(_readerCancellation, cancellation))
                {
                    _readerCancellation = null;
                    _readerTask = null;
                    cancellation.Dispose();
                }

                if (!failed && SubscriberCount > 0 && HasPendingTurns())
                    StartReaderIfNeeded();
            }
        }
    }

    private bool HasPendingTurns()
    {
        lock (_turnGate)
            return _pendingTurns.Count > 0;
    }

    private void StopReader()
    {
        lock (_readerGate)
            _readerCancellation?.Cancel();
    }

    private static ConversationTurnSnapshot? FindActiveTurn(IReadOnlyList<ConversationTurnSnapshot> turns) =>
        turns
            .Where(turn => IsActive(turn.Status))
            .OrderBy(turn => turn.FirstSequence)
            .ThenBy(turn => turn.TurnId)
            .LastOrDefault();

    private static bool IsActive(ConversationTurnStatus status) =>
        status is ConversationTurnStatus.Accepted or ConversationTurnStatus.Running;

    private static bool IsTerminal(ConversationTurnStatus status) =>
        status
            is ConversationTurnStatus.Completed
                or ConversationTurnStatus.Failed
                or ConversationTurnStatus.Interrupted;

    private static TurnEnvelope CreateEnvelope(ConversationTurnSnapshot turn) =>
        new(
            turn.TurnId,
            turn.ConversationId,
            turn.TargetId,
            turn.TargetType == ConversationTurnTargetType.Agentflow
                ? AgentRuntimeType.Agentflow
                : AgentRuntimeType.Agent,
            turn.TurnId.ToString("D"),
            turn.AgentflowRevision
        );

    private static AgwMessage CreateFinished(ConversationTurnSnapshot turn)
    {
        var status = turn.Status switch
        {
            ConversationTurnStatus.Completed => AgwTurnStatus.Completed,
            ConversationTurnStatus.Failed => AgwTurnStatus.Failed,
            ConversationTurnStatus.Interrupted => AgwTurnStatus.Interrupted,
            _ => throw new AgwException(ErrorCodes.AgentExecutionFailed, "A terminal turn status is required."),
        };

        return TurnMessageFactory.CreateFinished(CreateEnvelope(turn), status, turn.StepCount, turn.ErrorCode);
    }

    private static IDisposable PushUser(string userId)
    {
        if (
            UserInfoUtil.IsContextActive
            && !string.Equals(UserInfoUtil.RequiredUserId, userId, StringComparison.Ordinal)
        )
        {
            throw new AgwException(ErrorCodes.ResourceNotFound);
        }

        return UserInfoUtil.Push(
            new ClaimsPrincipal(
                new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, userId)], "ConversationBroadcast")
            )
        );
    }

    internal sealed record ConversationDiscoveryMark(
        string UserId,
        ConversationTurnMark Mark,
        IReadOnlyCollection<Guid> KnownTurnIdsAtMaximum
    );

    private sealed class Subscriber
    {
        public Subscriber(
            string connectionId,
            IExecutionMessageSink sink,
            Guid? turnId,
            long firstSequence,
            long sequence,
            Func<Guid, CancellationToken, Task<IReadOnlyList<string>>> onTurnStartedAsync,
            Func<Guid, CancellationToken, Task> onTurnFinishedAsync
        )
        {
            ConnectionId = connectionId;
            Sink = sink;
            TurnId = turnId;
            FirstSequence = firstSequence;
            Sequence = sequence;
            OnTurnStartedAsync = onTurnStartedAsync;
            OnTurnFinishedAsync = onTurnFinishedAsync;
        }

        public string ConnectionId { get; }

        public IExecutionMessageSink Sink { get; }

        public Guid? TurnId { get; set; }

        public long FirstSequence { get; set; }

        public long Sequence { get; set; }

        public bool Joined { get; set; }

        public Guid? TrackedTurnId { get; set; }

        public Guid? DeferredTurnId { get; set; }

        public bool ParkedForTurn { get; set; }

        public Func<Guid, CancellationToken, Task<IReadOnlyList<string>>> OnTurnStartedAsync { get; }

        public Func<Guid, CancellationToken, Task> OnTurnFinishedAsync { get; }
    }
}
