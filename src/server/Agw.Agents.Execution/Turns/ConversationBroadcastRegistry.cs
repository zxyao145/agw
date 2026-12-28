using System.Collections.Concurrent;
using Agw.Agents.Execution.Outbound;
using Agw.Projects.Contracts.History;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Turns;

internal sealed class ConversationBroadcastRegistry
{
    private readonly IServiceScopeFactory _scopeFactory;
    private readonly IConversationGroupFactory _groupFactory;
    private readonly ITurnOutputSource _outputSource;
    private readonly ILoggerFactory _loggerFactory;
    private readonly bool _waitForDiscovery;
    private readonly ConcurrentDictionary<ConversationKey, Entry> _broadcasts = new();

    public ConversationBroadcastRegistry(
        IServiceScopeFactory scopeFactory,
        IConversationGroupFactory groupFactory,
        ITurnOutputSource outputSource,
        ILoggerFactory loggerFactory,
        bool waitForDiscovery = false
    )
    {
        _scopeFactory = scopeFactory;
        _groupFactory = groupFactory;
        _outputSource = outputSource;
        _loggerFactory = loggerFactory;
        _waitForDiscovery = waitForDiscovery;
    }

    public async Task<ConversationSubscription> SubscribeAsync(
        string userId,
        Guid conversationId,
        string connectionId,
        IExecutionMessageSink sink,
        ConversationResume? resume,
        Func<Guid, CancellationToken, Task<IReadOnlyList<string>>> onTurnStartedAsync,
        Func<Guid, CancellationToken, Task> onTurnFinishedAsync,
        CancellationToken cancellationToken
    )
    {
        var key = CreateKey(userId, conversationId);
        while (true)
        {
            var entry = GetOrCreateEntry(key);
            await entry.RegistrationGate.WaitAsync(cancellationToken).ConfigureAwait(false);
            if (!IsCurrentEntry(key, entry))
            {
                entry.RegistrationGate.Release();
                continue;
            }

            var completed = false;
            try
            {
                var result = await entry
                    .Broadcast.SubscribeAsync(
                        connectionId,
                        sink,
                        resume,
                        onTurnStartedAsync,
                        onTurnFinishedAsync,
                        cancellationToken
                    )
                    .ConfigureAwait(false);
                completed = true;
                return result;
            }
            finally
            {
                if (!completed && entry.Broadcast.SubscriberCount == 0)
                    RemoveEntry(key, entry);
                entry.RegistrationGate.Release();
            }
        }
    }

    public async Task JoinAsync(
        string userId,
        Guid conversationId,
        string connectionId,
        IExecutionMessageSink sink,
        Func<Guid, CancellationToken, Task<IReadOnlyList<string>>> onTurnStartedAsync,
        Func<Guid, CancellationToken, Task> onTurnFinishedAsync,
        CancellationToken cancellationToken
    )
    {
        var key = CreateKey(userId, conversationId);
        while (true)
        {
            var entry = GetOrCreateEntry(key);
            await entry.RegistrationGate.WaitAsync(cancellationToken).ConfigureAwait(false);
            if (!IsCurrentEntry(key, entry))
            {
                entry.RegistrationGate.Release();
                continue;
            }

            var completed = false;
            try
            {
                await entry
                    .Broadcast.JoinAsync(connectionId, sink, onTurnStartedAsync, onTurnFinishedAsync, cancellationToken)
                    .ConfigureAwait(false);
                completed = true;
                return;
            }
            finally
            {
                if (!completed && entry.Broadcast.SubscriberCount == 0)
                    RemoveEntry(key, entry);
                entry.RegistrationGate.Release();
            }
        }
    }

