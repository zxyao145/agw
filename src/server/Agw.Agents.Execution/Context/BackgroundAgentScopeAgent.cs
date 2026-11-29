using Agw.Agents.Execution.Diagnostics;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Context;

/// <summary>
/// 后台 Agent 的最外层：从所属执行作用域派生后台 Agent 的作用域，并把它的执行数据注入运行选项。
/// The outermost layer of a background Agent: derives the background scope from the owning execution scope and injects its data into the run options.
/// </summary>
/// <remarks>
/// 后台 Agent 作用域的当前执行者是后台 Agent 自己，且没有交互通道。
/// The background scope's executor is the background Agent itself, and it has no interaction channel.
/// </remarks>
internal sealed class BackgroundAgentScopeAgent : DelegatingAIAgent
{
    private readonly Guid _agentId;
    private readonly EngineKind _engineKind;

    public BackgroundAgentScopeAgent(AIAgent innerAgent, Guid agentId, EngineKind engineKind)
        : base(innerAgent)
    {
        _agentId = agentId;
        _engineKind = engineKind;
    }

    protected override async Task<AgentResponse> RunCoreAsync(
        IEnumerable<ChatMessage> messages,
        AgentSession? session = null,
        AgentRunOptions? options = null,
        CancellationToken cancellationToken = default
    )
    {
        var input = messages.ToList();
        var scope = BeginScope(input);
        using var pushed = scope.Push();
        try
        {
            var response = await InnerAgent
                .RunAsync(input, session, ExecutionRunOptions.With(options, scope.Context), cancellationToken)
                .ConfigureAwait(false);
            scope.Telemetry.RecordInvocationOutput(response.Messages);
            scope.Telemetry.EndInvocation(null, null);
            return response;
        }
        catch (OperationCanceledException)
        {
            scope.Telemetry.EndInvocation(null, null);
            throw;
        }
        catch (Exception exception)
        {
            scope.Telemetry.EndInvocation(null, exception);
            throw;
        }
    }

    protected override IAsyncEnumerable<AgentResponseUpdate> RunCoreStreamingAsync(
        IEnumerable<ChatMessage> messages,
        AgentSession? session = null,
        AgentRunOptions? options = null,
        CancellationToken cancellationToken = default
    )
    {
        var input = messages.ToList();
        var scope = BeginScope(input);
        return scope.RunStreaming(
            ExecutionTelemetry.RunAgent(
                scope,
                InnerAgent.RunStreamingAsync(
                    input,
                    session,
                    ExecutionRunOptions.With(options, scope.Context),
                    cancellationToken
                ),
                cancellationToken
            )
        );
    }

    /// <summary>
    /// 派生后台 Agent 作用域，并以调用它的工具 span 为父 span 开始 invoke_agent span。
    /// Derives the background Agent scope and begins its invoke_agent span under the calling tool span.
    /// </summary>
    private ExecutionScope BeginScope(IReadOnlyList<ChatMessage> input)
    {
        var scope = ExecutionScope.Required.CreateBackgroundAgentScope(_agentId, _engineKind);
        scope.Telemetry.BeginInvocation(
            ExecutionActivities.StartBackgroundAgent(scope, InnerAgent.Name),
            scope.Telemetry.CaptureMessageContent
        );
        scope.Telemetry.RecordInvocationInput(input);
        return scope;
    }
}
