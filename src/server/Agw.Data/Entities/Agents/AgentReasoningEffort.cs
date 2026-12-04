using System.Text.Json.Serialization;

namespace Agw.Shared.Data.Entities.Agents;

/// <summary>
/// <para>System Agent 每次模型请求的思考级别；为空时使用模型默认值。</para>
/// <para>Thinking level of each System agent model request; null uses the model default.</para>
/// </summary>
[JsonConverter(typeof(JsonStringEnumConverter<AgentReasoningEffort>))]
public enum AgentReasoningEffort
{
    [JsonStringEnumMemberName("none")]
    None,

    [JsonStringEnumMemberName("low")]
    Low,

    [JsonStringEnumMemberName("medium")]
    Medium,

    [JsonStringEnumMemberName("high")]
    High,

    [JsonStringEnumMemberName("extraHigh")]
    ExtraHigh,
}
