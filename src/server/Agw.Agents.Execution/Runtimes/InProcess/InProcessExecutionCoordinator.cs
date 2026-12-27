using Agw.Agents.Definitions.Contracts;
using Agw.Agents.Execution.Agentflows.Context;
using Agw.Agents.Execution.Agentflows.Runtime;
using Agw.Agents.Execution.Agentflows.Turns;
using Agw.Agents.Execution.Agents.Composition;
using Agw.Agents.Execution.Agents.ExternalAgents;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Agents.Turns;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.HumanInteraction.InProcess;
using Agw.Agents.Execution.Inbound.Facades;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Runtimes.Contracts;
using Agw.Agents.Execution.Steering;
using Agw.Agents.Execution.Turns;
using Agw.Files.Abstracts;
using Agw.Projects.Contracts.Execution;
using Agw.Projects.Contracts.History;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Runtimes.InProcess;

/// <summary>
/// 在连接所在进程的后台任务中执行 Turn：判定 Runtime 能否复用，登记活动 Turn，并把消息写到本 Turn 的广播。
/// Runs turns in background tasks of the connection's process: decides whether the Runtime can be reused, registers the active turn and writes messages to the turn's broadcast.
/// </summary>
internal sealed class InProcessExecutionCoordinator : IExecutionCoordinator, IAsyncDisposable
{
    private readonly IAgentRuntimeFactory _agentRuntimes;
    private readonly AgentTurnExecutor _agentTurns;
    private readonly AgentflowTurnExecutor _agentflowTurns;
    private readonly ExecutionContextFactory _executionContexts;
    private readonly IAgwFileSystemResolver _fileSystemResolver;
    private readonly IProjectWorkspaceAccess _workspaceAccess;
    private readonly IConversationExecutionGate? _conversationGate;
    private readonly TurnBroadcastRegistry _broadcasts;
    private readonly InProcessTurnRegistry _turns;
    private readonly IServiceScopeFactory _scopeFactory;
    private readonly ILogger<AgentExecutionRegistry> _executionRegistryLogger;
    private readonly CancellationToken _hostToken;
    private readonly int _steerMaxPending;
    private ExtensionCapabilitySnapshot? _hostExtensionCapabilities;

    public InProcessExecutionCoordinator(
        IAgentRuntimeFactory agentRuntimes,
        AgentTurnExecutor agentTurns,
        AgentflowTurnExecutor agentflowTurns,
        ExecutionContextFactory executionContexts,
        IAgwFileSystemResolver fileSystemResolver,
        IProjectWorkspaceAccess workspaceAccess,
        IConversationExecutionGate? conversationGate,
        TurnBroadcastRegistry broadcasts,
        InProcessTurnRegistry turns,
        IServiceScopeFactory scopeFactory,
        ILogger<AgentExecutionRegistry> executionRegistryLogger,
        CancellationToken hostToken,
        int steerMaxPending = SteerExecutionOptions.DefaultMaxPendingPerTurn
    )
    {
        _agentRuntimes = agentRuntimes;
        _agentTurns = agentTurns;
        _agentflowTurns = agentflowTurns;
        _executionContexts = executionContexts;
        _fileSystemResolver = fileSystemResolver;
        _workspaceAccess = workspaceAccess;
        _conversationGate = conversationGate;
        _broadcasts = broadcasts;
        _turns = turns;
        _scopeFactory = scopeFactory;
        _executionRegistryLogger = executionRegistryLogger;
        _hostToken = hostToken;
        _steerMaxPending = steerMaxPending;
    }

    /// <summary>
    /// 当前保留的 Runtime 与其活动 Turn；供连接处理中断、回答、模式与 Checkpoint 命令。
    /// The retained Runtime and its active turn, used by the connection for interrupt, answer, mode and checkpoint commands.
    /// </summary>
    internal InProcessTurnHost? Host { get; private set; }

