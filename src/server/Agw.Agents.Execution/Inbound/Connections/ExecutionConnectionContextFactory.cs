using Agw.Agents.Definitions.Agents;
using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Agents.Execution.Agents.Sessions;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Runtimes.Durable;
using Agw.Agents.Execution.Runtimes.InProcess;
using Agw.Agents.Execution.Turns;
using Agw.Projects.Contracts.Execution;
using Agw.Projects.Contracts.Runtime;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace Agw.Agents.Execution.Inbound.Connections;

/// <summary>
/// 根据全局执行提供程序，为 SignalR 连接创建进程内或 durable 执行上下文。
/// </summary>
internal sealed class ExecutionConnectionContextFactory : IAsyncDisposable
{
    private readonly IServiceProvider _serviceProvider;
    private AsyncServiceScope? _runtimeScope;
    private readonly IProjectTaskFacade _projectTasks;
    private readonly IProjectConversationAccessFacade _conversationAccess;
    private readonly ExecutionProvider _executionProvider;
    private readonly DurableExecutionCoordinator? _durableCoordinator;
    private readonly AgentflowCheckpointStore _checkpointStore;
    private readonly IProjectDefaultResolver _projectDefaults;
    private readonly ExecutionPermissionService _permissions;
    private readonly TurnAcceptanceService _acceptance;

    /// <summary>
    /// 初始化连接上下文工厂，并只在启用 Distributed 时解析其协调器。
    /// </summary>
    public ExecutionConnectionContextFactory(
        IProjectTaskFacade projectTasks,
        IProjectConversationAccessFacade conversationAccess,
        IProjectDefaultResolver projectDefaults,
        IOptions<ExecutionRuntimeOptions> executionOptions,
        TurnAcceptanceService acceptance,
        IServiceProvider serviceProvider
    )
    {
        _permissions = serviceProvider.GetRequiredService<ExecutionPermissionService>();
        _serviceProvider = serviceProvider;
        _projectTasks = projectTasks;
        _conversationAccess = conversationAccess;
        _projectDefaults = projectDefaults;
        _executionProvider = executionOptions.Value.Provider;
        _durableCoordinator = serviceProvider.GetService<DurableExecutionCoordinator>();
        _checkpointStore = serviceProvider.GetRequiredService<AgentflowCheckpointStore>();
        _acceptance = acceptance;
    }

    /// <summary>
    /// 创建与当前用户、消息通道及连接生命周期绑定的执行上下文。
    /// </summary>
    public ExecutionConnectionContext Create(
        string userId,
        IExecutionMessageSink messageSink,
        CancellationToken hostToken,
        string? connectionId = null
    )
    {
        InProcessExecutionCoordinatorFactory? inProcessCoordinators = null;
        DurableExecutionCoordinator? durableCoordinator = null;
        if (_executionProvider == ExecutionProvider.Distributed)
        {
            durableCoordinator =
                _durableCoordinator
                ?? throw new AgwException(
                    ErrorCodes.DurableExecutionUnavailable,
                    "Durable execution services are not configured."
                );
        }
        else
        {
            // Commands remain on the connection scope while an InProcess turn runs in the background.
            // Keep their scoped persistence services separate so both paths can query concurrently.
            _runtimeScope ??= _serviceProvider.CreateAsyncScope();
            inProcessCoordinators =
                _runtimeScope.Value.ServiceProvider.GetRequiredService<InProcessExecutionCoordinatorFactory>();
        }

        return new ExecutionConnectionContext(
            userId,
            messageSink,
            hostToken,
            _acceptance,
            _projectTasks,
            _conversationAccess,
            inProcessCoordinators,
            durableCoordinator,
            _checkpointStore,
            _projectDefaults,
            _permissions,
            connectionId,
            _serviceProvider.GetService<ConversationBroadcastRegistry>(),
            _serviceProvider.GetRequiredService<AgentflowNodeModeService>(),
            _serviceProvider.GetRequiredService<IAgentflowNodeModeRequestStore>()
        );
    }

    // The connection disposes its runtime before disposing the owning DI scope and this factory.
    public async ValueTask DisposeAsync()
    {
        if (_runtimeScope is { } scope)
        {
            _runtimeScope = null;
            await scope.DisposeAsync();
        }
    }
}
