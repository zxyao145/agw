using System.Diagnostics;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.Inbound.Connections;
using Agw.Shared.Diagnostics;

namespace Agw.Agents.Execution.Diagnostics;

/// <summary>
/// Agw.Execution ActivitySource 与执行过程中各类 span 的创建方法。
/// The Agw.Execution ActivitySource and the factory methods of the execution spans.
/// </summary>
internal static class ExecutionActivities
{
    public static readonly ActivitySource Source = new(AgwTelemetry.ExecutionSourceName);

    /// <summary>
    /// 启动 Turn 根 span：清除 Activity.Current 后启动，让它开始新的 trace；调用方 span 作为 link。启动后它是 Activity.Current，调用方负责恢复。
    /// Starts the turn root span: Activity.Current is cleared first so it begins a new trace, and the caller span becomes a link. It is Activity.Current afterwards; the caller restores the previous one.
    /// </summary>
    public static Activity? StartTurnRoot(
        AgentExecutionTask task,
        Guid turnId,
        ExecutionTarget target,
        Guid? inputMessageId,
        ExecutionProvider provider
    )
    {
        var caller = Activity.Current;
        Activity.Current = null;
        var activity = Source.StartActivity(
            AgwTelemetry.TurnSpanName,
            ActivityKind.Internal,
            default(ActivityContext),
            links: caller == null ? null : [new ActivityLink(caller.Context)]
        );
        if (activity == null)
        {
            Activity.Current = caller;
            return null;
        }

        activity.SetTag(AgwTelemetry.Attributes.TurnId, turnId.ToString());
        activity.SetTag(AgwTelemetry.Attributes.ConversationId, task.ProjectConversationId.ToString());
        activity.SetTag(AgwTelemetry.Attributes.ProjectId, task.ProjectId.ToString());
        activity.SetTag(AgwTelemetry.Attributes.ContextId, task.ContextId);
        activity.SetTag(AgwTelemetry.Attributes.Generation, task.Generation);
        activity.SetTag(
            AgwTelemetry.Attributes.TurnTargetType,
            target.AgentType == AgentRuntimeType.Agentflow ? "agentflow" : "agent"
        );
        activity.SetTag(AgwTelemetry.Attributes.TurnTargetId, target.AgentId.ToString());
        if (inputMessageId is { } messageId)
            activity.SetTag(AgwTelemetry.Attributes.TurnInputMessageId, messageId.ToString());
        activity.SetTag(AgwTelemetry.Attributes.ExecutionProvider, FormatProvider(provider));
        return activity;
    }

    /// <summary>
    /// 启动 Segment span：Turn 在一个进程中连续执行的一段，父 span 是 Turn 根 span。调用方的 Activity.Current 不变，Segment span 由作用域的 Push 设为当前 span。
    /// Starts the segment span: one continuous execution of the turn in one process, parented to the turn root span. The caller's Activity.Current is unchanged; the scope's Push makes the segment current.
    /// </summary>
    public static Activity? StartSegment(
        ExecutionScope scope,
        ActivityContext? parent,
        string operationName,
        string? targetName,
        int segmentIndex
    )
    {
        var previous = Activity.Current;
        var activity = Source.StartActivity(operationName, ActivityKind.Internal, parent ?? default);
        Activity.Current = previous;
        if (activity == null)
            return null;
        var context = scope.Context;
        activity.SetTag(AgwTelemetry.Attributes.OperationName, operationName);
        activity.SetTag(AgwTelemetry.Attributes.AgentId, (context.AgentId ?? context.TurnTargetId).ToString());
        if (targetName != null)
            SetTargetName(activity, operationName, targetName);
        activity.SetTag(AgwTelemetry.Attributes.ConversationId, context.ProjectConversationId.ToString());
        activity.SetTag(AgwTelemetry.Attributes.TurnId, context.TurnId.ToString());
        activity.SetTag(AgwTelemetry.Attributes.SegmentIndex, segmentIndex);
        activity.SetTag(AgwTelemetry.Attributes.ExecutionProvider, FormatProvider(context.Provider));
        if (context.EngineKind is { } engineKind)
            activity.SetTag(AgwTelemetry.Attributes.AgentEngine, engineKind.ToString());
        return activity;
    }

    /// <summary>
    /// 写入目标名称：span 显示名称为 "{operationName} {targetName}"，并写入 gen_ai.agent.name。
    /// Records the target name: the display name becomes "{operationName} {targetName}" and gen_ai.agent.name is set.
    /// </summary>
    public static void SetTargetName(Activity activity, string operationName, string targetName)
    {
        activity.DisplayName = $"{operationName} {targetName}";
        activity.SetTag(AgwTelemetry.Attributes.AgentName, targetName);
    }