    public async Task<ExecutionReceipt> StartAsync(ExecutionRequest request, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(request);
        try
        {
            return await StartCoreAsync(request, cancellationToken).ConfigureAwait(false);
        }
        catch
        {
            if (request.Settings.ExtensionPins is { Count: > 0 })
            {
                await ReleaseAsync().ConfigureAwait(false);
            }

            await request.Settings.DisposeExtensionCapabilityLeaseAsync().ConfigureAwait(false);
            throw;
        }
    }

    private async Task<ExecutionReceipt> StartCoreAsync(ExecutionRequest request, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var context = await _executionContexts.CreateAsync(
            new ExecutionContextRequest(
                request.UserId,
                request.TurnId,
                request.Target.AgentType,
                request.Target.AgentId,
                request.Task,
                request.WorkspaceSnapshot,
                request.Settings.PermissionMode,
                request.Settings.PermissionVersion,
                ExecutionProvider.InProcess,
                request.Settings.ToolPolicy
            ),
            cancellationToken
        );
        var output =
            _broadcasts.Find(request.TurnId, request.UserId)
            ?? throw new AgwException(ErrorCodes.AgentExecutionFailed, "The accepted turn has no output.");
        var scope = ExecutionScope.Create(
            context,
            request.Task.TaskId,
            output,
            new InMemoryPendingInteractionSet(context.PermissionMode, requestOutput: output),
            new InMemoryTurnCheckpointStore(),
            new TurnRecord(_scopeFactory, request.TurnId, request.InputMessageId, writeGuard: null)
        );
        using var executionScope = scope.Push();
        if (context.RuntimeType == AgentRuntimeType.Agent && EngineKinds.RequiresWorkspace(context.EngineKind))
        {
            await AgentRuntimeFactoryUtil
                .ValidateWorkspaceAsync(_workspaceAccess, request.WorkspaceSnapshot, cancellationToken)
                .ConfigureAwait(false);
        }
        // 先取得对话执行锁再判断复用：归档 provider session 与复用检查按执行锁排序，归档后的 Turn 一定重建 Runtime。
        // The conversation execution lock is taken before the reuse check: archiving a provider session and the reuse check are ordered by it, so a turn after an archive always rebuilds the Runtime.
        var lease =
            _conversationGate == null
                ? null
                : await _conversationGate.AcquireAsync(
                    request.Task.ProjectConversationId,
                    request.Task.Generation,
                    _hostToken
                );
        var ownership = CancellationTokenSource.CreateLinkedTokenSource(
            _hostToken,
            lease?.HandleLostToken ?? CancellationToken.None
        );
        try
        {
            var activeTurn = await StartTurnAsync(scope, request, ownership.Token);
            if (activeTurn == null)
            {
                if (_hostExtensionCapabilities != null)
                    await _hostExtensionCapabilities.ReleaseTurnAsync(request.TurnId).ConfigureAwait(false);
                if (lease != null)
                    await lease.DisposeAsync();
                ownership.Dispose();
                await request.Settings.DisposeExtensionCapabilityLeaseAsync().ConfigureAwait(false);
            }
            else
            {
                var hostExtensionCapabilities = _hostExtensionCapabilities;
                _ = ReleaseExecutionLeaseAsync(
                    Host!.WhenIdleAsync(),
                    lease,
                    ownership,
                    request.Settings,
                    request.TurnId,
                    hostExtensionCapabilities,
                    request.UserId,
                    scope.Turn,
                    request
                );
            }
            return new ExecutionReceipt(request.TurnId, activeTurn != null);
        }
        catch
        {
            if (lease != null)
                await lease.DisposeAsync();
            ownership.Dispose();
            if (request.Settings.ExtensionPins is { Count: > 0 })
            {
                await ReleaseAsync().ConfigureAwait(false);
            }
            await request.Settings.DisposeExtensionCapabilityLeaseAsync().ConfigureAwait(false);
            throw;
        }
    }

    public Task SetModeAsync(string mode, CancellationToken cancellationToken)
    {
        var runtime =
            Host?.AgentRuntime
            ?? throw new AgwException(
                ErrorCodes.InvalidParam,
                "The current execution target does not support mode changes."
            );
        return _agentRuntimes.SetModeAsync(runtime, mode, cancellationToken);
    }

