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

    public ConversationTurnDiscoveryService(
        ConversationBroadcastRegistry broadcasts,
        IServiceScopeFactory scopeFactory,
        TimeProvider timeProvider,
        IOptions<ExecutionRuntimeOptions> options
    )
    {
        _broadcasts = broadcasts;
        _scopeFactory = scopeFactory;
        _timeProvider = timeProvider;
        _interval = TimeSpan.FromMilliseconds(options.Value.Distributed.EventStream.ReadPollingMilliseconds);
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(_interval, _timeProvider);
        while (await timer.WaitForNextTickAsync(stoppingToken))
            await DiscoverAsync(stoppingToken);
    }

    internal async Task DiscoverAsync(CancellationToken cancellationToken)
    {
        foreach (var group in _broadcasts.GetDiscoveryMarks().GroupBy(mark => mark.UserId))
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
