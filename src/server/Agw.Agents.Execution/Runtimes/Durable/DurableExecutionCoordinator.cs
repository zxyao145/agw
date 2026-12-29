using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Security.Claims;
using System.Text.Json;
using System.Threading.Channels;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Contracts;
using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Agents.Execution.Agentflows.Context;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Agentflows.Runtime;
using Agw.Agents.Execution.Agentflows.Turns;
using Agw.Agents.Execution.Agents.Composition;
using Agw.Agents.Execution.Agents.Contracts;
using Agw.Agents.Execution.Agents.ExternalAgents;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Agents.Sessions;
using Agw.Agents.Execution.Agents.Turns;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.Diagnostics;
using Agw.Agents.Execution.HumanInteraction;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.HumanInteraction.Durable;
using Agw.Agents.Execution.HumanInteraction.Durable.Contracts;
using Agw.Agents.Execution.Messaging.Durable;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Outbound.Durable;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Runtimes.Contracts;
using Agw.Agents.Execution.Runtimes.Durable.Contracts;
using Agw.Agents.Execution.Steering;
using Agw.Agents.Execution.Turns;
using Agw.Auth.Contracts;
using Agw.Files.Abstracts;
using Agw.Projects.Contracts.History;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Exceptions;
using Agw.Shared.Utils;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using static Agw.Agents.Application.Persistence.DurableExecutionQueries;

namespace Agw.Agents.Execution.Runtimes.Durable;

/// <summary>
/// Durable 执行的协调：受理实例有并发名额时领取租约并执行，失联或排队的记录由 Worker 领取。全部执行写入经租约检查事务提交，
/// 事件在提交后发布到本实例广播与 Redis 投影，订阅从已提交事件读取。
/// Coordinates durable execution: the accepting instance claims a lease when capacity is available, and lost or queued records are claimed by the worker. Every execution write commits through a lease-checked transaction,
/// events are published to this instance's broadcast and the Redis projection after commit, and subscriptions read committed events.
/// </summary>
internal sealed class DurableExecutionCoordinator : IExecutionCoordinator
{
    private static readonly TimeSpan StatusPollingInterval = TimeSpan.FromSeconds(1);

    private readonly IServiceScopeFactory _scopeFactory;
    private readonly IDurableExecutionLeases _leases;
    private readonly DurableExecutionEventLog _eventLog;
    private readonly TurnBroadcastRegistry _broadcasts;
    private readonly TimeProvider _timeProvider;
    private readonly ILogger<DurableExecutionCoordinator> _logger;
    private readonly DistributedExecutionOptions _options;
    private readonly int _steerMaxPending;
    private readonly TimeSpan _streamPollingInterval;
    private readonly DurableSegmentScheduler? _scheduler;
    private readonly AgentflowCheckpointStore? _checkpointStore;
    private readonly DurableExecutionChangeMonitor? _notifications;
    private readonly QuestionDispatcher? _questions;
    private readonly ConcurrentDictionary<Guid, CancellationTokenSource> _localTurns = new();

    public DurableExecutionCoordinator(
        IServiceScopeFactory scopeFactory,
        IDurableExecutionLeases leases,
        DurableExecutionEventLog eventLog,
        TurnBroadcastRegistry broadcasts,
        TimeProvider timeProvider,
        IOptions<ExecutionRuntimeOptions> options,
        ILogger<DurableExecutionCoordinator> logger,
        DurableSegmentScheduler? scheduler = null,
        AgentflowCheckpointStore? checkpointStore = null,
        DurableExecutionChangeMonitor? notifications = null,
        QuestionDispatcher? questions = null
    )
    {
        _scopeFactory = scopeFactory;
        _leases = leases;
        _eventLog = eventLog;
        _broadcasts = broadcasts;
        _timeProvider = timeProvider;
        _logger = logger;
        _scheduler = scheduler;
        _checkpointStore = checkpointStore;
        _notifications = notifications;
        _questions = questions;
        _options = options.Value.Distributed;
        _steerMaxPending = options.Value.Steer.MaxPendingPerTurn;
        _streamPollingInterval = TimeSpan.FromMilliseconds(_options.EventStream.ReadPollingMilliseconds);
    }

    private TimeSpan LeaseDuration => TimeSpan.FromSeconds(_options.LeaseSeconds);

