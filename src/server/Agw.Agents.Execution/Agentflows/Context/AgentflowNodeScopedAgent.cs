using System.Runtime.ExceptionServices;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Agentflows.Observability;
using Agw.Agents.Execution.Agentflows.Workflows;
using Agw.Agents.Execution.Agents.Tools;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.HumanInteraction.Infrastructure.Maf;
using Agw.Agents.Execution.Summaries;
using Agw.Shared.Diagnostics;
using Microsoft.Agents.AI;
using Microsoft.Agents.AI.Workflows;
using Microsoft.Extensions.AI;
using ChatMessage = Microsoft.Extensions.AI.ChatMessage;

namespace Agw.Agents.Execution.Agentflows.Context;

/// <summary>
/// <para>为 Agentflow 节点绑定指令、会话、消息归属和执行跟踪。</para>
/// <para>Binds instructions, session scope, message attribution, and execution tracing to an Agentflow node.</para>
/// </summary>
/// <remarks>
/// <para>普通节点与嵌套 Workflow 的输入输出处理不同；节点保存待完成调用 ID，并在结束或失败时完成工具消息持久化和会话保存。</para>
/// <para>Ordinary nodes and nested workflows have different input/output handling. The wrapper tracks pending call IDs and finalizes tool-message persistence and session saving on completion or failure.</para>
/// </remarks>
internal sealed class AgentflowNodeScopedAgent : DelegatingAIAgent
{
    private const string NodeNamePropertyName = "nodeName";
    private const string ProjectedWorkflowRequestKey = "Agw.ProjectedWorkflowRequest";
    private const string PendingFunctionCallIdsStateKey =
        "Agw.Agentflows.AgentflowNodeScopedAgent.PendingFunctionCallIds";

    private readonly string _nodeId;
    private readonly string _historyNodeId;
    private readonly string? _name;
    private readonly string? _messageNodeName;
    private readonly string? _instructions;
    private readonly AgentflowAgentSessionScope? _sessionScope;
    private readonly AgentflowExecutionTraceContext? _executionTraceContext;
    private readonly Guid? _agentflowId;
    private readonly int _agentflowRevision;
    private readonly string? _traceNodeId;
    private readonly string? _topLevelNodeId;
    private readonly string? _nodePath;
    private readonly Guid? _agentId;
    private readonly EngineKind? _engineKind;
    private readonly bool _isWorkflow;
    private readonly bool _blockMember;
    private readonly AgentflowNodeResultOptions? _resultOptions;
    private readonly AgentflowSummaryContext? _summaryContext;

    /// <summary>
    /// <para>创建 AgentflowNodeScopedAgent 实例并保存本包装层使用的依赖和配置。</para>
    /// <para>Initializes AgentflowNodeScopedAgent with the dependencies and configuration used by this wrapper.</para>
    /// </summary>
    /// <param name="innerAgent">
    /// <para>由当前中间件继续调用的内层 Agent。</para>
    /// <para>Inner agent invoked by this middleware.</para>
    /// </param>
    /// <param name="nodeId">
    /// <para>当前运行节点的稳定 ID。</para>
    /// <para>Stable ID of the current runtime node.</para>
    /// </param>
    /// <param name="name">
    /// <para>可选节点展示名；未提供时沿用内层 Agent 名称或节点 ID。</para>
    /// <para>Optional display name, falling back to the inner agent name or node ID.</para>
    /// </param>
    /// <param name="instructions">
    /// <para>附加到节点输入的指令；可以为空。</para>
    /// <para>Instructions added to node input; may be null.</para>
    /// </param>
    /// <param name="sessionScope">
    /// <para>负责节点会话加载和持久化的作用域；可以为空。</para>
    /// <para>Scope loading and persisting node sessions; may be null.</para>
    /// </param>
    /// <param name="executionTraceContext">
    /// <para>节点执行跟踪上下文；为空时不建立跟踪活动。</para>
    /// <para>Node execution trace context; null disables creation of tracing activities.</para>
    /// </param>
    /// <param name="agentflowId">
    /// <para>当前 Agentflow 标识，用于会话和跟踪归属。</para>
    /// <para>Current Agentflow identifier for session and trace attribution.</para>
    /// </param>
    /// <param name="traceNodeId">
    /// <para>跟踪系统使用的节点 ID。</para>
    /// <para>Node ID used by the tracing system.</para>
    /// </param>
    /// <param name="agentId">
    /// <para>用于会话、授权或跟踪归属的 Agent 标识。</para>
    /// <para>Agent identifier used for session, approval, or trace attribution.</para>
    /// </param>
    /// <param name="historyNodeId">
    /// <para>历史持久化使用的节点 ID；未指定时采用运行节点 ID。</para>
    /// <para>Node ID used by history persistence, defaulting to the runtime node ID.</para>
    /// </param>
    /// <param name="isWorkflow">
    /// <para>是否包装嵌套 Workflow，决定输入转换和输出观察的处理路径。</para>
    /// <para>Whether a nested workflow is wrapped, selecting input conversion and output-observation behavior.</para>
    /// </param>
    /// <param name="engineKind">
    /// <para>节点引用的 Agent 的 Engine 种类；嵌套 Workflow 为空。</para>
    /// <para>Engine kind of the Agent referenced by the node; null for nested workflows.</para>
    /// </param>
    /// <param name="agentflowRevision">
    /// <para>节点所属 Agentflow 的 revision。</para>
    /// <para>Revision of the Agentflow that owns the node.</para>
    /// </param>
    /// <param name="resultOptions">
    /// <para>当前 Agent 的 Result 配置。</para>
    /// <para>Result settings of the current Agent.</para>
    /// </param>
    /// <param name="summaryContext">
    /// <para>生成 Result 所需的服务和执行信息。</para>
    /// <para>Service and execution context used to create a Result.</para>
    /// </param>
    /// <param name="topLevelNodeId">
    /// <para>当前 Turn 中的顶层节点 ID。</para>
    /// <para>Top-level node ID in the current turn.</para>
    /// </param>
    /// <param name="nodePath">
    /// <para>从顶层节点到当前节点的路径。</para>
    /// <para>Path from the top-level node to this node.</para>
    /// </param>
    public AgentflowNodeScopedAgent(
        AIAgent innerAgent,
        string nodeId,
        string? name,
        string? instructions,
        AgentflowAgentSessionScope? sessionScope,
        AgentflowExecutionTraceContext? executionTraceContext = null,
        Guid? agentflowId = null,
        int agentflowRevision = 0,
        string? traceNodeId = null,
        Guid? agentId = null,
        string? historyNodeId = null,
        bool isWorkflow = false,
        EngineKind? engineKind = null,
        AgentflowNodeResultOptions? resultOptions = null,
        AgentflowSummaryContext? summaryContext = null,
        string? topLevelNodeId = null,
        string? nodePath = null,
        bool blockMember = false
    )
        : base(innerAgent)
    {
        _engineKind = engineKind;
        _nodeId = nodeId;
        _historyNodeId = historyNodeId ?? nodeId;
        _name = name;
        _messageNodeName = string.IsNullOrWhiteSpace(name) ? null : name.Trim();
        _instructions = instructions;
        _sessionScope = sessionScope;
        _executionTraceContext = executionTraceContext;
        _agentflowId = agentflowId;
        _agentflowRevision = agentflowRevision;
        _traceNodeId = traceNodeId;
        _topLevelNodeId = topLevelNodeId;
        _nodePath = nodePath;
        _agentId = agentId;
        _isWorkflow = isWorkflow;
        _blockMember = blockMember;
        _resultOptions = resultOptions;
        _summaryContext = summaryContext;
    }

