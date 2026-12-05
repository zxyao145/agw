using Agw.Agents.Execution.Agentflows.Workflows;
using Microsoft.Agents.AI.Workflows;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging.Abstractions;

namespace Agw.Agents.Tests;

public class AgentNodeInboxExecutorTests
{
    [Fact]
    public async Task RunStreamingAsync_SecondInputQueuedWhileNodeBusy_RunsAfterNodeCompleted()
    {
        const string nodeId = "agent";
        const string firstInput = "first input";
        const string secondInput = "second input";
        var entry = new TwoInputExecutor($"{nodeId}.inbox", firstInput, secondInput);
        var inbox = new AgentNodeInboxExecutor(nodeId, nodeId, NullLogger.Instance);
        var agent = RequestPort.Create<List<ChatMessage>, List<ChatMessage>>("agent-work").BindAsExecutor();
        var agentResponse = new AgentResponseRelayExecutor($"{nodeId}.response");
        var output = new AgentNodeOutputExecutor($"{nodeId}.output", nodeId);
        var workflow = new WorkflowBuilder(entry)
            .AddEdge(entry, inbox)
            .AddEdge(inbox, agent)
            .AddEdge(agent, agentResponse)
            .AddEdge(agentResponse, output)
            .AddEdge<AgentNodeCompleted>(
                output,
                inbox,
                completed => completed?.NodeId == nodeId,
                "agent-input-ready",
                idempotent: true
            )
            .WithOutputFrom(output)
            .Build();
        var token = TestContext.Current.CancellationToken;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(10));

        await using var run = await InProcessExecution.RunStreamingAsync(
            workflow,
            new List<ChatMessage> { new(ChatRole.User, "start") },
            cancellationToken: token
        );
        await using var events = run.WatchStreamAsync(timeout.Token).GetAsyncEnumerator(timeout.Token);

        Assert.True(
            await run.TrySendMessageAsync(new TurnToken(emitEvents: true)).AsTask().WaitAsync(TimeSpan.FromSeconds(5))
        );
        var firstRequest = await ReadNextRequestAsync(events).WaitAsync(TimeSpan.FromSeconds(5), token);
        var firstMessages = GetRequestMessages(firstRequest);
        Assert.Contains(firstInput, firstMessages.Select(message => message.Text));

        var secondRequestTask = ReadNextRequestAsync(events);
        var secondRequestArrivedEarly = await Task.WhenAny(
            secondRequestTask,
            Task.Delay(TimeSpan.FromMilliseconds(100), token)
        );
        Assert.NotSame(secondRequestTask, secondRequestArrivedEarly);

        var firstResponse = new List<ChatMessage>(firstMessages) { new(ChatRole.Assistant, "first output") };
        await run.SendResponseAsync(firstRequest.Request.CreateResponse(firstResponse));

        var secondRequest = await secondRequestTask.WaitAsync(TimeSpan.FromSeconds(5), token);
        var secondMessages = GetRequestMessages(secondRequest);
        Assert.Contains(secondInput, secondMessages.Select(message => message.Text));
        await run.SendResponseAsync(
            secondRequest.Request.CreateResponse(
                new List<ChatMessage>(secondMessages) { new(ChatRole.Assistant, "second output") }
            )
        );

        while (await events.MoveNextAsync())
        {
            ThrowWorkflowError(events.Current);
            Assert.IsNotType<RequestInfoEvent>(events.Current);
        }
    }

    private static List<ChatMessage> GetRequestMessages(RequestInfoEvent request)
    {
        Assert.True(request.Request.TryGetDataAs<List<ChatMessage>>(out var messages));
        return messages;
    }

    private static async Task<RequestInfoEvent> ReadNextRequestAsync(IAsyncEnumerator<WorkflowEvent> events)
    {
        while (await events.MoveNextAsync())
        {
            ThrowWorkflowError(events.Current);
            if (events.Current is RequestInfoEvent request)
                return request;
        }

        throw new InvalidOperationException("The workflow completed before the expected agent request.");
    }

    private static void ThrowWorkflowError(WorkflowEvent workflowEvent)
    {
        if (workflowEvent is WorkflowErrorEvent { Exception: { } exception })
            throw exception;
        Assert.IsNotType<WorkflowErrorEvent>(workflowEvent);
    }

    [SendsMessage(typeof(List<ChatMessage>))]
    [SendsMessage(typeof(TurnToken))]
    private sealed class AgentResponseRelayExecutor(string id) : Executor<List<ChatMessage>>(id)
    {
        public override async ValueTask HandleAsync(
            List<ChatMessage> messages,
            IWorkflowContext context,
            CancellationToken cancellationToken
        )
        {
            await context.SendMessageAsync(messages, cancellationToken);
            await context.SendMessageAsync(new TurnToken(emitEvents: true), cancellationToken);
        }
    }

    private sealed class TwoInputExecutor(string inboxId, string firstInput, string secondInput)
        : ChatProtocolExecutor("input", new ChatProtocolExecutorOptions { AutoSendTurnToken = false })
    {
        protected override async ValueTask TakeTurnAsync(
            List<ChatMessage> messages,
            IWorkflowContext context,
            bool? emitEvents,
            CancellationToken cancellationToken = default
        )
        {
            await SendInputAsync(firstInput, context, emitEvents, cancellationToken);
            await SendInputAsync(secondInput, context, emitEvents, cancellationToken);
        }

        private async ValueTask SendInputAsync(
            string text,
            IWorkflowContext context,
            bool? emitEvents,
            CancellationToken cancellationToken
        )
        {
            await context.SendMessageAsync(
                new List<ChatMessage> { new(ChatRole.User, text) },
                inboxId,
                cancellationToken
            );
            await context.SendMessageAsync(new TurnToken(emitEvents), inboxId, cancellationToken);
        }
    }
}
