using System.Diagnostics;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agents.Middleware.Telemetry;

/// <summary>
/// 位于 FunctionInvokingChatClient 的内层：不向它提供 ActivitySource，它就不创建 orchestrate_tools 与 execute_tool span。工具 span 由 ToolInvocationExceptionHandler 以 Step span 为父 span 创建。
/// Sits just inside FunctionInvokingChatClient: without an ActivitySource from below it creates no orchestrate_tools or execute_tool spans. Tool spans are created by ToolInvocationExceptionHandler under the step span.
/// </summary>
internal sealed class FunctionInvocationTelemetryBoundaryChatClient : DelegatingChatClient
{
    public FunctionInvocationTelemetryBoundaryChatClient(IChatClient innerClient)
        : base(innerClient) { }

    public override object? GetService(Type serviceType, object? serviceKey = null) =>
        serviceType == typeof(ActivitySource) ? null : base.GetService(serviceType, serviceKey);
}
