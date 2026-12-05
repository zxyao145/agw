using System.Collections.Concurrent;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Turns;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace Agw.Agents.Tests;

internal sealed class ConversationTestTransport : IConversationGroupFactory
{
    private readonly ConcurrentDictionary<string, IExecutionMessageSink> _sinks = new();

    public ConversationTestTransport(IServiceProvider services, ITurnOutputSource output, bool waitForDiscovery = false)
    {
        Conversations = new ConversationBroadcastRegistry(
            services.GetRequiredService<IServiceScopeFactory>(),
            this,
            output,
            NullLoggerFactory.Instance,
            waitForDiscovery
        );
    }

    public ConversationBroadcastRegistry Conversations { get; }

    public string Register(IExecutionMessageSink sink)
    {
        var connectionId = Guid.CreateVersion7().ToString("D");
        _sinks[connectionId] = sink;
        return connectionId;
    }

    public IConversationGroup Create(string userId, Guid conversationId) => new Group(_sinks);

    private sealed class Group : IConversationGroup
    {
        private readonly ConcurrentDictionary<string, IExecutionMessageSink> _sinks;
        private readonly HashSet<string> _members = [];

        public Group(ConcurrentDictionary<string, IExecutionMessageSink> sinks)
        {
            _sinks = sinks;
        }

        public Task AddAsync(string connectionId, CancellationToken cancellationToken)
        {
            _members.Add(connectionId);
            return Task.CompletedTask;
        }

        public Task RemoveAsync(string connectionId, CancellationToken cancellationToken)
        {
            _members.Remove(connectionId);
            return Task.CompletedTask;
        }

        public async Task WriteAsync(AgwMessage message, CancellationToken cancellationToken)
        {
            foreach (var member in _members)
                await _sinks[member].WriteAsync(message, cancellationToken);
        }
    }
}