    /// <summary>
    /// 受理事务登记 Queued；调度器取得执行名额后领取租约。
    /// Acceptance registers Queued; the scheduler claims a lease after reserving execution capacity.
    /// </summary>
    public DurableTurnRegistration CreateRegistration(ExecutionRequest request, AgwMessage start)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (!request.Stream)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Distributed execution requires ExecCommand.stream=true.");
        }
        return new DurableTurnRegistration
        {
            UserId = request.UserId,
            ManifestJson = DurableExecutionStore.CreateManifestJson(request),
            WorkerId = null,
            LeaseDuration = LeaseDuration,
            StartEventId = Guid.CreateVersion7(),
            StartEventPayloadJson = JsonUtil.Serialize(start),
        };
    }

    /// <summary>
    /// 受理后立即唤醒本地 Worker，所有请求按同一优先顺序竞争名额。
    /// Wake the local worker on acceptance so all requests compete for slots under the same priority policy.
    /// </summary>
    public Task<ExecutionReceipt> StartAsync(ExecutionRequest request, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(request);
        _scheduler?.NotifyWorkAvailable();
        return Task.FromResult(new ExecutionReceipt(request.TurnId, Accepted: true));
    }

    /// <summary>
    /// 开始消息写出后、执行开始前的失败：在同一事务中把执行与 Turn 写为失败，并提交错误与结束事件；提交后广播。
    /// 执行已经被中断等命令结束时，结束事件已经存在，不再写入。
    /// A failure after the start message and before execution: writes the execution and turn as failed and commits the error and finish events in one transaction, broadcasting after commit.
    /// When a command such as an interrupt already ended the execution, its finish event exists and nothing more is written.
    /// </summary>
    public async Task FailAcceptedAsync(
        ExecutionRequest request,
        Exception failure,
        CancellationToken cancellationToken
    )
    {
        ArgumentNullException.ThrowIfNull(request);
        var errorCode = TurnMessageFactory.GetErrorCode(AgwTurnStatus.Failed, failure);
        var events = new[]
        {
            PendingExecutionEvent.Create(CreateFailureMessage(failure)),
            PendingExecutionEvent.Create(
                TurnMessageFactory.CreateFinished(request.Envelope, AgwTurnStatus.Failed, 0, errorCode)
            ),
        };
        async Task<(
            IReadOnlyList<TurnBroadcastEntry> Events,
            ConversationTurnFinishTrace? Trace,
            IReadOnlyList<SteerEntry> ReturnedSteers
        )> WriteAsync(IServiceProvider services, CancellationToken token)
        {
            if (
                !await services
                    .GetRequiredService<DurableExecutionStore>()
                    .FailAcceptedAsync(request.TurnId, failure.Message, token)
                    .ConfigureAwait(false)
            )
                return ([], null, []);
            // 执行没有开始，用量从结束时间起结算。
            // Execution never started, so usage settles at the finish time.
            var trace = await services
                .GetRequiredService<IConversationTurnStore>()
                .FinishAsync(
                    request.TurnId,
                    ConversationTurnStatus.Failed,
                    0,
                    errorCode,
                    _timeProvider.GetUtcNow(),
                    token
                )
                .ConfigureAwait(false);
            var returned = await WithReturnedSteersAsync(
                    services,
                    request.Envelope,
                    AgwTurnStatus.Failed,
                    events,
                    token
                )
                .ConfigureAwait(false);
            var committedEvents = await DurableExecutionEvents
                .AppendAsync(
                    services.GetRequiredService<IAgentsDbContext>(),
                    services.GetRequiredService<IDurableExecutionEventSequence>(),
                    request.TurnId,
                    request.Lease?.Epoch ?? 0,
                    0,
                    returned.Events,
                    lookupCommitted: true,
                    token
                )
                .ConfigureAwait(false);
            return (committedEvents, trace, returned.Steers);
        }

        using var ownership = new CancellationTokenSource();
        var (committed, trace, returnedSteers) = request.Lease is { } lease
            ? await _leases.CreateGuard(lease, ownership).RunAsync(WriteAsync, cancellationToken).ConfigureAwait(false)
            : await _leases.RunLockedAsync(request.TurnId, WriteAsync, cancellationToken).ConfigureAwait(false);
        foreach (var entry in returnedSteers)
            SteerMetrics.RecordDurableTerminal(entry, SteerTerminalOutcome.Returned);
        ExecutionActivities.RecordFinished(trace);
        await PublishAsync(request.TurnId, request.UserId, committed).ConfigureAwait(false);
    }

    internal async Task<AgentflowNodeStatusSnapshot?> ReadAgentflowNodeStatusesAsync(
        Guid projectId,
        Guid conversationId,
        Guid turnId,
        CancellationToken cancellationToken
    )
    {
        if (projectId == Guid.Empty || conversationId == Guid.Empty || turnId == Guid.Empty)
            throw new AgwException(ErrorCodes.InvalidParam);

        await using var scope = _scopeFactory.CreateAsyncScope();
        var services = scope.ServiceProvider;
        var isActive = await services
            .GetRequiredService<DurableExecutionStore>()
            .IsTurnActiveAsync(projectId, conversationId, turnId, cancellationToken)
            .ConfigureAwait(false);
        if (!isActive)
            return null;

        var entries = await DurableExecutionEvents
            .ReadByTypesAsync(
                services.GetRequiredService<IAgentsDbContext>(),
                turnId,
                [
                    AgwMessageTypes.TurnStart,
                    AgwMessageTypes.AgentflowNodeStatus,
                    AgwMessageTypes.AgentExecutionStatus,
                    AgwMessageTypes.AgentflowTodo,
                    AgwMessageTypes.TurnFinished,
                ],
                cancellationToken
            )
            .ConfigureAwait(false);
        return AgentflowNodeStatusSnapshotReader.Read(entries.Select(entry => entry.Message));
    }

    public async Task<DurableExecutionOutcome> GetOutcomeAsync(
        Guid turnId,
        string userId,
        CancellationToken cancellationToken
    )
    {
        await using var scope = _scopeFactory.CreateAsyncScope();
        var store = scope.ServiceProvider.GetRequiredService<DurableExecutionStore>();
        return await store.GetAuthorizedOutcomeAsync(turnId, userId, cancellationToken).ConfigureAwait(false);
    }

    public async Task SetPermissionModeAsync(
        Guid turnId,
        string userId,
        AgwPermissionMode mode,
        CancellationToken cancellationToken
    )
    {
        await using var scope = _scopeFactory.CreateAsyncScope();
        var store = scope.ServiceProvider.GetRequiredService<DurableExecutionStore>();
        var snapshot = await store.GetAuthorizedAsync(turnId, userId, cancellationToken).ConfigureAwait(false);
        var permissions = scope.ServiceProvider.GetRequiredService<ExecutionPermissionService>();
        var agentflowSnapshot = GetPinnedAgentflowSnapshot(snapshot.Manifest);
        if (agentflowSnapshot is not null)
        {
            var settings = snapshot.Manifest.Settings.ToNextRuntimeSettings(
                snapshot.Manifest.Task.ProjectId,
                snapshot.Manifest.Task.ProjectConversationId
            );
            await permissions
                .ValidateAgentflowAsync(
                    snapshot.Manifest.AgentId,
                    agentflowSnapshot,
                    mode,
                    ToNodePermissionModes(settings),
                    cancellationToken
                )
                .ConfigureAwait(false);
        }
        else
        {
            var capabilities = await permissions
                .GetForTargetAsync(
                    snapshot.Manifest.AgentType,
                    snapshot.Manifest.AgentId,
                    snapshot: null,
                    cancellationToken
                )
                .ConfigureAwait(false);
            ExecutionPermissionService.Validate(capabilities, mode);
        }
        await store.SetPermissionModeAsync(turnId, userId, mode, cancellationToken).ConfigureAwait(false);
    }

    public async Task SetNodePermissionModeAsync(
        Guid turnId,
        string userId,
        AgentflowNodePermissionMode selection,
        CancellationToken cancellationToken
    )
    {
        await using var scope = _scopeFactory.CreateAsyncScope();
        var store = scope.ServiceProvider.GetRequiredService<DurableExecutionStore>();
        var snapshot = await store.GetAuthorizedAsync(turnId, userId, cancellationToken).ConfigureAwait(false);
        if (
            snapshot.Manifest.AgentType == AgentRuntimeType.Agentflow
            && snapshot.Manifest.AgentId == selection.AgentflowId
        )
        {
            var agentflowSnapshot =
                GetPinnedAgentflowSnapshot(snapshot.Manifest)
                ?? throw new AgwException(ErrorCodes.DurableExecutionConflict);
            var nextSettings = snapshot
                .Manifest.Settings.ToNextRuntimeSettings(
                    snapshot.Manifest.Task.ProjectId,
                    snapshot.Manifest.Task.ProjectConversationId
                )
                .WithNodePermissionMode(selection);
            var permissions = scope.ServiceProvider.GetRequiredService<ExecutionPermissionService>();
            await permissions
                .ValidateAgentflowAsync(
                    selection.AgentflowId,
                    agentflowSnapshot,
                    nextSettings.PermissionMode,
                    ToNodePermissionModes(nextSettings),
                    cancellationToken
                )
                .ConfigureAwait(false);
        }
        await store.SetNodePermissionModeAsync(turnId, userId, selection, cancellationToken).ConfigureAwait(false);
    }

    private static IReadOnlyList<AgentflowNodePermissionMode> ToNodePermissionModes(ExecutionSettings settings) =>
        settings
            .NodePermissionModes.Select(entry => new AgentflowNodePermissionMode(
                entry.AgentflowId,
                entry.NodePath,
                entry.AgentId,
                entry.PermissionMode
            ))
            .ToArray();

    private static AgentflowRevisionSnapshot? GetPinnedAgentflowSnapshot(DurableExecutionManifest manifest)
    {
        if (manifest.AgentType != AgentRuntimeType.Agentflow)
        {
            return null;
        }

        if (manifest.AgentflowRevision <= 0 || manifest.AgentflowDependencies is null)
        {
            throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                "The durable turn does not contain its pinned Agentflow snapshot."
            );
        }

        return new AgentflowRevisionSnapshot(manifest.AgentflowRevision, manifest.AgentflowDependencies);
    }

    /// <summary>
    /// 由 Store 在短时控制锁内校验并原子提交回答，不等待运行中的分段。
    /// The store validates and atomically commits the answer under a short control lock without waiting for a running segment.
    /// </summary>
    public async Task<bool> SubmitHumanResponseAsync(
        SubmitDurableHumanResponseRequest request,
        string userId,
        CancellationToken cancellationToken
    )
    {
        ArgumentNullException.ThrowIfNull(request);
        if (request.TurnId == Guid.Empty || string.IsNullOrWhiteSpace(request.Response.InteractionId))
        {
            throw new AgwException(ErrorCodes.InvalidParam, "turnId and interactionId are required.");
        }
        if (request.Response.InteractionId.Trim().Length > 128)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "interactionId is too long.");
        }

        IReadOnlyList<QuestionDelivery> deliveries = [];
        QuestionState? resolution = null;
        IReadOnlyList<TurnBroadcastEntry> committed = [];
        var accepted = await _leases
            .RunLockedAsync(
                request.TurnId,
                async (services, token) =>
                {
                    var store = services.GetRequiredService<DurableExecutionStore>();
                    var before = await store.GetAuthorizedAsync(request.TurnId, userId, token);
                    var after = await store.SubmitHumanResponseAsync(request, userId, token);
                    if (before.Responses.Any(r => r.InteractionId == request.Response.InteractionId))
                        return false;
                    var pending = before.PendingInteractionDetails.Single(p =>
                        p.Request.InteractionId == request.Response.InteractionId
                    );
                    if (request.Response is UserInputResponse input && QuestionDelivery.Supports(pending.Request))
                    {
                        deliveries = pending.Deliveries;
                        resolution = QuestionState.Resolve((UserInputInteraction)pending.Request, input);
                        var message = InteractionMessageMapper.Resolved(
                            request.TurnId,
                            input,
                            after.Manifest.StreamingScopeId
                        );
                        var pendingEvent = deliveries.Any(delivery => delivery.ExternalMessageId == null)
                            ? PendingExecutionEvent.CreateResolution(message, resolution)
                            : PendingExecutionEvent.Create(message);
                        committed = await DurableExecutionEvents.AppendAsync(
                            services.GetRequiredService<IAgentsDbContext>(),
                            services.GetRequiredService<IDurableExecutionEventSequence>(),
                            request.TurnId,
                            0,
                            after.SegmentIndex,
                            [pendingEvent],
                            false,
                            token
                        );
                    }
                    return true;
                },
                cancellationToken
            )
            .ConfigureAwait(false);
        if (resolution != null && committed.Count > 0)
        {
            _questions?.Close(userId, deliveries, resolution);
            await PublishAsync(request.TurnId, userId, committed);
        }
        return accepted;
    }

    private void DispatchQuestions(Guid turnId, string userId, IReadOnlyList<TurnBroadcastEntry> entries)
    {
        if (_questions == null)
            return;
        foreach (var entry in entries)
        {
            if (QuestionDelivery.ReadRequest(entry.Message) is not { } input)
                continue;
            _ = _questions.DispatchAsync(
                turnId,
                userId,
                input,
                (delivery, token) =>
                    _leases.RunLockedAsync(
                        turnId,
                        (services, ct) =>
                            services
                                .GetRequiredService<DurableExecutionStore>()
                                .CheckOrRecordDeliveryAsync(turnId, userId, input.InteractionId, delivery, ct),
                        token
                    )
            );
        }
    }

    private void CloseUnansweredQuestions(DurableExecutionSnapshot snapshot)
    {
        var answered = snapshot.Responses.Select(r => r.InteractionId).ToHashSet(StringComparer.Ordinal);
        foreach (var item in snapshot.PendingInteractionDetails.Where(p => !answered.Contains(p.Request.InteractionId)))
            _questions?.Close(snapshot.Manifest.UserId, item.Deliveries, QuestionState.Cancelled);
    }

    public async Task<DurableExecutionStatusResponse> GetStatusAsync(
        Guid turnId,
        string userId,
        CancellationToken cancellationToken
    )
    {
        using var userScope = UserInfoUtil.Push(CreateUserPrincipal(userId));
        var snapshot = await GetSnapshotAsync(turnId, userId, cancellationToken).ConfigureAwait(false);
        return ToStatus(snapshot);
    }

    internal async Task<long?> GetLastSequenceAsync(Guid turnId, string userId, CancellationToken cancellationToken)
    {
        using var owner = UserInfoUtil.Push(CreateUserPrincipal(userId));
        await using var scope = _scopeFactory.CreateAsyncScope();
        var store = scope.ServiceProvider.GetRequiredService<DurableExecutionStore>();
        var snapshot = await store.FindAuthorizedAsync(turnId, userId, cancellationToken);
        return snapshot?.LastEventSequence;
    }

    /// <summary>
    /// 在锁定执行行的事务中写入 Interrupted、Turn 结局与结束事件；运行中的实例之后的写入都会被租约检查拒绝，本实例的执行立即取消。
    /// 持有租约的执行此时可能还在运行，Turn 的用量按 Store 返回的结算时间结算。
    /// Writes Interrupted, the turn outcome and the finish event in a transaction that locks the execution row; later writes of a running instance fail the lease check, and a local execution is cancelled at once.
    /// An execution holding the lease may still be running, so the turn's usage settles at the time the store returns.
    /// </summary>
    public async Task<bool> InterruptAsync(
        Guid turnId,
        string userId,
        string? reason,
        CancellationToken cancellationToken
    )
    {
        using var owner = UserInfoUtil.Push(CreateUserPrincipal(userId));
        var snapshot = await GetSnapshotAsync(turnId, userId, cancellationToken).ConfigureAwait(false);
        var finished = PendingExecutionEvent.Create(
            TurnMessageFactory.CreateFinished(CreateEnvelope(snapshot.Manifest), AgwTurnStatus.Interrupted, 0, null)
        );
        var (interrupted, committed, trace, returnedSteers) = await _leases
            .RunLockedAsync(
                turnId,
                async (services, token) =>
                {
                    var store = services.GetRequiredService<DurableExecutionStore>();
                    var current = await store.GetAuthorizedAsync(turnId, userId, token).ConfigureAwait(false);
                    snapshot = current;
                    if (
                        current.Status
                        is DurableExecutionStatus.WaitingForHuman
                            or DurableExecutionStatus.Resuming
                            or DurableExecutionStatus.Running
                    )
                        await AbandonWaitingRepliesAsync(services, current, token).ConfigureAwait(false);
                    if (
                        await store.InterruptAsync(turnId, userId, LeaseDuration, token).ConfigureAwait(false)
                        is not { } usageSettlesAt
                    )
                        return (
                            false,
                            (IReadOnlyList<TurnBroadcastEntry>)[],
                            (ConversationTurnFinishTrace?)null,
                            (IReadOnlyList<SteerEntry>)[]
                        );
                    var finishTrace = await services
                        .GetRequiredService<IConversationTurnStore>()
                        .FinishAsync(turnId, ConversationTurnStatus.Interrupted, 0, null, usageSettlesAt, token)
                        .ConfigureAwait(false);
                    var returned = await WithReturnedSteersAsync(
                            services,
                            CreateEnvelope(snapshot.Manifest),
                            AgwTurnStatus.Interrupted,
                            [finished],
                            token
                        )
                        .ConfigureAwait(false);
                    return (
                        true,
                        await DurableExecutionEvents
                            .AppendAsync(
                                services.GetRequiredService<IAgentsDbContext>(),
                                services.GetRequiredService<IDurableExecutionEventSequence>(),
                                turnId,
                                0,
                                snapshot.SegmentIndex,
                                returned.Events,
                                lookupCommitted: true,
                                token
                            )
                            .ConfigureAwait(false),
                        finishTrace,
                        returned.Steers
                    );
                },
                cancellationToken
            )
            .ConfigureAwait(false);
        if (!interrupted)
            return false;
        CloseUnansweredQuestions(snapshot);
        foreach (var entry in returnedSteers)
            SteerMetrics.RecordDurableTerminal(entry, SteerTerminalOutcome.Returned);
        ExecutionActivities.RecordFinished(trace);
        if (_localTurns.TryGetValue(turnId, out var local))
            await local.CancelAsync().ConfigureAwait(false);
        await PublishAsync(turnId, userId, committed).ConfigureAwait(false);
        return true;
    }

    private static async Task AbandonWaitingRepliesAsync(
        IServiceProvider services,
        DurableExecutionSnapshot snapshot,
        CancellationToken cancellationToken
    )
    {
        var replies = snapshot
            .PendingInteractions.OfType<UserInputInteraction>()
            .Where(request => request.InputKind == AgentUserReply.InputKind)
            .ToArray();
        if (replies.Length == 0)
            return;

        var manifest = snapshot.Manifest;
        var nodes =
            manifest.AgentType == AgentRuntimeType.Agentflow && manifest.AgentflowDependencies != null
                ? await services
                    .GetRequiredService<AgentflowAgentNodeEnumerator>()
                    .EnumerateAsync(
                        manifest.AgentId,
                        new AgentflowRevisionSnapshot(manifest.AgentflowRevision, manifest.AgentflowDependencies),
                        cancellationToken
                    )
                    .ConfigureAwait(false)
                : [];
        var runtimes = services.GetRequiredService<IAgentRuntimeFactory>();
        var settings = manifest.Settings.ToRuntimeSettings(
            manifest.Task.ProjectId,
            manifest.Task.ProjectConversationId
        );
        foreach (var reply in replies)
        {
            var node = nodes.SingleOrDefault(item => item.NodePath == reply.Source.NodePath);
            var nodeKey =
                node == null ? null : new AgentflowNodeSessionKey(manifest.AgentId, node.NodePath, node.NodeName);
            await using var runtime = await runtimes
                .CreateRuntimeAsync(
                    node?.AgentId ?? manifest.AgentId,
                    manifest.Task.ToProjection(),
                    settings,
                    cancellationToken,
                    nodeKey
                )
                .ConfigureAwait(false);
            if (
                runtime?.Session is not IUserReplyAwaitingSession { ReplyRecord: { } record }
                || record.ExecutionId != reply.Source.ExecutionId
                || runtime.Agent.GetService<IUserReplyAwaitingAgent>() is not { } replyAgent
            )
                continue;
            await replyAgent.AbandonUserReplyAsync(runtime.Session).ConfigureAwait(false);
            if (runtime.SessionStateScope is { } session)
                await services
                    .GetRequiredService<AgentSessionStateStore>()
                    .SaveAsync(runtime.EngineKind, session, runtime.Agent, runtime.Session, cancellationToken)
                    .ConfigureAwait(false);
        }
    }

    /// <summary>
    /// 原子截断历史并登记新的恢复分支；来源执行必须已经结束。
    /// Atomically truncates history and registers a new resume branch; the source execution must have finished.
    /// </summary>
    public async Task<AgentflowCheckpointSnapshot> ResumeCheckpointAsync(
        Guid occurrenceId,
        Guid resumeTurnId,
        Guid projectId,
        string contextId,
        Guid agentflowId,
        string userId,
        CancellationToken cancellationToken,
        DurableExecutionSettings? permissionSettings = null,
        Func<AgentflowRevisionSnapshot, CancellationToken, Task>? validateSnapshot = null
    )
    {
        var checkpointStore =
            _checkpointStore
            ?? throw new AgwException(
                ErrorCodes.DurableExecutionUnavailable,
                "Agentflow checkpoint services are not configured."
            );
        return await checkpointStore
            .PrepareDistributedResumeAsync(
                occurrenceId,
                resumeTurnId,
                projectId,
                contextId,
                agentflowId,
                userId,
                cancellationToken,
                permissionSettings,
                validateSnapshot
            )
            .ConfigureAwait(false);
    }

    /// <summary>
    /// 鉴权后从游标之后读取已提交的事件：本实例保留该 Turn 时读取广播缓冲，缺少的部分从事件记录补齐。结束事件之后停止。
    /// After authorization, reads committed events after the cursor: this instance's broadcast buffer when it keeps the turn, filling missing parts from the event log. Stops after the finish event.
    /// </summary>
    internal async IAsyncEnumerable<TurnBroadcastEntry> ReadAsync(
        Guid turnId,
        string userId,
        long afterSequence,
        [EnumeratorCancellation] CancellationToken cancellationToken
    )
    {
        using var userScope = UserInfoUtil.Push(CreateUserPrincipal(userId));
        var snapshot = await GetSnapshotAsync(turnId, userId, cancellationToken).ConfigureAwait(false);
        var cursor = afterSequence;
        if (cursor > 0)
        {
            IReadOnlyList<TurnBroadcastEntry> interactionEvents;
            await using (var eventScope = _scopeFactory.CreateAsyncScope())
            {
                interactionEvents = await DurableExecutionEvents
                    .ReadByTypesAsync(
                        eventScope.ServiceProvider.GetRequiredService<IAgentsDbContext>(),
                        turnId,
                        [AgwMessageTypes.InteractionRequest],
                        cancellationToken
                    )
                    .ConfigureAwait(false);
            }

            snapshot = await GetSnapshotAsync(turnId, userId, cancellationToken).ConfigureAwait(false);
            var unanswered = snapshot
                .GetUnansweredInteractions()
                .Select(item => item.InteractionId)
                .ToHashSet(StringComparer.Ordinal);
            var replayed = new HashSet<string>(StringComparer.Ordinal);
            var replayEntries = new List<TurnBroadcastEntry>();
            foreach (var entry in interactionEvents)
            {
                if (entry.Sequence > cursor)
                    break;
                if (
                    ReadInteractionId(entry.Message) is { } interactionId
                    && unanswered.Contains(interactionId)
                    && replayed.Add(interactionId)
                )
                {
                    replayEntries.Add(entry);
                }
            }
            if (replayEntries.Count > 0)
                _logger.LogInformation(
                    "Replayed {InteractionRequestCount} pending interaction requests for turn {TurnId} at cursor {Cursor}.",
                    replayEntries.Count,
                    turnId,
                    cursor
                );
            foreach (var entry in replayEntries)
                yield return entry;
        }

        using var watchedTurn = _notifications?.WatchTurn(turnId);
        var nextStatusCheck = _timeProvider.GetUtcNow() + StatusPollingInterval;
        while (cursor < long.MaxValue && !cancellationToken.IsCancellationRequested)
        {
            // 在读取前观察信号，查询期间提交的事件也能唤醒读取。
            // Observe the signal before reading so a commit during the query wakes the reader.
            var notified = watchedTurn?.Changed;
            var broadcast = _broadcasts.Find(turnId, userId);
            Task changed = Task.CompletedTask;
            var entries = broadcast?.ReadAfter(cursor, out changed) ?? [];
            if (entries.Count == 0)
                entries = await _eventLog.ReadAsync(turnId, cursor, cancellationToken).ConfigureAwait(false);
            var delivered = false;
            foreach (var entry in entries)
            {
                if (entry.Sequence != cursor + 1)
                    break;
                cursor = entry.Sequence;
                delivered = true;
                yield return entry;
                if (AgwMessageClassifier.IsTurnFinished(entry.Message))
                    yield break;
            }
            if (delivered)
                continue;

            var now = _timeProvider.GetUtcNow();
            if (now >= nextStatusCheck)
            {
                nextStatusCheck = now + StatusPollingInterval;
                snapshot = await GetSnapshotAsync(turnId, userId, cancellationToken).ConfigureAwait(false);
            }
            if (IsTerminal(snapshot.Status))
            {
                var tail = await _eventLog.ReadAsync(turnId, cursor, cancellationToken);
                if (tail.Count > 0 && tail[0].Sequence == cursor + 1)
                    continue;
                if (cursor > 0)
                {
                    var previous = await _eventLog.ReadAsync(turnId, cursor - 1, cancellationToken);
                    if (
                        previous.Count > 0
                        && previous[0].Sequence == cursor
                        && AgwMessageClassifier.IsTurnFinished(previous[0].Message)
                    )
                        yield break;
                }

                // 记录被隔离时，按持久状态补发带序号的结束消息。
                // Issue a numbered finish message from persisted state when the record is quarantined.
                var finished = TurnMessageFactory.CreateFinished(
                    CreateEnvelope(snapshot.Manifest),
                    ToTurnStatus(snapshot.Status),
                    0,
                    null
                );
                yield return new TurnBroadcastEntry(cursor + 1, TurnBroadcast.Stamp(finished, turnId, cursor + 1));
                yield break;
            }

            await WaitForEventsAsync(broadcast == null ? null : changed, notified, cancellationToken)
                .ConfigureAwait(false);
        }
    }

    private async Task WaitForEventsAsync(Task? broadcast, Task? notified, CancellationToken cancellationToken)
    {
        var interval = _notifications?.GetPollingInterval(_streamPollingInterval) ?? _streamPollingInterval;
        if (broadcast == null && notified == null)
        {
            await Task.Delay(interval, _timeProvider, cancellationToken)
                .ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            return;
        }

        using var timer = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var delay = Task.Delay(interval, _timeProvider, timer.Token);
        await (
            broadcast != null && notified != null
                ? Task.WhenAny(broadcast, notified, delay)
                : Task.WhenAny(broadcast ?? notified!, delay)
        ).ConfigureAwait(false);
        timer.Cancel();
    }

    /// <summary>
    /// 执行持有租约的一个 Segment：续期租约，执行并在租约检查事务中提交结果与事件。失去租约、被中断或实例关闭时停止，不提交结果。
    /// Runs one lease-holding segment: renews the lease, executes, and commits the result and events in a lease-checked transaction. Losing the lease, an interrupt or instance shutdown stops it without committing a result.
    /// </summary>
    internal async Task RunLeasedSegmentAsync(DurableLease lease, CancellationToken stoppingToken)
    {
        using var ownership = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
        if (!_localTurns.TryAdd(lease.TurnId, ownership))
            return;
        try
        {
            DurableExecutionSnapshot? snapshot;
            await using (var scope = _scopeFactory.CreateAsyncScope())
            using (UserInfoUtil.PushSystemScope())
            {
                snapshot = await scope
                    .ServiceProvider.GetRequiredService<DurableExecutionStore>()
                    .LoadClaimedAsync(lease.TurnId, ownership.Token)
                    .ConfigureAwait(false);
            }
            if (snapshot == null)
                return;
            using var owner = UserInfoUtil.Push(CreateUserPrincipal(snapshot.Manifest.UserId));
            var guard = _leases.CreateGuard(lease, ownership);
            using var renewalStop = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
            var renewals = Channel.CreateBounded<bool>(1);
            var renewal = RenewLeaseAsync(lease, ownership, renewals.Writer, renewalStop.Token);
            try
            {
                while (snapshot != null)
                {
                    DurableExecutionSegmentResult result;
                    var reportedFailure = true;
                    try
                    {
                        result = await ExecuteSegmentAsync(snapshot, lease, guard, ownership.Token, renewals.Reader)
                            .ConfigureAwait(false);
                    }
                    catch (OperationCanceledException) when (ownership.IsCancellationRequested)
                    {
                        return;
                    }
                    catch (Exception exception) when (!ownership.IsCancellationRequested)
                    {
                        _logger.LogError(
                            exception,
                            "Durable execution {TurnId} segment {SegmentIndex} failed.",
                            lease.TurnId,
                            snapshot.SegmentIndex
                        );
                        reportedFailure = false;
                        result = new DurableExecutionSegmentResult
                        {
                            TurnId = lease.TurnId,
                            SegmentIndex = snapshot.SegmentIndex,
                            Status = DurableExecutionSegmentStatus.Failed,
                            ErrorMessage = exception.Message,
                            ErrorCode = TurnMessageFactory.GetErrorCode(AgwTurnStatus.Failed, exception),
                        };
                    }
                    finally
                    {
                        // Agent 的流已经释放，telemetry 已经写入用量；本租约被中断时提前结算。
                        // The Agent stream is released and telemetry has written its usage; an interrupted lease settles now.
                        await SettleInterruptedUsageAsync(lease, CancellationToken.None).ConfigureAwait(false);
                    }
                    snapshot = await CommitResultAsync(snapshot, lease, guard, result, reportedFailure, ownership.Token)
                        .ConfigureAwait(false);
                }
            }
            finally
            {
                await renewalStop.CancelAsync().ConfigureAwait(false);
                await renewal.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            }
        }
        finally
        {
            try
            {
                if (stoppingToken.IsCancellationRequested)
                    await ReleaseOnShutdownAsync(lease).ConfigureAwait(false);
            }
            finally
            {
                _localTurns.TryRemove(new KeyValuePair<Guid, CancellationTokenSource>(lease.TurnId, ownership));
            }
        }
    }

    // 执行流、用量结算和续租都已退出。停机令牌已取消，单独限制交接时间。
    // Streaming, usage settlement and renewal have exited. Bound cleanup independently of host cancellation.
    private async Task ReleaseOnShutdownAsync(DurableLease lease)
    {
        using var systemScope = UserInfoUtil.PushSystemScope();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(1), _timeProvider);
        if (await _leases.TryReleaseAsync(lease, timeout.Token).ConfigureAwait(false))
            _logger.LogInformation(
                "Worker {WorkerId} released turn {TurnId} epoch {LeaseEpoch} on shutdown.",
                lease.WorkerId,
                lease.TurnId,
                lease.Epoch
            );
    }

    /// <summary>
    /// 这份租约的执行已经退出：中断时记下的正是这份租约时，在锁定执行行的事务中清空记录并让 Turn 从现在起结算；其他租约不修改。
    /// This lease's execution has exited: when the interrupt recorded this very lease, the record is cleared and the turn settles now in a transaction that locks the execution row; other leases change nothing.
    /// </summary>
    internal async Task SettleInterruptedUsageAsync(DurableLease lease, CancellationToken cancellationToken)
    {
        // 大多数 Segment 没有被中断，先读一次，不必锁定执行行；执行行已经删除时同样没有需要结算的用量。
        // Most segments are not interrupted, so one read avoids locking the execution row; a deleted execution row has nothing to settle either.
        await using (var scope = _scopeFactory.CreateAsyncScope())
        {
            if (
                !await scope
                    .ServiceProvider.GetRequiredService<DurableExecutionStore>()
                    .IsInterruptedLeaseAsync(lease.TurnId, lease.Epoch, cancellationToken)
                    .ConfigureAwait(false)
            )
                return;
        }

        await _leases
            .RunLockedAsync(
                lease.TurnId,
                async (services, token) =>
                {
                    if (
                        await services
                            .GetRequiredService<DurableExecutionStore>()
                            .ReleaseInterruptedLeaseAsync(lease.TurnId, lease.Epoch, token)
                            .ConfigureAwait(false)
                    )
                        await services
                            .GetRequiredService<IConversationTurnStore>()
                            .SettleUsageAsync(lease.TurnId, token)
                            .ConfigureAwait(false);
                    return true;
                },
                cancellationToken
            )
            .ConfigureAwait(false);
    }

    /// <summary>
    /// 在本实例执行一个 Segment：按持久化清单重建执行上下文与作用域，调用对应的 TurnExecutor；普通输出经事件输出提交。
    /// Runs one segment on this instance: rebuilds the execution context and scope from the persisted manifest and invokes the matching TurnExecutor; ordinary output commits through the event output.
    /// </summary>
    internal async Task<DurableExecutionSegmentResult> ExecuteSegmentAsync(
        DurableExecutionSnapshot snapshot,
        DurableLease lease,
        IExecutionWriteGuard guard,
        CancellationToken ownershipLost,
        ChannelReader<bool>? renewals = null
    )
    {
        var input = snapshot.CreateSegmentInput();
        var manifest = snapshot.Manifest;
        await using var serviceScope = _scopeFactory.CreateAsyncScope();
        var services = serviceScope.ServiceProvider;
        var task = manifest.Task.ToProjection();
        var context = await services
            .GetRequiredService<ExecutionContextFactory>()
            .CreateAsync(
                new ExecutionContextRequest(
                    manifest.UserId,
                    input.TurnId,
                    manifest.AgentType,
                    manifest.AgentId,
                    task,
                    manifest.WorkspaceSnapshot!,
                    manifest.Settings.PermissionMode,
                    manifest.Settings.PermissionVersion,
                    ExecutionProvider.Distributed,
                    manifest.Settings.ToolPolicy
                ),
                ownershipLost
            )
            .ConfigureAwait(false);
        await using var sink = new DurableEventSink(
            guard,
            lease,
            input.SegmentIndex,
            _broadcasts.GetOrCreate(input.TurnId, manifest.UserId),
            _eventLog,
            _options.EventStream,
            _timeProvider,
            ownershipLost,
            entries => DispatchQuestions(input.TurnId, manifest.UserId, entries)
        );
        var turn = new TurnRecord(_scopeFactory, input.TurnId, GetInputMessageId(manifest), guard)
        {
            Lease = lease,
            OwnershipLost = ownershipLost,
        };
        var scope = ExecutionScope.Create(
            context,
            task.TaskId,
            sink,
            new DurablePendingInteractionSet(context.PermissionMode, RestoreInteractions(input)),
            new InMemoryTurnCheckpointStore(),
            turn,
            guard
        );
        // Segment 的历史缓冲经写入入口提交，失去所有权时停止写入。
        // The segment's history buffer commits through the write guard and stops writing once ownership is lost.
        var history = services
            .GetService<IConversationHistoryStore>()
            ?.BeginBuffer(
                new ConversationHistoryScope
                {
                    ProjectId = manifest.Task.ProjectId,
                    ContextId = manifest.Task.ContextId,
                    Generation = manifest.Task.Generation,
                    IsExecutionBound = true,
                },
                ownershipLost,
                guard
            );
        if (history != null)
            scope.BindHistory(history);
        try
        {
            using var executionScope = scope.Push();
            if (context.RuntimeType == AgentRuntimeType.Agent && EngineKinds.RequiresWorkspace(context.EngineKind))
            {
                await AgentRuntimeFactoryUtil
                    .ValidateWorkspaceAsync(
                        services.GetRequiredService<IProjectWorkspaceAccess>(),
                        manifest.WorkspaceSnapshot!,
                        ownershipLost
                    )
                    .ConfigureAwait(false);
            }
            await turn.MarkRunningAsync(ownershipLost).ConfigureAwait(false);
            if (manifest.AgentType == AgentRuntimeType.Agent)
                await sink.DiscardInterruptedStepAsync(services, ownershipLost).ConfigureAwait(false);
            return manifest.AgentType switch
            {
                AgentRuntimeType.Agent => await RunAgentSegmentAsync(
                        scope,
                        manifest,
                        input,
                        sink,
                        services.GetRequiredService<IAgentRuntimeFactory>(),
                        services.GetRequiredService<AgentTurnExecutor>(),
                        ownershipLost
                    )
                    .ConfigureAwait(false),
                AgentRuntimeType.Agentflow => await RunAgentflowSegmentAsync(
                        scope,
                        manifest,
                        input,
                        sink,
                        services.GetRequiredService<AgentflowTurnExecutor>(),
                        _logger,
                        ownershipLost,
                        renewals
                    )
                    .ConfigureAwait(false),
                _ => throw new AgwException(
                    ErrorCodes.UnsupportedAgentType,
                    $"Agent runtime type '{manifest.AgentType}' is not supported."
                ),
            };
        }
        catch (Exception exception)
        {
            scope.RecordFailure(exception);
            throw;
        }
        finally
        {
            if (history != null)
                await history.CompleteAsync(scope.Failure).ConfigureAwait(false);
        }
    }

    /// <summary>
    /// 在已建立的执行作用域内执行一个 Agent Segment；每个 Segment 重建 Runtime，从保存的会话与回答继续。
    /// Runs one Agent segment inside the established execution scope; each segment rebuilds the Runtime and continues from the saved session and answers.
    /// </summary>
    internal static Task<DurableExecutionSegmentResult> RunAgentSegmentAsync(
        ExecutionScope scope,
        DurableExecutionManifest manifest,
        DurableExecutionSegmentInput input,
        IExecutionMessageSink sink,
        IAgentRuntimeFactory agentRuntimes,
        AgentTurnExecutor agentTurns,
        CancellationToken cancellationToken
    ) =>
        RunSegmentAsync(
            scope,
            manifest,
            input,
            sink,
            async (registry, token) =>
            {
                var runtime =
                    await agentRuntimes
                        .CreateRuntimeAsync(
                            manifest.AgentId,
                            manifest.Task.ToProjection(),
                            manifest
                                .Settings.ToRuntimeSettings(
                                    manifest.Task.ProjectId,
                                    manifest.Task.ProjectConversationId
                                )
                                .WithExtensionIds(manifest.ExtensionIds),
                            token
                        )
                        .ConfigureAwait(false)
                    ?? throw new AgwException(ErrorCodes.AgentExecutionFailed, "Agent could not be created.");
                await using (runtime)
                {
                    var settings = manifest.Settings.ToRuntimeSettings(
                        manifest.Task.ProjectId,
                        manifest.Task.ProjectConversationId
                    );
                    var binding = AgentExecutionBindings.Create(
                        settings,
                        scope,
                        runtime,
                        () =>
                            scope.WriteGuard is { } guard
                                ? new DurableSteerInbox(guard, manifest.TurnId, segmentIndex: input.SegmentIndex)
                                : null,
                        registry: registry
                    );
                    var output = ResultOnlyMessageSink.Wrap(sink, binding.InstanceResultOnly);
                    if (binding.Steers != null)
                        scope.BindSteers(binding.Steers);
                    scope.BindInteractions(
                        binding.Handler,
                        binding.Channel,
                        binding.Requests,
                        binding.InstanceResultOnly
                    );
                    await foreach (
                        var message in agentTurns
                            .RunAsync(scope, runtime, CreateTurnInput(manifest, input), token)
                            .ConfigureAwait(false)
                    )
                    {
                        await output.WriteAsync(message, token).ConfigureAwait(false);
                    }
                }
            },
            cancellationToken
        );

    /// <summary>
    /// 在已建立的执行作用域内执行一个 Agentflow Segment；首个 Segment 启动 Workflow，其余 Segment 从 Workflow 存档恢复。
    /// Runs one Agentflow segment inside the established execution scope; the first segment starts the Workflow and later ones resume from its checkpoint.
    /// </summary>
    internal static Task<DurableExecutionSegmentResult> RunAgentflowSegmentAsync(
        ExecutionScope scope,
        DurableExecutionManifest manifest,
        DurableExecutionSegmentInput input,
        IExecutionMessageSink sink,
        AgentflowTurnExecutor agentflowTurns,
        ILogger executionRegistryLogger,
        CancellationToken cancellationToken,
        ChannelReader<bool>? renewals = null
    ) =>
        RunSegmentAsync(
            scope,
            manifest,
            input,
            sink,
            async (registry, token) =>
            {
                if (input.SegmentIndex > 0 && input.Checkpoint == null)
                {
                    throw new AgwException(
                        ErrorCodes.DurableExecutionConflict,
                        "Agentflow checkpoint could not be found."
                    );
                }
                await using var runtime = AgentflowRuntimeFactory.CreateRuntime(
                    manifest.AgentId,
                    manifest.Task.ToProjection(),
                    manifest
                        .Settings.ToRuntimeSettings(manifest.Task.ProjectId, manifest.Task.ProjectConversationId)
                        .WithExtensionIds(manifest.ExtensionIds),
                    deferHumanInteractions: true
                );
                scope.Executions = new AgentExecutionRegistry(executionRegistryLogger)
                {
                    SegmentIndex = input.SegmentIndex,
                    ResolvedInteractions = input.ResolvedInteractions,
                    PendingInteractions = input.PendingInteractions,
                    PendingInteractionDetails = input.PendingInteractionDetails,
                    Renewals = renewals,
                };
                scope.BindInteractions(
                    new PendingInteractionHandler(manifest.Settings.HumanInteractionPolicy, registry),
                    new ResolvedHumanInteractionChannel(scope.Interactions),
                    registry
                );
                await foreach (
                    var message in agentflowTurns
                        .RunAsync(scope, runtime, CreateTurnInput(manifest, input), token)
                        .ConfigureAwait(false)
                )
                {
                    await sink.WriteAsync(message, token).ConfigureAwait(false);
                }
            },
            cancellationToken
        );

    /// <summary>
    /// 把上一等待边界已保存的输入回答恢复为已答请求，供输入工具按原请求身份读取。
    /// Restores the input answers saved at the previous wait boundary as answered requests that input tools read by their original identity.
    /// </summary>
    internal static PendingInteractionSnapshot RestoreInteractions(DurableExecutionSegmentInput input) =>
        new(
            input
                .ResolvedInputs.Concat(input.ResolvedInteractions.Where(item => item.Request is UserInputInteraction))
                .DistinctBy(item => item.Request.InteractionId)
                .Select(item => new PendingInteractionEntry(
                    $"segment-{input.SegmentIndex}",
                    new InteractionIdentity
                    {
                        InteractionId = item.Request.InteractionId,
                        TurnId = input.TurnId,
                        ExecutionId = item.Request.Source.ExecutionId ?? input.TurnId,
                        NodeId = item.Request.Source.NodeId ?? InteractionIdentity.StandaloneNodeId,
                        ActivationIndex = 0,
                        StepIndex = 0,
                        ProviderRequestId = item.Request.Source.ProviderRequestId ?? item.Request.InteractionId,
                        CallId = item.Request.Source.CallId,
                    },
                    item.Request,
                    PendingInteractionStatus.Answered,
                    item.Response,
                    null
                ))
                .ToArray(),
            RoundsByExecution: new Dictionary<Guid, int>()
        );

    /// <summary>
    /// 将持久化快照映射为连接层使用的最小状态响应。
    /// Maps the persisted snapshot to the minimal status response used by the connection layer.
    /// </summary>
    internal static DurableExecutionStatusResponse ToStatus(DurableExecutionSnapshot snapshot) =>
        new(
            snapshot.Manifest.TurnId,
            snapshot.Status,
            CreateEnvelope(snapshot.Manifest).StreamingScopeId,
            snapshot.Manifest.Task.ProjectConversationId,
            snapshot.Manifest.Settings.PermissionMode,
            snapshot.Manifest.Settings.NextPermissionMode ?? snapshot.Manifest.Settings.PermissionMode,
            Math.Max(snapshot.Manifest.Settings.NextPermissionVersion, snapshot.Manifest.Settings.PermissionVersion),
            snapshot.Manifest.Settings.PermissionVersion
        )
        {
            PendingInteractions = snapshot.GetUnansweredInteractions(),
            ActiveNodePermissionModes = snapshot.Manifest.Settings.NodePermissionModes,
            NextNodePermissionModes =
                snapshot.Manifest.Settings.NextNodePermissionModes ?? snapshot.Manifest.Settings.NodePermissionModes,
            ActivePermissionModeVersion = snapshot.Manifest.Settings.PermissionModeVersion,
            NextPermissionModeVersion =
                snapshot.Manifest.Settings.NextPermissionModeVersion
                ?? snapshot.Manifest.Settings.PermissionModeVersion,
        };

    /// <summary>
    /// 由启动清单还原开始与结束消息的字段。
    /// Restores the start and finish message fields from the manifest.
    /// </summary>
    internal static TurnEnvelope CreateEnvelope(DurableExecutionManifest manifest) =>
        new(
            manifest.TurnId,
            manifest.Task.ProjectConversationId,
            manifest.AgentId,
            manifest.AgentType,
            manifest.StreamingScopeId ?? manifest.TurnId.ToString("D"),
            manifest.AgentflowRevision
        );

    /// <summary>
    /// 执行 Segment 并把 TurnExecutor 报告的结局转换为分段结果；执行异常写出错误消息并记为失败。
    /// Runs the segment and converts the outcome reported by the TurnExecutor into a segment result; an execution exception writes an error message and fails the segment.
    /// </summary>
    private static async Task<DurableExecutionSegmentResult> RunSegmentAsync(
        ExecutionScope scope,
        DurableExecutionManifest manifest,
        DurableExecutionSegmentInput input,
        IExecutionMessageSink sink,
        Func<InteractionRequestRegistry, CancellationToken, Task> runTurn,
        CancellationToken cancellationToken
    )
    {
        var registry = new InteractionRequestRegistry(
            input
                .InputCatalog.Concat(
                    input.ResolvedInteractions.Select(item => item.Request).OfType<UserInputInteraction>()
                )
                .DistinctBy(item => item.InteractionId)
        );
        try
        {
            await runTurn(registry, cancellationToken).ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
            var outcome =
                scope.Outcome
                ?? throw new AgwException(ErrorCodes.AgentExecutionFailed, "The execution ended without an outcome.");
            if (outcome.Status == TurnOutcomeStatus.Failed)
            {
                scope.RecordFailure(
                    new AgwException(ErrorCodes.AgentExecutionFailed, outcome.ErrorMessage ?? "Agent execution failed.")
                );
            }

            var pendingIds = outcome
                .PendingInteractions.Select(request => request.InteractionId)
                .ToHashSet(StringComparer.Ordinal);
            var pendingDetails = scope
                .Interactions.Snapshot()
                .Entries.Where(entry => pendingIds.Contains(entry.Identity.InteractionId))
                .Select(entry => new DurablePendingInteraction(entry.Request, entry.BatchId, entry.PermissionMode))
                .ToArray();
            return new DurableExecutionSegmentResult
            {
                TurnId = manifest.TurnId,
                SegmentIndex = input.SegmentIndex,
                Status = outcome.Status switch
                {
                    TurnOutcomeStatus.Completed => DurableExecutionSegmentStatus.Completed,
                    TurnOutcomeStatus.WaitingForHuman => DurableExecutionSegmentStatus.WaitingForHuman,
                    _ => DurableExecutionSegmentStatus.Failed,
                },
                PendingInteractions = outcome.PendingInteractions,
                PendingInteractionDetails = pendingDetails,
                InputCatalog = registry.Snapshot(),
                Checkpoint = outcome.Checkpoint,
                ErrorMessage = outcome.ErrorMessage,
                ErrorCode =
                    outcome.Status == TurnOutcomeStatus.Failed
                        ? TurnMessageFactory.GetErrorCode(AgwTurnStatus.Failed, scope.Failure)
                        : null,
                StepCount = outcome.StepCount,
            };
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception exception)
        {
            scope.RecordFailure(exception);
            await sink.WriteAsync(CreateFailureMessage(exception), CancellationToken.None).ConfigureAwait(false);
            return new DurableExecutionSegmentResult
            {
                TurnId = manifest.TurnId,
                SegmentIndex = input.SegmentIndex,
                Status = DurableExecutionSegmentStatus.Failed,
                ErrorMessage = exception.Message,
                ErrorCode = TurnMessageFactory.GetErrorCode(AgwTurnStatus.Failed, exception),
            };
        }
    }

    /// <summary>
    /// 在租约检查事务中提交分段结果：等待边界与 interaction-request 事件一起提交，终态与 Turn 结局、结束事件一起提交；提交后广播。
    /// Commits a segment result in a lease-checked transaction: a wait boundary commits with its interaction-request events, a terminal state with the turn outcome and finish event; broadcasting follows the commit.
    /// </summary>
    internal async Task<DurableExecutionSnapshot?> CommitResultAsync(
        DurableExecutionSnapshot snapshot,
        DurableLease lease,
        IExecutionWriteGuard guard,
        DurableExecutionSegmentResult result,
        bool failureReported,
        CancellationToken cancellationToken
    )
    {
        var envelope = CreateEnvelope(snapshot.Manifest);
        var events = new List<PendingExecutionEvent>();
        string? terminalStatus = null;
        if (result.Status == DurableExecutionSegmentStatus.WaitingForHuman)
        {
            events.AddRange(
                result.PendingInteractions.Select(interaction =>
                    PendingExecutionEvent.Create(
                        InteractionMessageMapper.Create(
                            interaction,
                            Guid.CreateVersion7().ToString("N"),
                            lease.TurnId,
                            envelope.StreamingScopeId
                        )
                    )
                )
            );
        }
        else
        {
            terminalStatus =
                result.Status == DurableExecutionSegmentStatus.Completed
                    ? AgwTurnStatus.Completed
                    : AgwTurnStatus.Failed;
            if (!failureReported)
                events.Add(
                    PendingExecutionEvent.Create(
                        CreateFailureMessage(
                            new AgwException(
                                ErrorCodes.AgentExecutionFailed,
                                result.ErrorMessage ?? "Distributed execution failed."
                            )
                        )
                    )
                );
            events.Add(
                PendingExecutionEvent.Create(
                    TurnMessageFactory.CreateFinished(envelope, terminalStatus, result.StepCount, result.ErrorCode)
                )
            );
        }

        DurableExecutionSnapshot? closing = null;
        var (committed, trace, committedReturnedSteers, continuation) = await guard
            .RunAsync(
                async (services, token) =>
                {
                    var store = services.GetRequiredService<DurableExecutionStore>();
                    if (terminalStatus != null)
                        closing = await store.GetAsync(result.TurnId, token);
                    if (result.Status == DurableExecutionSegmentStatus.Failed)
                        await AbandonWaitingRepliesAsync(services, closing!, token).ConfigureAwait(false);
                    var pendingDetails =
                        result.Status == DurableExecutionSegmentStatus.WaitingForHuman
                            ? (
                                await store.GetAsync(result.TurnId, token).ConfigureAwait(false)
                            ).PendingInteractionDetails
                            : [];
                    var published = pendingDetails.ToDictionary(
                        item => item.Request.InteractionId,
                        StringComparer.Ordinal
                    );
                    var registered = result.PendingInteractionDetails.ToDictionary(
                        item => item.Request.InteractionId,
                        StringComparer.Ordinal
                    );
                    var retained = result
                        .PendingInteractions.Select(request =>
                            published.GetValueOrDefault(request.InteractionId)
                            ?? registered.GetValueOrDefault(request.InteractionId)
                            ?? throw new AgwException(
                                ErrorCodes.DurableExecutionConflict,
                                "A pending interaction was not registered for this segment."
                            )
                        )
                        .ToArray();
                    var updated = await store
                        .ApplySegmentResultAsync(result with { PendingInteractionDetails = retained }, token)
                        .ConfigureAwait(false);
                    // 终态之前受理、仍未送达的输入在结束事件之前交还。
                    // Inputs accepted before the terminal state and still not delivered go back before the finish event.
                    IReadOnlyList<SteerEntry> returnedSteers = [];
                    IReadOnlyList<PendingExecutionEvent> segmentEvents;
                    if (terminalStatus == null)
                    {
                        segmentEvents = events
                            .Where(item =>
                                ReadInteractionId(item.Message) is not { } requestId
                                || !published.ContainsKey(requestId)
                            )
                            .ToArray();
                    }
                    else
                    {
                        var returned = await WithReturnedSteersAsync(services, envelope, terminalStatus, events, token)
                            .ConfigureAwait(false);
                        segmentEvents = returned.Events;
                        returnedSteers = returned.Steers;
                    }
                    // Segment 的执行已经返回，用量从结束时间起结算。
                    // The segment's execution has returned, so usage settles at the finish time.
                    var finishTrace =
                        terminalStatus == null
                            ? null
                            : await services
                                .GetRequiredService<IConversationTurnStore>()
                                .FinishAsync(
                                    lease.TurnId,
                                    TurnRecord.ToTerminalStatus(terminalStatus),
                                    result.StepCount,
                                    result.ErrorCode,
                                    _timeProvider.GetUtcNow(),
                                    token
                                )
                                .ConfigureAwait(false);
                    var committedEvents = await DurableExecutionEvents
                        .AppendAsync(
                            services.GetRequiredService<IAgentsDbContext>(),
                            services.GetRequiredService<IDurableExecutionEventSequence>(),
                            lease.TurnId,
                            lease.Epoch,
                            result.SegmentIndex,
                            segmentEvents,
                            lookupCommitted: true,
                            token
                        )
                        .ConfigureAwait(false);
                    // 同一租约继续已答齐的恢复单元，保留当前分段序号。
                    // Keep the segment index and lease when a ready resume unit can continue.
                    var resume = updated.Status == DurableExecutionStatus.Running ? updated : null;
                    return (committedEvents, finishTrace, returnedSteers, resume);
                },
                cancellationToken
            )
            .ConfigureAwait(false);
        foreach (var entry in committedReturnedSteers)
            SteerMetrics.RecordDurableTerminal(entry, SteerTerminalOutcome.Returned);
        ExecutionActivities.RecordFinished(trace);
        if (closing != null)
            CloseUnansweredQuestions(closing);
        DispatchQuestions(lease.TurnId, snapshot.Manifest.UserId, committed);
        await PublishAsync(lease.TurnId, snapshot.Manifest.UserId, committed).ConfigureAwait(false);
        return continuation;
    }

    /// <summary>
    /// 在锁定执行行的事务中受理一条 Steer 输入；执行行不存在与 Turn 不在运行同样拒绝。
    /// Accepts one Steer input in a transaction that locks the execution row; a missing execution row is refused the same way as a turn that is not running.
    /// </summary>
    public async Task SteerAsync(
        Guid turnId,
        string userId,
        Guid conversationId,
        Guid steerId,
        AgwUserInput input,
        CancellationToken cancellationToken,
        Guid? executionId = null
    )
    {
        var entry = new SteerEntry(steerId, input);
        try
        {
            await _leases
                .RunLockedAsync(
                    turnId,
                    async (services, token) =>
                    {
                        await services
                            .GetRequiredService<DurableSteerStore>()
                            .OfferAsync(turnId, userId, conversationId, entry, _steerMaxPending, token, executionId)
                            .ConfigureAwait(false);
                        return true;
                    },
                    cancellationToken
                )
                .ConfigureAwait(false);
        }
        catch (AgwException exception) when (exception.Code == ErrorCodes.DurableExecutionNotFound.Code)
        {
            throw new AgwException(ErrorCodes.SteerNoActiveTurn);
        }
        _logger.LogInformation("Steering input {SteerId} was accepted for durable turn {TurnId}.", steerId, turnId);
    }

    /// <summary>
    /// 在终态事务中把仍在等待的 Steer 输入记为 Returned，并把 steer-returned 放在结束事件之前；其余事件顺序不变。
    /// Records Steer inputs still waiting as Returned in the terminal transaction and places steer-returned before the finish event; other events keep their order.
    /// </summary>
    private static async Task<(
        IReadOnlyList<PendingExecutionEvent> Events,
        IReadOnlyList<SteerEntry> Steers
    )> WithReturnedSteersAsync(
        IServiceProvider services,
        TurnEnvelope envelope,
        string terminalStatus,
        IReadOnlyList<PendingExecutionEvent> events,
        CancellationToken cancellationToken
    )
    {
        var reason = SteerMessages.ToReturnReason(terminalStatus);
        var returned = await services
            .GetRequiredService<DurableSteerStore>()
            .ReturnPendingAsync(envelope.TurnId, reason, cancellationToken)
            .ConfigureAwait(false);
        if (returned.Count == 0)
            return (events, returned);
        return (
            [
                .. events.Take(events.Count - 1),
                .. returned.Select(entry =>
                    PendingExecutionEvent.Create(SteerMessages.CreateReturned(envelope, entry, reason))
                ),
                events[^1],
            ],
            returned
        );
    }

    /// <summary>
    /// 每 LeaseRenewSeconds 续期一次；续期失败说明租约已经失去，取消本地执行。
    /// Renews every LeaseRenewSeconds; a failed renewal means the lease is lost and cancels local execution.
    /// </summary>
    private async Task RenewLeaseAsync(
        DurableLease lease,
        CancellationTokenSource ownership,
        ChannelWriter<bool> renewals,
        CancellationToken cancellationToken
    )
    {
        var interval = TimeSpan.FromSeconds(_options.LeaseRenewSeconds);
        while (!cancellationToken.IsCancellationRequested)
        {
            await Task.Delay(interval, _timeProvider, cancellationToken).ConfigureAwait(false);
            if (!await _leases.RenewAsync(lease, LeaseDuration, cancellationToken).ConfigureAwait(false))
            {
                await ownership.CancelAsync().ConfigureAwait(false);
                return;
            }
            renewals.TryWrite(true);
        }
    }

    /// <summary>
    /// 已提交的事件发布到本实例广播与 Redis 投影。
    /// Publishes committed events to this instance's broadcast and the Redis projection.
    /// </summary>
    private async Task PublishAsync(Guid turnId, string userId, IReadOnlyList<TurnBroadcastEntry> committed)
    {
        if (committed.Count == 0)
            return;
        _broadcasts.Find(turnId, userId)?.PublishCommitted(committed);
        await _eventLog.PublishAsync(turnId, committed, CancellationToken.None).ConfigureAwait(false);
    }

    /// <summary>
    /// 首个 Segment 使用清单中的用户输入；其余 Segment 附带已保存的回答与 Workflow 存档，新恢复分支的首个 Segment 放行清单中的 CheckpointMarker。
    /// The first segment uses the manifest input; later segments carry the saved answers and Workflow checkpoint, and the first segment of a resume branch passes the manifest's CheckpointMarkers.
    /// </summary>
    private static TurnInput CreateTurnInput(DurableExecutionManifest manifest, DurableExecutionSegmentInput input)
    {
        AgentflowRevisionSnapshot? snapshot = null;
        if (manifest.AgentType == AgentRuntimeType.Agentflow)
        {
            if (manifest.AgentflowDependencies is null)
            {
                throw new AgwException(
                    ErrorCodes.DurableExecutionConflict,
                    "The execution manifest has no Agentflow revision snapshot."
                );
            }

            snapshot = new AgentflowRevisionSnapshot(manifest.AgentflowRevision, manifest.AgentflowDependencies);
        }

        var turnInput = new TurnInput(manifest.Input)
        {
            AgentflowSnapshot = snapshot,
            TraceParent = manifest.TraceParent,
            SegmentIndex = input.SegmentIndex,
            RequestedMode = input.SegmentIndex == 0 ? manifest.RequestedMode : null,
        };
        return input.SegmentIndex == 0 && input.ResolvedInteractions.Count == 0
            ? turnInput
            : turnInput with
            {
                Resume = new TurnResume
                {
                    ResolvedInteractions = input.ResolvedInteractions,
                    Checkpoint = input.Checkpoint,
                    CheckpointNodePaths =
                        input.SegmentIndex == 1
                        && input.ResolvedInteractions.Count == 0
                        && manifest.ResumeCheckpointOccurrenceId.HasValue
                            ? manifest.ResumeCheckpointNodePaths.ToHashSet(StringComparer.Ordinal)
                            : new HashSet<string>(StringComparer.Ordinal),
                },
            };
    }

    /// <summary>
    /// 受理时写入的输入行：有输入内容的 Turn 以输入消息 ID 作为行 Id。
    /// The input row written at acceptance: a turn with input content uses the input message ID as the row Id.
    /// </summary>
    private static Guid? GetInputMessageId(DurableExecutionManifest manifest) =>
        manifest.Input.Contents.Count > 0 && Guid.TryParse(manifest.Input.MessageId, out var id) ? id : null;

    private static string ToTurnStatus(DurableExecutionStatus status) =>
        status switch
        {
            DurableExecutionStatus.Failed => AgwTurnStatus.Failed,
            DurableExecutionStatus.Interrupted => AgwTurnStatus.Interrupted,
            _ => AgwTurnStatus.Completed,
        };

    private static AgwMessage CreateFailureMessage(Exception exception) =>
        new(
            Guid.CreateVersion7().ToString("N"),
            Constants.DefaultAgentAuthor,
            AiRole.System,
            [new AgwErrorContent { Content = exception.Message }]
        );

    private async Task<DurableExecutionSnapshot> GetSnapshotAsync(
        Guid turnId,
        string userId,
        CancellationToken cancellationToken
    )
    {
        using var owner = UserInfoUtil.Push(CreateUserPrincipal(userId));
        await using var scope = _scopeFactory.CreateAsyncScope();
        var store = scope.ServiceProvider.GetRequiredService<DurableExecutionStore>();
        return await store.GetAuthorizedAsync(turnId, userId, cancellationToken).ConfigureAwait(false);
    }

    private static string? ReadInteractionId(AgwMessage message)
    {
        if (
            !AgwMessageClassifier.IsInteractionRequest(message)
            || message.AdditionalProperties?.TryGetValue("interaction", out var value) != true
            || value is not JsonElement interactionJson
        )
            return null;
        return interactionJson.Deserialize<InteractionRequest>(WebJsonOptions.Default)?.InteractionId;
    }

    private static ClaimsPrincipal CreateUserPrincipal(string userId) =>
        new(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, userId)], "DurableExecution"));
}
