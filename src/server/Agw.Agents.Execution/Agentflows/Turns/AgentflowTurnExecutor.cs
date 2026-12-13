using System.Runtime.CompilerServices;
using Agw.Agents.Contracts.Messages;
using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Agents.Execution.Agentflows.Checkpoints.Durable;
using Agw.Agents.Execution.Agentflows.Context;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Agentflows.Observability;
using Agw.Agents.Execution.Agentflows.Runtime;
using Agw.Agents.Execution.Agentflows.Workflows;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.Diagnostics;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.HumanInteraction.Durable.Contracts;
using Agw.Agents.Execution.HumanInteraction.Infrastructure.Maf;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Outbound.Durable;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Turns;
using Agw.Projects.Contracts.History;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Diagnostics;
using Agw.Shared.Exceptions;
using Agw.Shared.Extensions;
using Microsoft.Agents.AI;
using Microsoft.Agents.AI.Workflows;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using static Agw.Agents.Execution.Agentflows.Checkpoints.AgentflowCheckpointSupport;
using static Agw.Agents.Execution.Agentflows.Messaging.AgentflowMessageMapper;
using AgentExecutionResult = Agw.Agents.Execution.Agents.Turns.AgentExecutionResult;

namespace Agw.Agents.Execution.Agentflows.Turns;

/// <summary>
/// 用一个 AgentflowRuntime 跑一个 Turn 或它的一个 Segment：消费 Workflow 事件，交给决定来源处理请求，在 Superstep 边界记录存档。
/// Runs one turn, or one of its segments, with an AgentflowRuntime: consumes Workflow events, hands requests to the decision source and records checkpoints at Superstep boundaries.
/// </summary>
/// <remarks>
/// 决定来源在进程内等待回答时，事件消费不中断；决定来源返回等待边界时，本 Superstep 的存档完成后结束 Segment 并报告 WaitingForHuman。
/// While the decision source waits for answers in memory, event consumption continues; when it returns a wait boundary, the segment ends with WaitingForHuman after this Superstep's checkpoint.
/// </remarks>
public sealed class AgentflowTurnExecutor
{
    private readonly AgentflowRuntimeFactory _runtimeFactory;
    private readonly AgentflowCheckpointSupport _checkpointSupport;
    private readonly IConversationHistoryStore? _historyStore;
    private readonly bool _captureMessageContent;
    private readonly ILogger<AgentflowTurnExecutor> _logger;

    public AgentflowTurnExecutor(
        AgentflowRuntimeFactory runtimeFactory,
        AgentflowCheckpointSupport checkpointSupport,
        IOptions<AgwTelemetryOptions> telemetryOptions,
        ILogger<AgentflowTurnExecutor> logger,
        IConversationHistoryStore? historyStore = null
    )
    {
        _runtimeFactory = runtimeFactory;
        _checkpointSupport = checkpointSupport;
        _captureMessageContent = telemetryOptions.Value.CaptureMessageContent;
        _logger = logger;
        _historyStore = historyStore;
    }

    internal IAsyncEnumerable<AgwMessage> RunAsync(
        ExecutionScope scope,
        AgentflowRuntime runtime,
        TurnInput input,
        CancellationToken cancellationToken
    )
    {
        ArgumentNullException.ThrowIfNull(scope);
        ArgumentNullException.ThrowIfNull(runtime);
        ArgumentNullException.ThrowIfNull(input);
        // Agentflow 名称在 PrepareTurnAsync 之后才能读取，Segment span 先以 invoke_workflow 启动。
        // The Agentflow name is known only after PrepareTurnAsync, so the segment span starts as invoke_workflow.
        var segment = ExecutionActivities.StartSegment(
            scope,
            AgwTelemetry.ParseTraceParent(input.TraceParent),
            "invoke_workflow",
            targetName: null,
            input.SegmentIndex
        );
        segment?.SetTag(AgwTelemetry.Attributes.AgentflowId, runtime.AgentflowId.ToString());
        // WorkflowRunState.CompletedSupersteps 每个 Segment 从 0 开始，Superstep 序号从 1 开始。
        // WorkflowRunState.CompletedSupersteps starts at 0 in every segment, so superstep indexes start at 1.
        scope.Telemetry.BeginInvocation(
            segment,
            _captureMessageContent,
            segment == null ? null : new AgentflowSuperstepTracker(segment, firstIndex: 1)
        );
        if (input.Resume == null)
            scope.Telemetry.RecordInvocationInput(input.UserInput);
        return scope.RunStreaming(
            ExecutionTelemetry.RunSegment(
                scope,
                RunCoreAsync(scope, runtime, input, cancellationToken),
                cancellationToken
            )
        );
    }

    private async IAsyncEnumerable<AgwMessage> RunCoreAsync(
        ExecutionScope scope,
        AgentflowRuntime runtime,
        TurnInput input,
        [EnumeratorCancellation] CancellationToken cancellationToken
    )
    {
        var resources = await _runtimeFactory
            .PrepareTurnAsync(runtime, scope, input.AgentflowSnapshot, cancellationToken)
            .ConfigureAwait(false);
        if (scope.Telemetry.InvocationSpan is { } segment)
        {
            ExecutionActivities.SetTargetName(segment, "invoke_workflow", resources.Agentflow.Name);
            segment.SetTag(AgwTelemetry.Attributes.AgentflowRevision, resources.Snapshot.RootRevision);
        }
        await foreach (
            var message in TurnHistory.RunAsync(
                scope,
                _historyStore,
                new ConversationHistoryScope
                {
                    ProjectId = resources.SessionScope.ProjectId,
                    ContextId = resources.SessionScope.ContextId,
                    Generation = scope.Generation,
                    IsExecutionBound = resources.SessionScope.ConversationId != Guid.Empty,
                },
                RunPreparedAsync(scope, runtime, resources, input, cancellationToken),
                cancellationToken
            )
        )
        {
            yield return message;
        }
    }