    /// <summary>
    /// 释放保留的 Runtime；活动 Turn 先被中断并等待结束。
    /// Releases the retained Runtime; an active turn is interrupted and awaited first.
    /// </summary>
    public async Task ReleaseAsync()
    {
        var host = Host;
        Host = null;
        var extensionCapabilities = _hostExtensionCapabilities;
        _hostExtensionCapabilities = null;
        if (host != null)
        {
            try
            {
                await host.DisposeAsync();
            }
            finally
            {
                if (extensionCapabilities != null)
                    await extensionCapabilities.DisposeAsync().ConfigureAwait(false);
            }
        }
        else if (extensionCapabilities != null)
            await extensionCapabilities.DisposeAsync().ConfigureAwait(false);
    }

    public async ValueTask DisposeAsync() => await ReleaseAsync();

    private async Task<ActiveTurn?> StartTurnAsync(
        ExecutionScope scope,
        ExecutionRequest request,
        CancellationToken cancellationToken
    )
    {
        await EnsureWorkspaceAsync(scope, cancellationToken);
        var unattended = request.Settings.HumanInteractionPolicy == HumanInteractionPolicy.Reject;
        var host = await GetOrCreateHostForTurnAsync(request, unattended, cancellationToken);
        if (host == null)
            return null;

        request = ApplyAgentflowSettingsForTurn(host, request);
        var target = _turns.Find(request.TurnId, request.UserId);

        await scope.Turn!.MarkRunningAsync(cancellationToken);
        if (host.AgentRuntime is { } agent)
        {
            var resultOnly = request.Settings.ResultOnly;
            var sink = ResultOnlyMessageSink.Wrap(scope.Output, resultOnly);
            var interactions =
                !unattended && !resultOnly && agent.EngineKind != EngineKind.Maf
                    ? new InProcessInteractionSession(sink, scope.Permissions, scope.Telemetry)
                    : null;
            var binding = AgentExecutionBindings.Create(
                request.Settings,
                scope,
                agent,
                () => new SteerInbox(_steerMaxPending),
                liveSession: interactions
            );
            scope.BindInteractions(binding.Handler, binding.Channel, binding.Requests, binding.InstanceResultOnly);
            if (binding.Steers != null)
                scope.BindSteers(binding.Steers);
            return host.StartTurn(
                scope,
                CancellationTokenSource.CreateLinkedTokenSource(cancellationToken),
                () =>
                {
                    agent.CancelActiveRequest();
                    interactions?.CancelAll();
                },
                ct => ExecuteAgentTurnAsync(scope, agent, request, sink, ct),
                (response, ct) => SubmitResponseAsync(scope, interactions, target, response, ct),
                binding.Steers as SteerInbox,
                () => GetPendingInteractions(scope, interactions),
                target
            );
        }

        var agentflow = host.AgentflowRuntime!;
        if (request.ResumeCheckpoint is { } checkpoint)
            await agentflow.ReleaseNodeRuntimesAsync(checkpoint.ExternalSessionKeys).ConfigureAwait(false);
        scope.Executions = new AgentExecutionRegistry(_executionRegistryLogger) { MaxPending = _steerMaxPending };
        var agentflowInteractions = BindInteractions(scope, scope.Output, unattended);
        return host.StartTurn(
            scope,
            CancellationTokenSource.CreateLinkedTokenSource(cancellationToken),
            () => agentflowInteractions?.CancelAll(),
            ct =>
                TurnPipeline.RunAsync(
                    request.Envelope,
                    scope,
                    _agentflowTurns.RunAsync(scope, agentflow, CreateAgentflowInput(request), ct),
                    request.Stream,
                    scope.Output,
                    ct
                ),
            (response, ct) => SubmitResponseAsync(scope, agentflowInteractions, target, response, ct),
            getPendingInteractionIds: () => GetPendingInteractions(scope, agentflowInteractions),
            target: target
        );
    }

