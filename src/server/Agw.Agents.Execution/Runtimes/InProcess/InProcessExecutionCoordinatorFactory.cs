using Agw.Agents.Execution.Agentflows.Context;
using Agw.Agents.Execution.Agentflows.Turns;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Agents.Turns;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.Turns;
using Agw.Files.Abstracts;
using Agw.Projects.Contracts.Execution;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Agw.Agents.Execution.Runtimes.InProcess;

/// <summary>
/// 为一条连接或一次 Facade 调用创建进程内协调器；协调器保留的 Runtime 使用本工厂所在 DI 作用域的服务，Turn 的消息写到受理时建立的广播。
/// Creates the in-process coordinator of one connection or one Facade call; the Runtime it retains uses services of this factory's DI scope, and turn messages go to the broadcast created at acceptance.
/// </summary>
internal sealed class InProcessExecutionCoordinatorFactory
{
    private readonly IAgentRuntimeFactory _agentRuntimes;
    private readonly AgentTurnExecutor _agentTurns;
    private readonly AgentflowTurnExecutor _agentflowTurns;
    private readonly ExecutionContextFactory _executionContexts;
    private readonly IAgwFileSystemResolver _fileSystemResolver;
    private readonly IProjectWorkspaceAccess _workspaceAccess;
    private readonly TurnBroadcastRegistry _broadcasts;
    private readonly InProcessTurnRegistry _turns;
    private readonly IServiceScopeFactory _scopeFactory;
    private readonly ILogger<AgentExecutionRegistry> _executionRegistryLogger;
    private readonly IConversationExecutionGate? _conversationGate;
    private readonly int _steerMaxPending;

    public InProcessExecutionCoordinatorFactory(
        IAgentRuntimeFactory agentRuntimes,
        AgentTurnExecutor agentTurns,
        AgentflowTurnExecutor agentflowTurns,
        ExecutionContextFactory executionContexts,
        IAgwFileSystemResolver fileSystemResolver,
        IProjectWorkspaceAccess workspaceAccess,
        TurnBroadcastRegistry broadcasts,
        InProcessTurnRegistry turns,
        IServiceScopeFactory scopeFactory,
        ILogger<AgentExecutionRegistry> executionRegistryLogger,
        IConversationExecutionGate? conversationGate = null,
        IOptions<ExecutionRuntimeOptions>? options = null
    )
    {
        _steerMaxPending = options?.Value.Steer.MaxPendingPerTurn ?? SteerExecutionOptions.DefaultMaxPendingPerTurn;
        _agentRuntimes = agentRuntimes;
        _agentTurns = agentTurns;
        _agentflowTurns = agentflowTurns;
        _executionContexts = executionContexts;
        _fileSystemResolver = fileSystemResolver;
        _workspaceAccess = workspaceAccess;
        _broadcasts = broadcasts;
        _turns = turns;
        _scopeFactory = scopeFactory;
        _executionRegistryLogger = executionRegistryLogger;
        _conversationGate = conversationGate;
    }

    public InProcessExecutionCoordinator Create(CancellationToken hostToken) =>
        new(
            _agentRuntimes,
            _agentTurns,
            _agentflowTurns,
            _executionContexts,
            _fileSystemResolver,
            _workspaceAccess,
            _conversationGate,
            _broadcasts,
            _turns,
            _scopeFactory,
            _executionRegistryLogger,
            hostToken,
            _steerMaxPending
        );
}