    private async Task<ChatMessage?> CreateResultAsync(
        NodeTurn turn,
        IReadOnlyList<ChatMessage> responseMessages,
        bool awaitingExternalInput,
        CancellationToken cancellationToken
    )
    {
        if (
            _resultOptions == null
            || _summaryContext == null
            || turn.PendingFunctionCallIds.Count != 0
            || awaitingExternalInput
        )
        {
            return null;
        }

        using var scope = turn.Scope.Push();
        var assistantText = AgentTurnResultText.ExtractLastAssistantText(responseMessages);
        if (assistantText == null)
        {
            return null;
        }

        if (_resultOptions.UseStructuredResult)
        {
            return _summaryContext.SummaryService is IAgentStructuredResultService structuredResultService
                ? await structuredResultService
                    .CreateStructuredResultAsync(
                        assistantText,
                        _summaryContext.ProjectId,
                        _summaryContext.ContextId,
                        cancellationToken
                    )
                    .ConfigureAwait(false)
                : null;
        }

        var sourceMessages = turn
            .Input.Where(message => message.Role == ChatRole.User && message.Contents.OfType<TextContent>().Any())
            .ToList();
        sourceMessages.Add(new ChatMessage(ChatRole.Assistant, assistantText.Trim()));
        return await _summaryContext
            .SummaryService.CreateResultAsync(
                _resultOptions.ModelProviderId,
                sourceMessages,
                _summaryContext.ProjectId,
                _summaryContext.ContextId,
                customInstructions: null,
                cancellationToken
            )
            .ConfigureAwait(false);
    }

    /// <summary>
    /// <para>当前包装节点的稳定标识。</para>
    /// <para>Stable identifier of the wrapped node.</para>
    /// </summary>
    protected override string? IdCore => _nodeId;

    /// <summary>
    /// <para>优先使用节点名称，其次使用内层 Agent 名称，最后使用节点 ID。</para>
    /// <para>Uses the node name, then the inner agent name, and finally the node ID.</para>
    /// </summary>
    public override string? Name => _name ?? InnerAgent.Name ?? _nodeId;

    /// <summary>
    /// <para>直接暴露内层 Agent 的描述。</para>
    /// <para>Exposes the inner agent's description unchanged.</para>
    /// </summary>
    public override string? Description => InnerAgent.Description;

    /// <summary>
    /// <para>准备节点会话和指令，维护调用状态及消息归属，并完成跟踪和持久化收尾。</para>
    /// <para>Prepares node sessions and instructions, maintains call state and attribution, and finalizes tracing and persistence.</para>
    /// </summary>
    /// <remarks>
    /// <para>嵌套 Workflow 使用流式路径聚合结果；普通节点执行非流式调用，并在 finally 中完成持久化和会话保存。</para>
    /// <para>Nested workflows aggregate the streaming path; ordinary nodes call the non-streaming path and finalize persistence and session saving in finally.</para>
    /// </remarks>
    /// <param name="messages">
    /// <para>按调用顺序提供的聊天消息。</para>
    /// <para>Chat messages in invocation order.</para>
    /// </param>
    /// <param name="session">
    /// <para>已有 SDK 会话；按节点作用域规则加载、复用或创建。</para>
    /// <para>Existing SDK session, loaded, reused, or created according to node-scope rules.</para>
    /// </param>
    /// <param name="options">
    /// <para>本次调用选项；为空时由后续执行层处理默认值。</para>
    /// <para>Options for this call; downstream execution handles defaults when null.</para>
    /// </param>
    /// <param name="cancellationToken">
    /// <para>用于取消当前异步操作的令牌。</para>
    /// <para>Token used to cancel the current asynchronous operation.</para>
    /// </param>
    /// <returns>
    /// <para>完成当前包装层处理后的完整响应。</para>
    /// <para>Complete response after processing by this wrapper.</para>
    /// </returns>
    protected override async Task<AgentResponse> RunCoreAsync(
        IEnumerable<ChatMessage> messages,
        AgentSession? session = null,
        AgentRunOptions? options = null,
        CancellationToken cancellationToken = default
    )
    {
        if (_isWorkflow)
        {
            var updates = new List<AgentResponseUpdate>();
            await foreach (
                var update in RunCoreStreamingAsync(messages, session, options, cancellationToken).ConfigureAwait(false)
            )
                updates.Add(update);
            return updates.ToAgentResponse();
        }

        var turn = await PrepareTurnAsync(messages, session, options, cancellationToken).ConfigureAwait(false);
        using var activity = turn.Activity;
        var turnPersistence = turn.TurnPersistence;
        Exception? executionFailure = null;
        string? todoRunId = null;
        try
        {
            todoRunId = await StartTodoRunAsync(turn, cancellationToken).ConfigureAwait(false);
            await ObserveInputsAsync(turn.Input, cancellationToken).ConfigureAwait(false);
            AgentResponse response;
            using (turn.Scope.Push())
            {
                response = await InnerAgent
                    .RunAsync(turn.Input, turn.Session, turn.Options, cancellationToken)
                    .ConfigureAwait(false);
            }
            AddNodeAttribution(response.Messages, turn.NodeId, turn.NodePath);
            turn.Scope.Telemetry.RecordInvocationOutput(response.Messages);
            turnPersistence.RecordRange(response.Messages);
            foreach (var message in response.Messages)
                await ObserveTodoSnapshotAsync(message, turn, todoRunId, cancellationToken).ConfigureAwait(false);
            UpdatePendingFunctionCallIds(
                response.Messages.SelectMany(message => message.Contents),
                turn.PendingFunctionCallIds
            );
            SavePendingFunctionCallIds(turn.Session, turn.PendingFunctionCallIds);
            var snapshots = await turnPersistence.CompleteAsync(CancellationToken.None).ConfigureAwait(false);
            foreach (var snapshot in snapshots)
            {
                AddNodeAttribution(snapshot, turn.NodeId, turn.NodePath);
                response.Messages.Add(snapshot);
                await ObserveTodoSnapshotAsync(snapshot, turn, todoRunId, CancellationToken.None).ConfigureAwait(false);
            }
            var result = await CreateResultAsync(
                    turn,
                    response.Messages.ToList(),
                    response.Messages.Any(message =>
                        message.Contents.Any(content => content is ToolApprovalRequestContent)
                    ),
                    cancellationToken
                )
                .ConfigureAwait(false);
            if (result != null)
            {
                AddNodeAttribution(result, turn.NodeId, turn.NodePath);
                response.Messages.Add(result);
            }
            activity?.Complete();
            return response;
        }
        catch (OperationCanceledException exception)
        {
            executionFailure = exception;
            activity?.Cancel();
            throw;
        }
        catch (Exception exception)
        {
            executionFailure = exception;
            activity?.Fail(exception);
            throw;
        }
        finally
        {
            try
            {
                await EndTodoRunAsync(turn, todoRunId, cancellationToken).ConfigureAwait(false);
            }
            finally
            {
                await FinalizeTurnAsync(turnPersistence, turn.Session, activity, executionFailure)
                    .ConfigureAwait(false);
            }
        }
    }