    private static async ValueTask<bool> SubmitResponseAsync(
        ExecutionScope scope,
        InProcessInteractionSession? session,
        InProcessTurnTarget? target,
        InteractionResponse response,
        CancellationToken token
    )
    {
        var accepted =
            await scope.Interactions.TryResolveAsync(response, token).ConfigureAwait(false) != null
            || session != null && await session.TrySubmitAsync(response, token).ConfigureAwait(false);
        if (accepted && response is UserInputResponse input && target?.Questions != null)
            await target.Questions.ResolveAsync(input);
        return accepted;
    }

    private static IReadOnlyList<string> GetPendingInteractions(
        ExecutionScope scope,
        InProcessInteractionSession? session
    ) =>
        scope
            .Interactions.Snapshot()
            .Entries.Where(entry => entry.Status == PendingInteractionStatus.Pending)
            .Select(entry => entry.Identity.InteractionId)
            .Concat(session?.GetPendingInteractionIds() ?? [])
            .Distinct(StringComparer.Ordinal)
            .ToArray();

    /// <summary>
    /// 为本 Turn 绑定决定来源：无人值守执行的人工请求直接失败；交互式执行通过即时通道在内存等待用户回答。
    /// Binds the decision source of this turn: human requests fail unattended execution; interactive execution waits in memory for user answers through the live channel.
    /// </summary>
    private InProcessInteractionSession? BindInteractions(
        ExecutionScope scope,
        IExecutionMessageSink sink,
        bool unattended
    )
    {
        if (unattended)
        {
            scope.BindInteractions(new UnattendedInteractionHandler(), null, null);
            return null;
        }

        var interactions = new InProcessInteractionSession(sink, scope.Permissions, scope.Telemetry);
        scope.BindInteractions(interactions, interactions, interactions.Requests);
        return interactions;
    }

    private async Task<InProcessTurnHost?> CreateHostAsync(
        ExecutionRequest request,
        bool deferHumanInteractions,
        CancellationToken cancellationToken
    )
    {
        var workspaceDirectories =
            request.Target.AgentType == AgentRuntimeType.Agent
            && EngineKinds.RequiresWorkspace(ExecutionScope.Current?.Context.EngineKind)
                ? DirectoryIdentitySnapshot.Capture([
                    request.WorkspaceSnapshot.Workspace,
                    .. request.WorkspaceSnapshot.AdditionalDirectories.Select(static directory => directory.Path),
                ])
                : DirectoryIdentitySnapshot.Capture([]);
        IAsyncDisposable? runtime = request.Target.AgentType switch
        {
            AgentRuntimeType.Agent => await _agentRuntimes.CreateRuntimeAsync(
                request.Target.AgentId,
                request.Task,
                request.Settings,
                cancellationToken
            ),
            AgentRuntimeType.Agentflow => AgentflowRuntimeFactory.CreateRuntime(
                request.Target.AgentId,
                request.Task,
                request.Settings,
                deferHumanInteractions
            ),
            _ => throw new AgwException(
                ErrorCodes.UnsupportedAgentType,
                $"Agent runtime type '{request.Target.AgentType}' is not supported."
            ),
        };
        return runtime == null
            ? null
            : new InProcessTurnHost(
                request.Target,
                runtime,
                request.WorkspaceSnapshot.Fingerprint,
                workspaceDirectories,
                request.Settings.PermissionVersion
            );
    }

    internal async Task<InProcessTurnHost?> GetOrCreateHostForTurnAsync(
        ExecutionRequest request,
        bool deferHumanInteractions,
        CancellationToken cancellationToken
    )
    {
        if (Host != null && !await CanReuseAsync(Host, request, cancellationToken).ConfigureAwait(false))
            await ReleaseAsync().ConfigureAwait(false);

        if (Host == null)
        {
            var host = await CreateHostAsync(request, deferHumanInteractions, cancellationToken).ConfigureAwait(false);
            if (host == null)
                return null;

            Host = host;
        }

        await BindExtensionCapabilitiesForTurnAsync(request.Settings, request.TurnId).ConfigureAwait(false);
        return Host;
    }

