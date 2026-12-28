using System.Globalization;
using Agw.Shared.Exceptions;
using Agw.Shared.Extensions;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Turns;

/// <summary>
/// 一个 Turn 的身份：开始与结束消息的字段来源。StreamingScopeId 是 TurnId 的字符串形式，客户端用它把实时消息与按 turnId 划分的历史记录放在同一轮下。
/// The identity of one turn: the source of the start and finish message fields. StreamingScopeId is the TurnId as a string, which clients use to place live messages and turnId-scoped history in the same turn.
/// </summary>
internal sealed record TurnEnvelope
{
    public TurnEnvelope(
        Guid turnId,
        Guid conversationId,
        Guid agentId,
        AgentRuntimeType agentType,
        string streamingScopeId,
        int agentflowRevision
    )
    {
        TurnId = turnId;
        ConversationId = conversationId;
        AgentId = agentId;
        AgentType = agentType;
        StreamingScopeId = streamingScopeId;
        AgentflowRevision = agentflowRevision;
    }

    public Guid TurnId { get; init; }
    public Guid ConversationId { get; init; }
    public Guid AgentId { get; init; }
    public AgentRuntimeType AgentType { get; init; }
    public string StreamingScopeId { get; init; }
    public int AgentflowRevision { get; init; }
}

/// <summary>
/// 创建 Turn 生命周期控制消息，并定义 Turn 内消息携带的标识字段。
/// Creates turn lifecycle control messages and defines the identity fields carried by messages inside a turn.
/// </summary>
internal static class TurnMessageFactory
{
    public const string TurnSequenceKey = "turnSequence";
    public const string StepIndexKey = "stepIndex";
    public const string SupersededKey = "superseded";

    public static AgwMessage CreateStarted(TurnEnvelope envelope) =>
        Create(AgwMessageTypes.TurnStart, CreateTurnProperties(envelope));

    public static AgwMessage CreateStepDiscarded(long fromSequence, int completedSteps) =>
        Create(
            AgwMessageTypes.StepDiscarded,
            new AdditionalPropertiesDictionary { ["fromSequence"] = fromSequence, ["completedSteps"] = completedSteps }
        );

    public static AgwMessage CreateFinished(TurnEnvelope envelope, string status, int stepCount, string? errorCode)
    {
        var properties = CreateTurnProperties(envelope);
        properties[AgwMessageClassifier.StatusKey] = status;
        properties["stepCount"] = stepCount;
        if (!string.IsNullOrWhiteSpace(errorCode))
            properties["errorCode"] = errorCode;
        return Create(AgwMessageTypes.TurnFinished, properties);
    }

    /// <summary>
    /// 连接上没有进行中的 Turn 时，用结束消息让客户端退出等待状态。
    /// With no turn running on the connection, a finish message lets the client leave its waiting state.
    /// </summary>
    public static AgwMessage CreateFinished(string status) =>
        Create(
            AgwMessageTypes.TurnFinished,
            new AdditionalPropertiesDictionary { [AgwMessageClassifier.StatusKey] = status }
        );

    /// <summary>
    /// 复制生命周期消息，并标记它的 Turn 已被会话中更新的 Turn 取代；原消息可能属于共享的广播缓冲，不能修改。
    /// Copies a lifecycle message and marks its turn as superseded by a newer turn of the conversation; the original may belong to a shared broadcast buffer and must not change.
    /// </summary>
    public static AgwMessage MarkSuperseded(AgwMessage message) =>
        message with
        {
            AdditionalProperties = new AdditionalPropertiesDictionary(message.AdditionalProperties!)
            {
                [SupersededKey] = true,
            },
        };

    /// <summary>
    /// 结束消息的 errorCode：AgwException 取其七位错误码，其他异常归为执行失败。
    /// The errorCode of a finish message: an AgwException contributes its seven-digit code, other exceptions count as an execution failure.
    /// </summary>
    public static string? GetErrorCode(string status, Exception? failure) =>
        status != AgwTurnStatus.Failed ? null
        : failure is AgwException exception ? exception.Code.ToString(CultureInfo.InvariantCulture)
        : ErrorCodes.AgentExecutionFailed.Code.ToString(CultureInfo.InvariantCulture);

    private static AdditionalPropertiesDictionary CreateTurnProperties(TurnEnvelope envelope)
    {
        var properties = new AdditionalPropertiesDictionary
        {
            [AgwMessageClassifier.TurnIdKey] = envelope.TurnId.ToString("D"),
            [AgwMessageClassifier.ConversationIdKey] = envelope.ConversationId.ToString("D"),
            [AgwMessageClassifier.AgentIdKey] = envelope.AgentId.ToString("D"),
            [AgwMessageClassifier.AgentTypeKey] =
                envelope.AgentType == AgentRuntimeType.Agentflow
                    ? AgwMessageClassifier.AgentflowTypeValue
                    : AgwMessageClassifier.AgentTypeValue,
            [AgwMessageClassifier.StreamingScopeIdKey] = envelope.StreamingScopeId,
        };
        if (envelope.AgentType == AgentRuntimeType.Agentflow)
            properties[AgwMessageClassifier.AgentflowRevisionKey] = envelope.AgentflowRevision;
        return properties;
    }

    private static AgwMessage Create(string type, AdditionalPropertiesDictionary properties)
    {
        properties[AgwMessageClassifier.TypeKey] = type;
        return new AgwMessage(
            Guid.CreateVersion7().Normalize(),
            Constants.DefaultAgentAuthor,
            AiRole.System,
            [new AgwTextContent { Content = "" }],
            properties
        );
    }
}
