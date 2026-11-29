using System.Threading.Channels;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Runtimes.Durable;
using Agw.Agents.Execution.Runtimes.InProcess;
using Agw.Agents.Execution.Turns;
using Agw.Projects.Contracts.History;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace Agw.Agents.Tests;

public sealed partial class DurableExecutionStoreTests
{
    [Fact]
    public async Task TrackAsync_ExecutionOfOtherConversation_ThrowsNotFound()
    {
        // Arrange
        var token = TestContext.Current.CancellationToken;
        var task = await _kit.SeedConversationAsync();
        var turnId = (await AcceptAsync(task)).Request.TurnId;
        var sink = new InteractionTestSink();
        var attachment = new DurableExecutionAttachment(UserId, sink, _kit.Coordinator);

        // Act
        var exception = await Assert.ThrowsAsync<AgwException>(() =>
            attachment.TrackAsync(turnId, Guid.CreateVersion7(), token)
        );

        // Assert
        Assert.Equal(ErrorCodes.DurableExecutionNotFound.Code, exception.Code);
        Assert.False(attachment.HasActiveTurn);
    }

    [Fact]
    public async Task InterruptAsync_UnattachedExecutionOfOtherConversation_ThrowsNotFoundAndKeepsRunning()
    {
        // Arrange
        var token = TestContext.Current.CancellationToken;
        var task = await _kit.SeedConversationAsync();
        var turnId = (await AcceptAsync(task)).Request.TurnId;
        var attachment = new DurableExecutionAttachment(UserId, new InteractionTestSink(), _kit.Coordinator);

        // Act
        var exception = await Assert.ThrowsAsync<AgwException>(() =>
            attachment.InterruptAsync(turnId, reason: null, Guid.CreateVersion7(), token)
        );

        // Assert
        Assert.Equal(ErrorCodes.DurableExecutionNotFound.Code, exception.Code);
        var status = await _kit.Coordinator.GetStatusAsync(turnId, UserId, token);
        Assert.False(DurableExecutionQueries.IsTerminal(status.Status));
    }

    [Fact]
    public async Task Feed_FinishMessage_ClearsActiveExecutionBeforeClientReceivesIt()
    {
        // Arrange: attach to an execution that has not finished yet.
        // 准备：附着到一个还没有结束的执行。
        var token = TestContext.Current.CancellationToken;
        var task = await _kit.SeedConversationAsync();
        var turnId = (await AcceptAsync(task)).Request.TurnId;
        var sink = new FinishObservingSink();
        var attachment = new DurableExecutionAttachment(UserId, sink, _kit.Coordinator);
        sink.Attachment = attachment;
        var transport = new ConversationTestTransport(_kit.Services, new DurableTurnOutputSource(_kit.Coordinator));
        var connectionId = transport.Register(sink);
        await transport.Conversations.SubscribeAsync(
            UserId,
            task.ProjectConversationId,
            connectionId,
            sink,
            null,
            async (activeTurnId, ct) =>
                (await attachment.TrackAsync(activeTurnId, task.ProjectConversationId, ct))
                    .PendingInteractions.Select(interaction => interaction.InteractionId)
                    .ToArray(),
            (finishedTurnId, _) =>
            {
                attachment.TurnFinished(finishedTurnId);
                return Task.CompletedTask;
            },
            token
        );
        Assert.True(attachment.HasActiveTurn);

        // Act
        Assert.True(await _kit.Coordinator.InterruptAsync(turnId, UserId, reason: null, token));
        var activeWhenFinishArrived = await sink.ActiveWhenFinished.Task.WaitAsync(TimeSpan.FromSeconds(10), token);

        // Assert
        Assert.False(activeWhenFinishArrived);
        await transport.Conversations.UnsubscribeAsync(UserId, task.ProjectConversationId, connectionId, token);
    }

