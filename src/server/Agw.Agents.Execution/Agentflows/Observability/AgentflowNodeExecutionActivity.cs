using System.Diagnostics;
using Agw.Agents.Execution.Diagnostics;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Diagnostics;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agentflows.Observability;

internal static class AgentflowNodeExecutionActivity
{
    private static readonly ActivitySource Source = new(AgwTelemetry.AgentflowExecutionSourceName);

    public static AgentflowNodeExecutionActivityScope StartAgent(
        Guid agentflowId,
        int agentflowRevision,
        string nodeId,
        string? nodeName,
        Guid? agentId,
        string? agentName,
        IReadOnlyList<ChatMessage>? input,
        Activity? parent
    ) =>
        Start(
            agentflowId,
            agentflowRevision,
            nodeId,
            nodeName,
            AgentflowNodeKind.Agent,
            agentId,
            agentName,
            input,
            parent
        );

    public static AgentflowNodeExecutionActivityScope StartHumanGate(
        Guid agentflowId,
        int agentflowRevision,
        string nodeId,
        string? nodeName,
        IReadOnlyList<ChatMessage>? input,
        Activity? parent
    ) =>
        Start(agentflowId, agentflowRevision, nodeId, nodeName, AgentflowNodeKind.HumanGate, null, null, input, parent);

    private static AgentflowNodeExecutionActivityScope Start(
        Guid agentflowId,
        int agentflowRevision,
        string nodeId,
        string? nodeName,
        AgentflowNodeKind nodeKind,
        Guid? agentId,
        string? agentName,
        IReadOnlyList<ChatMessage>? input,
        Activity? parent
    )
    {
        var operationName = nodeKind == AgentflowNodeKind.Agent ? "invoke_agent" : $"agentflow.node {nodeId}";
        var activity = Source.StartActivity(operationName, ActivityKind.Internal, parent?.Context ?? default);
        if (activity == null)
            return new AgentflowNodeExecutionActivityScope(null);

        if (parent?.TraceId == activity.TraceId)
            ExecutionTraceActivityIdentity.From(parent)?.AttachTo(activity);
        if (nodeKind == AgentflowNodeKind.Agent)
        {
            activity.SetTag(AgwTelemetry.Attributes.OperationName, operationName);
            ExecutionActivities.SetTargetName(activity, operationName, agentName ?? nodeName ?? nodeId);
            if (agentId is { } id)
                activity.SetTag(AgwTelemetry.Attributes.AgentId, id.ToString());
        }
        activity.SetTag(AgwTelemetry.Attributes.AgentflowId, agentflowId.ToString());
        activity.SetTag(AgwTelemetry.Attributes.AgentflowRevision, agentflowRevision);
        activity.SetTag(AgwTelemetry.Attributes.NodeId, nodeId);
        if (nodeName != null)
            activity.SetTag(AgwTelemetry.Attributes.NodeName, nodeName);
        activity.SetTag(AgwTelemetry.Attributes.NodeKind, nodeKind.ToString());
        if (input != null)
            activity.SetTag(AgwTelemetry.Attributes.InputMessages, GenAIMessageSerializer.Serialize(input));

        return new AgentflowNodeExecutionActivityScope(activity);
    }
}

internal sealed class AgentflowNodeExecutionActivityScope : IDisposable
{
    private int _disposed;

    public AgentflowNodeExecutionActivityScope(Activity? activity)
    {
        Activity = activity;
        Cancel();
    }

    public Activity? Activity { get; }

    public void Complete() => SetOutcome("succeeded", ActivityStatusCode.Ok);

    public void Reject() => SetOutcome("rejected", ActivityStatusCode.Ok);

    public void Cancel() => SetOutcome("cancelled", ActivityStatusCode.Unset);

    public void WaitForHuman() => SetOutcome("waiting_for_human", ActivityStatusCode.Unset);

    public void Fail(Exception exception) => Fail($"{exception.GetType().FullName}: {exception.Message}");

    public void Fail(string error) => SetOutcome("failed", ActivityStatusCode.Error, error);

    private void SetOutcome(string outcome, ActivityStatusCode status, string? description = null)
    {
        Activity?.SetTag(AgwTelemetry.Attributes.NodeStatus, outcome);
        Activity?.SetStatus(status, description);
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 0)
            Activity?.Stop();
    }
}
