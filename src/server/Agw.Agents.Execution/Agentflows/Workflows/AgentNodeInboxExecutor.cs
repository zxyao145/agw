using Agw.Agents.Execution.Agentflows.Context;
using Microsoft.Agents.AI.Workflows;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Agentflows.Workflows;

internal sealed record AgentNodeCompleted(string NodeId);

internal sealed class AgentNodeInboxExecutor : ChatProtocolExecutor
{
    private const string InboxStateKey = "agent-node-inbox";
    private readonly string _nodeId;
    private readonly string _nodePath;
    private readonly ILogger _logger;
    private readonly Queue<QueuedAgentNodeInput> _queue = new();
    private bool _busy;

    public AgentNodeInboxExecutor(string nodeId, string nodePath, ILogger logger)
        : base($"{nodeId}.inbox", new ChatProtocolExecutorOptions { AutoSendTurnToken = false })
    {
        _nodeId = nodeId;
        _nodePath = nodePath;
        _logger = logger;
    }

    protected override ProtocolBuilder ConfigureProtocol(ProtocolBuilder protocolBuilder) =>
        base.ConfigureProtocol(protocolBuilder)
            .ConfigureRoutes(routes =>
                routes.AddHandler(
                    (Func<AgentNodeCompleted, IWorkflowContext, CancellationToken, ValueTask>)CompleteAsync,
                    false
                )
            );

    protected override ValueTask TakeTurnAsync(
        List<ChatMessage> messages,
        IWorkflowContext context,
        bool? emitEvents,
        CancellationToken cancellationToken = default
    )
    {
        var input = new QueuedAgentNodeInput(messages, emitEvents);
        if (_busy)
        {
            _queue.Enqueue(input);
            _logger.LogInformation(
                "Queued Agentflow node input for {NodePath}; queue length {QueueLength}.",
                _nodePath,
                _queue.Count
            );
            return ValueTask.CompletedTask;
        }
        return ForwardAsync(input, context, cancellationToken);
    }

    private async ValueTask CompleteAsync(
        AgentNodeCompleted completed,
        IWorkflowContext context,
        CancellationToken cancellationToken
    )
    {
        if (completed.NodeId != _nodeId)
            return;
        _busy = false;
        if (_queue.TryDequeue(out var input))
        {
            _logger.LogInformation(
                "Dequeued Agentflow node input for {NodePath}; queue length {QueueLength}.",
                _nodePath,
                _queue.Count
            );
            await ForwardAsync(input, context, cancellationToken).ConfigureAwait(false);
        }
    }

    private async ValueTask ForwardAsync(
        QueuedAgentNodeInput input,
        IWorkflowContext context,
        CancellationToken cancellationToken
    )
    {
        _busy = true;
        await context.SendMessageAsync(input.Messages, cancellationToken).ConfigureAwait(false);
        await context
            .SendMessageAsync(new TurnToken(emitEvents: input.EmitEvents), cancellationToken)
            .ConfigureAwait(false);
    }

    protected override async ValueTask OnCheckpointingAsync(
        IWorkflowContext context,
        CancellationToken cancellationToken
    )
    {
        await base.OnCheckpointingAsync(context, cancellationToken).ConfigureAwait(false);
        await context
            .QueueStateUpdateAsync(InboxStateKey, new InboxState(_busy, [.. _queue]), cancellationToken)
            .ConfigureAwait(false);
    }

    protected override async ValueTask OnCheckpointRestoredAsync(
        IWorkflowContext context,
        CancellationToken cancellationToken
    )
    {
        await base.OnCheckpointRestoredAsync(context, cancellationToken).ConfigureAwait(false);
        var state = await context.ReadStateAsync<InboxState>(InboxStateKey, cancellationToken).ConfigureAwait(false);
        _busy = state?.Busy == true;
        _queue.Clear();
        foreach (var input in state?.Inputs ?? [])
            _queue.Enqueue(input);
    }

    private sealed record InboxState(bool Busy, IReadOnlyList<QueuedAgentNodeInput> Inputs);

    private sealed record QueuedAgentNodeInput(List<ChatMessage> Messages, bool? EmitEvents);
}

internal sealed class AgentNodeOutputExecutor : ChatProtocolExecutor
{
    private readonly string _nodeId;

    public AgentNodeOutputExecutor(string id, string nodeId)
        : base(id, new ChatProtocolExecutorOptions { AutoSendTurnToken = true }, declareCrossRunShareable: true)
    {
        _nodeId = nodeId;
    }

    protected override ProtocolBuilder ConfigureProtocol(ProtocolBuilder protocolBuilder) =>
        base.ConfigureProtocol(protocolBuilder).SendsMessage<AgentNodeCompleted>();

    protected override async ValueTask TakeTurnAsync(
        List<ChatMessage> messages,
        IWorkflowContext context,
        bool? emitEvents,
        CancellationToken cancellationToken = default
    )
    {
        await context
            .SendMessageAsync(
                messages.Where(message => !AgentExecutionNodeAgent.IsWaitMessage(message)).ToList(),
                cancellationToken
            )
            .ConfigureAwait(false);
        await context
            .SendMessageAsync(new AgentNodeCompleted(_nodeId), $"{_nodeId}.inbox", cancellationToken)
            .ConfigureAwait(false);
    }
}
