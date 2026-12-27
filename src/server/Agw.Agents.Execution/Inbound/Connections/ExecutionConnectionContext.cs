using System.Security.Claims;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Contracts;
using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Agents.Execution.Agents.Sessions;
using Agw.Agents.Execution.Commands.Checkpoint;
using Agw.Agents.Execution.Commands.Exec;
using Agw.Agents.Execution.Commands.Hitl;
using Agw.Agents.Execution.Commands.Mode;
using Agw.Agents.Execution.Commands.Permission;
using Agw.Agents.Execution.Commands.Steer;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Runtimes;
using Agw.Agents.Execution.Runtimes.Contracts;
using Agw.Agents.Execution.Runtimes.Durable;
using Agw.Agents.Execution.Runtimes.InProcess;
using Agw.Agents.Execution.Steering;
using Agw.Agents.Execution.Turns;
using Agw.Auth.Contracts;
using Agw.Projects.Contracts.Execution;
using Agw.Projects.Contracts.History;
using Agw.Projects.Contracts.Runtime;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Inbound.Connections;

public sealed partial class ExecutionConnectionContext : IAsyncDisposable
{
    private const string SetModeAfterTurnActionKey = "set-mode";

    private readonly string _userId;
    private readonly string? _connectionId;
    private readonly IExecutionMessageSink _messageSink;
    private readonly TurnAcceptanceService _acceptance;
    private readonly IProjectTaskFacade _projectTasks;
    private readonly IProjectConversationAccessFacade _conversationAccess;
    private readonly IProjectDefaultResolver? _projectDefaults;
    private readonly IExecutionCoordinator _coordinator;
    private readonly InProcessExecutionCoordinator? _inProcess;
    private readonly DurableExecutionAttachment? _attachment;
    private readonly AgentflowCheckpointStore? _checkpointStore;
    private readonly ConversationBroadcastRegistry? _conversations;
    private InProcessTurnHost? Host => _inProcess?.Host;
    private AgentExecutionTask? _resolvedTask;
    private string? _workspace;
    private ExecutionTarget? _target;
    private AgentflowRevisionSnapshot? _targetAgentflowSnapshot;
    private PendingModeChange? _pendingModeChange;
    private Guid? _lastResumeTurnId;
    private readonly ExecutionPermissionService? _permissions;
    private readonly AgentflowNodeModeService? _nodeModes;
    private readonly IAgentflowNodeModeRequestStore? _nodeModeRequests;
    private ExecutionSettings? _turnSettings;
    private Guid? _subscribedConversationId;

    /// <summary>
    /// 创建连接上下文；进程内协调器工厂与 Durable 协调器恰好提供一个，决定本连接的执行方式。
    /// Creates the connection context; exactly one of the in-process coordinator factory and the Durable coordinator is supplied, deciding how this connection executes.
    /// </summary>
    internal ExecutionConnectionContext(
        string userId,
        IExecutionMessageSink messageSink,
        CancellationToken hostToken,
        TurnAcceptanceService acceptance,
        IProjectTaskFacade projectTasks,
        IProjectConversationAccessFacade conversationAccess,
        InProcessExecutionCoordinatorFactory? inProcessCoordinators,
        DurableExecutionCoordinator? durableCoordinator,
        AgentflowCheckpointStore? checkpointStore = null,
        IProjectDefaultResolver? projectDefaults = null,
        ExecutionPermissionService? permissions = null,
        string? connectionId = null,
        ConversationBroadcastRegistry? conversations = null,
        AgentflowNodeModeService? nodeModes = null,
        IAgentflowNodeModeRequestStore? nodeModeRequests = null
    )
    {
        _permissions = permissions;
        _nodeModes = nodeModes;
        _nodeModeRequests = nodeModeRequests;
        _userId = string.IsNullOrWhiteSpace(userId)
            ? throw new AgwException(ErrorCodes.AuthenticationRequired)
            : userId.Trim();
        _messageSink = messageSink;
        _connectionId = connectionId;
        _conversations = conversations;
        _acceptance = acceptance;
        _projectTasks = projectTasks;
        _conversationAccess = conversationAccess;
        _projectDefaults = projectDefaults;
        _checkpointStore = checkpointStore;
        if ((inProcessCoordinators == null) == (durableCoordinator == null))
        {
            throw new AgwException(
                ErrorCodes.InvalidParam,
                "Exactly one of the in-process and durable coordinators is required."
            );
        }
        if (durableCoordinator == null)
        {
            _inProcess = inProcessCoordinators!.Create(hostToken);
            _coordinator = _inProcess;
        }
        else
        {
            _attachment = new DurableExecutionAttachment(_userId, messageSink, durableCoordinator);
            _coordinator = durableCoordinator;
        }
    }

    public ExecutionSettings? Settings { get; private set; }

    public string UserId => _userId;

    public Guid? ProjectId => _resolvedTask?.ProjectId ?? Settings?.ProjectId;

    public Guid? ProjectConversationId => _resolvedTask?.ProjectConversationId;

    /// <summary>
    /// 连接配置的 Project Conversation；执行、订阅与 checkpoint 操作都必须属于它。
    /// The Project Conversation configured on this connection; executions, subscriptions and checkpoint operations must all belong to it.
    /// </summary>
    public Guid? ConversationId => Settings?.ConversationId;

    public AgentExecutionTask? ResolvedTask => _resolvedTask;

    public string? Workspace => _workspace;

    public ExecutionTarget? Target => _target;

    public Guid? AgentId => _target?.AgentId;