    internal ExecutionRequest ApplyAgentflowSettingsForTurn(InProcessTurnHost host, ExecutionRequest request)
    {
        if (host.AgentflowRuntime is not { } agentflowRuntime)
            return request;

        if (_hostExtensionCapabilities != null)
        {
            request = request with
            {
                Settings = request.Settings.WithExtensionCapabilities(
                    request.Settings.ExtensionPins ?? [],
                    _hostExtensionCapabilities
                ),
            };
        }

        agentflowRuntime.ApplyExecutionSettings(request.Settings);
        return request;
    }

    private async Task ExecuteAgentTurnAsync(
        ExecutionScope scope,
        AgentRuntime runtime,
        ExecutionRequest request,
        IExecutionMessageSink sink,
        CancellationToken cancellationToken
    )
    {
        runtime.ResetCancellationToken();
        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(
            cancellationToken,
            runtime.CancellationToken
        );
        var linkedToken = linkedCts.Token;
        await TurnPipeline.RunAsync(
            request.Envelope,
            scope,
            _agentTurns.RunAsync(
                scope,
                runtime,
                new TurnInput(request.Input)
                {
                    AgentflowSnapshot = request.AgentflowSnapshot,
                    RequestedMode = request.RequestedMode,
                    TraceParent = request.TraceParent,
                },
                linkedToken
            ),
            request.Stream,
            sink,
            linkedToken
        );
    }

    private static TurnInput CreateAgentflowInput(ExecutionRequest request) =>
        request.ResumeCheckpoint is not { } checkpoint
            ? new TurnInput(request.Input)
            {
                AgentflowSnapshot = request.AgentflowSnapshot,
                TraceParent = request.TraceParent,
            }
            : new TurnInput(request.Input)
            {
                AgentflowSnapshot = request.AgentflowSnapshot,
                TraceParent = request.TraceParent,
                Resume = new TurnResume
                {
                    Checkpoint = checkpoint.Checkpoint,
                    CheckpointNodePaths = checkpoint
                        .Markers.Select(marker => marker.NodePath)
                        .ToHashSet(StringComparer.Ordinal),
                },
            };

    /// <summary>
    /// 判断保留的 Runtime 能否执行本 Turn：目标、工作目录、工作目录的物理身份与定义版本都不变，Agent 还要求项目、归一化 context 与 Generation 相同，External Agent 的 provider session 快照仍是生效记录。
    /// Decides whether the retained Runtime can run this turn: the target, workspace, the workspace directories' physical identities and definition version are unchanged, an Agent also needs the same project, normalized context and generation, and an External Agent's provider session snapshot must still be the active record.
    /// </summary>
    private async Task<bool> CanReuseAsync(
        InProcessTurnHost host,
        ExecutionRequest request,
        CancellationToken cancellationToken
    )
    {
        var requestedPins = request.Settings.ExtensionPins ?? [];
        var cachedPins = _hostExtensionCapabilities?.Pins ?? [];
        var requestedTools = request.Settings.ExtensionCapabilityLease?.SelectedToolSelections ?? [];
        var cachedTools = _hostExtensionCapabilities?.SelectedToolSelections ?? [];
        if (!cachedPins.SequenceEqual(requestedPins) || !cachedTools.SequenceEqual(requestedTools))
        {
            return false;
        }

        if (
            host.Target != request.Target
            || host.WorkspaceFingerprint != request.WorkspaceSnapshot.Fingerprint
            || !host.WorkspaceDirectories.IsCurrent()
        )
        {
            return false;
        }
        if (host.AgentRuntime is not { } runtime)
        {
            return true;
        }

        var contextId = ContextIdUtil.ResolveContextId(request.Task.ContextId);
        return string.Equals(runtime._contextId, contextId, StringComparison.Ordinal)
            && runtime._projectId == request.Task.ProjectId
            && (runtime.SessionStateScope?.Generation ?? 0) == request.Task.Generation
            && runtime.SessionStateScope?.AgentId == request.Target.AgentId
            && (runtime.AgentType != AgentType.External || host.PermissionVersion == request.Settings.PermissionVersion)
            && await _agentRuntimes.IsRuntimeCurrentAsync(runtime, cancellationToken);
    }