    public async Task UnsubscribeAsync(
        string userId,
        Guid conversationId,
        string connectionId,
        CancellationToken cancellationToken
    )
    {
        var key = CreateKey(userId, conversationId);
        if (!_broadcasts.TryGetValue(key, out var entry))
            return;

        await entry.RegistrationGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (!IsCurrentEntry(key, entry))
                return;

            await entry.Broadcast.UnsubscribeAsync(connectionId, cancellationToken).ConfigureAwait(false);
            if (entry.Broadcast.SubscriberCount == 0)
                RemoveEntry(key, entry);
        }
        finally
        {
            entry.RegistrationGate.Release();
        }
    }

    public Task PublishQuestionAsync(string userId, Guid conversationId, AsyncQuestionCard card) =>
        _broadcasts.TryGetValue(CreateKey(userId, conversationId), out var entry)
            ? entry.Broadcast.PublishQuestionAsync(card)
            : Task.CompletedTask;

    public Task TurnAcceptedAsync(
        string userId,
        Guid conversationId,
        ConversationTurnSnapshot turn,
        CancellationToken cancellationToken
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        ValidateTurn(conversationId, turn);
        var key = CreateKey(userId, conversationId);
        return _broadcasts.TryGetValue(key, out var entry)
            ? entry.Broadcast.TurnAcceptedAsync(turn)
            : Task.CompletedTask;
    }

    public Task TurnDiscoveredAsync(
        string userId,
        Guid conversationId,
        IReadOnlyList<ConversationTurnSnapshot> turns,
        CancellationToken cancellationToken
    )
    {
        ArgumentNullException.ThrowIfNull(turns);
        cancellationToken.ThrowIfCancellationRequested();
        foreach (var turn in turns)
            ValidateTurn(conversationId, turn);

        var key = CreateKey(userId, conversationId);
        return _broadcasts.TryGetValue(key, out var entry)
            ? entry.Broadcast.TurnDiscoveredAsync(turns)
            : Task.CompletedTask;
    }

    public IReadOnlyList<ConversationBroadcast.ConversationDiscoveryMark> GetDiscoveryMarks(
        IReadOnlySet<Guid>? conversationIds = null
    ) =>
        _broadcasts
            .Where(pair => conversationIds == null || conversationIds.Contains(pair.Key.ConversationId))
            .Select(pair => pair.Value.Broadcast.GetDiscoveryMark())
            .OfType<ConversationBroadcast.ConversationDiscoveryMark>()
            .ToArray();

    private Entry GetOrCreateEntry(ConversationKey key) =>
        _broadcasts.GetOrAdd(
            key,
            static (conversation, registry) =>
                new Entry(
                    new ConversationBroadcast(
                        conversation.UserId,
                        conversation.ConversationId,
                        registry._groupFactory.Create(conversation.UserId, conversation.ConversationId),
                        registry._scopeFactory,
                        registry._outputSource,
                        registry._loggerFactory.CreateLogger<ConversationBroadcast>(),
                        registry._waitForDiscovery
                    )
                ),
            this
        );

    private bool IsCurrentEntry(ConversationKey key, Entry entry) =>
        _broadcasts.TryGetValue(key, out var current) && ReferenceEquals(current, entry);

    private void RemoveEntry(ConversationKey key, Entry entry) =>
        _broadcasts.TryRemove(new KeyValuePair<ConversationKey, Entry>(key, entry));

    private static ConversationKey CreateKey(string userId, Guid conversationId)
    {
        if (string.IsNullOrWhiteSpace(userId))
            throw new AgwException(ErrorCodes.InvalidParam, "A user ID is required.");
        if (conversationId == Guid.Empty)
            throw new AgwException(ErrorCodes.InvalidParam, "A conversation ID is required.");
        return new ConversationKey(userId, conversationId);
    }

    private static void ValidateTurn(Guid conversationId, ConversationTurnSnapshot turn)
    {
        ArgumentNullException.ThrowIfNull(turn);
        if (turn.ConversationId != conversationId)
            throw new AgwException(ErrorCodes.InvalidParam, "The turn belongs to a different conversation.");
    }

    private sealed record ConversationKey(string UserId, Guid ConversationId);

    private sealed class Entry
    {
        public Entry(ConversationBroadcast broadcast)
        {
            Broadcast = broadcast;
        }

        public SemaphoreSlim RegistrationGate { get; } = new(1, 1);

        public ConversationBroadcast Broadcast { get; }
    }
}