    /// <summary>
    /// 在历史作用域内编译 Workflow 并执行；节点资源在历史刷新前释放，外部 Engine 释放时提交的历史进入同一次刷新。
    /// Compiles and runs the Workflow inside the history scope; node resources are released before the flush so history committed on release joins it.
    /// </summary>
    private async IAsyncEnumerable<AgwMessage> RunPreparedAsync(
        ExecutionScope scope,
        AgentflowRuntime runtime,
        AgentflowTurnResources resources,
        TurnInput input,
        [EnumeratorCancellation] CancellationToken cancellationToken
    )
    {
        var workflowLease =
            await _runtimeFactory.CreateAiWorkflow(
                resources.Agentflow,
                resources.Snapshot.RootRevision,
                resources.Snapshot,
                cancellationToken,
                resources.SessionScope,
                resources.TraceContext,
                runtime.Settings.EnvironmentVariables,
                runtime.DeferHumanInteractions,
                extensionPins: runtime.Settings.ExtensionPins,
                acceptedExtensionCapabilities: runtime.Settings.ExtensionCapabilityLease,
                extensionIds: runtime.Settings.ExtensionIds
            ) ?? throw new AgwException(ErrorCodes.AgentExecutionFailed, "Agentflow could not be constructed.");
        var run = new WorkflowRunState();
        await using (workflowLease)
        {
            if (!runtime.Settings.ResultOnly)
                yield return AgentflowTodoMessages.Create(AgentflowTodoMessages.Reset);
            await foreach (
                var message in TurnHistory
                    .ObserveAsync(
                        scope,
                        RunWorkflowAsync(scope, runtime, resources, workflowLease, input, run, cancellationToken),
                        cancellationToken
                    )
                    .ConfigureAwait(false)
            )
            {
                if (!runtime.Settings.ResultOnly || ResultOnlyMessageSink.ShouldWrite(message))
                    yield return message;
            }
        }

        if (scope.History is { } history)
            await history.FlushAsync(CancellationToken.None).ConfigureAwait(false);
        if (run.Outcome != null)
        {
            scope.ReportOutcome(run.Outcome with { StepCount = run.CompletedSupersteps });
        }
    }