    public AgentRuntimeType? AgentType => _target?.AgentType;

    public bool HasActiveTurn
    {
        get
        {
            if (Host is { HasActiveTurn: true })
            {
                return true;
            }

            return _attachment?.HasActiveTurn == true;
        }
    }

    /// <summary>
    /// 仍在运行的 Turn 拒绝新的执行或设置；正在收尾的进程内 Turn 等待空闲。
    /// A running turn rejects a new execution or new settings; an in-process turn that is settling is awaited until idle.
    /// </summary>
    private async Task EnsureIdleForSettingsAsync()
    {
        var host = Host;
        if (host?.HasActiveTurn != true)
            return;
        if (host.ActiveTurn?.TurnId is not { } turnId || FindInProcessTurn(turnId)?.Broadcast.IsFinished != true)
            throw new AgwException(ErrorCodes.ExecutionBusy);
        await host.WhenIdleAsync();
    }

    public async Task ApplySettingsAsync(ExecutionSettings settings, CancellationToken cancellationToken)
    {
        using var userScope = UserInfoUtil.Push(CreateUserPrincipal());
        ArgumentNullException.ThrowIfNull(settings);
        if (settings.Equals(Settings))
        {
            // ResultOnly 不参与相等判定，单独切换它时保留 runtime，下一轮生效。
            // ResultOnly is excluded from equality, so toggling it alone keeps the runtime and applies next turn.
            Settings = Settings?.WithResultOnly(settings.ResultOnly);
            return;
        }

        await EnsureIdleForSettingsAsync();
        if (Settings?.ProjectId != settings.ProjectId || Settings?.ConversationId != settings.ConversationId)
            await UnsubscribeConversationAsync();
        await ReleaseRuntimeAsync();
        Settings = Settings?.WithSettingsFrom(settings) ?? settings;
        _resolvedTask = null;
        _workspace = null;
        _target = null;
        _targetAgentflowSnapshot = null;
        _lastResumeTurnId = null;
    }

