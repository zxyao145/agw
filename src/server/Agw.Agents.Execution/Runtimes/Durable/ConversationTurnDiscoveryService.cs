using System.Security.Claims;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.Turns;
using Agw.Auth.Contracts;
using Agw.Projects.Contracts.History;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Options;

namespace Agw.Agents.Execution.Runtimes.Durable;

internal sealed class ConversationTurnDiscoveryService : BackgroundService
{
    private readonly ConversationBroadcastRegistry _broadcasts;
    private readonly IServiceScopeFactory _scopeFactory;
    private readonly TimeProvider _timeProvider;
    private readonly TimeSpan _interval;
    private readonly DurableExecutionChangeMonitor? _notifications;

    public ConversationTurnDiscoveryService(
        ConversationBroadcastRegistry broadcasts,
        IServiceScopeFactory scopeFactory,
        TimeProvider timeProvider,
        IOptions<ExecutionRuntimeOptions> options,
        DurableExecutionChangeMonitor? notifications = null
    )
    {
        _broadcasts = broadcasts;
        _scopeFactory = scopeFactory;
        _timeProvider = timeProvider;
        _interval = TimeSpan.FromMilliseconds(options.Value.Distributed.EventStream.ReadPollingMilliseconds);
        _notifications = notifications;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (_notifications == null)
        {
            using var timer = new PeriodicTimer(_interval, _timeProvider);
            while (await timer.WaitForNextTickAsync(stoppingToken))
                await DiscoverAsync(stoppingToken);
            return;
        }

        var reconcileAt = _timeProvider.GetUtcNow();
        while (!stoppingToken.IsCancellationRequested)
        {
            var remaining = reconcileAt - _timeProvider.GetUtcNow();
            var interval = _notifications.GetPollingInterval(_interval);
            var conversationIds =
                remaining <= TimeSpan.Zero
                    ? null
                    : await _notifications.WaitForDiscoveriesAsync(
                        remaining < interval ? remaining : interval,
                        stoppingToken
                    );
            await DiscoverAsync(stoppingToken, conversationIds);
            if (conversationIds == null)
                reconcileAt = _timeProvider.GetUtcNow() + _notifications.GetPollingInterval(_interval);
        }
    }

    internal async Task DiscoverAsync(CancellationToken cancellationToken, IReadOnlySet<Guid>? conversationIds = null)
    {
        if (conversationIds?.Count == 0)
            return;
        foreach (var group in _broadcasts.GetDiscoveryMarks(conversationIds).GroupBy(mark => mark.UserId))
        {
            using var userScope = UserInfoUtil.Push(
                new ClaimsPrincipal(
                    new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, group.Key)], "ConversationTurnDiscovery")
                )
            );
            await using var scope = _scopeFactory.CreateAsyncScope();
            var turns = scope.ServiceProvider.GetRequiredService<IConversationTurnStore>();
            var marks = group.ToDictionary(mark => mark.Mark.ConversationId);
            var discovered = await turns.ListSinceAsync(
                marks.Values.Select(mark => mark.Mark).ToArray(),
                cancellationToken
            );
            var unseen = discovered
                .Where(turn => !marks[turn.ConversationId].KnownTurnIdsAtMaximum.Contains(turn.TurnId))
                .GroupBy(turn => turn.ConversationId);
            foreach (var conversation in unseen)
                await _broadcasts.TurnDiscoveredAsync(
                    group.Key,
                    conversation.Key,
                    conversation.ToArray(),
                    cancellationToken
                );
        }
    }
}
