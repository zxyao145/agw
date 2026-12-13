using System.Text.Json;
using global::A2A;
using Agw.Agents.Execution.Agents.Contracts;
using Agw.Agents.Execution.Agents.ExternalAgents.A2A;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.AI;
using static Agw.Agents.Tests.A2A.A2ARemoteAgentExecutionTests;
using static Agw.Agents.Tests.A2A.A2ARemoteAgentStreamingTests;

namespace Agw.Agents.Tests.A2A;

public sealed class A2ARemoteAgentTurnRecoveryTests
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    [Fact]
    public async Task ReconcileUserReply_AlreadyAnsweredPrompt_ContinuesFromTheNextQuestion()
    {
        await using var server = await StartAsync(
            new ScriptedAgentHandler(
                async (context, queue, ct) =>
                {
                    var updater = new TaskUpdater(queue, context.TaskId, context.ContextId);
                    if (!context.IsContinuation)
                        await updater.SubmitAsync(ct);
                    await updater.RequireInputAsync(
                        Status(context, context.IsContinuation ? "Which country?" : "Which city?"),
                        ct
                    );
                }
            )
        );
        await using var client = new A2ARemoteAgentTestClient(server);
        await client.RunAsync("ask", Ct);
        Assert.True(client.Session.AwaitingUserReply);
        var replyId = Guid.CreateVersion7().ToString("N");
        var previousQuestionId = client.Session.QuestionMessageId;
        client.Session.ReplyRecord = new UserReplyRecord
        {
            ExecutionId = Guid.CreateVersion7(),
            CallId = Guid.CreateVersion7().ToString("N"),
            StatusMessageId = previousQuestionId,
            StatusTime = client.Session.QuestionTime,
            ReplyMessageId = replyId,
        };
        var recovering = A2ARemoteAgentSession.Deserialize(client.Session.Serialize(null), null);
        var agent = (IUserReplyAwaitingAgent)client.Agent;
        Assert.Equal(UserReplyReconciliation.NotReceived, await agent.ReconcileUserReplyAsync(recovering, Ct));

        await client.RunAsync("Paris", Ct);
        Assert.Equal(UserReplyReconciliation.Received, await agent.ReconcileUserReplyAsync(recovering, Ct));
        var observed = await client
            .Agent.RunStreamingAsync(new ChatMessage(ChatRole.User, "Paris"), recovering, cancellationToken: Ct)
            .ToListAsync(Ct);

        Assert.Equal(client.Session.TaskId, recovering.TaskId);
        Assert.Equal("Which country?", recovering.QuestionMessage);
        Assert.NotEqual(previousQuestionId, recovering.QuestionMessageId);
        Assert.Contains(observed, update => update.Text == "Which country?");
        var sends = server
            .Requests.Where(request => request.PathAndQuery.EndsWith("/message:stream", StringComparison.Ordinal))
            .ToArray();
        Assert.Equal(2, sends.Length);
        Assert.Equal(replyId, A2ARemoteAgentTestClient.ReadInput(sends[1]).MessageId);
        Assert.Equal(
            2,
            server.Requests.Count(request =>
                request.Method == "GET" && request.PathAndQuery.Contains("/tasks/", StringComparison.Ordinal)
            )
        );
    }

    [Fact]
    public async Task RunTurn_Unauthorized_ReturnsUnauthorizedCode()
    {
        using var user = ExternalAgentHarness.EnterUser();
        await using var server = await A2ATestAgentServer.StartAsync(
            new(ProtocolBindingNames.HttpJson, true, ScriptedAgentHandler.Echo())
            {
                RequiredInterfaceHeaders = new Dictionary<string, string> { ["Authorization"] = "Bearer interface" },
            },
            Ct
        );
        await using var harness = await ExternalAgentHarness.CreateAsync(server);

        var turn = await harness.RunTurnAsync("go");

        var saved = await harness.ReadTurnAsync(turn);
        Assert.Equal(ProjectConversationTurnStatus.Failed, saved.Status);
        Assert.Equal("5020011", saved.ErrorCode);
        var messages = harness.ReadMessages(turn);
        Assert.Equal("5020011", messages[^1].AdditionalProperties?["errorCode"]);
        var error = Assert.Single(messages.SelectMany(message => message.Contents).OfType<AgwErrorContent>());
        Assert.Contains("401", error.Content, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(true, false)]
    [InlineData(false, false)]
    [InlineData(true, true)]
    [InlineData(false, true)]
    public async Task RunTurn_ResultOnlyDeclinesInputRequired_CancelsTaskAndStartsNextTurnFresh(
        bool streaming,
        bool distributed
    )
    {
        var postgres = distributed ? DurableTestConnections.PostgresConnectionString : null;
        Assert.SkipWhen(distributed && postgres is null, "Requires the isolated PostgreSQL test database.");
        using var user = ExternalAgentHarness.EnterUser();
        await using var server = await StartAsync(InputRequiredHandler(), streaming: streaming);
        await using var harness = await ExternalAgentHarness.CreateAsync(server, postgres: postgres);
        var first = await harness.RunTurnAsync("ask", resultOnly: true);
        var canceled = await harness.ReadSessionAsync();
        Assert.Equal(TaskState.Canceled, canceled.TaskState);
        var canceledTaskId = Assert.Single(server.CanceledTaskIds);
        Assert.Equal(canceledTaskId, canceled.TaskId);
        Assert.Equal(TaskState.Canceled, (await server.TaskStore.GetTaskAsync(canceledTaskId, Ct))?.Status.State);
        Assert.Null(canceled.ReplyRecord);
        Assert.Null(canceled.QuestionMessage);
        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(first)).Status);
        var output = distributed ? await harness.ReadDurableMessagesAsync(first) : harness.ReadMessages(first);
        Assert.DoesNotContain(output, IsResult);
        Assert.DoesNotContain(output, AgwMessageClassifier.IsInteractionRequest);
        Assert.DoesNotContain(output, message => HasText(message, "Which city?"));
        if (!distributed)
            await harness.RebuildCoordinatorAsync();

        var second = await harness.RunTurnAsync("Paris");

        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(second)).Status);
        var request = A2ARemoteAgentTestClient.ReadInput(server.Requests[^1]);
        Assert.Equal(canceled.ContextId, request.ContextId);
        Assert.Null(request.TaskId);
        output = distributed ? await harness.ReadDurableMessagesAsync(second) : harness.ReadMessages(second);
        Assert.Contains(output, message => IsResult(message) && HasText(message, "new task"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RunTurn_ResultOnlyCancellationRejected_ReportsFailure(bool distributed)
    {
        var postgres = distributed ? DurableTestConnections.PostgresConnectionString : null;
        Assert.SkipWhen(distributed && postgres is null, "Requires the isolated PostgreSQL test database.");
        using var user = ExternalAgentHarness.EnterUser();
        var handler = InputRequiredHandler();
        handler.RejectCancellation = true;
        await using var server = await StartAsync(handler, ProtocolBindingNames.JsonRpc);
        await using var harness = await ExternalAgentHarness.CreateAsync(server, postgres: postgres);

        var turnId = await harness.RunTurnAsync("ask", resultOnly: true);

        var turn = await harness.ReadTurnAsync(turnId);
        Assert.Equal(ProjectConversationTurnStatus.Failed, turn.Status);
        Assert.Equal(ErrorCodes.A2ARemoteAgentRequestFailed.Code.ToString(), turn.ErrorCode);
        var output = distributed ? await harness.ReadDurableMessagesAsync(turnId) : harness.ReadMessages(turnId);
        Assert.DoesNotContain(output, IsResult);
        Assert.DoesNotContain(output, AgwMessageClassifier.IsInteractionRequest);
        var error = Assert.Single(output.SelectMany(message => message.Contents).OfType<AgwErrorContent>());
        Assert.Contains("Could not cancel the remote A2A task", error.Content);
    }

    [Fact]
    public async Task RunTurn_InterruptedInputRequiredReply_NextTurnStartsNewTask()
    {
        using var user = ExternalAgentHarness.EnterUser();
        var continuationStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var server = await StartAsync(InputRequiredHandler(continuationStarted));
        await using var harness = await ExternalAgentHarness.CreateAsync(server);
        var reply = await harness.StartTurnAsync("ask");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(Ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(10));
        UserInputInteraction? interaction = null;
        while (interaction == null)
        {
            interaction = harness
                .ReadMessages(reply)
                .Where(AgwMessageClassifier.IsInteractionRequest)
                .Select(InteractionTestData.Read)
                .OfType<UserInputInteraction>()
                .SingleOrDefault();
            if (interaction == null)
                await Task.Delay(TimeSpan.FromMilliseconds(25), timeout.Token);
        }
        var waiting = await harness.ReadSessionAsync();
        Assert.Equal(TaskState.InputRequired, waiting.TaskState);
        Assert.Equal("reply", interaction.InputKind);
        Assert.True(
            await harness.SubmitResponseAsync(
                new UserInputResponse
                {
                    InteractionId = interaction.InteractionId,
                    Cancelled = false,
                    ResponseData = JsonSerializer.SerializeToElement(
                        new { input = TurnPersistenceTestKit.CreateInput("Paris") }
                    ),
                }
            )
        );
        await continuationStarted.Task.WaitAsync(TimeSpan.FromSeconds(10), Ct);

        harness.Interrupt();
        await harness.WaitIdleAsync();

        Assert.Equal(ProjectConversationTurnStatus.Interrupted, (await harness.ReadTurnAsync(reply)).Status);
        Assert.Equal(TaskState.Canceled, (await harness.ReadSessionAsync()).TaskState);
        Assert.Equal(waiting.TaskId, Assert.Single(server.CanceledTaskIds));
        var next = await harness.RunTurnAsync("new task");
        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(next)).Status);
        var request = A2ARemoteAgentTestClient.ReadInput(server.Requests[^1]);
        Assert.NotNull(waiting.ContextId);
        Assert.Equal(waiting.ContextId, request.ContextId);
        Assert.Null(request.TaskId);
    }

    [Fact]
    public async Task RunTurn_CancelledInputRequiredReply_CompletesAndCancelsRemoteTask()
    {
        using var user = ExternalAgentHarness.EnterUser();
        await using var server = await StartAsync(InputRequiredHandler());
        await using var harness = await ExternalAgentHarness.CreateAsync(server);
        var turn = await harness.StartTurnAsync("ask");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(Ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(10));
        UserInputInteraction? interaction = null;
        while (interaction == null)
        {
            interaction = harness
                .ReadMessages(turn)
                .Where(AgwMessageClassifier.IsInteractionRequest)
                .Select(InteractionTestData.Read)
                .OfType<UserInputInteraction>()
                .SingleOrDefault();
            if (interaction == null)
                await Task.Delay(TimeSpan.FromMilliseconds(25), timeout.Token);
        }
        var waiting = await harness.ReadSessionAsync();
        Assert.Equal(TaskState.InputRequired, waiting.TaskState);
        Assert.True(
            await harness.SubmitResponseAsync(
                new UserInputResponse { InteractionId = interaction.InteractionId, Cancelled = true }
            )
        );
        await harness.WaitIdleAsync();

        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(turn)).Status);
        var canceled = await harness.ReadSessionAsync();
        Assert.Equal(TaskState.Canceled, canceled.TaskState);
        Assert.Null(canceled.ReplyRecord);
        Assert.Equal(waiting.TaskId, Assert.Single(server.CanceledTaskIds));
    }

    [Fact]
    public async Task RunTurn_ContinuationRejectedWithTaskNotFound_ClearsRemoteState()
    {
        using var user = ExternalAgentHarness.EnterUser();
        await using var server = await StartAsync(InputRequiredHandler(), ProtocolBindingNames.JsonRpc);
        await using var harness = await ExternalAgentHarness.CreateAsync(server);
        var turn = await harness.StartTurnAsync("ask");
        await WaitForAsync(() => harness.ReadMessages(turn).Any(AgwMessageClassifier.IsInteractionRequest));
        var interaction = Assert.Single(
            harness
                .ReadMessages(turn)
                .Where(AgwMessageClassifier.IsInteractionRequest)
                .Select(InteractionTestData.Read)
                .OfType<UserInputInteraction>()
        );
        var waiting = await harness.ReadSessionAsync();
        Assert.Equal(TaskState.InputRequired, waiting.TaskState);
        Assert.NotNull(waiting.TaskId);
        await server.TaskStore.DeleteTaskAsync(waiting.TaskId, Ct);

        Assert.True(
            await harness.SubmitResponseAsync(
                new UserInputResponse
                {
                    InteractionId = interaction.InteractionId,
                    Cancelled = false,
                    ResponseData = JsonSerializer.SerializeToElement(
                        new { input = TurnPersistenceTestKit.CreateInput("Paris") }
                    ),
                }
            )
        );
        await harness.WaitIdleAsync();

        var request = A2ARemoteAgentTestClient.ReadInput(server.Requests[^1]);
        Assert.Equal(waiting.TaskId, request.TaskId);
        var failed = await harness.ReadTurnAsync(turn);
        Assert.Equal(ProjectConversationTurnStatus.Failed, failed.Status);
        Assert.Equal("5020010", failed.ErrorCode);
        var cleared = await harness.ReadSessionAsync();
        Assert.Null(cleared.ContextId);
        Assert.Null(cleared.TaskId);
        Assert.Null(cleared.TaskState);
        await harness.RunTurnAsync("new task");
        request = A2ARemoteAgentTestClient.ReadInput(server.Requests[^1]);
        Assert.Null(request.ContextId);
        Assert.Null(request.TaskId);
    }

    [Fact]
    public async Task RunTurn_StreamDropped_ResubscribesAndCompletes()
    {
        using var user = ExternalAgentHarness.EnterUser();
        var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var server = await StartAsync(ScriptedAgentHandler.StreamArtifacts(finish.Task, partial: true));
        await using var harness = await ExternalAgentHarness.CreateAsync(server);
        var turn = await harness.StartTurnAsync("go");
        await WaitForAsync(() => harness.ReadMessages(turn).Any(message => HasText(message, "partial")));

        await server.DropActiveStreamsAsync(Ct);
        await WaitForAsync(() => harness.ReadMessages(turn).Count(message => HasText(message, "partial")) == 2);
        finish.SetResult();
        await harness.WaitIdleAsync();

        var messages = harness.ReadMessages(turn);
        Assert.Single(messages, message => HasText(message, "one"));
        Assert.True(HasText(Assert.Single(messages, IsResult), "onepartialtwo"));
        Assert.Single(
            server.Requests,
            request => request.PathAndQuery.Contains("subscribe", StringComparison.OrdinalIgnoreCase)
        );
        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(turn)).Status);
        Assert.Equal(TaskState.Completed, (await harness.ReadSessionAsync()).TaskState);
    }

    [Fact]
    public async Task RunTurn_NonStreamingAgent_PollsUntilCompleted()
    {
        using var user = ExternalAgentHarness.EnterUser();
        var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var server = await StartAsync(ScriptedAgentHandler.StreamArtifacts(finish.Task), streaming: false);
        await using var harness = await ExternalAgentHarness.CreateAsync(server);

        var turn = await harness.StartTurnAsync("go");
        await WaitForAsync(() => server.Requests.Count(request => request.Method == "GET") >= 3);
        finish.SetResult();
        await harness.WaitIdleAsync();

        using var send = JsonDocument.Parse(Assert.Single(server.Requests, request => request.Method == "POST").Body);
        Assert.True(send.RootElement.GetProperty("configuration").GetProperty("returnImmediately").GetBoolean());
        var messages = harness.ReadMessages(turn);
        Assert.True(HasText(Assert.Single(messages, IsResult), "onetwo"));
        Assert.Single(messages, message => HasText(message, "two"));
        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(turn)).Status);
        Assert.Equal(TaskState.Completed, (await harness.ReadSessionAsync()).TaskState);
    }

    internal static ScriptedAgentHandler InputRequiredHandler(TaskCompletionSource? continuationStarted = null) =>
        new(
            async (context, queue, ct) =>
            {
                var updater = new TaskUpdater(queue, context.TaskId, context.ContextId);
                if (context.IsContinuation)
                {
                    if (continuationStarted is not null)
                    {
                        continuationStarted.SetResult();
                        await Task.Delay(Timeout.InfiniteTimeSpan, ct);
                    }
                    await updater.CompleteAsync(Status(context, "done"), ct);
                }
                else if (context.UserText == "ask")
                {
                    await updater.SubmitAsync(ct);
                    await updater.RequireInputAsync(Status(context, "Which city?"), ct);
                }
                else
                {
                    await new MessageResponder(queue, context.ContextId).ReplyAsync("new task", ct);
                }
            }
        );

    private static async Task WaitForAsync(Func<bool> condition)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(Ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(10));
        while (!condition())
        {
            await Task.Delay(TimeSpan.FromMilliseconds(25), timeout.Token);
        }
    }
}