    private async IAsyncEnumerable<AgwMessage> RunWorkflowAsync(
        ExecutionScope scope,
        AgentflowRuntime runtime,
        AgentflowTurnResources resources,
        AgentflowWorkflowLease workflowLease,
        TurnInput input,
        WorkflowRunState state,
        [EnumeratorCancellation] CancellationToken cancellationToken
    )
    {
        var sessionScope = resources.SessionScope;
        var agentflowId = resources.Agentflow.Id;
        using var inputs = new AgentflowInputMessages(sessionScope);
        var workflow = workflowLease.Workflow;
        var resultOnlyOutput = runtime.Settings.ResultOnly && workflowLease.Metadata.HasSummaryOutput;
        var checkpointNodeNames = workflowLease.Metadata.CheckpointNodes;
        var humanGateNodes = workflowLease.Metadata.HumanGateNodes;
        var nodeIds = workflowLease.Metadata.NodeIdsByExecutorId.Values.ToHashSet(StringComparer.Ordinal);
        var nodeIdsByRequestPortId = workflowLease.Metadata.NodeIdsByExecutorId.ToDictionary(
            mapping => MafApprovalAdapter.GetWorkflowRequestScope(mapping.Key),
            mapping => mapping.Value,
            StringComparer.Ordinal
        );
        var handler = scope.InteractionHandler;
        var resume = input.Resume;
        using var interactionCancellation = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var interactionToken = interactionCancellation.Token;
        if (scope.Executions != null)
            scope.Executions.CancellationToken = interactionToken;
        _logger.LogInformation("Constructed workflow: {Workflow}", WorkflowVisualizer.ToMermaidString(workflow));

        var messages =
            resume?.Checkpoint == null
                ? await _runtimeFactory
                    .CreateWorkflowInputMessagesAsync(
                        agentflowId,
                        sessionScope.ConversationId,
                        input.UserInput,
                        cancellationToken
                    )
                    .ConfigureAwait(false)
                : [];
        var checkpointedRun = await StartCheckpointedRunAsync(
                workflow,
                messages,
                agentflowId,
                scope.Context.TurnId,
                resume?.Checkpoint,
                scope.Telemetry.Supersteps is { } supersteps ? supersteps.OnCheckpointCreated : null,
                cancellationToken
            )
            .ConfigureAwait(false);
        await using var run = checkpointedRun.Run;
        // 存档已包含未完成 Turn 的队列，恢复时不能再触发一次入口执行。
        // The checkpoint already holds the unfinished turn's queue, so a resume must not trigger the entry again.
        if (resume?.Checkpoint == null)
        {
            await run.TrySendMessageAsync(new TurnToken(emitEvents: true));
        }
        var answers = (resume?.ResolvedInteractions ?? []).ToDictionary(
            item => item.Request.InteractionId,
            StringComparer.Ordinal
        );
        var consumed = new HashSet<string>(StringComparer.Ordinal);
        var waiting = new Dictionary<string, InteractionRequest>(StringComparer.Ordinal);
        var deliveredMessages = new HashSet<(string ExecutorId, string MessageId, AiRole Role, string? Author)>();
        var pendingCheckpointRequests = new Dictionary<string, PendingCheckpointRequest>(StringComparer.Ordinal);
        var resumedCheckpointNodePaths = new HashSet<string>(
            resume?.CheckpointNodePaths ?? new HashSet<string>(),
            StringComparer.Ordinal
        );

        var pendingInteractions = new List<Task<WorkflowInteractionResult>>();
        var instanceWaits =
            new Dictionary<
                Guid,
                (ExternalRequest Request, ToolApprovalRequestContent Approval, Guid CallExecutionId)
            >();
        var workflowWaits = new Dictionary<string, ExternalRequest>(StringComparer.Ordinal);
        var activeResumes = new Dictionary<Guid, Task<AgentExecutionResult>>();
        var continuedUnits = new HashSet<string>(StringComparer.Ordinal);
        var registeredRequests = new HashSet<string>(StringComparer.Ordinal);
        var namedRecoveryPoints = (resume?.Checkpoint?.RecoveryPoints ?? []).ToDictionary(item => item.ExecutionId);
        if (
            resume?.Checkpoint is { RestoredExecutions: { } restoredExecutions }
            && scope.Executions is { } restoredRegistry
        )
        {
            foreach (var (original, current) in restoredExecutions)
                restoredRegistry.RecordRestoredExecution(original, current);
        }
        var renewals = scope.Executions?.Renewals;
        Task<bool>? nextRenewal = null;
        var restoredPending = scope.Executions?.PendingInteractions ?? [];
        var restoredWaitBoundary = scope.WriteGuard != null && restoredPending.Count > 0 ? resume?.Checkpoint : null;
        DurableAgentflowCheckpoint? waitingCheckpoint = null;
        var checkReady = false;
        await using var events = inputs
            .ObserveAsync(run.WatchStreamAsync(interactionToken), interactionToken)
            .GetAsyncEnumerator(interactionToken);
        Task<bool>? nextEvent = null;
        try
        {
            while (true)
            {
                if (scope.WriteGuard is { } guard && checkReady && waiting.Count > 0)
                {
                    checkReady = false;
                    var readyUnits = await guard
                        .RunAsync(
                            (services, token) =>
                                services
                                    .GetRequiredService<DurableExecutionStore>()
                                    .ReadAnsweredResumeUnitsAsync(scope.Context.TurnId, continuedUnits, token),
                            interactionToken
                        )
                        .ConfigureAwait(false);
                    foreach (var unit in readyUnits)
                    {
                        if (unit.ExecutionId is { } instanceId && unit.ExecutionId != scope.Context.TurnId)
                        {
                            if (instanceWaits.ContainsKey(instanceId) && !activeResumes.ContainsKey(instanceId))
                                activeResumes.Add(
                                    instanceId,
                                    ContinueDurableInstanceAsync(scope, instanceId, unit.Interactions, interactionToken)
                                );
                            else
                                continue;
                        }
                        else
                        {
                            var answer = unit.Interactions.Single();
                            if (!workflowWaits.Remove(answer.Request.InteractionId, out var externalRequest))
                                continue;
                            waiting.Remove(answer.Request.InteractionId);
                            waitingCheckpoint = null;
                            var rejection = await SendResponseAsync(
                                    run,
                                    externalRequest,
                                    answer.Request,
                                    answer.Response
                                )
                                .ConfigureAwait(false);
                            if (rejection != null)
                            {
                                await run.CancelRunAsync().ConfigureAwait(false);
                                yield return rejection;
                                state.Outcome = TurnOutcome.Completed;
                                yield break;
                            }
                            if (
                                CreateInteractionNodeStatus(
                                    answer.Request,
                                    nodeIds,
                                    AgwAgentflowNodeStatus.Completed
                                ) is
                                { } status
                            )
                                yield return status;
                        }
                        continuedUnits.Add(unit.ResumeUnitId);
                        foreach (var answer in unit.Interactions)
                            consumed.Add(answer.Request.InteractionId);
                        scope.Telemetry.RecordInteractionsAnswered(
                            unit.Interactions.Select(item => item.Request.InteractionId).ToArray()
                        );
                    }
                }

                foreach (
                    var (instanceId, continuation) in activeResumes.Where(item => item.Value.IsCompleted).ToArray()
                )
                {
                    activeResumes.Remove(instanceId);
                    var result = await continuation.ConfigureAwait(false);
                    foreach (
                        var requestId in waiting
                            .Values.Where(item => item.Source.ExecutionId == instanceId)
                            .Select(item => item.InteractionId)
                            .ToArray()
                    )
                        waiting.Remove(requestId);
                    if (result.Status == Agents.Turns.AgentExecutionStatus.WaitingForHuman)
                    {
                        foreach (var request in result.PendingInteractions)
                            waiting[request.InteractionId] = request;
                        checkReady = true;
                    }
                    else
                    {
                        var (request, approval, _) = instanceWaits[instanceId];
                        instanceWaits.Remove(instanceId);
                        waitingCheckpoint = null;
                        await run.SendResponseAsync(request.CreateResponse(approval.CreateResponse(approved: true)))
                            .ConfigureAwait(false);
                    }
                }
                if (checkReady && waiting.Count > 0)
                    continue;

                if (
                    restoredWaitBoundary != null
                    && restoredPending.All(request =>
                        (request.Source.ExecutionId is { } executionId && instanceWaits.ContainsKey(executionId))
                        || workflowWaits.ContainsKey(request.InteractionId)
                    )
                )
                {
                    // 节点再次提问时，Workflow 仍在等待原请求，存档继续有效。
                    // A node asking again leaves the original Workflow request pending, so the checkpoint stays valid.
                    waitingCheckpoint ??= restoredWaitBoundary;
                    restoredWaitBoundary = null;
                }

                if (
                    waitingCheckpoint != null
                    && waiting.Count > 0
                    && activeResumes.Count == 0
                    && pendingInteractions.Count == 0
                )
                {
                    ThrowIfAnswerNotRestored(answers, consumed);
                    await run.CancelRunAsync().ConfigureAwait(false);
                    state.Outcome = new TurnOutcome(TurnOutcomeStatus.WaitingForHuman)
                    {
                        PendingInteractions = waiting.Values.ToArray(),
                        Checkpoint =
                            scope.Executions == null
                                ? waitingCheckpoint
                                : waitingCheckpoint with
                                {
                                    RestoredExecutions = scope.Executions.GetRestoredExecutions(),
                                },
                    };
                    yield return AgentflowTodoMessages.Create(AgentflowTodoMessages.Reset);
                    yield break;
                }

                nextEvent ??= events.MoveNextAsync().AsTask();
                if (renewals != null)
                    nextRenewal ??= renewals.WaitToReadAsync(interactionToken).AsTask();
                if (pendingInteractions.Count > 0 || activeResumes.Count > 0 || nextRenewal != null)
                {
                    var candidates = pendingInteractions.Cast<Task>().Concat(activeResumes.Values).Append(nextEvent);
                    if (nextRenewal != null)
                        candidates = candidates.Append(nextRenewal);
                    Task ready;
                    try
                    {
                        ready = await Task.WhenAny(candidates).WaitAsync(interactionToken).ConfigureAwait(false);
                    }
                    catch (OperationCanceledException) when (interactionToken.IsCancellationRequested)
                    {
                        break;
                    }
                    if (interactionToken.IsCancellationRequested)
                        break;
                    if (ready == nextRenewal)
                    {
                        if (await nextRenewal!.ConfigureAwait(false))
                            renewals!.TryRead(out _);
                        nextRenewal = null;
                        checkReady = true;
                        continue;
                    }
                    if (ready is Task<AgentExecutionResult>)
                        continue;
                    if (ready != nextEvent)
                    {
                        var resolved = (Task<WorkflowInteractionResult>)ready;
                        pendingInteractions.Remove(resolved);
                        if (resolved.IsCanceled && interactionToken.IsCancellationRequested)
                        {
                            await run.CancelRunAsync().ConfigureAwait(false);
                            yield break;
                        }
                        var interaction = await resolved.ConfigureAwait(false);
                        if (interaction.CompletedExecutionId is { } completedExecutionId)
                            instanceWaits.Remove(completedExecutionId);
                        if (interaction.Waiting is { } waitingRequest)
                        {
                            // 决定来源返回等待边界：请求交给用户，回答在下一个 Segment 恢复时读取。
                            // The decision source returned a wait boundary: the request goes to the user and its answer is read when the next segment resumes.
                            if (waiting.TryAdd(waitingRequest.InteractionId, waitingRequest))
                                scope.Telemetry.RecordInteractionRequested(waitingRequest);
                            checkReady = scope.WriteGuard != null;
                        }
                        else if (interaction.Answered is { } answeredRequest)
                        {
                            if (
                                CreateInteractionNodeStatus(
                                    answeredRequest,
                                    nodeIds,
                                    answeredRequest is WorkflowGateInteraction
                                        ? AgwAgentflowNodeStatus.Completed
                                        : AgwAgentflowNodeStatus.Running
                                ) is
                                { } answeredStatus
                            )
                                yield return answeredStatus;
                        }
                        else if (interaction.Rejection is { } rejection)
                        {
                            await run.CancelRunAsync().ConfigureAwait(false);
                            yield return rejection;
                            state.Outcome = TurnOutcome.Completed;
                            yield break;
                        }
                        continue;
                    }
                }
                bool available;
                try
                {
                    available = await nextEvent.WaitAsync(interactionToken).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (interactionToken.IsCancellationRequested)
                {
                    available = false;
                }
                if (!available)
                    break;
                var evt = events.Current;
                nextEvent = null;
                _logger.LogInformation("WorkflowEvent Type {Type}", evt.GetType().Name);
                switch (evt)
                {
                    case AgentflowInputEvent inputEvent:
                        if (!runtime.Settings.ResultOnly)
                            yield return inputEvent.Message;
                        break;

                    case AgentflowStatusEvent statusEvent:
                        yield return statusEvent.Message;
                        break;

                    case ExecutorInvokedEvent invoke:
                        _logger.LogInformation("Starting {ExecutorId}", invoke.ExecutorId);
                        if (
                            workflowLease.Metadata.NodeIdsByExecutorId.TryGetValue(
                                invoke.ExecutorId,
                                out var runningNodeId
                            )
                        )
                            yield return CreateNodeStatusMessage(
                                runningNodeId,
                                AgwAgentflowNodeStatus.Running,
                                interactionId: null,
                                Guid.CreateVersion7().Normalize()
                            );
                        break;

                    case ExecutorCompletedEvent complete:
                        _logger.LogInformation("Completed {ExecutorId}", complete.ExecutorId);
                        if (
                            workflowLease.Metadata.NodeIdsByExecutorId.TryGetValue(
                                complete.ExecutorId,
                                out var completedNodeId
                            )
                        )
                            yield return CreateNodeStatusMessage(
                                completedNodeId,
                                AgwAgentflowNodeStatus.Completed,
                                interactionId: null,
                                Guid.CreateVersion7().Normalize()
                            );
                        break;

                    case ExecutorFailedEvent failed:
                        if (
                            workflowLease.Metadata.NodeIdsByExecutorId.TryGetValue(
                                failed.ExecutorId,
                                out var failedNodeId
                            )
                        )
                            yield return CreateNodeStatusMessage(
                                failedNodeId,
                                AgwAgentflowNodeStatus.Failed,
                                interactionId: null,
                                Guid.CreateVersion7().Normalize()
                            );
                        break;

                    case RequestInfoEvent requestInfo:
                    {
                        var externalRequest = requestInfo.Request;
                        _logger.LogInformation(
                            "External request {RequestId} from port {PortId}",
                            externalRequest.RequestId,
                            externalRequest.PortInfo.PortId
                        );

                        if (
                            scope.Executions is { } executions
                            && externalRequest.TryGetDataAs<ToolApprovalRequestContent>(out var wait)
                            && wait.ToolCall is FunctionCallContent { Name: AgentExecutionNodeAgent.WaitTool } call
                            && AgentExecutionNodeAgent.ReadWaitExecutionId(call.CallId) is { } executionId
                        )
                        {
                            var originalExecutionId = executionId;
                            executionId = executions.ResolveRestoredExecution(originalExecutionId);
                            if (namedRecoveryPoints.Remove(originalExecutionId, out var recoveryPoint))
                            {
                                var node = executions.GetNode(recoveryPoint.NodePath);
                                executionId = await node.AllocateRestoredExecutionIdAsync(
                                        scope,
                                        recoveryPoint,
                                        interactionToken
                                    )
                                    .ConfigureAwait(false);
                                instanceWaits.Add(executionId, (externalRequest, wait, originalExecutionId));
                                activeResumes.Add(
                                    executionId,
                                    node.ResumeNamedAsync(scope, recoveryPoint, executionId, interactionToken)
                                );
                            }
                            else if (scope.WriteGuard == null)
                            {
                                instanceWaits[executionId] = (externalRequest, wait, originalExecutionId);
                                pendingInteractions.Add(
                                    RespondToInstanceWaitAsync(
                                        run,
                                        externalRequest,
                                        wait,
                                        executions.Find(executionId),
                                        interactionToken
                                    )
                                );
                            }
                            else if (executions.TryFind(executionId) is { } activeInstance)
                            {
                                var result = await activeInstance
                                    .Result.Task.WaitAsync(interactionToken)
                                    .ConfigureAwait(false);
                                if (result.Status == Agents.Turns.AgentExecutionStatus.WaitingForHuman)
                                {
                                    instanceWaits[executionId] = (externalRequest, wait, originalExecutionId);
                                    foreach (var pending in result.PendingInteractions)
                                        waiting.TryAdd(pending.InteractionId, pending);
                                    checkReady = true;
                                }
                                else
                                    await run.SendResponseAsync(
                                            externalRequest.CreateResponse(wait.CreateResponse(approved: true))
                                        )
                                        .ConfigureAwait(false);
                            }
                            else
                            {
                                var instanceWaiting = executions
                                    .PendingInteractions.Where(request => request.Source.ExecutionId == executionId)
                                    .ToArray();
                                if (instanceWaiting.Length > 0)
                                {
                                    instanceWaits[executionId] = (externalRequest, wait, originalExecutionId);
                                    foreach (var pending in instanceWaiting)
                                        waiting.TryAdd(pending.InteractionId, pending);
                                    checkReady = true;
                                }
                                else
                                {
                                    foreach (
                                        var answer in executions.ResolvedInteractions.Where(item =>
                                            item.Request.Source.ExecutionId == executionId
                                        )
                                    )
                                        consumed.Add(answer.Request.InteractionId);
                                    await run.SendResponseAsync(
                                            externalRequest.CreateResponse(wait.CreateResponse(approved: true))
                                        )
                                        .ConfigureAwait(false);
                                }
                            }
                            break;
                        }

                        WorkflowGateInteraction? nestedGate = null;
                        PendingCheckpointRequest? nestedCheckpoint = null;
                        if (
                            externalRequest.TryGetDataAs<FunctionCallContent>(out var flowCall)
                            && AgentflowRequestOrigin.Read(flowCall) is { } origin
                        )
                        {
                            if (
                                !workflowLease.Metadata.FlowRequestNodes.TryGetValue(origin.NodePath, out var flowNode)
                                || origin.PortId != flowNode.PortId
                                || origin.PortId != flowCall.Name
                            )
                                throw new AgwException(
                                    ErrorCodes.AgentExecutionFailed,
                                    $"Unknown workflow request at '{origin.NodePath}'."
                                );

                            if (flowNode.Kind == AgentflowNodeKind.CheckpointMarker)
                            {
                                nestedCheckpoint = new PendingCheckpointRequest(
                                    externalRequest,
                                    flowNode.NodeId,
                                    flowNode.Name!,
                                    AgentflowRequestOrigin.GetPayload<List<ChatMessage>>(flowCall)
                                )
                                {
                                    NodePath = origin.NodePath,
                                    CallId = flowCall.CallId,
                                };
                            }
                            else
                                nestedGate = CreateNestedWorkflowInteraction(flowNode, origin, flowCall);
                        }

                        if (
                            TryCreateCheckpointRequest(externalRequest, checkpointNodeNames, out var checkpointRequest)
                            || (checkpointRequest = nestedCheckpoint!) != null
                        )
                        {
                            if (resumedCheckpointNodePaths.Remove(checkpointRequest.NodePath))
                            {
                                await ContinueCheckpointRequestsAsync(run, [checkpointRequest], cancellationToken)
                                    .ConfigureAwait(false);
                            }
                            else
                            {
                                pendingCheckpointRequests[externalRequest.RequestId] = checkpointRequest;
                            }
                            break;
                        }

                        var request =
                            nestedGate
                            ?? CreateInteractionRequest(
                                scope.ExecutionId,
                                externalRequest,
                                humanGateNodes,
                                nodeIdsByRequestPortId,
                                scope.InteractionRequests
                            )
                            ?? throw new AgwException(
                                ErrorCodes.AgentExecutionFailed,
                                $"External request '{externalRequest.RequestId}' is unsupported."
                            );
                        if (
                            request is WorkflowGateInteraction
                            && scope.Executions is { } instances
                            && scope.WriteGuard != null
                        )
                        {
                            var previous =
                                instances
                                    .PendingInteractionDetails.Select(item => item.Request)
                                    .OfType<WorkflowGateInteraction>()
                                    .FirstOrDefault(item =>
                                        !registeredRequests.Contains(item.InteractionId)
                                        && item.InteractionId == request.InteractionId
                                    )
                                ?? instances
                                    .PendingInteractionDetails.Select(item => item.Request)
                                    .OfType<WorkflowGateInteraction>()
                                    .FirstOrDefault(item =>
                                        !registeredRequests.Contains(item.InteractionId)
                                        && item.Source.NodePath == request.Source.NodePath
                                    );
                            if (previous != null)
                            {
                                request = previous;
                                _logger.LogInformation(
                                    "Reused workflow request {InteractionId} on node {NodeId}.",
                                    request.InteractionId,
                                    request.Source.NodeId
                                );
                            }
                            registeredRequests.Add(request.InteractionId);
                        }
                        if (nestedGate != null)
                        {
                            _logger.LogInformation(
                                "Workflow request {InteractionId} at {NodePath} from port {PortId}.",
                                request.InteractionId,
                                request.Source.NodePath,
                                flowCall!.Name
                            );
                        }
                        if (answers.TryGetValue(request.InteractionId, out var answered))
                        {
                            consumed.Add(request.InteractionId);
                            continuedUnits.Add(answered.ResumeUnitId);
                            waitingCheckpoint = null;
                            scope.Telemetry.RecordInteractionsAnswered([request.InteractionId]);
                            var answer = InteractionRules.ValidateAndNormalize(
                                request,
                                answered.Response,
                                scope.Permissions.Current
                            );
                            if (
                                await SendResponseAsync(run, externalRequest, request, answer).ConfigureAwait(false) is
                                { } answeredRejection
                            )
                            {
                                await run.CancelRunAsync().ConfigureAwait(false);
                                yield return answeredRejection;
                                state.Outcome = TurnOutcome.Completed;
                                yield break;
                            }
                            if (
                                CreateInteractionNodeStatus(
                                    request,
                                    nodeIds,
                                    request is WorkflowGateInteraction
                                        ? AgwAgentflowNodeStatus.Completed
                                        : AgwAgentflowNodeStatus.Running
                                ) is
                                { } answeredStatus
                            )
                                yield return answeredStatus;
                            break;
                        }

                        if (runtime.Settings.ResultOnly && request is UserInputInteraction or ToolApprovalInteraction)
                        {
                            await SendResponseAsync(run, externalRequest, request, InteractionRules.Decline(request))
                                .ConfigureAwait(false);
                            break;
                        }
                        if (
                            request is WorkflowGateInteraction
                            || runtime.Settings.HumanInteractionPolicy == HumanInteractionPolicy.AllowAskUserQuestion
                        )
                            InteractionRules.RequireInteractiveExecution(
                                request,
                                runtime.Settings.HumanInteractionPolicy
                            );
                        if (handler is null)
                        {
                            await run.CancelRunAsync().ConfigureAwait(false);
                            yield return request is WorkflowGateInteraction gate
                                ? CreateHumanGateUnavailableMessage(gate, Guid.CreateVersion7().Normalize())
                                : CreateToolApprovalUnavailableMessage(
                                    GetToolApproval(externalRequest),
                                    Guid.CreateVersion7().Normalize()
                                );
                            state.Outcome = TurnOutcome.Completed;
                            yield break;
                        }
                        var waitingStatus = CreateInteractionNodeStatus(
                            request,
                            nodeIds,
                            AgwAgentflowNodeStatus.Waiting
                        );
                        if (request is WorkflowGateInteraction && scope.Output is DurableEventSink durableSink)
                        {
                            await durableSink
                                .CommitInteractionsAsync(
                                    [
                                        new DurablePendingInteraction(
                                            request,
                                            request.InteractionId,
                                            scope.Permissions.Current
                                        ),
                                    ],
                                    waitingStatus,
                                    null,
                                    interactionToken
                                )
                                .ConfigureAwait(false);
                            waiting.TryAdd(request.InteractionId, request);
                            workflowWaits.Add(request.InteractionId, externalRequest);
                            scope.Telemetry.RecordInteractionRequested(request);
                            checkReady = true;
                            break;
                        }
                        if (waitingStatus != null)
                            yield return waitingStatus;
                        // 每个独立请求等待回答期间继续消费 Workflow 事件。
                        // Keep consuming workflow events while each independent request awaits its response.
                        pendingInteractions.Add(
                            ResolveWorkflowInteractionAsync(
                                run,
                                externalRequest,
                                request,
                                handler,
                                _captureMessageContent,
                                agentflowId,
                                resources.Snapshot.RootRevision,
                                scope.Telemetry.Supersteps,
                                interactionToken
                            )
                        );
                        break;
                    }

                    case WorkflowOutputEvent:
                        foreach (var outputMessage in MapEvent(evt, deliveredMessages))
                        {
                            if (scope.Executions?.ShouldSuppressWorkflowMessage(outputMessage) == true)
                                continue;
                            if (
                                resultOnlyOutput
                                && AgwMessageClassifier.IsResult(outputMessage)
                                && !IsFlowResultOnlyOutputMessage(outputMessage)
                            )
                                continue;
                            yield return outputMessage;
                        }

                        break;

                    case SuperStepCompletedEvent completed:
                    {
                        state.CompletedSupersteps++;
                        if (scope.Turn is { } turn)
                            await turn.CompleteStepAsync(state.CompletedSupersteps, cancellationToken)
                                .ConfigureAwait(false);
                        var checkpointMarkers = CreateCheckpointMarkers(pendingCheckpointRequests.Values);
                        var recoveryPoints =
                            checkpointMarkers.Count > 0 && scope.Executions != null
                                ? await CaptureRecoveryPointsAsync(
                                        scope,
                                        instanceWaits.Select(item => (item.Key, item.Value.CallExecutionId)),
                                        cancellationToken
                                    )
                                    .ConfigureAwait(false)
                                : [];
                        var recorded = await _checkpointSupport
                            .RecordCheckpointAsync(
                                scope.Context.TurnId,
                                sessionScope.ProjectId,
                                sessionScope.ConversationId,
                                sessionScope.ContextId,
                                resources.TraceContext.TaskId,
                                agentflowId,
                                resources.Snapshot.RootRevision,
                                resources.Snapshot,
                                scope.UserId,
                                isDurable: scope.Context.Provider == ExecutionProvider.Distributed,
                                checkpointedRun.Store,
                                completed.CompletionInfo?.Checkpoint,
                                checkpointMarkers,
                                cancellationToken,
                                pendingCheckpointRequests
                                    .Values.GroupBy(request => request.NodePath, StringComparer.Ordinal)
                                    .ToDictionary(
                                        group => group.Key,
                                        group => group.First().NodeId,
                                        StringComparer.Ordinal
                                    ),
                                recoveryPoints
                            )
                            .ConfigureAwait(false);
                        if (recorded != null)
                        {
                            runtime.CheckpointState.Register(recorded.Snapshot);
                            foreach (var checkpointMessage in recorded.Messages)
                            {
                                yield return checkpointMessage;
                            }
                        }
                        _checkpointSupport.LogCheckpoint(completed, checkpointMarkers);
                        if (
                            (waiting.Count > 0 || activeResumes.Count > 0)
                            && completed.CompletionInfo
                                is { HasPendingRequests: true, HasPendingMessages: false } completion
                        )
                        {
                            if (completion.Checkpoint == null)
                            {
                                throw new AgwException(
                                    ErrorCodes.AgentExecutionFailed,
                                    "Agentflow reached a human interaction without a checkpoint."
                                );
                            }
                            if (pendingCheckpointRequests.Count > 0)
                            {
                                await ContinueCheckpointRequestsAsync(
                                        run,
                                        pendingCheckpointRequests.Values,
                                        cancellationToken
                                    )
                                    .ConfigureAwait(false);
                                pendingCheckpointRequests.Clear();
                                break;
                            }

                            waitingCheckpoint =
                                checkpointedRun.Store.FindCheckpoint(
                                    completion.Checkpoint.SessionId,
                                    completion.Checkpoint.CheckpointId
                                )
                                ?? throw new AgwException(
                                    ErrorCodes.AgentExecutionFailed,
                                    "Agentflow checkpoint was not persisted."
                                );
                            checkReady = scope.WriteGuard != null;
                            break;
                        }

                        await ContinueCheckpointRequestsAsync(run, pendingCheckpointRequests.Values, cancellationToken)
                            .ConfigureAwait(false);
                        pendingCheckpointRequests.Clear();
                        break;
                    }

                    case WorkflowErrorEvent error:
                        _logger.LogError(error.Exception, "Workflow error");
                        yield return CreateWorkflowErrorMessage(error.Exception, Guid.CreateVersion7().Normalize());
                        state.Outcome = TurnOutcome.Failed(GetWorkflowErrorText(error.Exception));
                        yield break;
                }
            }
        }
        finally
        {
            await inputs.StopAsync().ConfigureAwait(false);
            if (cancellationToken.IsCancellationRequested)
                await run.CancelRunAsync().ConfigureAwait(false);
            await interactionCancellation.CancelAsync().ConfigureAwait(false);
            await ((Task)Task.WhenAll(pendingInteractions)).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            await ((Task)Task.WhenAll(activeResumes.Values)).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            if (nextEvent is not null)
                await ((Task)nextEvent).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            if (scope.Executions is { } registry)
                await registry.WaitForInstancesAsync().ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        }

        if (cancellationToken.IsCancellationRequested)
        {
            yield break;
        }
        ThrowIfAnswerNotRestored(answers, consumed);
        state.Outcome = TurnOutcome.Completed;
    }

    private static async Task<IReadOnlyList<AgentExecutionRecoveryPoint>> CaptureRecoveryPointsAsync(
        ExecutionScope scope,
        IEnumerable<(Guid ExecutionId, Guid CallExecutionId)> executionIds,
        CancellationToken cancellationToken
    )
    {
        var points = new List<AgentExecutionRecoveryPoint>();
        var registry = scope.Executions!;
        foreach (var (executionId, callExecutionId) in executionIds)
        {
            if (scope.WriteGuard is { } guard)
            {
                var row =
                    await guard
                        .RunAsync(
                            (services, token) =>
                                services
                                    .GetRequiredService<DurableExecutionInstanceStore>()
                                    .FindAsync(scope.Context.TurnId, executionId, token),
                            cancellationToken
                        )
                        .ConfigureAwait(false)
                    ?? throw new AgwException(
                        ErrorCodes.DurableExecutionConflict,
                        "The waiting instance cannot be recorded."
                    );
                points.Add(
                    await registry
                        .GetNode(row.NodePath)
                        .CreateRecoveryPointAsync(row, callExecutionId, cancellationToken)
                        .ConfigureAwait(false)
                );
            }
            else if (registry.TryFind(executionId) is { RecoveryPoint: { } point } instance)
            {
                var result = instance.Result.Task.IsCompletedSuccessfully ? instance.Result.Task.Result : null;
                var checkpoint =
                    instance.EngineKind == EngineKind.Maf && instance.Checkpoints != null
                        ? await instance
                            .Checkpoints.LoadAsync(scope.Context.TurnId, cancellationToken)
                            .ConfigureAwait(false)
                        : null;
                var final = result?.Status == Agents.Turns.AgentExecutionStatus.Completed ? result.FinalResponse : null;
                points.Add(
                    point with
                    {
                        ExecutionId = callExecutionId,
                        InstanceCheckpoint = checkpoint is { Kind: TurnCheckpointKind.AwaitingInput }
                            ? checkpoint
                            : null,
                        HistoryBoundary =
                            final == null ? checkpoint?.HistoryThroughSequence ?? point.HistoryBoundary : long.MaxValue,
                        FinalResponse = final,
                    }
                );
            }
        }
        return points;
    }

    private static async Task<AgentExecutionResult> ContinueDurableInstanceAsync(
        ExecutionScope scope,
        Guid executionId,
        IReadOnlyList<DurableResolvedInteraction> answers,
        CancellationToken cancellationToken
    )
    {
        var instance =
            await scope
                .WriteGuard!.RunAsync(
                    (services, token) =>
                        services
                            .GetRequiredService<DurableExecutionInstanceStore>()
                            .FindAsync(scope.Context.TurnId, executionId, token),
                    cancellationToken
                )
                .ConfigureAwait(false)
            ?? throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                "The waiting execution instance is unavailable."
            );
        var node = scope.Executions!.GetNode(instance.NodePath);
        return await node.ResumeDurableAsync(scope, instance, answers, cancellationToken).ConfigureAwait(false);
    }

