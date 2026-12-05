using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Agents.Execution.Agentflows.Context;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Agents.Sessions;
using Agw.Agents.Execution.Agents.Turns;
using Agw.Agents.Execution.Runtimes;
using Agw.Files.Abstracts;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Agentflows.Runtime;

/// <summary>
/// 按一个 Agentflow 定义构造、绑定到某个对话的运行实例；每个 Turn 由 AgentflowRuntimeFactory 编译 Workflow。
/// The running instance built from one Agentflow definition and bound to a conversation; AgentflowRuntimeFactory compiles the Workflow for each turn.
/// </summary>
public sealed class AgentflowRuntime : IAsyncDisposable
{
    private readonly Dictionary<string, RetainedNodeRuntime> _retained = new(StringComparer.Ordinal);
    private readonly Lock _retainedGate = new();

    internal AgentflowRuntime(
        Guid agentflowId,
        AgentExecutionTask task,
        ExecutionSettings settings,
        bool deferHumanInteractions
    )
    {
        AgentflowId = agentflowId;
        Task = task;
        Settings = settings;
        DeferHumanInteractions = deferHumanInteractions;
    }

    public Guid AgentflowId { get; }

    public AgentExecutionTask Task { get; }

    public ExecutionSettings Settings { get; private set; }

    internal void ApplyExecutionSettings(ExecutionSettings settings) => Settings = settings;

    /// <summary>
    /// 节点 Agent 是否把输入工具包装为可存档的审批边界。
    /// Whether node Agents wrap input tools as checkpointable approval boundaries.
    /// </summary>
    public bool DeferHumanInteractions { get; }

    internal AgentflowCheckpointRuntimeState CheckpointState { get; } = new();

    internal IReadOnlySet<Guid> CheckpointOccurrenceIds => CheckpointState.OccurrenceIds;

    internal bool TryGetCheckpoint(Guid occurrenceId, out AgentflowCheckpointSnapshot? checkpoint) =>
        CheckpointState.TryGet(occurrenceId, out checkpoint);

    internal void RemoveCheckpointsAfter(long boundarySequence) => CheckpointState.RemoveAfter(boundarySequence);

    internal RetainedNodeRuntime? TakeRetainedRuntime(string sessionKey)
    {
        lock (_retainedGate)
            return _retained.Remove(sessionKey, out var runtime) ? runtime : null;
    }

    internal void Retain(string sessionKey, RetainedNodeRuntime runtime)
    {
        lock (_retainedGate)
            _retained.Add(sessionKey, runtime);
    }

    internal async Task ReleaseNodeRuntimesAsync(IReadOnlyList<string> sessionKeys)
    {
        foreach (var sessionKey in sessionKeys)
            if (TakeRetainedRuntime(sessionKey) is { } runtime)
                await runtime.DisposeAsync().ConfigureAwait(false);
    }

    public async ValueTask DisposeAsync()
    {
        CheckpointState.Clear();
        RetainedNodeRuntime[] resources;
        lock (_retainedGate)
        {
            resources = _retained.Values.ToArray();
            _retained.Clear();
        }
        foreach (var resource in resources)
            await resource.DisposeAsync().ConfigureAwait(false);
    }
}

internal sealed class RetainedNodeRuntime(AsyncServiceScope services, AgentRuntime runtime, long nodePermissionVersion)
    : IAsyncDisposable
{
    public AgentRuntime Runtime { get; } = runtime;
    public long NodePermissionVersion { get; } = nodePermissionVersion;
    public IAgentRuntimeFactory Factory => services.ServiceProvider.GetRequiredService<IAgentRuntimeFactory>();
    public IAgentflowNodeModeRequestStore NodeModes =>
        services.ServiceProvider.GetRequiredService<IAgentflowNodeModeRequestStore>();
    public IProjectWorkspaceAccess WorkspaceAccess =>
        services.ServiceProvider.GetRequiredService<IProjectWorkspaceAccess>();
    public ILogger<AgentExecutionNodeAgent> Logger =>
        services.ServiceProvider.GetRequiredService<ILogger<AgentExecutionNodeAgent>>();
    public AgentExecutionRunner Runner => services.ServiceProvider.GetRequiredService<AgentTurnExecutor>().Runner;

    public async ValueTask DisposeAsync()
    {
        try
        {
            await Runtime.DisposeAsync().ConfigureAwait(false);
        }
        finally
        {
            await services.DisposeAsync().ConfigureAwait(false);
        }
    }
}