    [Fact]
    public async Task Discovery_RemoteTurnFinishedBeforeLocalAcceptance_DeliversBothInOrder()
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(45));
        var token = timeout.Token;
        var task = await _kit.SeedConversationAsync();
        var conversationId = task.ProjectConversationId;
        var transport = new ConversationTestTransport(
            _kit.Services,
            new DurableTurnOutputSource(_kit.Coordinator),
            waitForDiscovery: true
        );
        var sink = new SequencedOutputSink();
        var connectionId = transport.Register(sink);
        var result = await transport.Conversations.SubscribeAsync(
            UserId,
            conversationId,
            connectionId,
            sink,
            null,
            (_, _) => Task.FromResult<IReadOnlyList<string>>([]),
            (_, _) => Task.CompletedTask,
            token
        );
        Assert.Null(result.ActiveTurnId);

        try
        {
            var remote = await AcceptAsync(task);
            Assert.True(await _kit.Coordinator.InterruptAsync(remote.Turn.TurnId, UserId, null, token));
            var local = await AcceptAsync(task);
            await transport.Conversations.TurnAcceptedAsync(UserId, conversationId, local.Turn, token);
            Assert.True(await _kit.Coordinator.InterruptAsync(local.Turn.TurnId, UserId, null, token));

            using var discovery = new ConversationTurnDiscoveryService(
                transport.Conversations,
                _kit.Services.GetRequiredService<IServiceScopeFactory>(),
                _clock,
                Options.Create(new ExecutionRuntimeOptions())
            );
            await discovery.DiscoverAsync(token);

            var expected = new[]
            {
                (remote.Turn.TurnId, 1L),
                (remote.Turn.TurnId, 2L),
                (local.Turn.TurnId, 1L),
                (local.Turn.TurnId, 2L),
            };
            foreach (var (turnId, sequence) in expected)
            {
                var message = await sink.Output.Reader.ReadAsync(token);
                Assert.Equal(turnId.ToString("D"), message.AdditionalProperties!["turnId"]);
                Assert.Equal(sequence, message.AdditionalProperties["turnSequence"]);
            }
        }
        finally
        {
            await transport.Conversations.UnsubscribeAsync(
                UserId,
                conversationId,
                connectionId,
                CancellationToken.None
            );
        }
    }

    [Fact]
    public async Task Subscribe_ReplayInProgress_CurrentTurnFinishesBeforeDiscoveredNextTurn()
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(45));
        var token = timeout.Token;
        var task = await _kit.SeedConversationAsync();
        var conversationId = task.ProjectConversationId;
        var transport = new ConversationTestTransport(
            _kit.Services,
            new DurableTurnOutputSource(_kit.Coordinator),
            waitForDiscovery: true
        );
        var existingSink = new SequencedOutputSink();
        var existingConnectionId = transport.Register(existingSink);
        var replaySink = new BlockingFirstWriteSink();
        var replayConnectionId = transport.Register(replaySink);
        Task<ConversationSubscription>? replayTask = null;

        using var discovery = new ConversationTurnDiscoveryService(
            transport.Conversations,
            _kit.Services.GetRequiredService<IServiceScopeFactory>(),
            _clock,
            Options.Create(new ExecutionRuntimeOptions())
        );
        await transport.Conversations.SubscribeAsync(
            UserId,
            conversationId,
            existingConnectionId,
            existingSink,
            null,
            (_, _) => Task.FromResult<IReadOnlyList<string>>([]),
            (_, _) => Task.CompletedTask,
            token
        );

        try
        {
            var first = await AcceptAsync(task);
            await discovery.DiscoverAsync(token);
            var firstStart = await existingSink.Output.Reader.ReadAsync(token);
            Assert.Equal(first.Request.TurnId.ToString("D"), firstStart.AdditionalProperties!["turnId"]);
            Assert.Equal(1L, firstStart.AdditionalProperties["turnSequence"]);

            replayTask = transport.Conversations.SubscribeAsync(
                UserId,
                conversationId,
                replayConnectionId,
                replaySink,
                null,
                (_, _) => Task.FromResult<IReadOnlyList<string>>([]),
                (_, _) => Task.CompletedTask,
                token
            );
            await replaySink.FirstWriteStarted.Task.WaitAsync(token);

            Assert.True(await _kit.Coordinator.InterruptAsync(first.Request.TurnId, UserId, null, token));
            var firstFinish = await existingSink.Output.Reader.ReadAsync(token);
            Assert.Equal(first.Request.TurnId.ToString("D"), firstFinish.AdditionalProperties!["turnId"]);
            Assert.Equal(2L, firstFinish.AdditionalProperties["turnSequence"]);

            var second = await AcceptAsync(task);
            await transport.Conversations.TurnAcceptedAsync(UserId, conversationId, second.Turn, token);
            Assert.True(await _kit.Coordinator.InterruptAsync(second.Turn.TurnId, UserId, null, token));
            await discovery.DiscoverAsync(token);
            Assert.Equal(
                second.Turn.StartedAt,
                Assert.Single(transport.Conversations.GetDiscoveryMarks()).Mark.StartedAfter
            );

            replaySink.ReleaseFirstWrite.TrySetResult(true);
            var result = await replayTask.WaitAsync(token);
            Assert.Null(result.ActiveTurnId);

            var expectedReplay = new[]
            {
                (first.Request.TurnId, 1L),
                (first.Request.TurnId, 2L),
                (second.Request.TurnId, 1L),
                (second.Request.TurnId, 2L),
            };
            foreach (var (turnId, sequence) in expectedReplay)
            {
                var message = await replaySink.Output.Reader.ReadAsync(token);
                Assert.Equal(turnId.ToString("D"), message.AdditionalProperties!["turnId"]);
                Assert.Equal(sequence, message.AdditionalProperties["turnSequence"]);
            }

            foreach (var sequence in new long[] { 1, 2 })
            {
                var message = await existingSink.Output.Reader.ReadAsync(token);
                Assert.Equal(second.Request.TurnId.ToString("D"), message.AdditionalProperties!["turnId"]);
                Assert.Equal(sequence, message.AdditionalProperties["turnSequence"]);
            }
        }
        finally
        {
            replaySink.ReleaseFirstWrite.TrySetResult(true);
            if (replayTask is not null)
                await replayTask;
            await transport.Conversations.UnsubscribeAsync(
                UserId,
                conversationId,
                existingConnectionId,
                CancellationToken.None
            );
            await transport.Conversations.UnsubscribeAsync(
                UserId,
                conversationId,
                replayConnectionId,
                CancellationToken.None
            );
        }
    }

    [Fact]
    public async Task Subscribe_IdleDuringTerminalDrain_OnlyJoinsAfterCurrentFinish()
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(45));
        var token = timeout.Token;
        var task = await _kit.SeedConversationAsync();
        var conversationId = task.ProjectConversationId;
        var transport = new ConversationTestTransport(_kit.Services, new InProcessTurnOutputSource(_kit.Broadcasts));
        var existingSink = new SequencedOutputSink();
        var existingConnectionId = transport.Register(existingSink);
        var coldSink = new SequencedOutputSink();
        var coldConnectionId = transport.Register(coldSink);
        var resumeSink = new SequencedOutputSink();
        var resumeConnectionId = transport.Register(resumeSink);

        await transport.Conversations.SubscribeAsync(
            UserId,
            conversationId,
            existingConnectionId,
            existingSink,
            null,
            (_, _) => Task.FromResult<IReadOnlyList<string>>([]),
            (_, _) => Task.CompletedTask,
            token
        );

        try
        {
            var first = await AcceptAsync(task);
            var firstBroadcast = _kit.Broadcasts.GetOrCreate(first.Turn.TurnId, UserId);
            await firstBroadcast.WriteAsync(TurnMessageFactory.CreateStarted(first.Request.Envelope), token);
            await transport.Conversations.TurnAcceptedAsync(UserId, conversationId, first.Turn, token);

            var firstStart = await existingSink.Output.Reader.ReadAsync(token);
            Assert.Equal(first.Turn.TurnId.ToString("D"), firstStart.AdditionalProperties!["turnId"]);
            Assert.Equal(1L, firstStart.AdditionalProperties["turnSequence"]);

            await using (var scope = _kit.Services.CreateAsyncScope())
            {
                await scope
                    .ServiceProvider.GetRequiredService<IConversationTurnStore>()
                    .FinishAsync(
                        first.Turn.TurnId,
                        ConversationTurnStatus.Completed,
                        0,
                        null,
                        _clock.GetUtcNow(),
                        token
                    );
            }

            var coldResult = await transport.Conversations.SubscribeAsync(
                UserId,
                conversationId,
                coldConnectionId,
                coldSink,
                null,
                (_, _) => Task.FromResult<IReadOnlyList<string>>([]),
                (_, _) => Task.CompletedTask,
                token
            );
            Assert.Null(coldResult.ActiveTurnId);

            var resumeResult = await transport.Conversations.SubscribeAsync(
                UserId,
                conversationId,
                resumeConnectionId,
                resumeSink,
                new ConversationResume(first.Turn.TurnId, null),
                (_, _) => Task.FromResult<IReadOnlyList<string>>([]),
                (_, _) => Task.CompletedTask,
                token
            );
            Assert.Null(resumeResult.ActiveTurnId);
            foreach (var sequence in new long[] { 1, 2 })
            {
                var message = await resumeSink.Output.Reader.ReadAsync(token);
                Assert.Equal(first.Turn.TurnId.ToString("D"), message.AdditionalProperties!["turnId"]);
                Assert.Equal(sequence, message.AdditionalProperties["turnSequence"]);
            }

            await firstBroadcast.WriteAsync(
                TurnMessageFactory.CreateFinished(first.Request.Envelope, AgwTurnStatus.Completed, 0, null),
                token
            );
            var firstFinish = await existingSink.Output.Reader.ReadAsync(token);
            Assert.Equal(first.Turn.TurnId.ToString("D"), firstFinish.AdditionalProperties!["turnId"]);
            Assert.Equal(2L, firstFinish.AdditionalProperties["turnSequence"]);

            var second = await AcceptAsync(task);
            var secondBroadcast = _kit.Broadcasts.GetOrCreate(second.Turn.TurnId, UserId);
            await secondBroadcast.WriteAsync(TurnMessageFactory.CreateStarted(second.Request.Envelope), token);
            await transport.Conversations.TurnAcceptedAsync(UserId, conversationId, second.Turn, token);

            foreach (var sink in new[] { coldSink, resumeSink })
            {
                var message = await sink.Output.Reader.ReadAsync(token);
                Assert.Equal(second.Turn.TurnId.ToString("D"), message.AdditionalProperties!["turnId"]);
                Assert.Equal(1L, message.AdditionalProperties["turnSequence"]);
            }
        }
        finally
        {
            await transport.Conversations.UnsubscribeAsync(
                UserId,
                conversationId,
                existingConnectionId,
                CancellationToken.None
            );
            await transport.Conversations.UnsubscribeAsync(
                UserId,
                conversationId,
                coldConnectionId,
                CancellationToken.None
            );
            await transport.Conversations.UnsubscribeAsync(
                UserId,
                conversationId,
                resumeConnectionId,
                CancellationToken.None
            );
        }
    }

    private sealed class SequencedOutputSink : IExecutionMessageSink
    {
        public Channel<AgwMessage> Output { get; } = Channel.CreateUnbounded<AgwMessage>();

        public ValueTask WriteAsync(AgwMessage message, CancellationToken cancellationToken) =>
            Output.Writer.WriteAsync(message, cancellationToken);
    }

    private sealed class BlockingFirstWriteSink : IExecutionMessageSink
    {
        private int _writeCount;

        public Channel<AgwMessage> Output { get; } = Channel.CreateUnbounded<AgwMessage>();

        public TaskCompletionSource<bool> FirstWriteStarted { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        public TaskCompletionSource<bool> ReleaseFirstWrite { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        public async ValueTask WriteAsync(AgwMessage message, CancellationToken cancellationToken)
        {
            if (Interlocked.Increment(ref _writeCount) == 1)
            {
                FirstWriteStarted.TrySetResult(true);
                await ReleaseFirstWrite.Task.WaitAsync(cancellationToken);
            }

            await Output.Writer.WriteAsync(message, cancellationToken);
        }
    }

    /// <summary>
    /// 记录收到结束消息那一刻连接是否仍有活动执行。
    /// Records whether the connection still had an active execution at the moment the finish message arrived.
    /// </summary>
    private sealed class FinishObservingSink : IExecutionMessageSink
    {
        public DurableExecutionAttachment? Attachment { get; set; }

        public TaskCompletionSource<bool> ActiveWhenFinished { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        public ValueTask WriteAsync(AgwMessage message, CancellationToken cancellationToken)
        {
            if (AgwMessageClassifier.IsTurnFinished(message) && Attachment != null)
            {
                ActiveWhenFinished.TrySetResult(Attachment.HasActiveTurn);
            }
            return ValueTask.CompletedTask;
        }
    }
}