    /// <summary>
    /// <para>准备节点会话和指令，维护调用状态及消息归属，并完成跟踪和持久化收尾。</para>
    /// <para>Prepares node sessions and instructions, maintains call state and attribution, and finalizes tracing and persistence.</para>
    /// </summary>
    /// <param name="messages">
    /// <para>按调用顺序提供的聊天消息。</para>
    /// <para>Chat messages in invocation order.</para>
    /// </param>
    /// <param name="session">
    /// <para>已有 SDK 会话；按节点作用域规则加载、复用或创建。</para>
    /// <para>Existing SDK session, loaded, reused, or created according to node-scope rules.</para>
    /// </param>
    /// <param name="options">
    /// <para>本次调用选项；为空时由后续执行层处理默认值。</para>
    /// <para>Options for this call; downstream execution handles defaults when null.</para>
    /// </param>
    /// <param name="cancellationToken">
    /// <para>用于取消当前异步操作的令牌。</para>
    /// <para>Token used to cancel the current asynchronous operation.</para>
    /// </param>
    /// <returns>
    /// <para>经当前包装层处理后按顺序产生的响应更新流。</para>
    /// <para>Ordered response-update stream after processing by this wrapper.</para>
    /// </returns>
    protected override async IAsyncEnumerable<AgentResponseUpdate> RunCoreStreamingAsync(
        IEnumerable<ChatMessage> messages,
        AgentSession? session = null,
        AgentRunOptions? options = null,
        [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken = default
    )
    {
        var turn = await PrepareTurnAsync(messages, session, options, cancellationToken).ConfigureAwait(false);
        using var activity = turn.Activity;
        var turnPersistence = turn.TurnPersistence;
        Exception? executionFailure = null;
        string? todoRunId = null;
        var observedCalls = new Dictionary<string, FunctionCallContent>(StringComparer.Ordinal);
        List<AgentResponseUpdate>? resultUpdates = _resultOptions == null ? null : [];
        List<AgentResponseUpdate>? outputUpdates =
            turn.Scope.Telemetry.InvocationSpan != null && turn.Scope.Telemetry.CaptureMessageContent ? [] : null;
        var awaitingExternalInput = false;
        try
        {
            todoRunId = await StartTodoRunAsync(turn, cancellationToken).ConfigureAwait(false);
            await ObserveInputsAsync(turn.Input, cancellationToken).ConfigureAwait(false);
            // 节点作用域覆盖内层调用的完整流式枚举，每次推进后恢复父作用域。
            // The node scope covers the whole streaming enumeration of the inner call and restores the parent after each step.
            await using var enumerator = turn
                .Scope.RunStreaming(
                    InnerAgent.RunStreamingAsync(turn.Input, turn.Session, turn.Options, cancellationToken)
                )
                .GetAsyncEnumerator(cancellationToken);
            while (true)
            {
                AgentResponseUpdate update;
                try
                {
                    if (!await enumerator.MoveNextAsync().ConfigureAwait(false))
                    {
                        break;
                    }

                    var projected = ProjectWorkflowObservation(enumerator.Current, turn.NodePath, observedCalls);
                    if (projected == null)
                        continue;
                    update = projected;
                    AddNodeAttribution(update, turn.NodeId, turn.NodePath);
                    var responseMessage = ToolStateSnapshots.ToMessage(update);
                    turnPersistence.Record(responseMessage);
                    await ObserveTodoSnapshotAsync(responseMessage, turn, todoRunId, cancellationToken)
                        .ConfigureAwait(false);
                    resultUpdates?.Add(update);
                    outputUpdates?.Add(update);
                    awaitingExternalInput |=
                        update.RawRepresentation is RequestInfoEvent
                        || update.Contents.Any(content => content is ToolApprovalRequestContent);

                    UpdatePendingFunctionCallIds(update.Contents, turn.PendingFunctionCallIds);
                    SavePendingFunctionCallIds(turn.Session, turn.PendingFunctionCallIds);
                }
                catch (OperationCanceledException exception)
                {
                    executionFailure = exception;
                    activity?.Cancel();
                    throw;
                }
                catch (Exception exception)
                {
                    executionFailure = exception;
                    activity?.Fail(exception);
                    throw;
                }

                yield return update;
            }

            var stateSnapshots = await turnPersistence.CompleteAsync(CancellationToken.None).ConfigureAwait(false);
            foreach (var stateSnapshot in stateSnapshots)
            {
                var stateSnapshotUpdate = ToolStateSnapshots.ToUpdate(stateSnapshot);
                AddNodeAttribution(stateSnapshotUpdate, turn.NodeId, turn.NodePath);
                await ObserveTodoSnapshotAsync(
                        ToolStateSnapshots.ToMessage(stateSnapshotUpdate),
                        turn,
                        todoRunId,
                        CancellationToken.None
                    )
                    .ConfigureAwait(false);
                yield return stateSnapshotUpdate;
            }

            if (resultUpdates is { Count: > 0 })
            {
                var result = await CreateResultAsync(
                        turn,
                        resultUpdates.ToAgentResponse().Messages.ToList(),
                        awaitingExternalInput,
                        cancellationToken
                    )
                    .ConfigureAwait(false);
                if (result != null)
                {
                    AddNodeAttribution(result, turn.NodeId, turn.NodePath);
                    yield return ToolStateSnapshots.ToUpdate(result);
                }
            }

            if (outputUpdates != null)
                turn.Scope.Telemetry.RecordInvocationOutput(outputUpdates.ToAgentResponse().Messages);
            activity?.Complete();
        }
        finally
        {
            try
            {
                await EndTodoRunAsync(turn, todoRunId, cancellationToken).ConfigureAwait(false);
            }
            finally
            {
                await FinalizeTurnAsync(turnPersistence, turn.Session, activity, executionFailure)
                    .ConfigureAwait(false);
            }
        }
    }

    /// <summary>
    /// <para>为一次节点调用准备执行选项、节点会话、输入消息、跟踪活动与工具持久化收尾对象。</para>
    /// <para>Prepares the run options, node session, input messages, tracing activity, and tool-persistence finalizer for one node turn.</para>
    /// </summary>
    /// <param name="messages">
    /// <para>按调用顺序提供的聊天消息。</para>
    /// <para>Chat messages in invocation order.</para>
    /// </param>
    /// <param name="session">
    /// <para>已有 SDK 会话；按节点作用域规则加载、复用或创建。</para>
    /// <para>Existing SDK session, loaded, reused, or created according to node-scope rules.</para>
    /// </param>
    /// <param name="options">
    /// <para>本次调用选项；为空时由后续执行层处理默认值。</para>
    /// <para>Options for this call; downstream execution handles defaults when null.</para>
    /// </param>
    /// <param name="cancellationToken">
    /// <para>用于取消当前异步操作的令牌。</para>
    /// <para>Token used to cancel the current asynchronous operation.</para>
    /// </param>
    /// <returns>
    /// <para>本轮调用共用的前置准备结果；跟踪活动交由调用方持有并在其方法作用域结束时释放。</para>
    /// <para>Prepared state shared by this turn; the caller holds the tracing activity and disposes it when its method scope ends.</para>
    /// </returns>
    private async Task<NodeTurn> PrepareTurnAsync(
        IEnumerable<ChatMessage> messages,
        AgentSession? session,
        AgentRunOptions? options,
        CancellationToken cancellationToken
    )
    {
        var nodeScope = CreateNodeScope();
        var scopedOptions = ExecutionRunOptions.With(options, nodeScope.Context);
        var node = nodeScope.Context.Node!;
        var nodePath = node.NodePath ?? node.NodeId;
        var nodeId = node.NodeId;
        // 在节点作用域中准备会话，并恢复待完成调用，确保审批继续执行沿用同一状态。
        // Prepare the node-scoped session and restore pending calls so approval continuations keep the same state.
        var scopedSession = await PrepareSessionAsync(session, cancellationToken).ConfigureAwait(false);
        var pendingFunctionCallIds = GetPendingFunctionCallIds(scopedSession);
        var portableInput = AgentflowMessageTransforms.CreatePortableAgentInput(
            messages.ToList(),
            pendingFunctionCallIds
        );
        var continuing =
            _isWorkflow
            && portableInput.Count > 0
            && portableInput.All(message =>
                message.Contents.All(content =>
                    content is FunctionResultContent result && pendingFunctionCallIds.Contains(result.CallId)
                    || content is ToolApprovalResponseContent approval
                        && pendingFunctionCallIds.Contains(approval.ToolCall.CallId)
                )
            );
        if (continuing)
        {
            // 回答继续存档中的 Workflow 并解除请求等待。
            // Replies resume the workflow checkpoint and resolve its pending request.
            scopedSession.GetService<WorkflowSessionCheckpointRecovery>()?.TryPrepare();
        }
        var input = continuing
            ? portableInput
            : AgentflowMessageTransforms.ApplyInstructions(portableInput, _instructions);
        if (!_isWorkflow)
            input = AgentflowMessageTransforms.PrepareNodeInputs(input);
        UpdatePendingFunctionCallIds(input.SelectMany(message => message.Contents), pendingFunctionCallIds);
        SavePendingFunctionCallIds(scopedSession, pendingFunctionCallIds);
        var activity = StartExecutionActivity(input, nodeScope);
        BeginNodeInvocation(nodeScope, activity?.Activity);
        return new NodeTurn(
            nodeScope,
            scopedOptions,
            nodeId,
            nodePath,
            scopedSession,
            pendingFunctionCallIds,
            input,
            activity,
            new ToolTurnPersistence(InnerAgent, scopedSession, PersistToolBlockMessagesAsync)
        );
    }

    /// <summary>
    /// 以节点 span 作为节点作用域的调用 span：节点中 Agent 的 Step span 是它的子 span，内容记录开关继承 Turn。
    /// Uses the node span as the node scope's invocation span: the node Agent's step spans are its children and content capture follows the turn.
    /// </summary>
    private static void BeginNodeInvocation(ExecutionScope nodeScope, System.Diagnostics.Activity? span)
    {
        nodeScope.Telemetry.BeginInvocation(span, nodeScope.Telemetry.CaptureMessageContent);
        if (span == null)
            return;
        var context = nodeScope.Context;
        var node = context.Node!;
        span.SetTag(AgwTelemetry.Attributes.ConversationId, context.ProjectConversationId.ToString());
        span.SetTag(AgwTelemetry.Attributes.TurnId, context.TurnId.ToString());
        span.SetTag(AgwTelemetry.Attributes.NodeActivationIndex, node.ActivationIndex);
        if (node.NodePath != null)
            span.SetTag(AgwTelemetry.Attributes.NodePath, node.NodePath);
        if (context.EngineKind is { } engineKind)
        {
            span.SetTag(AgwTelemetry.Attributes.AgentEngine, engineKind.ToString());
            if (engineKind == EngineKind.Maf)
                span.SetTag(
                    AgwTelemetry.Attributes.SessionHistoryScope,
                    $"agentflow:{node.AgentflowId:N}:node:{node.NodeId}"
                );
        }
    }

    /// <summary>
    /// <para>仅对普通节点中可持久化、可进入模型历史且非 handoff 的外部文本或媒体输入通知观察器。</para>
    /// <para>Notifies the observer only for ordinary-node external text or media inputs that are persistable, model-history eligible, and not handoff messages.</para>
    /// </summary>
    /// <param name="input">
    /// <para>当前节点准备处理的输入消息。</para>
    /// <para>Input messages being prepared for the current node.</para>
    /// </param>
    /// <param name="cancellationToken">
    /// <para>用于取消当前异步操作的令牌。</para>
    /// <para>Token used to cancel the current asynchronous operation.</para>
    /// </param>
    /// <returns>
    /// <para>表示上述异步处理完成的任务。</para>
    /// <para>Task representing completion of the asynchronous operation described above.</para>
    /// </returns>
    private async ValueTask ObserveInputsAsync(IReadOnlyList<ChatMessage> input, CancellationToken cancellationToken)
    {
        if (_isWorkflow || _sessionScope?.InputObserver is not { } observer)
            return;
        foreach (var message in input)
        {
            if (
                AgentflowMessageTransforms.IsNodeInput(message)
                && !ConversationHistoryMetadata.IsPersistenceExcluded(message)
                && !ConversationHistoryMetadata.IsModelHistoryExcluded(message)
                && !ConversationHandoffMetadata.IsHandoffMessage(message)
                && message.Contents.All(content => content is TextContent or DataContent or UriContent)
                && message.GetAgentRequestMessageSourceType() == AgentRequestMessageSourceType.External
            )
                await observer(message, cancellationToken).ConfigureAwait(false);
        }
    }

    private async ValueTask<string?> StartTodoRunAsync(NodeTurn turn, CancellationToken cancellationToken)
    {
        if (_isWorkflow || _sessionScope?.StatusObserver is not { } observer)
            return null;

        var runId = Guid.CreateVersion7().ToString("N");
        var source = GetTodoSource(turn);
        await observer(AgentflowTodoMessages.Create(AgentflowTodoMessages.Started, runId, source), cancellationToken)
            .ConfigureAwait(false);
        return runId;
    }

    private async ValueTask ObserveTodoSnapshotAsync(
        ChatMessage snapshot,
        NodeTurn turn,
        string? runId,
        CancellationToken cancellationToken
    )
    {
        if (runId is null || _sessionScope?.StatusObserver is not { } observer)
            return;

        if (AgentflowTodoMessages.CreateUpdatedFromToolSnapshot(snapshot, runId, GetTodoSource(turn)) is { } update)
            await observer(update, cancellationToken).ConfigureAwait(false);
    }

    private async ValueTask EndTodoRunAsync(NodeTurn turn, string? runId, CancellationToken cancellationToken)
    {
        if (runId is null || _sessionScope?.StatusObserver is not { } observer)
            return;

        await observer(
                AgentflowTodoMessages.Create(AgentflowTodoMessages.Ended, runId, GetTodoSource(turn)),
                cancellationToken
            )
            .ConfigureAwait(false);
    }

    private AgentflowTodoSource GetTodoSource(NodeTurn turn) =>
        new(turn.NodeId ?? _topLevelNodeId ?? _nodeId, turn.NodePath ?? _nodePath ?? _nodeId);

    /// <summary>
    /// <para>将嵌套 Workflow 已完成的调用与结果配对后暴露，保留 RequestInfoEvent 控制边界。</para>
    /// <para>Exposes completed nested-workflow calls together with their results while preserving RequestInfoEvent control boundaries.</para>
    /// </summary>
    /// <param name="update">
    /// <para>当前执行产生的响应更新。</para>
    /// <para>Response update produced by the current execution.</para>
    /// </param>
    /// <param name="observedCalls">
    /// <para>当前流中尚未配对结果的嵌套 Workflow 调用。</para>
    /// <para>Nested-workflow calls observed in the current stream and not yet paired with results.</para>
    /// </param>
    /// <returns>
    /// <para>可由父节点安全观察的更新；无需投影时返回原更新。</para>
    /// <para>Update safe for parent-node observation, or the original update when projection is unnecessary.</para>
    /// </returns>
    private AgentResponseUpdate? ProjectWorkflowObservation(
        AgentResponseUpdate update,
        string nodePath,
        Dictionary<string, FunctionCallContent> observedCalls
    )
    {
        if (!_isWorkflow)
            return update;

        if (update.RawRepresentation is WorkflowErrorEvent { Exception: { } failure })
            ExceptionDispatchInfo.Capture(failure).Throw();

        if (update.RawRepresentation is RequestInfoEvent requestInfo)
        {
            if (update.AdditionalProperties?.ContainsKey(ProjectedWorkflowRequestKey) == true)
                return null;
            AgentflowRequestOrigin.Annotate(update, requestInfo.Request, nodePath);
            update.AdditionalProperties ??= new AdditionalPropertiesDictionary();
            update.AdditionalProperties[ProjectedWorkflowRequestKey] = true;
            return update;
        }

        if (update.Contents.Count == 0 && update.RawRepresentation is WorkflowEvent)
            return null;

        // 嵌套 Workflow 自己执行子调用；仅把已完成调用连同结果暴露给父级，未解决调用只能经 RequestInfoEvent 交接。
        // The nested workflow owns child calls. Expose handled calls with their results;
        // only its RequestInfoEvent may ask the parent to execute an unresolved call.
        // MAF's host collector does not honor FunctionCallContent.InformationalOnly.
        var contents = new List<AIContent>();
        foreach (var content in update.Contents)
        {
            if (content is FunctionCallContent call)
                observedCalls[call.CallId] = call;
            else if (content is FunctionResultContent result)
            {
                if (observedCalls.Remove(result.CallId, out var handledCall))
                    contents.Add(handledCall);
                contents.Add(result);
            }
            else if (content is not ToolApprovalRequestContent)
                contents.Add(content);
        }
        return new AgentResponseUpdate(update.Role, contents)
        {
            AgentId = update.AgentId,
            AuthorName = update.AuthorName,
            ResponseId = update.ResponseId,
            MessageId = update.MessageId,
            CreatedAt = update.CreatedAt,
            FinishReason = update.FinishReason,
            ContinuationToken = update.ContinuationToken,
            RawRepresentation = update.RawRepresentation,
            AdditionalProperties = update.AdditionalProperties,
        };
    }

    /// <summary>
    /// <para>从父执行作用域派生本次节点执行的子作用域：节点路径追加到父节点之后，并带上 Provider 审批作用域。</para>
    /// <para>Derives this node execution's child scope from the parent execution scope, appending the node to the parent path and carrying the provider approval scope.</para>
    /// </summary>
    /// <returns>
    /// <para>当前执行者为节点引用 Agent 的子作用域。</para>
    /// <para>Child scope whose executor is the Agent referenced by the node.</para>
    /// </returns>
    private ExecutionScope CreateNodeScope()
    {
        var parent = ExecutionScope.Required;
        var parentNode = parent.Context.Node;
        var nodePath = _nodePath ?? ResolveNodePath(_nodeId, parentNode?.NodePath, _blockMember);
        var nodeId = _topLevelNodeId ?? parentNode?.NodeId ?? _nodeId;
        return parent.CreateNodeScope(
            new AgentflowNodeExecution(
                _agentflowId ?? parent.Context.TurnTargetId,
                nodeId,
                _name,
                ActivationIndex: 0,
                MafApprovalAdapter.GetWorkflowRequestScope(this)
            )
            {
                ExecutionId = _isWorkflow ? Guid.Empty : parent.ExecutionId,
                NodePath = nodePath,
            },
            _agentId,
            _engineKind
        );
    }

    internal static string ResolveNodePath(string nodeId, string? parentNodePath, bool blockMember = false)
    {
        if (blockMember && parentNodePath != null)
        {
            var parentSeparator = parentNodePath.LastIndexOf('/');
            parentNodePath = parentSeparator < 0 ? null : parentNodePath[..parentSeparator];
        }
        return AgentflowNodePathRules.Append(parentNodePath, nodeId);
    }

    /// <summary>
    /// <para>尝试完成工具消息持久化并保存会话；没有原始执行异常时才传播收尾错误。</para>
    /// <para>Attempts tool-message finalization and session saving, propagating cleanup failures only when no execution failure already exists.</para>
    /// </summary>
    /// <param name="turnPersistence">
    /// <para>负责本轮工具消息和状态快照写入的收尾对象。</para>
    /// <para>Finalizer responsible for this turn's tool-message and state-snapshot persistence.</para>
    /// </param>
    /// <param name="session">
    /// <para>当前 SDK 会话及其状态。</para>
    /// <para>Current SDK session and its state.</para>
    /// </param>
    /// <param name="activity">
    /// <para>当前节点跟踪活动；没有启用跟踪时为空。</para>
    /// <para>Current node tracing activity; null when tracing is unavailable.</para>
    /// </param>
    /// <param name="executionFailure">
    /// <para>已捕获的执行异常；非空时清理失败不能覆盖它。</para>
    /// <para>Previously captured execution failure; cleanup errors must not mask it when present.</para>
    /// </param>
    /// <returns>
    /// <para>表示上述异步处理完成的任务。</para>
    /// <para>Task representing completion of the asynchronous operation described above.</para>
    /// </returns>
    private async Task FinalizeTurnAsync(
        ToolTurnPersistence turnPersistence,
        AgentSession session,
        AgentflowNodeExecutionActivityScope? activity,
        Exception? executionFailure
    )
    {
        // 分别尝试工具消息收尾和会话保存；一个失败不能阻止另一个清理步骤。
        // Attempt tool-message finalization and session saving independently so one failure does not skip the other.
        Exception? cleanupFailure = null;
        if (!turnPersistence.CompletionAttempted)
        {
            try
            {
                await turnPersistence.CompleteAsync(CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception exception)
            {
                cleanupFailure = exception;
            }
        }

        try
        {
            await SaveSessionAsync(session).ConfigureAwait(false);
        }
        catch (Exception exception)
        {
            cleanupFailure = cleanupFailure == null ? exception : new AggregateException(cleanupFailure, exception);
        }

        if (cleanupFailure == null)
        {
            return;
        }

        activity?.Fail(cleanupFailure);
        // 原执行已经失败时保留它；仅在没有原异常时传播聚合后的收尾错误。
        // Preserve an existing execution failure; propagate collected cleanup errors only when no execution failure exists.
        if (executionFailure == null)
        {
            ExceptionDispatchInfo.Capture(cleanupFailure).Throw();
        }
    }

    /// <summary>
    /// <para>仅在跟踪上下文和节点标识完整时创建节点执行活动。</para>
    /// <para>Creates a node execution activity only when tracing context and node identifiers are available.</para>
    /// </summary>
    /// <param name="nodeScope">节点的执行作用域。The node's execution scope.</param>
    /// <param name="input">
    /// <para>当前节点准备处理的输入消息。</para>
    /// <para>Input messages being prepared for the current node.</para>
    /// </param>
    /// <returns>
    /// <para>节点跟踪活动；缺少必要跟踪信息时为空。</para>
    /// <para>Node tracing activity, or null when required trace metadata is missing.</para>
    /// </returns>
    private AgentflowNodeExecutionActivityScope? StartExecutionActivity(
        IReadOnlyList<ChatMessage> input,
        ExecutionScope nodeScope
    )
    {
        if (_executionTraceContext == null || !_agentflowId.HasValue || string.IsNullOrWhiteSpace(_traceNodeId))
        {
            return null;
        }

        // 顶层节点以当前 Superstep span 为父 span；Workflow as Agent 与 Block 内部的节点以外层节点 span 为父 span。
        // A top-level node is parented to the current superstep span; nodes inside a Workflow as Agent or Block use the outer node span.
        var parent =
            nodeScope.Parent?.Context.Node == null
                ? nodeScope.Telemetry.Supersteps?.EnsureSpan()
                : System.Diagnostics.Activity.Current;
        return AgentflowNodeExecutionActivity.StartAgent(
            _agentflowId.Value,
            _agentflowRevision,
            _traceNodeId,
            _name,
            _agentId,
            InnerAgent.Name,
            nodeScope.Telemetry.CaptureMessageContent ? input : null,
            parent
        );
    }

    /// <summary>
    /// <para>优先从节点作用域加载或创建会话；缺少持久作用域时复用传入会话或向内层申请新会话。</para>
    /// <para>Loads or creates a session through the node scope when available, otherwise reusing the supplied session or creating one through the inner agent.</para>
    /// </summary>
    /// <param name="session">
    /// <para>已有 SDK 会话；按节点作用域规则加载、复用或创建。</para>
    /// <para>Existing SDK session, loaded, reused, or created according to node-scope rules.</para>
    /// </param>
    /// <param name="cancellationToken">
    /// <para>用于取消当前异步操作的令牌。</para>
    /// <para>Token used to cancel the current asynchronous operation.</para>
    /// </param>
    /// <returns>
    /// <para>已加载、复用或创建并完成作用域初始化的节点会话。</para>
    /// <para>Loaded, reused, or newly created node session with scope initialization applied.</para>
    /// </returns>
    private async Task<AgentSession> PrepareSessionAsync(AgentSession? session, CancellationToken cancellationToken)
    {
        if (_sessionScope != null && _agentId.HasValue)
        {
            return await _sessionScope
                .GetOrCreateAsync(
                    InnerAgent,
                    _agentId.Value,
                    _agentflowId,
                    _historyNodeId,
                    _messageNodeName,
                    session,
                    cancellationToken
                )
                .ConfigureAwait(false);
        }

        AgentSession scopedSession =
            session ?? await InnerAgent.CreateSessionAsync(cancellationToken).ConfigureAwait(false);
        _sessionScope?.Initialize(scopedSession, _agentflowId, _historyNodeId, _messageNodeName);
        return scopedSession;
    }

    /// <summary>
    /// <para>存在节点会话作用域和 Agent ID 时，以不可取消令牌保存会话状态。</para>
    /// <para>Saves session state with a non-cancellable token when a node session scope and agent ID are available.</para>
    /// </summary>
    /// <param name="session">
    /// <para>当前 SDK 会话及其状态。</para>
    /// <para>Current SDK session and its state.</para>
    /// </param>
    /// <returns>
    /// <para>表示上述异步处理完成的任务。</para>
    /// <para>Task representing completion of the asynchronous operation described above.</para>
    /// </returns>
    private Task SaveSessionAsync(AgentSession session)
    {
        return _sessionScope != null && _agentId.HasValue
            ? _sessionScope.SaveAsync(
                InnerAgent,
                session,
                _agentId.Value,
                _agentflowId,
                _historyNodeId,
                CancellationToken.None
            )
            : Task.CompletedTask;
    }

    /// <summary>
    /// <para>补齐工具消息的节点归属，并委托节点会话作用域持久化。</para>
    /// <para>Adds node attribution to tool messages and delegates persistence to the node session scope.</para>
    /// </summary>
    /// <param name="messages">
    /// <para>按调用顺序提供的聊天消息。</para>
    /// <para>Chat messages in invocation order.</para>
    /// </param>
    /// <param name="cancellationToken">
    /// <para>用于取消当前异步操作的令牌。</para>
    /// <para>Token used to cancel the current asynchronous operation.</para>
    /// </param>
    /// <returns>
    /// <para>表示上述异步处理完成的任务。</para>
    /// <para>Task representing completion of the asynchronous operation described above.</para>
    /// </returns>
    private Task PersistToolBlockMessagesAsync(IReadOnlyList<ChatMessage> messages, CancellationToken cancellationToken)
    {
        AddNodeAttribution(messages);
        return _sessionScope?.PersistToolBlockMessagesAsync(messages, cancellationToken) ?? Task.CompletedTask;
    }

    private (string NodeId, string NodePath) ResolveNodeAttribution(string? nodeId, string? nodePath)
    {
        var currentNode = ExecutionScope.Current?.Context.Node;
        var currentNodePath = currentNode?.NodePath ?? _nodePath ?? _nodeId;
        var currentNodeId = currentNode?.NodeId ?? _topLevelNodeId ?? _nodeId;
        return (nodeId ?? currentNodeId, nodePath ?? currentNodePath);
    }

    /// <summary>
    /// <para>按需补齐节点名称、节点 ID 与节点路径，保留消息上已有的归属属性。</para>
    /// <para>Adds missing node names, node IDs and node paths while preserving existing attribution.</para>
    /// </summary>
    /// <param name="messages">
    /// <para>按调用顺序提供的聊天消息。</para>
    /// <para>Chat messages in invocation order.</para>
    /// </param>
    /// <param name="nodeId">
    /// <para>需要补充的顶层节点 ID。</para>
    /// <para>Top-level node ID to add.</para>
    /// </param>
    /// <param name="nodePath">
    /// <para>需要补充的节点路径。</para>
    /// <para>Node path to add.</para>
    /// </param>
    private void AddNodeAttribution(IEnumerable<ChatMessage> messages, string? nodeId = null, string? nodePath = null)
    {
        foreach (var message in messages)
        {
            AddNodeAttribution(message, nodeId, nodePath);
        }
    }

    /// <summary>
    /// <para>按需补齐节点名称、节点 ID 与节点路径，保留消息上已有的归属属性。</para>
    /// <para>Adds missing node names, node IDs and node paths while preserving existing attribution.</para>
    /// </summary>
    /// <param name="message">
    /// <para>待检查、复制或补充元数据的消息。</para>
    /// <para>Message to inspect, copy, or annotate.</para>
    /// </param>
    /// <param name="nodeId">
    /// <para>需要补充的顶层节点 ID。</para>
    /// <para>Top-level node ID to add.</para>
    /// </param>
    /// <param name="nodePath">
    /// <para>需要补充的节点路径。</para>
    /// <para>Node path to add.</para>
    /// </param>
    private void AddNodeAttribution(ChatMessage message, string? nodeId = null, string? nodePath = null)
    {
        (nodeId, nodePath) = ResolveNodeAttribution(nodeId, nodePath);
        if (
            (_messageNodeName == null || message.AdditionalProperties?.ContainsKey(NodeNamePropertyName) == true)
            && (nodeId == null || message.AdditionalProperties?.ContainsKey(AgwMessageClassifier.NodeIdKey) == true)
            && (nodePath == null || message.AdditionalProperties?.ContainsKey(AgwMessageClassifier.NodePathKey) == true)
        )
        {
            return;
        }

        message.AdditionalProperties = CreateNodeProperties(message.AdditionalProperties, nodeId, nodePath);
    }

    /// <summary>
    /// <para>按需补齐节点名称、节点 ID 与节点路径，保留消息上已有的归属属性。</para>
    /// <para>Adds missing node names, node IDs and node paths while preserving existing attribution.</para>
    /// </summary>
    /// <param name="update">
    /// <para>当前执行产生的响应更新。</para>
    /// <para>Response update produced by the current execution.</para>
    /// </param>
    /// <param name="nodeId">
    /// <para>需要补充的顶层节点 ID。</para>
    /// <para>Top-level node ID to add.</para>
    /// </param>
    /// <param name="nodePath">
    /// <para>需要补充的节点路径。</para>
    /// <para>Node path to add.</para>
    /// </param>
    private void AddNodeAttribution(AgentResponseUpdate update, string? nodeId = null, string? nodePath = null)
    {
        (nodeId, nodePath) = ResolveNodeAttribution(nodeId, nodePath);
        if (
            (_messageNodeName == null || update.AdditionalProperties?.ContainsKey(NodeNamePropertyName) == true)
            && (nodeId == null || update.AdditionalProperties?.ContainsKey(AgwMessageClassifier.NodeIdKey) == true)
            && (nodePath == null || update.AdditionalProperties?.ContainsKey(AgwMessageClassifier.NodePathKey) == true)
        )
        {
            return;
        }

        update.AdditionalProperties = CreateNodeProperties(update.AdditionalProperties, nodeId, nodePath);
    }

    /// <summary>
    /// <para>复制属性字典并仅补充缺少的节点名称、节点 ID 与节点路径，避免修改共享元数据。</para>
    /// <para>Copies the property dictionary and adds only missing node names, node IDs and node paths.</para>
    /// </summary>
    /// <param name="properties">
    /// <para>已有消息属性；复制后保留其全部原值。</para>
    /// <para>Existing message properties, copied with all original values retained.</para>
    /// </param>
    /// <param name="nodeId">
    /// <para>需要补充的顶层节点 ID。</para>
    /// <para>Top-level node ID to add.</para>
    /// </param>
    /// <param name="nodePath">
    /// <para>需要补充的节点路径。</para>
    /// <para>Node path to add.</para>
    /// </param>
    /// <returns>
    /// <para>保留已有值并补齐节点归属的独立属性字典。</para>
    /// <para>Independent property dictionary retaining existing values and adding missing node attribution.</para>
    /// </returns>
    private AdditionalPropertiesDictionary CreateNodeProperties(
        AdditionalPropertiesDictionary? properties,
        string? nodeId,
        string? nodePath
    )
    {
        var result =
            properties == null ? new AdditionalPropertiesDictionary() : new AdditionalPropertiesDictionary(properties);
        if (_messageNodeName is not null)
            result.TryAdd(NodeNamePropertyName, _messageNodeName);
        if (nodeId is not null)
            result.TryAdd(AgwMessageClassifier.NodeIdKey, nodeId);
        if (nodePath is not null)
            result.TryAdd(AgwMessageClassifier.NodePathKey, nodePath);
        return result;
    }

    /// <summary>
    /// <para>从会话读取待完成调用 ID 并返回独立副本，缺少状态时返回空集合。</para>
    /// <para>Reads pending call IDs from the session and returns an independent copy, or an empty set when absent.</para>
    /// </summary>
    /// <param name="session">
    /// <para>当前 SDK 会话及其状态。</para>
    /// <para>Current SDK session and its state.</para>
    /// </param>
    /// <returns>
    /// <para>使用区分大小写比较的待完成调用 ID 副本。</para>
    /// <para>Copy of pending call IDs using case-sensitive comparison.</para>
    /// </returns>
    private static HashSet<string> GetPendingFunctionCallIds(AgentSession session)
    {
        return
            session.StateBag.TryGetValue<HashSet<string>>(
                PendingFunctionCallIdsStateKey,
                out var pendingFunctionCallIds
            )
            && pendingFunctionCallIds != null
            ? new HashSet<string>(pendingFunctionCallIds, StringComparer.Ordinal)
            : new HashSet<string>(StringComparer.Ordinal);
    }

    /// <summary>
    /// <para>以副本形式保存待完成调用 ID，避免后续原地修改影响会话快照。</para>
    /// <para>Stores a copy of pending call IDs so later in-place changes cannot mutate the session snapshot.</para>
    /// </summary>
    /// <param name="session">
    /// <para>当前 SDK 会话及其状态。</para>
    /// <para>Current SDK session and its state.</para>
    /// </param>
    /// <param name="pendingFunctionCallIds">
    /// <para>尚未收到结果的调用 ID 集合。</para>
    /// <para>Set of call IDs whose results have not yet arrived.</para>
    /// </param>
    private static void SavePendingFunctionCallIds(AgentSession session, HashSet<string> pendingFunctionCallIds)
    {
        session.StateBag.SetValue(
            PendingFunctionCallIdsStateKey,
            new HashSet<string>(pendingFunctionCallIds, StringComparer.Ordinal)
        );
    }

    /// <summary>
    /// <para>按内容顺序加入函数调用 ID，并在遇到对应结果时移除。</para>
    /// <para>Adds function-call IDs in content order and removes them when matching results appear.</para>
    /// </summary>
    /// <param name="contents">
    /// <para>按原始顺序提供的消息内容项。</para>
    /// <para>Message content items in their original order.</para>
    /// </param>
    /// <param name="pendingFunctionCallIds">
    /// <para>尚未收到结果的调用 ID 集合。</para>
    /// <para>Set of call IDs whose results have not yet arrived.</para>
    /// </param>
    private static void UpdatePendingFunctionCallIds(
        IEnumerable<Microsoft.Extensions.AI.AIContent> contents,
        HashSet<string> pendingFunctionCallIds
    )
    {
        foreach (var content in contents)
        {
            if (content is Microsoft.Extensions.AI.FunctionCallContent functionCall)
            {
                pendingFunctionCallIds.Add(functionCall.CallId);
            }
            else if (content is ToolApprovalRequestContent approval)
            {
                pendingFunctionCallIds.Add(approval.ToolCall.CallId);
            }
            else if (content is Microsoft.Extensions.AI.FunctionResultContent functionResult)
            {
                pendingFunctionCallIds.Remove(functionResult.CallId);
            }
            else if (content is ToolApprovalResponseContent response)
            {
                pendingFunctionCallIds.Remove(response.ToolCall.CallId);
            }
        }
    }

    /// <summary>
    /// <para>一次节点调用的前置准备结果；跟踪活动只在此传递，由调用方决定释放时机。</para>
    /// <para>Prepared state for one node turn; the tracing activity is only carried here and the caller decides when it is disposed.</para>
    /// </summary>
    private sealed class NodeTurn
    {
        public NodeTurn(
            ExecutionScope scope,
            AgentRunOptions options,
            string? nodeId,
            string? nodePath,
            AgentSession session,
            HashSet<string> pendingFunctionCallIds,
            IReadOnlyList<ChatMessage> input,
            AgentflowNodeExecutionActivityScope? activity,
            ToolTurnPersistence turnPersistence
        )
        {
            Scope = scope;
            Options = options;
            NodeId = nodeId;
            NodePath = nodePath;
            Session = session;
            PendingFunctionCallIds = pendingFunctionCallIds;
            Input = input;
            Activity = activity;
            TurnPersistence = turnPersistence;
        }

        public ExecutionScope Scope { get; }

        public AgentRunOptions Options { get; }

        public string? NodeId { get; }

        public string? NodePath { get; }

        public AgentSession Session { get; }

        public HashSet<string> PendingFunctionCallIds { get; }

        public IReadOnlyList<ChatMessage> Input { get; }

        public AgentflowNodeExecutionActivityScope? Activity { get; }

        public ToolTurnPersistence TurnPersistence { get; }
    }
}