    /// <summary>
    /// 启动后台 Agent 的 invoke_agent span，父 span 是 Activity.Current（调用它的 execute_tool span）；调用方的 Activity.Current 不变。
    /// Starts the background Agent's invoke_agent span under Activity.Current (the calling execute_tool span); the caller's Activity.Current is unchanged.
    /// </summary>
    public static Activity? StartBackgroundAgent(ExecutionScope scope, string? agentName)
    {
        var activity = StartDetached("invoke_agent", Activity.Current?.Context ?? default);
        if (activity == null)
            return null;
        var context = scope.Context;
        activity.SetTag(AgwTelemetry.Attributes.OperationName, "invoke_agent");
        if (context.AgentId is { } agentId)
            activity.SetTag(AgwTelemetry.Attributes.AgentId, agentId.ToString());
        if (!string.IsNullOrEmpty(agentName))
            SetTargetName(activity, "invoke_agent", agentName);
        activity.SetTag(AgwTelemetry.Attributes.ConversationId, context.ProjectConversationId.ToString());
        activity.SetTag(AgwTelemetry.Attributes.TurnId, context.TurnId.ToString());
        if (context.EngineKind is { } engineKind)
            activity.SetTag(AgwTelemetry.Attributes.AgentEngine, engineKind.ToString());
        return activity;
    }

    /// <summary>
    /// 启动 step {stepIndex}，父 span 是调用 span；调用方的 Activity.Current 不变。
    /// Starts step {stepIndex} under the invocation span; the caller's Activity.Current is unchanged.
    /// </summary>
    public static Activity? StartStep(Activity invocation, int stepIndex, bool resumed)
    {
        var activity = StartDetached("step", invocation.Context);
        if (activity == null)
            return null;
        activity.DisplayName = $"step {stepIndex}";
        activity.SetTag(AgwTelemetry.Attributes.StepIndex, stepIndex);
        if (resumed)
            activity.SetTag(AgwTelemetry.Attributes.StepResumed, true);
        return activity;
    }

    /// <summary>
    /// 启动 execute_tool {toolName}；父 span 为空时不创建。调用方的 Activity.Current 不变。
    /// Starts execute_tool {toolName}; nothing is created without a parent. The caller's Activity.Current is unchanged.
    /// </summary>
    public static Activity? StartTool(
        Activity? parent,
        string toolName,
        string? callId,
        string? description,
        string? conversationId
    )
    {
        if (parent == null)
            return null;
        var activity = StartDetached("execute_tool", parent.Context);
        if (activity == null)
            return null;
        activity.DisplayName = $"execute_tool {toolName}";
        activity.SetTag(AgwTelemetry.Attributes.OperationName, "execute_tool");
        activity.SetTag(AgwTelemetry.Attributes.ToolName, toolName);
        activity.SetTag(AgwTelemetry.Attributes.ToolType, "function");
        if (callId != null)
            activity.SetTag(AgwTelemetry.Attributes.ToolCallId, callId);
        if (!string.IsNullOrEmpty(description))
            activity.SetTag(AgwTelemetry.Attributes.ToolDescription, description);
        if (conversationId != null)
            activity.SetTag(AgwTelemetry.Attributes.ConversationId, conversationId);
        return activity;
    }

    /// <summary>
    /// 启动 superstep {index}，父 span 是 Agentflow Segment span；调用方的 Activity.Current 不变。
    /// Starts superstep {index} under the Agentflow segment span; the caller's Activity.Current is unchanged.
    /// </summary>
    public static Activity? StartSuperstep(Activity segment, int index)
    {
        var activity = StartDetached("superstep", segment.Context);
        if (activity == null)
            return null;
        activity.DisplayName = $"superstep {index}";
        activity.SetTag(AgwTelemetry.Attributes.StepIndex, index);
        return activity;
    }

    /// <summary>
    /// 启动 steer.returned span，父 span 是调用 span；调用方的 Activity.Current 不变。
    /// Starts the steer.returned span under the invocation span; the caller's Activity.Current is unchanged.
    /// </summary>
    public static Activity? StartSteerReturned(Activity invocation) =>
        StartDetached("steer.returned", invocation.Context);

    private static Activity? StartDetached(string operationName, ActivityContext parent)
    {
        var previous = Activity.Current;
        var activity = Source.StartActivity(operationName, ActivityKind.Internal, parent);
        Activity.Current = previous;
        return activity;
    }

    public static string FormatProvider(ExecutionProvider provider) =>
        provider == ExecutionProvider.Distributed ? "distributed" : "in_process";
}