    private async Task EnsureWorkspaceAsync(ExecutionScope scope, CancellationToken cancellationToken)
    {
        if (
            scope.Context.RuntimeType != AgentRuntimeType.Agent
            || !EngineKinds.RequiresWorkspace(scope.Context.EngineKind)
        )
        {
            return;
        }

        var fs =
            await _fileSystemResolver.ResolveSnapshotAsync(
                scope.ProjectId,
                scope.WorkspaceSnapshot,
                null,
                cancellationToken
            ) ?? throw new AgwException(ErrorCodes.ResourceNotFound, "Project was not found.");
        if (await fs.StatAsync("", cancellationToken) == null)
        {
            await fs.CreateDirectoryAsync("", cancellationToken);
        }
    }

    internal async Task ReleaseExecutionLeaseAsync(
        Task completion,
        IApplicationLockLease? lease,
        CancellationTokenSource ownership,
        ExecutionSettings settings,
        Guid turnId,
        ExtensionCapabilitySnapshot? extensionCapabilities,
        string userId,
        TurnRecord? turn = null,
        ExecutionRequest? request = null
    )
    {
        try
        {
            await completion;
        }
        catch (Exception)
        { /* TurnPipeline owns execution error reporting. */
        }
        finally
        {
            try
            {
                if (extensionCapabilities != null)
                    await extensionCapabilities.ReleaseTurnAsync(turnId).ConfigureAwait(false);
                await settings.DisposeExtensionCapabilityLeaseAsync().ConfigureAwait(false);
            }
            finally
            {
                if (lease != null)
                    await lease.DisposeAsync();
                _turns.Release(turnId, userId);
                ownership.Dispose();
            }
        }
        if (turn?.ReturnedAnswers is { } answers && request != null)
        {
            foreach (var input in answers)
                await ContinueReturnedAnswerAsync(request, turn, input);
        }
    }

    // 只有原轮次已释放执行锁且明确退回的回答才能开启下一轮。
    // Only a confirmed return can start a follow-up after the source turn releases its execution lease.
    private async Task ContinueReturnedAnswerAsync(ExecutionRequest source, TurnRecord turn, AgwUserInput input)
    {
        var card = input.AsyncQuestion!;
        var conversationId = source.Task.ProjectConversationId;
        try
        {
            await using var scope = _scopeFactory.CreateAsyncScope();
            var services = scope.ServiceProvider;
            var acceptance = services.GetRequiredService<TurnAcceptanceService>();
            var finished = await acceptance.FindTurnAsync(turn.TurnId, _hostToken);
            if (finished?.Status != ConversationTurnStatus.Completed)
                return;
            var accepted = await acceptance.AcceptAsync(
                new TurnAcceptanceRequest(
                    source.UserId,
                    card.DeliveryId,
                    source.Target,
                    conversationId,
                    input,
                    source.Settings,
                    Stream: true
                )
                {
                    Task = source.Task,
                },
                _hostToken
            );
            var execution = services
                .GetRequiredService<AgentExecutionFacade>()
                .ExecuteAcceptedAsync(accepted, _hostToken);
            await AsyncQuestionDelivery.PublishAsync(services, conversationId, card with { Status = "answered" });
            await execution;
        }
        catch (AgwException error) when (error.Code == ErrorCodes.ExecutionBusy.Code)
        {
            await turn.SettleQuestionAsync(conversationId, card, delivered: false);
        }
        catch (Exception error)
        {
            _executionRegistryLogger.LogError(
                error,
                "Could not continue returned question {CardId} from turn {TurnId}",
                card.CardId,
                turn.TurnId
            );
        }
    }

    private async Task BindExtensionCapabilitiesForTurnAsync(ExecutionSettings settings, Guid turnId)
    {
        var next = settings.DetachExtensionCapabilityLease();
        if (_hostExtensionCapabilities == null)
        {
            _hostExtensionCapabilities = next;
            if (next != null)
                await next.BindTurnAsync(turnId).ConfigureAwait(false);
            return;
        }

        await _hostExtensionCapabilities.RebindTurnAsync(turnId, next).ConfigureAwait(false);
        if (next != null)
            await next.DisposeAsync().ConfigureAwait(false);
    }
}
