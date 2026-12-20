using System.ClientModel;
using Agw.Agents.Execution.Agents.History;
using Agw.Agents.Execution.Agents.Middleware.History;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Agents.Tools;
using Agw.Agents.Execution.Steering;
using Agw.Shared.Exceptions;
using Agw.Tools.Impl.ToolBlocks.Mode;
using Agw.Tools.Runtime;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging.Abstractions;
using OpenAI;
using OpenAI.Responses;

#pragma warning disable OPENAI001
namespace Agw.Agents.Tests;

public sealed class ModelCallHistoryTests
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;

    [Theory]
    [InlineData("options", false, false)]
    [InlineData("session", false, true)]
    [InlineData("background", false, true)]
    [InlineData("override", false, false)]
    [InlineData("options", true, true)]
    [InlineData("background", true, false)]
    [InlineData("override", true, true)]
    [InlineData("missing", false, true)]
    [InlineData("missing", true, false)]
    public async Task Run_HistoryBypassed_RejectsBeforeDispatch(string conflict, bool afterCall, bool streaming)
    {
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        var history = fixture.CreateProvider();
        using var mode = new AgentModeProvider(new AgentModeProviderOptions { DefaultMode = "plan" });
        var contribution = new ToolContribution();
        if (afterCall)
            contribution.ContextAttachmentSources.Add(new PlanModeAttachmentSource(mode));
        await using var capabilities = AgwAgentTestHost.Capabilities(contribution);
        var agent = CreateClient()
            .AsAgwAgent(
                AgwAgentTestHost.Definition(history),
                capabilities,
                NullLoggerFactory.Instance,
                fixture.Services
            );
        // 单独验证发送检查：两层之间省略 SDK 历史回调，请求选项保持正常。
        // Exercise dispatch independently by omitting SDK history callbacks between the two clients.
        using var withoutPersistence = new ModelCallScopeChatClient(
            new ModelCallDispatchChatClient(CreateClient(), history),
            history,
            NullLogger.Instance
        );
        var session =
            conflict == "session"
                ? await agent.GetService<ChatClientAgent>()!.CreateSessionAsync("resp_remote", Token)
                : await agent.CreateSessionAsync(Token);
        fixture.SessionState.InitializeSessionState(session, HistoryTestFixture.ContextId, fixture.ProjectId);
        var dispatches = 0;
        await using (var turn = fixture.BeginTurn())
        {
            var recording = history.Begin(agent, session);
            try
            {
                if (afterCall)
                    await Assert.ThrowsAnyAsync<OperationCanceledException>(() => InvokeAsync(null));

                var inbox = new SteerInbox(1);
                turn.Scope.BindSteers(inbox);
                var steerId = Guid.CreateVersion7();
                inbox.Offer(steerId, TurnPersistenceTestKit.CreateInput("pending"));
                var error = await Assert.ThrowsAsync<AgwException>(() => InvokeAsync(conflict));
                Assert.Equal(ErrorCodes.AgentExecutionFailed.Code, error.Code);
                Assert.Equal(steerId, Assert.Single(inbox.TakePending()).SteerId);
                Assert.Equal(afterCall ? 1 : 0, dispatches);
                Assert.Equal(dispatches, turn.Scope.StepIndex);
                Assert.Null(recording.CurrentCall);
                Assert.Equal(afterCall, recording.HasStartedAnyModelCall);
            }
            finally
            {
                history.End(session);
            }
        }
        var messages = await fixture.ReadMessagesAsync();
        Assert.Equal(
            afterCall ? 1 : 0,
            messages.Count(m => ContextAttachmentHistory.GetAttachmentType(m) == ContextAttachmentTypes.PlanMode)
        );

        async Task InvokeAsync(string? option)
        {
            // 在 SDK 构造模型请求时取消，以统计真正进入客户端的请求。
            // Cancel during SDK request construction to count requests reaching the client.
            using var stop = CancellationTokenSource.CreateLinkedTokenSource(Token);
            var chat = new ChatOptions
            {
                ConversationId = option == "options" ? "resp_remote" : null,
                RawRepresentationFactory = _ =>
                {
                    dispatches++;
                    stop.Cancel();
                    return new CreateResponseOptions();
                },
            };
            if (option == "override")
            {
                chat.AdditionalProperties = [];
                chat.AdditionalProperties.Add<ChatHistoryProvider>(new InMemoryChatHistoryProvider());
            }
            var options = new ChatClientAgentRunOptions(chat) { AllowBackgroundResponses = option == "background" };
            if (option == "missing")
                options.ChatClientFactory = _ => withoutPersistence;
            var message = new ChatMessage(ChatRole.User, "question")
            {
                MessageId = Guid.CreateVersion7().ToString("D"),
            };
            if (streaming)
            {
                await foreach (var _ in agent.RunStreamingAsync([message], session, options, stop.Token)) { }
            }
            else
                await agent.RunAsync([message], session, options, stop.Token);
        }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Run_CanceledAfterPreparation_ReleasesTransientCallWithoutAdvancingStep(bool streaming)
    {
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        var history = fixture.CreateProvider();
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(Token);
        ModelCallRecording? prepared = null;
        using var client = CreateClient()
            .AsBuilder()
            .Use(inner => new ModelCallScopeChatClient(inner, history, NullLogger.Instance))
            .UsePerServiceCallChatHistoryPersistence()
            .ConfigureOptions(_ =>
            {
                prepared = Assert.IsType<ModelCallRecording>(history.BoundCall);
                Assert.Equal(ModelCallState.Prepared, prepared.State);
                stop.Cancel();
            })
            .Use(inner => new ModelCallDispatchChatClient(inner, history))
            .Build();
        var agent = new ChatClientAgent(
            client,
            new ChatClientAgentOptions
            {
                ChatHistoryProvider = history,
                RequirePerServiceCallChatHistoryPersistence = true,
                UseProvidedChatClientAsIs = true,
            }
        );
        var session = await fixture.CreateSessionAsync(agent);
        await using var turn = fixture.BeginTurn();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
        {
            if (streaming)
            {
                await foreach (var _ in agent.RunStreamingAsync("request", session, cancellationToken: stop.Token)) { }
            }
            else
                await agent.RunAsync("request", session, cancellationToken: stop.Token);
        });
        Assert.Equal(ModelCallState.Aborted, prepared?.State);
        Assert.Equal(0, turn.Scope.StepIndex);
        Assert.Null(history.BoundCall);
        var next = history.BeginModelCall(agent, session, NullLogger.Instance);
        await history.EndModelCallAsync(next);
    }

    [Fact]
    public async Task ModelCall_RepeatedAndStaleOperations_RejectsWithoutChangingNextCall()
    {
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        var history = fixture.CreateProvider();
        using var client = CreateClient();
        var agent = new ChatClientAgent(client);
        var session = await fixture.CreateSessionAsync(agent);
        await using var turn = fixture.BeginTurn();
        var recording = history.Begin(agent, session);
        var first = recording.BeginModelCall(session, NullLogger.Instance);
        var continuation = new ChatOptions
        {
            ContinuationToken = ResponseContinuationToken.FromBytes("continuation"u8.ToArray()),
        };
        Assert.Throws<AgwException>(() => first.ValidateOptions(continuation));
        Assert.Throws<AgwException>(() => recording.BeginModelCall(session, NullLogger.Instance));
        Assert.Throws<AgwException>(first.Start);
        first.BeginPreparation();
        Assert.Throws<AgwException>(first.BeginPreparation);
        Assert.Throws<AgwException>(first.Start);
        first.FinishPreparation();
        Assert.Throws<AgwException>(first.FinishPreparation);
        Assert.Equal(0, turn.Scope.StepIndex);
        first.Start();
        Assert.Throws<AgwException>(first.Start);
        await Assert.ThrowsAsync<AgwException>(async () => await first.WriteAttachmentsAsync([], Token));
        Assert.Equal(1, turn.Scope.StepIndex);
        first.Complete();
        first.Close();
        Assert.Equal(ModelCallState.Completed, first.State);
        await Assert.ThrowsAsync<AgwException>(async () =>
            await history.InvokedAsync(new ChatHistoryProvider.InvokedContext(agent, session, [], []), Token)
        );

        var second = recording.BeginModelCall(session, NullLogger.Instance);
        first.Close();
        Assert.Same(second, recording.CurrentCall);
        Assert.Throws<AgwException>(first.Start);
        Assert.Throws<AgwException>(second.Start);
        history.BoundCall = first;
        await Assert.ThrowsAsync<AgwException>(async () =>
            await history.InvokedAsync(new ChatHistoryProvider.InvokedContext(agent, session, [], []), Token)
        );
        history.BoundCall = second;
        await Assert.ThrowsAsync<AgwException>(async () =>
            await history.InvokedAsync(new ChatHistoryProvider.InvokedContext(agent, session, [], []), Token)
        );
        second.Close();
        history.BoundCall = null;
        Assert.Equal(ModelCallState.Aborted, second.State);
        Assert.Equal(1, turn.Scope.StepIndex);
        Assert.Null(recording.CurrentCall);
        history.End(session);
    }

    [Fact]
    public async Task ModelCall_PreparedForDifferentExecutionOrStep_DoesNotDispatch()
    {
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        var history = fixture.CreateProvider();
        using var client = CreateClient();
        var agent = new ChatClientAgent(client);
        var session = await fixture.CreateSessionAsync(agent);
        await using var turn = fixture.BeginTurn();
        var recording = history.Begin(agent, session);
        var call = recording.BeginModelCall(session, NullLogger.Instance);
        call.BeginPreparation();
        call.FinishPreparation();
        var (otherScope, pushed) = fixture.PushUnboundScope();
        using (pushed)
        {
            Assert.Throws<AgwException>(call.Start);
            Assert.Equal(0, otherScope.StepIndex);
        }
        turn.Scope.AdvanceStep();
        Assert.Throws<AgwException>(call.Start);
        Assert.Equal(1, turn.Scope.StepIndex);
        Assert.False(recording.HasStartedAnyModelCall);
        call.Close();
        history.End(session);
    }

    [Fact]
    public async Task ModelCall_ConcurrentSessions_IsolatesPreparationAndDispatch()
    {
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        var history = fixture.CreateProvider();
        using var client = CreateClient();
        var agent = new ChatClientAgent(client);
        var first = await fixture.CreateSessionAsync(agent);
        var second = await fixture.CreateSessionAsync(agent);
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var count = 0;
        await Task.WhenAll(PrepareAsync(first, second), PrepareAsync(second, first));

        async Task PrepareAsync(AgentSession session, AgentSession other)
        {
            var (scope, pushed) = fixture.PushUnboundScope();
            using var execution = pushed;
            var call = history.BeginModelCall(agent, session, NullLogger.Instance);
            history.BoundCall = call;
            await history.InvokingAsync(new ChatHistoryProvider.InvokingContext(agent, session, []), Token);
            if (Interlocked.Increment(ref count) == 2)
                ready.SetResult();
            await ready.Task.WaitAsync(TimeSpan.FromSeconds(10), Token);
            Assert.Throws<AgwException>(() => history.RequirePreparedCall(other));
            history.RequirePreparedCall(session).Start();
            Assert.Equal(1, scope.StepIndex);
            await history.EndModelCallAsync(call);
            history.BoundCall = null;
            Assert.Equal(ModelCallState.Aborted, call.State);
        }
    }

    [Fact]
    public async Task ModelCall_TenRequests_UsesSeparateInputAndResponseSteps()
    {
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        var history = fixture.CreateProvider();
        using var client = CreateClient();
        var agent = new ChatClientAgent(client);
        var session = await fixture.CreateSessionAsync(agent);
        await using (var turn = fixture.BeginTurn())
        {
            var recording = history.Begin(agent, session);
            for (var index = 0; index < 10; index++)
            {
                var call = history.BeginModelCall(agent, session, NullLogger.Instance);
                history.BoundCall = call;
                await history.InvokingAsync(new ChatHistoryProvider.InvokingContext(agent, session, []), Token);
                Assert.Equal(index, turn.Scope.StepIndex);
                await call.WriteAttachmentsAsync([new ChatMessage(ChatRole.User, $"input-{index}")], Token);
                call.Start();
                await history.InvokedAsync(
                    new ChatHistoryProvider.InvokedContext(
                        agent,
                        session,
                        [],
                        [new ChatMessage(ChatRole.Assistant, $"answer-{index}")]
                    ),
                    Token
                );
                call.Complete();
                await history.EndModelCallAsync(call);
                history.BoundCall = null;
                Assert.Equal(index + 1, turn.Scope.StepIndex);
            }
            await recording.FinishAsync(true, Token);
            history.End(session);
        }
        var rows = await fixture.ReadAsync();
        Assert.Equal(20, rows.Count);
        for (var index = 0; index < 10; index++)
        {
            Assert.Equal(index, rows[2 * index].StepIndex);
            Assert.Equal(index + 1, rows[2 * index + 1].StepIndex);
        }
    }

    private static IChatClient CreateClient()
    {
        var client = new OpenAIClient(
            new ApiKeyCredential("local-test"),
            new OpenAIClientOptions { Endpoint = new Uri("http://127.0.0.1:0/") }
        );
        return AgentRuntimeFactory.WithLocalResponsesHistory(client.GetResponsesClient().AsIChatClient("test-model"));
    }
}