    public async Task StartTurnAsync(ExecCommand command, CancellationToken cancellationToken)
    {
        using var userScope = UserInfoUtil.Push(CreateUserPrincipal());
        ArgumentNullException.ThrowIfNull(command);
        var agentId =
            command.AgentId ?? throw new AgwException(ErrorCodes.InvalidParam, "ExecCommand.agentId is required.");
        var conversationId =
            command.ConversationId
            ?? throw new AgwException(ErrorCodes.InvalidParam, "ExecCommand.conversationId is required.");
        if (conversationId == Guid.Empty)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "ExecCommand.conversationId is required.");
        }
        if (
            (Settings?.ConversationId is { } configuredConversationId && configuredConversationId != conversationId)
            || (_resolvedTask != null && _resolvedTask.ProjectConversationId != conversationId)
        )
        {
            throw new AgwException(
                ErrorCodes.InvalidParam,
                "ExecCommand.conversationId does not match the active conversation."
            );
        }
        // 每个 ExecCommand 都检查，缓存的任务不会跳过它。Every ExecCommand is checked, so a cached task never skips it.
        await _conversationAccess.EnsureWritableAsync(conversationId, Settings?.ExtensionId, cancellationToken);

        if (Settings?.ConversationId == null)
        {
            Settings = (Settings ?? ExecutionSettings.CreateDefault()).WithConversationId(conversationId);
        }
        await EnsureConversationJoinedAsync(conversationId, cancellationToken);
        await RefreshResolvedTaskAsync(conversationId, cancellationToken);
        if (command.ResumeCheckpoint != null && command.ResumeGeneration != _resolvedTask?.Generation)
            throw new AgwException(ErrorCodes.ConversationSessionConflict);
        var target = new ExecutionTarget(agentId, command.AgentType);
        var modeChange =
            command.AgentType == AgentRuntimeType.Agent
            && _pendingModeChange is { } pendingModeChange
            && pendingModeChange.AgentId == agentId
                ? pendingModeChange
                : null;
        var accepted = await _acceptance.AcceptAsync(
            new TurnAcceptanceRequest(
                _userId,
                command.TurnId,
                target,
                conversationId,
                command.Input,
                Settings,
                command.Stream
            )
            {
                Task = _resolvedTask,
                RequestedMode = modeChange?.Mode,
                RequestedAgentflowRevision = command.AgentflowRevision,
                ResumeCheckpoint = command.ResumeCheckpoint,
            },
            cancellationToken
        );
        var request = accepted.Request;
        _resolvedTask = request.Task;
        _workspace = request.WorkspaceSnapshot.Workspace;
        command.TurnId = request.TurnId;
        if (!accepted.Created)
        {
            await ResumeAcceptedTurnAsync(accepted, cancellationToken);
            return;
        }
        if (command.ResumeCheckpoint is { } checkpoint)
            Host?.AgentflowRuntime?.RemoveCheckpointsAfter(checkpoint.BoundarySequence);

        // 受理事务已经提交：先写出开始消息，再创建 Runtime。
        // The acceptance transaction has committed: the start message goes out before the Runtime is created.
        _turnSettings = Settings;
        if (_inProcess != null)
            await accepted.Broadcast!.WriteAsync(accepted.Start, CancellationToken.None);
        await SendPermissionStatusAsync(starting: true);
        try
        {
            var start = await _coordinator.StartAsync(request, cancellationToken);
            if (!start.Accepted)
            {
                throw new AgwException(ErrorCodes.AgentExecutionFailed, "Agent execution could not be started.");
            }
        }
        catch (Exception exception)
        {
            await _acceptance.ReportStartFailureAsync(accepted, exception);
            return;
        }

        _target = request.Target;
        _targetAgentflowSnapshot = request.AgentflowSnapshot;
        if (modeChange is not null && ReferenceEquals(_pendingModeChange, modeChange))
        {
            _pendingModeChange = null;
            if (Host != null)
                await SendModeStatusAsync(agentId, modeChange.Mode);
        }
    }

    /// <summary>
    /// 同一 turnId 的重发不重复受理：Durable 从头回放已提交的事件；进程内回放本实例保留的广播，Turn 不在本实例时按 Turn 行写出结局。
    /// A resend of the same turnId is not accepted again: Durable replays committed events from the start; in-process replays the broadcast this instance keeps, writing the outcome from the turn row when the turn is not here.
    /// </summary>
    private async Task ResumeAcceptedTurnAsync(AcceptedTurn accepted, CancellationToken cancellationToken)
    {
        _target = accepted.Request.Target;
        _targetAgentflowSnapshot = accepted.Request.AgentflowSnapshot;
        if (_conversations != null)
            await SubscribeConversationAsync(new ConversationResume(accepted.Request.TurnId, null), cancellationToken);
    }

    public Task SetModeAsync(Guid agentId, string mode, CancellationToken cancellationToken) =>
        SetModeAsync(new SetModeCommand { AgentId = agentId, Mode = mode }, cancellationToken);

    public async Task SetModeAsync(SetModeCommand command, CancellationToken cancellationToken)
    {
        if (command.AgentId == Guid.Empty)
            throw new AgwException(ErrorCodes.InvalidParam, "SetModeCommand.agentId is required.");
        var mode = command.Mode?.Trim().ToLowerInvariant();
        if (mode is not ("plan" or "execute"))
            throw new AgwException(ErrorCodes.InvalidParam, "SetModeCommand.mode must be either 'plan' or 'execute'.");

        var hasAgentflowId = command.AgentflowId.HasValue;
        var hasNodePath = command.NodePath is not null;
        var hasAgentflowRevision = command.AgentflowRevision.HasValue;
        var hasAnyNodeField = hasAgentflowId || hasNodePath || hasAgentflowRevision;
        if (hasAnyNodeField && (!hasAgentflowId || !hasNodePath))
        {
            throw new AgwException(ErrorCodes.InvalidParam);
        }
        if (
            command.AgentflowId == Guid.Empty
            || (hasNodePath && string.IsNullOrWhiteSpace(command.NodePath))
            || command.AgentflowRevision is <= 0
        )
        {
            throw new AgwException(ErrorCodes.InvalidParam);
        }

        using var userScope = UserInfoUtil.Push(CreateUserPrincipal());
        await EnsureWritableAsync(Settings?.ExtensionId, cancellationToken);
        if (hasAnyNodeField)
        {
            var agentflowId = command.AgentflowId!.Value;
            await (_nodeModes ?? throw new AgwException(ErrorCodes.AgentExecutionFailed))
                .ValidateAsync(
                    agentflowId,
                    command.AgentflowRevision,
                    command.NodePath!,
                    command.AgentId,
                    ProjectId,
                    cancellationToken
                )
                .ConfigureAwait(false);
            var conversationId = ConversationId ?? _resolvedTask?.ProjectConversationId;
            if (!conversationId.HasValue || conversationId.Value == Guid.Empty)
            {
                throw new AgwException(ErrorCodes.InvalidParam);
            }

            await (_nodeModeRequests ?? throw new AgwException(ErrorCodes.AgentExecutionFailed))
                .SaveAsync(
                    conversationId.Value,
                    agentflowId,
                    command.NodePath!,
                    command.AgentId,
                    mode,
                    cancellationToken
                )
                .ConfigureAwait(false);
            await SendAgentflowModeStatusAsync(command.AgentId, agentflowId, command.NodePath!, mode, pending: true);
            return;
        }

        var agentId = command.AgentId;
        var change = new PendingModeChange(agentId, mode);
        _pendingModeChange = change;
        if (
            Host is not { AgentRuntime: not null } host
            || _target is not { AgentId: var targetAgentId }
            || targetAgentId != agentId
        )
        {
            return;
        }

        if (host.TryScheduleAfterTurn(SetModeAfterTurnActionKey, _ => ApplyQueuedModeAsync(host, change)))
        {
            return;
        }

        await _inProcess!.SetModeAsync(mode, cancellationToken);
        if (_pendingModeChange == change)
        {
            _pendingModeChange = null;
        }

        await SendModeStatusAsync(agentId, mode);
    }

    public Task SetPermissionModeAsync(AgwPermissionMode permissionMode, CancellationToken cancellationToken) =>
        SetPermissionModeAsync(new SetPermissionModeCommand { PermissionMode = permissionMode }, cancellationToken);

    public async Task SetPermissionModeAsync(SetPermissionModeCommand command, CancellationToken cancellationToken)
    {
        var hasAgentflowId = command.AgentflowId.HasValue;
        var hasNodePath = command.NodePath is not null;
        var hasAgentId = command.AgentId.HasValue;
        var hasAnyNodeField = hasAgentflowId || hasNodePath || hasAgentId;
        var hasAllNodeFields = hasAgentflowId && hasNodePath && hasAgentId;
        if (hasAnyNodeField != hasAllNodeFields)
        {
            throw new AgwException(
                ErrorCodes.InvalidParam,
                "AgentflowId, NodePath and AgentId must be provided together."
            );
        }

        if (
            hasAllNodeFields
                ? command.AgentflowId == Guid.Empty
                    || string.IsNullOrWhiteSpace(command.NodePath)
                    || command.AgentId == Guid.Empty
                : !command.PermissionMode.HasValue
        )
        {
            throw new AgwException(ErrorCodes.InvalidParam);
        }
        if (command.PermissionMode.HasValue && !Enum.IsDefined(command.PermissionMode.Value))
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Unknown permission mode.");
        }

        using var userScope = UserInfoUtil.Push(CreateUserPrincipal());
        await EnsureWritableAsync(Settings?.ExtensionId, cancellationToken);
        var settings = Settings ?? ExecutionSettings.CreateDefault();
        if (hasAllNodeFields)
        {
            var selection = new AgentflowNodePermissionMode(
                command.AgentflowId!.Value,
                command.NodePath!,
                command.AgentId!.Value,
                command.PermissionMode
            );
            var nextSettings = settings.WithNodePermissionMode(selection);
            if (
                _attachment is null
                && _permissions is not null
                && HasActiveTurn
                && _target is { AgentType: AgentRuntimeType.Agentflow } target
                && target.AgentId == command.AgentflowId
            )
            {
                var snapshot = _targetAgentflowSnapshot ?? throw new AgwException(ErrorCodes.DurableExecutionConflict);
                await _permissions.ValidateAgentflowAsync(
                    target.AgentId,
                    snapshot,
                    nextSettings.PermissionMode,
                    GetNodePermissionSelections(nextSettings.NodePermissionModes),
                    cancellationToken
                );
            }

            if (_attachment is not null)
                await _attachment.SetNodePermissionModeAsync(selection, cancellationToken);

            Settings = nextSettings;
            await SendPermissionStatusAsync();
            return;
        }

        var permissionMode = command.PermissionMode!.Value;
        if (_attachment == null && _permissions != null && HasActiveTurn && _target is { } activeTarget)
        {
            if (activeTarget.AgentType == AgentRuntimeType.Agentflow)
            {
                var snapshot = _targetAgentflowSnapshot ?? throw new AgwException(ErrorCodes.DurableExecutionConflict);
                await _permissions.ValidateAgentflowAsync(
                    activeTarget.AgentId,
                    snapshot,
                    permissionMode,
                    GetNodePermissionSelections(settings.NodePermissionModes),
                    cancellationToken
                );
            }
            else
            {
                var capabilities = await _permissions
                    .GetForTargetAsync(activeTarget.AgentType, activeTarget.AgentId, snapshot: null, cancellationToken)
                    .ConfigureAwait(false);
                ExecutionPermissionService.Validate(capabilities, permissionMode);
            }
        }
        if (_attachment != null)
        {
            await _attachment.SetPermissionModeAsync(permissionMode, cancellationToken);
        }

        Settings = settings.WithPermissionMode(permissionMode);
        await SendPermissionStatusAsync();
    }

    /// <summary>
    /// 中断指定 durable Turn；进程内模式仍退化为中断当前 Turn。
    /// </summary>
    public async Task InterruptTurnAsync(Guid? turnId, string? reason, CancellationToken cancellationToken)
    {
        using var userScope = UserInfoUtil.Push(CreateUserPrincipal());
        await EnsureWritableAsync(Settings?.ExtensionId, cancellationToken);
        if (_attachment != null)
        {
            await _attachment.InterruptAsync(turnId, reason, ConversationId, cancellationToken);
            return;
        }

        var target = FindInProcessTurn(turnId);
        if (target is null || target.Broadcast.IsFinished)
        {
            await SendSystemMessageAsync(reason ?? "No active request is currently running.");
            await _messageSink.WriteAsync(
                TurnMessageFactory.CreateFinished(AgwTurnStatus.Interrupted),
                CancellationToken.None
            );
            return;
        }

        target.RequestInterrupt();
    }

    /// <summary>
    /// 把一条输入追加到正在运行的 Turn。命令返回表示已受理，不表示已送达；结果通过 steer-delivered 或 steer-returned 消息下发。
    /// Adds an input to the running turn. A returned command means accepted, not delivered; the outcome arrives as a steer-delivered or steer-returned message.
    /// </summary>
    public async Task SteerTurnAsync(SteerCommand command, CancellationToken cancellationToken)
    {
        using var userScope = UserInfoUtil.Push(CreateUserPrincipal());
        ArgumentNullException.ThrowIfNull(command);
        await EnsureWritableAsync(Settings?.ExtensionId, cancellationToken);
        if (Settings?.ConversationId != command.ConversationId)
        {
            throw new AgwException(
                ErrorCodes.InvalidParam,
                "SteerCommand.conversationId does not match the active conversation."
            );
        }

        if (_attachment != null)
        {
            await _attachment.SteerAsync(
                command.TurnId,
                command.SteerId,
                command.Input,
                ConversationId,
                cancellationToken,
                command.ExecutionId
            );
            return;
        }

        var target = FindInProcessTurn(command.TurnId);
        var turn = target?.ActiveTurn ?? Host?.FindSteerTurn(command.TurnId);
        if (turn == null)
            throw new AgwException(ErrorCodes.SteerNoActiveTurn);
        if ((turn.Executions != null) != command.ExecutionId.HasValue)
            throw new AgwException(ErrorCodes.InvalidParam, "A node execution ID is required for Agentflow steering.");
        if (command.ExecutionId is { } executionId)
        {
            if (turn.Executions!.WasAccepted(command.SteerId, executionId))
                return;
            if (turn.IsCompleted || target?.Broadcast.IsFinished == true)
                throw new AgwException(ErrorCodes.SteerNoActiveTurn);
            turn.Executions.Offer(executionId, command.SteerId, command.Input);
            return;
        }
        if (turn.Steers?.HasAccepted(command.SteerId) == true)
            return;
        if (turn.IsCompleted || target?.Broadcast.IsFinished == true)
            throw new AgwException(ErrorCodes.SteerNoActiveTurn);

        if (turn.Steers is not { } steers)
        {
            throw new AgwException(ErrorCodes.SteerNotSupported);
        }

        SteerDelivery.Validate(command.Input);
        switch (steers.Offer(command.SteerId, command.Input))
        {
            case SteerOfferResult.Accepted:
            case SteerOfferResult.Duplicate:
                return;
            case SteerOfferResult.Closed:
                throw new AgwException(ErrorCodes.SteerNoActiveTurn);
            case SteerOfferResult.LimitExceeded:
                throw new AgwException(ErrorCodes.SteerLimitExceeded);
        }
    }

    public async Task SubmitHumanDecisionAsync(HumanResponseCommand command, CancellationToken cancellationToken)
    {
        using var userScope = UserInfoUtil.Push(CreateUserPrincipal());
        ArgumentNullException.ThrowIfNull(command);
        await EnsureWritableAsync(Settings?.ExtensionId, cancellationToken);
        if (_attachment != null)
        {
            await _attachment.RespondAsync(command, ConversationId, cancellationToken);
            return;
        }

        var turn = FindInProcessTurn(command.TurnId)?.ActiveTurn;
        if (turn == null || !await turn.TrySubmitHumanResponseAsync(command.Response, cancellationToken))
        {
            await SendSystemMessageAsync("No matching interaction is waiting for this response.");
        }
    }

    public async Task<IReadOnlyList<AgentflowCheckpointAvailability>> GetAgentflowCheckpointsAsync(
        Guid agentflowId,
        CancellationToken cancellationToken
    )
    {
        using var userScope = UserInfoUtil.Push(CreateUserPrincipal());
        if (agentflowId == Guid.Empty)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "agentflowId is required.");
        }

        var checkpointStore =
            _checkpointStore
            ?? throw new AgwException(ErrorCodes.InvalidParam, "Agentflow checkpoint services are not configured.");
        var settings =
            Settings
            ?? throw new AgwException(
                ErrorCodes.InvalidParam,
                "Execution settings must be configured before querying checkpoints."
            );
        IReadOnlySet<Guid>? inProcessOccurrences = null;
        if (
            Host?.AgentflowRuntime is { } runtime
            && _target is { AgentType: AgentRuntimeType.Agentflow, AgentId: var targetId }
            && targetId == agentflowId
        )
        {
            inProcessOccurrences = runtime.CheckpointOccurrenceIds;
        }

        var projectId = await ResolveProjectIdAsync(settings, cancellationToken).ConfigureAwait(false);
        // 尚未保存的草稿对话、以及其他用户的对话都没有 checkpoint。
        // A draft conversation that is not saved yet, like another user's conversation, has no checkpoints.
        var contextId = await _projectTasks
            .FindContextIdAsync(projectId, RequireConversationId(settings), cancellationToken)
            .ConfigureAwait(false);
        if (contextId == null)
        {
            return [];
        }

        return await checkpointStore
            .ListAsync(projectId, contextId, agentflowId, _userId, inProcessOccurrences, cancellationToken)
            .ConfigureAwait(false);
    }

    internal IReadOnlySet<Guid> GetInProcessCheckpointOccurrenceIds() =>
        Host?.AgentflowRuntime?.CheckpointOccurrenceIds ?? new HashSet<Guid>();

    public async Task ResumeCheckpointAsync(ResumeCheckpointCommand command, CancellationToken cancellationToken)
    {
        using var userScope = UserInfoUtil.Push(CreateUserPrincipal());
        ArgumentNullException.ThrowIfNull(command);
        if (
            command.CheckpointOccurrenceId == Guid.Empty
            || command.ResumeTurnId == Guid.Empty
            || command.AgentflowId == Guid.Empty
        )
        {
            throw new AgwException(
                ErrorCodes.InvalidParam,
                "checkpointOccurrenceId, resumeTurnId and agentflowId are required."
            );
        }
        // 恢复会截断历史并开始 Turn，检查在读取 checkpoint 之前。Resuming truncates history and starts a turn, so the check precedes any checkpoint access.
        await EnsureWritableAsync(Settings?.ExtensionId, cancellationToken);
        if (
            _resolvedTask != null
            && await _projectTasks.GetGenerationAsync(_resolvedTask.ProjectConversationId, cancellationToken)
                != _resolvedTask.Generation
        )
        {
            await ReleaseRuntimeAsync();
            _resolvedTask = null;
            _lastResumeTurnId = null;
            throw new AgwException(ErrorCodes.ConversationSessionConflict);
        }
        if (_lastResumeTurnId == command.ResumeTurnId)
        {
            if (_conversations != null)
                await SubscribeConversationAsync(new ConversationResume(command.ResumeTurnId, null), cancellationToken);
            return;
        }

        var checkpointStore =
            _checkpointStore
            ?? throw new AgwException(ErrorCodes.InvalidParam, "Agentflow checkpoint services are not configured.");
        var settings =
            Settings
            ?? throw new AgwException(
                ErrorCodes.InvalidParam,
                "Execution settings must be configured before resuming a checkpoint."
            );
        var projectId = await ResolveProjectIdAsync(settings, cancellationToken).ConfigureAwait(false);
        var conversationId = RequireConversationId(settings);
        if (_inProcess != null)
            await _acceptance.WaitForPreviousTurnAsync(
                conversationId,
                _userId,
                command.ResumeTurnId,
                cancellationToken
            );
        await EnsureConversationJoinedAsync(conversationId, cancellationToken);
        var contextId =
            await _projectTasks.FindContextIdAsync(projectId, conversationId, cancellationToken).ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.ResourceNotFound, "The conversation was not found.");

        var existing = await _acceptance.FindTurnAsync(command.ResumeTurnId, cancellationToken);
        if (
            _inProcess != null
            && existing?.ConversationId == conversationId
            && existing.TargetType == ConversationTurnTargetType.Agentflow
            && existing.TargetId == command.AgentflowId
        )
        {
            if (_conversations != null)
                await SubscribeConversationAsync(new ConversationResume(command.ResumeTurnId, null), cancellationToken);
            _lastResumeTurnId = command.ResumeTurnId;
            return;
        }

        async Task ValidateSnapshotAsync(AgentflowRevisionSnapshot snapshot, CancellationToken token)
        {
            if (_permissions == null)
            {
                return;
            }

            await _permissions.ValidateAgentflowAsync(
                command.AgentflowId,
                snapshot,
                settings.PermissionMode,
                GetNodePermissionSelections(settings.NodePermissionModes),
                token
            );
        }

        if (_attachment != null)
        {
            var distributedSnapshot = await _attachment
                .ResumeCheckpointAsync(
                    command.CheckpointOccurrenceId,
                    command.ResumeTurnId,
                    projectId,
                    contextId,
                    command.AgentflowId,
                    cancellationToken,
                    DurableExecutionMapper.FromSettings(settings),
                    ValidateSnapshotAsync
                )
                .ConfigureAwait(false);
            if (_conversations != null && existing?.ConversationId == conversationId)
                await SubscribeConversationAsync(new ConversationResume(command.ResumeTurnId, null), cancellationToken);
            _turnSettings = settings;
            await SendPermissionStatusAsync(starting: true);
            _target = new ExecutionTarget(
                command.AgentflowId,
                AgentRuntimeType.Agentflow,
                distributedSnapshot.RevisionSnapshot.RootRevision
            );
            _targetAgentflowSnapshot = distributedSnapshot.RevisionSnapshot;
            _lastResumeTurnId = command.ResumeTurnId;
            return;
        }

        if (
            Host?.AgentflowRuntime is not { } runtime
            || _target is not { AgentType: AgentRuntimeType.Agentflow, AgentId: var targetId }
            || targetId != command.AgentflowId
            || !runtime.TryGetCheckpoint(command.CheckpointOccurrenceId, out _)
        )
        {
            throw new AgwException(
                ErrorCodes.InvalidParam,
                "The selected in-process checkpoint is no longer available."
            );
        }
        var resolvedTask =
            _resolvedTask
            ?? throw new AgwException(
                ErrorCodes.InvalidParam,
                "The execution task is not available for checkpoint resume."
            );

        var snapshot = await checkpointStore
            .PrepareInProcessResumeAsync(
                command.CheckpointOccurrenceId,
                projectId,
                contextId,
                command.AgentflowId,
                _userId,
                cancellationToken,
                ValidateSnapshotAsync,
                generation: resolvedTask.Generation
            )
            .ConfigureAwait(false);
        await StartTurnAsync(
                new ExecCommand(AgentRuntimeType.Agentflow, new AgwUserInput { Contents = [] })
                {
                    AgentId = command.AgentflowId,
                    ConversationId = resolvedTask.ProjectConversationId,
                    TurnId = command.ResumeTurnId,
                    Stream = true,
                    ResumeCheckpoint = snapshot,
                    ResumeGeneration = resolvedTask.Generation,
                },
                cancellationToken
            )
            .ConfigureAwait(false);
        _lastResumeTurnId = command.ResumeTurnId;
    }

    public async ValueTask DisposeAsync()
    {
        using var userScope = UserInfoUtil.Push(CreateUserPrincipal());
        await UnsubscribeConversationAsync();
        await ReleaseRuntimeAsync();
        _resolvedTask = null;
        _workspace = null;
        Settings = null;
        _pendingModeChange = null;
    }

    internal async Task<bool> PrepareForDetachAsync()
    {
        await UnsubscribeConversationAsync();
        return Host?.HasActiveTurn == true;
    }

    /// <summary>
    /// 等待连接内进程执行结束；durable execution 不依赖当前连接存活，因此无需等待。
    /// </summary>
    internal Task WhenIdleAsync() => Host?.WhenIdleAsync() ?? Task.CompletedTask;

    internal async Task<ConversationSubscription> SubscribeConversationAsync(
        ConversationResume? resume,
        CancellationToken cancellationToken
    )
    {
        using var userScope = UserInfoUtil.Push(CreateUserPrincipal());
        if (Settings is not { } settings || _conversations is null || _connectionId is null)
            throw new AgwException(ErrorCodes.InvalidParam);
        var conversationId = RequireConversationId(settings);
        var subscription = await _conversations.SubscribeAsync(
            _userId,
            conversationId,
            _connectionId,
            _messageSink,
            resume,
            TrackTurnAsync,
            TurnFinishedAsync,
            cancellationToken
        );
        _subscribedConversationId = conversationId;
        if (
            subscription.ActiveTurnId is { } activeTurnId
            && _attachment?.PermissionStatus is { } status
            && status.TurnId == activeTurnId
        )
        {
            _turnSettings = settings.WithPermissionSnapshot(
                status.ActivePermissionMode,
                status.ActivePermissionVersion,
                status
                    .ActiveNodePermissionModes.Select(entry => new NodePermissionModeEntry(
                        entry.AgentflowId,
                        entry.NodePath,
                        entry.AgentId,
                        entry.PermissionMode,
                        entry.PermissionVersion
                    ))
                    .ToArray(),
                status.ActivePermissionModeVersion
            );
            Settings = settings.WithPermissionSnapshot(
                status.NextPermissionMode,
                status.NextPermissionVersion,
                status
                    .NextNodePermissionModes.Select(entry => new NodePermissionModeEntry(
                        entry.AgentflowId,
                        entry.NodePath,
                        entry.AgentId,
                        entry.PermissionMode,
                        entry.PermissionVersion
                    ))
                    .ToArray(),
                status.NextPermissionModeVersion
            );
            await SendPermissionStatusAsync();
        }
        return subscription;
    }

    private async Task EnsureConversationJoinedAsync(Guid conversationId, CancellationToken cancellationToken)
    {
        if (_conversations is null || _connectionId is null)
            return;
        await _conversations.JoinAsync(
            _userId,
            conversationId,
            _connectionId,
            _messageSink,
            TrackTurnAsync,
            TurnFinishedAsync,
            cancellationToken
        );
        _subscribedConversationId = conversationId;
    }

    private async Task UnsubscribeConversationAsync()
    {
        if (_subscribedConversationId is { } conversationId)
        {
            await _conversations!.UnsubscribeAsync(_userId, conversationId, _connectionId!, CancellationToken.None);
            _subscribedConversationId = null;
        }
        _attachment?.Clear();
    }

    private async Task<IReadOnlyList<string>> TrackTurnAsync(Guid turnId, CancellationToken cancellationToken)
    {
        if (_attachment is null)
            return FindInProcessTurn(turnId)?.ActiveTurn?.GetPendingInteractionIds() ?? [];
        var status = await _attachment.TrackAsync(turnId, RequireConversationId(Settings!), cancellationToken);
        return status.PendingInteractions.Select(interaction => interaction.InteractionId).ToArray();
    }

    private Task TurnFinishedAsync(Guid turnId, CancellationToken cancellationToken)
    {
        _attachment?.TurnFinished(turnId);
        return Task.CompletedTask;
    }

    private InProcessTurnTarget? FindInProcessTurn(Guid? turnId)
    {
        if (ConversationId is not { } conversationId)
            return null;
        var registry = _acceptance.InProcessTurns;
        var target = turnId is { } id ? registry.Find(id, _userId) : registry.FindConversation(conversationId, _userId);
        return target?.ConversationId == conversationId ? target : null;
    }

    /// <summary>
    /// 对话的 Generation 变化后释放 Runtime 并丢弃已解析的项目任务，受理时重新解析。
    /// Releases the Runtime and drops the resolved project task when the conversation generation changes; acceptance resolves it again.
    /// </summary>
    private async Task RefreshResolvedTaskAsync(Guid conversationId, CancellationToken cancellationToken)
    {
        var generation = await _projectTasks.GetGenerationAsync(conversationId, cancellationToken);
        if (_resolvedTask != null && _resolvedTask.Generation != generation)
        {
            await ReleaseRuntimeAsync();
            _resolvedTask = null;
            _workspace = null;
            _lastResumeTurnId = null;
            if (!generation.HasValue)
            {
                throw new AgwException(ErrorCodes.ResourceNotFound);
            }
        }
    }

    /// <summary>
    /// 写入操作之前检查请求方能否写入连接配置的对话；还没有配置对话时由各操作自己的校验处理。requesterExtensionId 为 null 表示宿主。
    /// Checks before a write that the requester may write the configured conversation; without a configured conversation each operation's own validation applies. A null requesterExtensionId means the host.
    /// </summary>
    private Task EnsureWritableAsync(string? requesterExtensionId, CancellationToken cancellationToken) =>
        ConversationId is { } conversationId
            ? _conversationAccess.EnsureWritableAsync(conversationId, requesterExtensionId, cancellationToken)
            : Task.CompletedTask;

    private static Guid RequireConversationId(ExecutionSettings settings) =>
        settings.ConversationId
        ?? throw new AgwException(
            ErrorCodes.InvalidParam,
            "Execution settings must be configured with a conversation before this operation."
        );

    private async Task<Guid> ResolveProjectIdAsync(ExecutionSettings settings, CancellationToken cancellationToken)
    {
        if (
            settings.ProjectId != Guid.Empty
            && settings.ProjectId != ProjectDefaults.DefaultBuiltInId
            && settings.ProjectId != ProjectDefaults.A2AId
        )
        {
            return settings.ProjectId;
        }

        if (_projectDefaults != null)
        {
            var projectId =
                settings.ProjectId == ProjectDefaults.A2AId
                    ? await _projectDefaults.ResolveA2AProjectIdAsync(cancellationToken).ConfigureAwait(false)
                    : await _projectDefaults.ResolveDefaultProjectIdAsync(cancellationToken).ConfigureAwait(false);
            return projectId
                ?? throw new AgwException(ErrorCodes.ResourceNotFound, "The default project was not found.");
        }

        return ProjectDefaults.DefaultBuiltInId;
    }

    private async Task ReleaseRuntimeAsync()
    {
        if (_inProcess != null)
        {
            await _inProcess.ReleaseAsync();
        }

        _target = null;
        _targetAgentflowSnapshot = null;
    }

    private Task SendSystemMessageAsync(string message) =>
        _messageSink
            .WriteAsync(CreateMessage(new AgwTextContent { Content = message }), CancellationToken.None)
            .AsTask();

    private async Task ApplyQueuedModeAsync(InProcessTurnHost host, PendingModeChange change)
    {
        if (
            !ReferenceEquals(Host, host)
            || _target is not { AgentId: var targetAgentId }
            || targetAgentId != change.AgentId
            || _pendingModeChange != change
        )
        {
            return;
        }

        try
        {
            await _inProcess!.SetModeAsync(change.Mode, CancellationToken.None);
            if (_pendingModeChange != change)
            {
                return;
            }

            _pendingModeChange = null;
            await SendModeStatusAsync(change.AgentId, change.Mode);
        }
        catch (Exception exception)
        {
            if (_pendingModeChange != change)
            {
                return;
            }

            _pendingModeChange = null;
            await SendModeFailureAsync(change.AgentId, change.Mode, exception.Message);
        }
    }

    private Task SendPermissionStatusAsync(bool starting = false) =>
        _messageSink
            .WriteAsync(
                CreateMessage(
                    new AgwTextContent { Content = "Permission settings updated." },
                    new AdditionalPropertiesDictionary
                    {
                        ["type"] = AgwMessageTypes.PermissionStatus,
                        ["activePermissionMode"] = (
                            starting || HasActiveTurn ? _turnSettings : Settings
                        )?.PermissionMode,
                        ["nextPermissionMode"] = Settings?.PermissionMode,
                        ["permissionChangePending"] =
                            !starting
                            && HasActiveTurn
                            && _turnSettings?.PermissionVersion != Settings?.PermissionVersion,
                        ["activeNodePermissionModes"] = GetVisibleNodePermissionModes(
                            (starting || HasActiveTurn ? _turnSettings : Settings)?.NodePermissionModes
                        ),
                        ["nextNodePermissionModes"] = GetVisibleNodePermissionModes(Settings?.NodePermissionModes),
                    }
                ),
                CancellationToken.None
            )
            .AsTask();

    private static IReadOnlyList<AgentflowNodePermissionMode> GetVisibleNodePermissionModes(
        IReadOnlyList<NodePermissionModeEntry>? modes
    ) =>
        modes
            ?.Where(mode => mode.PermissionMode.HasValue)
            .Select(mode => new AgentflowNodePermissionMode(
                mode.AgentflowId,
                mode.NodePath,
                mode.AgentId,
                mode.PermissionMode
            ))
            .ToArray()
        ?? [];

    private static IReadOnlyList<AgentflowNodePermissionMode> GetNodePermissionSelections(
        IReadOnlyList<NodePermissionModeEntry> modes
    ) =>
        modes
            .Select(mode => new AgentflowNodePermissionMode(
                mode.AgentflowId,
                mode.NodePath,
                mode.AgentId,
                mode.PermissionMode
            ))
            .ToArray();

    private Task SendModeStatusAsync(Guid agentId, string mode) =>
        _messageSink
            .WriteAsync(
                CreateMessage(
                    new AgwTextContent { Content = $"Agent mode changed to '{mode}'." },
                    new AdditionalPropertiesDictionary
                    {
                        ["type"] = AgwMessageTypes.ModeStatus,
                        ["agentId"] = agentId,
                        ["mode"] = mode,
                    }
                ),
                CancellationToken.None
            )
            .AsTask();

    private Task SendAgentflowModeStatusAsync(
        Guid agentId,
        Guid agentflowId,
        string nodePath,
        string mode,
        bool pending
    ) =>
        _messageSink
            .WriteAsync(
                CreateMessage(
                    new AgwTextContent
                    {
                        Content = pending ? "Agent mode change is pending." : $"Agent mode changed to '{mode}'.",
                    },
                    new AdditionalPropertiesDictionary
                    {
                        ["type"] = AgwMessageTypes.ModeStatus,
                        ["agentId"] = agentId,
                        ["agentflowId"] = agentflowId,
                        ["nodePath"] = nodePath,
                        ["mode"] = mode,
                        ["pending"] = pending,
                    }
                ),
                CancellationToken.None
            )
            .AsTask();

    private Task SendModeFailureAsync(Guid agentId, string mode, string message) =>
        _messageSink
            .WriteAsync(
                CreateMessage(
                    new AgwTextContent { Content = message },
                    new AdditionalPropertiesDictionary
                    {
                        ["type"] = AgwMessageTypes.ModeChangeFailed,
                        ["agentId"] = agentId,
                        ["mode"] = mode,
                    }
                ),
                CancellationToken.None
            )
            .AsTask();

    private static AgwMessage CreateMessage(
        AgwContent content,
        AdditionalPropertiesDictionary? additionalProperties = null
    ) =>
        new(
            Guid.CreateVersion7().ToString("D"),
            Constants.DefaultAgentAuthor,
            AiRole.System,
            [content],
            additionalProperties
        );

    private sealed record PendingModeChange(Guid AgentId, string Mode);

    private ClaimsPrincipal CreateUserPrincipal() =>
        new(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, _userId)], "ExecutionConnection"));
}
