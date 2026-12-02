using Agw.Agents.Execution.Runtimes;
using Microsoft.Agents.AI;

namespace Agw.Agents.Execution.Agents.Runtime;

/// <summary>
/// 从 Agent Definition 构造 Runtime 与节点 Agent。
/// Builds Runtimes from Agent definitions.
/// </summary>
public interface IAgentRuntimeFactory
{
    /// <summary>
    /// 判断 runtime 的 Agent 定义是否仍然是当前版本。
    /// Report whether the runtime still matches the current Agent definition.
    /// </summary>
    Task<bool> IsRuntimeCurrentAsync(AgentRuntime runtime, CancellationToken cancellationToken = default);

    Task<AIAgent?> CreateMagenticManagerAgentAsync(
        Guid modelProviderId,
        string? instructions,
        CancellationToken cancellationToken = default
    );

    Task<AgentRuntime?> CreateRuntimeAsync(
        Guid agentId,
        AgentExecutionTask task,
        ExecutionSettings settings,
        CancellationToken cancellationToken = default,
        AgentflowNodeSessionKey? nodeSessionKey = null
    );

    Task SetModeAsync(AgentRuntime runtime, string mode, CancellationToken cancellationToken = default);
}
