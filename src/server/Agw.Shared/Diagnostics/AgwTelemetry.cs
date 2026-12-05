using System.Diagnostics;
using Agw.Shared.Exceptions;

namespace Agw.Shared.Diagnostics;

/// <summary>
/// 链路追踪的 ActivitySource 名称、span 名称、属性名与事件名，以及 traceparent 与 ActivityContext 的转换。
/// ActivitySource names, span names, attribute names and event names for tracing, plus traceparent conversion.
/// </summary>
public static class AgwTelemetry
{
    /// <summary>Turn、Segment、Step、Superstep、工具调用与后台 Agent 的 span。</summary>
    public const string ExecutionSourceName = "Agw.Execution";

    public const string AgentflowExecutionSourceName = "Agw.Agentflow.Execution.Persistence";

    /// <summary>MEAI OpenTelemetryChatClient 的 ActivitySource 与 Meter。</summary>
    public const string GenAISourceName = "Agw.GenAI";

    public const string TurnSpanName = "turn";
    public const string TurnFinishSpanName = "turn.finish";

    /// <summary>
    /// 返回 W3C traceparent；Activity 为空时返回 null。
    /// Returns the W3C traceparent, or null when the activity is null.
    /// </summary>
    public static string? FormatTraceParent(Activity? activity) => activity?.Id;

    /// <summary>
    /// 解析 Agw 保存的 traceparent；值无效时抛出 AgentExecutionFailed。
    /// Parses a traceparent saved by Agw; an invalid value throws AgentExecutionFailed.
    /// </summary>
    public static ActivityContext? ParseTraceParent(string? traceParent)
    {
        if (traceParent == null)
            return null;
        if (!ActivityContext.TryParse(traceParent, null, isRemote: true, out var context))
            throw new AgwException(ErrorCodes.AgentExecutionFailed, "Invalid traceparent.");
        return context;
    }

    public static class Attributes
    {
        public const string OperationName = "gen_ai.operation.name";
        public const string ConversationId = "gen_ai.conversation.id";
        public const string AgentId = "gen_ai.agent.id";
        public const string AgentName = "gen_ai.agent.name";
        public const string InputMessages = "gen_ai.input.messages";
        public const string OutputMessages = "gen_ai.output.messages";
        public const string ToolName = "gen_ai.tool.name";
        public const string ToolCallId = "gen_ai.tool.call.id";
        public const string ToolType = "gen_ai.tool.type";
        public const string ToolDescription = "gen_ai.tool.description";
        public const string ToolCallArguments = "gen_ai.tool.call.arguments";
        public const string ToolCallResult = "gen_ai.tool.call.result";
        public const string ErrorType = "error.type";

        public const string RequestReasoningEffort = "agw.request.reasoning_effort";
        public const string ProjectId = "agw.project.id";
        public const string ContextId = "agw.conversation.context_id";
        public const string Generation = "agw.conversation.generation";
        public const string SessionHistoryScope = "agw.session.history_scope";
        public const string ProviderSessionId = "agw.session.provider_session_id";
        public const string TurnId = "agw.turn.id";
        public const string TurnTargetType = "agw.turn.target.type";
        public const string TurnTargetId = "agw.turn.target.id";
        public const string TurnInputMessageId = "agw.turn.input_message.id";
        public const string ExecutionProvider = "agw.execution.provider";
        public const string SegmentIndex = "agw.turn.segment.index";
        public const string SegmentOutcome = "agw.segment.outcome";
        public const string TurnStatus = "agw.turn.status";
        public const string TurnStepCount = "agw.turn.step_count";
        public const string StepIndex = "agw.step.index";
        public const string StepResumed = "agw.step.resumed";
        public const string AgentEngine = "agw.agent.engine";
        public const string AgentflowId = "agw.agentflow.id";
        public const string AgentflowRevision = "agw.agentflow.revision";
        public const string NodeId = "agw.agentflow.node.id";
        public const string NodeName = "agw.agentflow.node.name";
        public const string NodeKind = "agw.agentflow.node.kind";
        public const string NodeStatus = "agw.agentflow.node.status";
        public const string NodeActivationIndex = "agw.agentflow.node.activation_index";
        public const string NodePath = "agw.agentflow.node.path";
        public const string ToolOutcome = "agw.tool.outcome";
        public const string InteractionBatchId = "agw.interaction.batch_id";
        public const string InteractionIds = "agw.interaction.ids";
        public const string InteractionKinds = "agw.interaction.kinds";
        public const string SteerId = "agw.steer.id";
    }

    public static class Events
    {
        public const string HumanInteractionRequested = "agw.human_interaction.requested";
        public const string HumanInteractionAnswered = "agw.human_interaction.answered";
        public const string SteerDelivered = "agw.steer.delivered";
        public const string SteerReturned = "agw.steer.returned";
    }
}