    private static async Task<WorkflowInteractionResult> RespondToInstanceWaitAsync(
        StreamingRun run,
        ExternalRequest request,
        ToolApprovalRequestContent wait,
        AgentExecutionRegistry.Instance instance,
        CancellationToken cancellationToken
    )
    {
        await ((Task)instance.Result.Task.WaitAsync(cancellationToken)).ConfigureAwait(
            ConfigureAwaitOptions.SuppressThrowing
        );
        cancellationToken.ThrowIfCancellationRequested();
        await run.SendResponseAsync(request.CreateResponse(wait.CreateResponse(approved: true))).ConfigureAwait(false);
        return new WorkflowInteractionResult(null, null, null) { CompletedExecutionId = instance.ExecutionId };
    }

    private static void ThrowIfAnswerNotRestored(
        IReadOnlyDictionary<string, DurableResolvedInteraction> answers,
        IReadOnlySet<string> consumed
    )
    {
        var missing = answers.Keys.FirstOrDefault(id => !consumed.Contains(id));
        if (missing is not null)
        {
            throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                $"Agentflow did not restore human request '{missing}'."
            );
        }
    }

    private static ToolApprovalRequestContent GetToolApproval(ExternalRequest request)
    {
        request.TryGetDataAs<ToolApprovalRequestContent>(out var approval);
        return approval!;
    }

    /// <summary>
    /// 向决定来源请求回答；得到回答后交回 Workflow，HumanGate 被拒绝时返回拒绝消息，决定来源返回等待边界时返回该请求。
    /// Asks the decision source for an answer; an answer goes back to the Workflow, a rejected HumanGate returns its message and a wait boundary returns the request.
    /// </summary>
    private async Task<WorkflowInteractionResult> ResolveWorkflowInteractionAsync(
        StreamingRun run,
        ExternalRequest externalRequest,
        InteractionRequest request,
        IInteractionHandler handler,
        bool captureMessageContent,
        Guid agentflowId,
        int agentflowRevision,
        AgentflowSuperstepTracker? supersteps,
        CancellationToken cancellationToken
    )
    {
        var resolving = handler.ResolveAsync(request, cancellationToken);
        var completed = resolving.IsCompletedSuccessfully ? resolving.Result : null;
        // 同步返回的等待边界表示节点尚未执行，不记录 HumanGate 节点执行。
        // A wait boundary returned synchronously means the node has not run, so no HumanGate execution is recorded.
        if (completed is InteractionResolution.Pending)
        {
            return new WorkflowInteractionResult(Rejection: null, Waiting: request, Answered: null);
        }

        using var activity = request is WorkflowGateInteraction gate
            ? AgentflowNodeExecutionActivity.StartHumanGate(
                agentflowId,
                agentflowRevision,
                gate.Source.NodeId!,
                gate.Source.NodeName,
                captureMessageContent ? GetHumanGateMessages(externalRequest) : null,
                supersteps?.EnsureSpan()
            )
            : null;
        try
        {
            var resolution = completed ?? await resolving.ConfigureAwait(false);
            if (resolution is not InteractionResolution.Resolved resolved)
            {
                return new WorkflowInteractionResult(Rejection: null, Waiting: request, Answered: null);
            }
            var rejection = await SendResponseAsync(run, externalRequest, request, resolved.Response)
                .ConfigureAwait(false);
            if (rejection != null)
                activity?.Reject();
            else
                activity?.Complete();
            return new WorkflowInteractionResult(
                rejection,
                Waiting: null,
                Answered: rejection == null ? request : null
            );
        }
        catch (OperationCanceledException)
        {
            activity?.Cancel();
            throw;
        }
        catch (Exception exception)
        {
            activity?.Fail(exception);
            throw;
        }
    }

    /// <summary>
    /// 把回答交回原请求；HumanGate 被拒绝时不交回，返回拒绝消息，由调用方停止 Workflow。
    /// Sends the answer back to its original request; a rejected HumanGate is not sent and returns its message so the caller stops the Workflow.
    /// </summary>
    private async Task<AgwMessage?> SendResponseAsync(
        StreamingRun run,
        ExternalRequest externalRequest,
        InteractionRequest request,
        InteractionResponse response
    )
    {
        if (response is WorkflowGateDecision decision && request is WorkflowGateInteraction gate)
        {
            if (!decision.Approved)
            {
                return CreateHumanGateRejectedMessage(gate, Guid.CreateVersion7().Normalize());
            }
            var function = externalRequest.TryGetDataAs<FunctionCallContent>(out var call) ? call : null;
            object payload;
            if (gate.Source.ToolName == AgentflowRequestOrigin.PlanReviewPort && function != null)
            {
                var plan = AgentflowRequestOrigin.GetPayload<MagenticPlanReviewRequest>(function);
                _logger.LogInformation(
                    "Answered plan review {InteractionId} at {NodePath} with {ChoiceId}.",
                    gate.InteractionId,
                    gate.Source.NodePath,
                    decision.ChoiceId
                );
                payload = decision.ChoiceId == "revise" ? plan.Revise(decision.ResponseText!) : plan.Approve();
            }
            else
                payload = CreateHumanGateResponseMessages(GetHumanGateMessages(externalRequest), gate, decision);

            await run.SendResponseAsync(
                    externalRequest.CreateResponse(
                        function == null ? payload : new FunctionResultContent(function.CallId, payload)
                    )
                )
                .ConfigureAwait(false);
            return null;
        }

        await run.SendResponseAsync(
                externalRequest.CreateResponse(
                    MafApprovalAdapter.CreateWorkflowResponse(GetToolApproval(externalRequest), response)
                )
            )
            .ConfigureAwait(false);
        return null;
    }

    private static AgwMessage? CreateInteractionNodeStatus(
        InteractionRequest request,
        IReadOnlySet<string> nodeIds,
        string status
    )
    {
        var nodeId = request.Source.NodeId;
        return nodeId is not null && nodeIds.Contains(nodeId)
            ? CreateNodeStatusMessage(nodeId, status, request.InteractionId, Guid.CreateVersion7().Normalize())
            : null;
    }

    internal static bool IsFlowResultOnlyOutputMessage(AgwMessage message)
    {
        ArgumentNullException.ThrowIfNull(message);
        return AgwMessageClassifier.IsResult(message)
            && message.AdditionalProperties?.ContainsKey(AgentExecutionStatusMessage.ExecutionIdKey) != true;
    }

    private sealed record WorkflowInteractionResult(
        AgwMessage? Rejection,
        InteractionRequest? Waiting,
        InteractionRequest? Answered
    )
    {
        public Guid? CompletedExecutionId { get; init; }
    }

    private sealed class WorkflowRunState
    {
        public TurnOutcome? Outcome { get; set; }

        public int CompletedSupersteps { get; set; }
    }
}
