namespace Agw.Shared.Diagnostics;

/// <summary>
/// 链路追踪的内容记录配置，配置节 OpenTelemetry。
/// Content capture settings for tracing, from the OpenTelemetry section.
/// </summary>
public sealed class AgwTelemetryOptions
{
    public const string SectionName = "OpenTelemetry";

    /// <summary>
    /// 为 true 时 span 记录消息、工具参数与工具结果。
    /// When true, spans record messages, tool arguments and tool results.
    /// </summary>
    public bool CaptureMessageContent { get; set; } = true;
}
