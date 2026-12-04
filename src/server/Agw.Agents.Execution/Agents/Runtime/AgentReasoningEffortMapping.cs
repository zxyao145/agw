using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agents.Runtime;

/// <summary>
/// <para>在 Agent 定义的思考级别、MEAI 的 ReasoningEffort 与 span 属性值之间转换。</para>
/// <para>Converts between the agent definition's thinking level, MEAI ReasoningEffort and span attribute values.</para>
/// </summary>
internal static class AgentReasoningEffortMapping
{
    public static ReasoningEffort? ToChatReasoningEffort(AgentReasoningEffort? effort) =>
        effort switch
        {
            null => null,
            AgentReasoningEffort.None => ReasoningEffort.None,
            AgentReasoningEffort.Low => ReasoningEffort.Low,
            AgentReasoningEffort.Medium => ReasoningEffort.Medium,
            AgentReasoningEffort.High => ReasoningEffort.High,
            AgentReasoningEffort.ExtraHigh => ReasoningEffort.ExtraHigh,
            _ => throw new AgwException(ErrorCodes.InvalidParam, "reasoningEffort is not supported."),
        };

    public static string ToAttributeValue(ReasoningEffort effort) =>
        effort switch
        {
            ReasoningEffort.None => "none",
            ReasoningEffort.Low => "low",
            ReasoningEffort.Medium => "medium",
            ReasoningEffort.High => "high",
            ReasoningEffort.ExtraHigh => "extraHigh",
            _ => throw new AgwException(ErrorCodes.InvalidParam, "reasoningEffort is not supported."),
        };
}
