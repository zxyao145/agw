using System.Diagnostics;
using System.Text.Json;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Diagnostics;
using Agw.Shared.Utils;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agentflows.Observability;

internal static class AgentflowNodeExecutionActivity
{
    internal const string SourceName = "Agw.Agentflow.Execution.Persistence";
    private const string CapturePropertyName = "AgentflowNodeExecutionCapture";
    private static readonly ActivitySource Source = new(SourceName);
    private static readonly JsonSerializerOptions JsonOptions = WebJsonOptions.Default;

    public static AgentflowNodeExecutionActivityScope StartAgent(
        AgentflowExecutionTraceContext execution,
        Guid agentflowId,
        int agentflowRevision,
        string nodeId,
        string? nodeName,
        Guid? agentId,
        string? agentName,
        IReadOnlyList<ChatMessage> input,
        ActivityContext? parent
    )
    {
        return Start(
            execution,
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
    }

    public static AgentflowNodeExecutionActivityScope StartHumanGate(
        AgentflowExecutionTraceContext execution,
        Guid agentflowId,
        int agentflowRevision,
        string nodeId,
        string? nodeName,
        IReadOnlyList<ChatMessage> input,
        ActivityContext? parent
    )
    {
        return Start(
            execution,
            agentflowId,
            agentflowRevision,
            nodeId,
            nodeName,
            AgentflowNodeKind.HumanGate,
            null,
            null,
            input,
            parent
        );
    }

    internal static bool TryCreateTrace(Activity activity, out AgentflowTrace? trace)
    {
        if (activity.GetCustomProperty(CapturePropertyName) is not AgentflowNodeExecutionCapture capture)
        {
            trace = null;
            return false;
        }

        trace = new AgentflowTrace
        {
            Id = Guid.CreateVersion7(),
            StartTimeUtc = activity.StartTimeUtc,
            ProjectId = capture.Execution.ProjectId,
            ContextId = capture.Execution.ContextId,
            TaskId = capture.Execution.TaskId,
            AgentflowId = capture.AgentflowId,
            Extra = new AgentflowTraceExtra { AgentflowRevision = capture.AgentflowRevision },
            NodeId = capture.NodeId,
            NodeName = capture.NodeName,
            NodeKind = capture.NodeKind,
            AgentId = capture.AgentId,
            AgentName = capture.AgentName,
            Input = capture.Input,
            DurationMilliseconds = Math.Max(0, (long)activity.Duration.TotalMilliseconds),
            Status = capture.Status,
            Error = capture.Error,
        };
        return true;
    }

    private static AgentflowNodeExecutionActivityScope Start(
        AgentflowExecutionTraceContext execution,
        Guid agentflowId,
        int agentflowRevision,
        string nodeId,
        string? nodeName,
        AgentflowNodeKind nodeKind,
        Guid? agentId,
        string? agentName,
        IReadOnlyList<ChatMessage> input,
        ActivityContext? parent
    )
    {
        // Agent 节点是一次 Agent 调用，按 GenAI 约定命名为 invoke_agent；人工审批节点保持 agentflow.node {nodeId}。
        // An Agent node is one Agent invocation and is named invoke_agent per the GenAI conventions; a human gate keeps agentflow.node {nodeId}.
        var operationName = nodeKind == AgentflowNodeKind.Agent ? "invoke_agent" : $"agentflow.node {nodeId}";
        var activity = Source.StartActivity(operationName, ActivityKind.Internal, parent ?? default);
        if (activity == null)
        {
            return new AgentflowNodeExecutionActivityScope(null, null);
        }

        if (nodeKind == AgentflowNodeKind.Agent)
        {
            activity.SetTag(AgwTelemetry.Attributes.OperationName, "invoke_agent");
            var targetName = agentName ?? nodeName ?? nodeId;
            activity.DisplayName = $"invoke_agent {targetName}";
            activity.SetTag(AgwTelemetry.Attributes.AgentName, targetName);
            if (agentId is { } id)
                activity.SetTag(AgwTelemetry.Attributes.AgentId, id.ToString());
        }
        activity.SetTag(AgwTelemetry.Attributes.AgentflowId, agentflowId.ToString());
        activity.SetTag(AgwTelemetry.Attributes.AgentflowRevision, agentflowRevision);
        activity.SetTag(AgwTelemetry.Attributes.NodeId, nodeId);
        if (nodeName != null)
            activity.SetTag(AgwTelemetry.Attributes.NodeName, nodeName);
        activity.SetTag(AgwTelemetry.Attributes.NodeKind, nodeKind.ToString());

        var capture = new AgentflowNodeExecutionCapture(
            execution,
            agentflowId,
            agentflowRevision,
            nodeId,
            nodeName,
            nodeKind,
            agentId,
            agentName,
            SerializeInput(input)
        );
        activity.SetCustomProperty(CapturePropertyName, capture);
        return new AgentflowNodeExecutionActivityScope(activity, capture);
    }

    private static string SerializeInput(IReadOnlyList<ChatMessage> input)
    {
        try
        {
            var messages = input.Select(message => new
            {
                role = message.Role.ToString(),
                message.MessageId,
                message.AuthorName,
                message.CreatedAt,
                contents = message
                    .Contents.Select(content =>
                        JsonSerializer.SerializeToElement(content, content.GetType(), JsonOptions)
                    )
                    .ToArray(),
                message.AdditionalProperties,
            });
            return JsonSerializer.Serialize(messages, JsonOptions);
        }
        catch (Exception exception) when (exception is JsonException or NotSupportedException)
        {
            return $"[Unserializable: {exception.GetType().Name}]";
        }
    }

    internal sealed class AgentflowNodeExecutionCapture
    {
        public AgentflowNodeExecutionCapture(
            AgentflowExecutionTraceContext execution,
            Guid agentflowId,
            int agentflowRevision,
            string nodeId,
            string? nodeName,
            AgentflowNodeKind nodeKind,
            Guid? agentId,
            string? agentName,
            string input
        )
        {
            Execution = execution;
            AgentflowId = agentflowId;
            AgentflowRevision = agentflowRevision;
            NodeId = nodeId;
            NodeName = nodeName;
            NodeKind = nodeKind;
            AgentId = agentId;
            AgentName = agentName;
            Input = input;
        }

        public AgentflowExecutionTraceContext Execution { get; }
        public Guid AgentflowId { get; }
        public int AgentflowRevision { get; }
        public string NodeId { get; }
        public string? NodeName { get; }
        public AgentflowNodeKind NodeKind { get; }
        public Guid? AgentId { get; }
        public string? AgentName { get; }
        public string Input { get; }
        public AgentflowNodeExecutionStatus Status { get; set; } = AgentflowNodeExecutionStatus.Cancelled;
        public string? Error { get; set; }
    }
}

internal sealed class AgentflowNodeExecutionActivityScope : IDisposable
{
    private readonly AgentflowNodeExecutionActivity.AgentflowNodeExecutionCapture? _capture;
    private int _disposed;

    public AgentflowNodeExecutionActivityScope(
        Activity? activity,
        AgentflowNodeExecutionActivity.AgentflowNodeExecutionCapture? capture
    )
    {
        Activity = activity;
        _capture = capture;
    }

    public Activity? Activity { get; }

    public void Complete()
    {
        if (_capture != null)
        {
            _capture.Status = AgentflowNodeExecutionStatus.Succeeded;
            _capture.Error = null;
        }
    }

    public void Reject()
    {
        if (_capture != null)
        {
            _capture.Status = AgentflowNodeExecutionStatus.Rejected;
            _capture.Error = null;
        }
    }

    public void Cancel()
    {
        if (_capture != null)
        {
            _capture.Status = AgentflowNodeExecutionStatus.Cancelled;
            _capture.Error = null;
        }
    }

    public void Fail(Exception exception)
    {
        Fail($"{exception.GetType().FullName}: {exception.Message}");
    }

    public void Fail(string error)
    {
        if (_capture != null)
        {
            _capture.Status = AgentflowNodeExecutionStatus.Failed;
            _capture.Error = error;
        }
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 0)
        {
            Activity?.Stop();
        }
    }
}
