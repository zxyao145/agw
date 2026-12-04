using System.Diagnostics;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text;
using Agw.Agents.Execution.Agentflows.Observability;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.Turns;
using Agw.Shared.Diagnostics;
using Agw.Shared.Exceptions;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Diagnostics;

/// <summary>
/// 一个执行作用域的链路追踪状态：调用 span（Segment、节点或后台 Agent）与内容记录开关。子作用域继承上级的内容记录开关。
/// The tracing state of one execution scope: its invocation span (segment, node or background agent) and the content capture switch, which child scopes inherit.
/// </summary>
internal sealed class ExecutionTelemetry
{
    public const string OutcomeCompleted = "completed";
    public const string OutcomeWaitingForHuman = "waiting_for_human";
    public const string OutcomeFailed = "failed";
    public const string OutcomeCancelled = "cancelled";

    public const string ToolOutcomeNoResult = "no_result";

    /// <summary>
    /// 报告的失败没有异常：error.type 与 turn.finish 相同，使用 AgentExecutionFailed 错误码。
    /// A reported failure has no exception: error.type matches turn.finish and uses the AgentExecutionFailed error code.
    /// </summary>
    private static readonly string ReportedFailureType = ErrorCodes.AgentExecutionFailed.Code.ToString(
        CultureInfo.InvariantCulture
    );

    private readonly ExecutionTelemetry? _parent;
    private readonly string _conversationId;
    private readonly object _stepGate = new();
    private readonly Dictionary<string, Activity> _externalTools = new(StringComparer.Ordinal);
    private bool? _captureMessageContent;
    private int _begun;
    private int _ended;
    private Activity? _step;
    private int _stepIndex;
    private IReadOnlyList<ChatMessage>? _nextStepInput;
    private List<AIContent>? _stepOutput;
    private AgentflowSuperstepTracker? _supersteps;

    public ExecutionTelemetry(ExecutionTelemetry? parent, string conversationId)
    {
        _parent = parent;
        _conversationId = conversationId;
    }

    public Activity? InvocationSpan { get; private set; }

    public bool CaptureMessageContent => _captureMessageContent ?? _parent?.CaptureMessageContent ?? false;

    public AgentflowSuperstepTracker? Supersteps => _supersteps ?? _parent?.Supersteps;

    /// <summary>
    /// 绑定本作用域的调用 span；每个作用域只绑定一次。没有追踪监听器时 span 为空。
    /// Binds this scope's invocation span once. The span is null without a tracing listener.
    /// </summary>
    public void BeginInvocation(Activity? span, bool captureMessageContent) =>
        BeginInvocation(span, captureMessageContent, supersteps: null);

    /// <summary>
    /// 绑定 Agentflow Segment 的调用 span 与它的 Superstep 跟踪；节点作用域沿上级链找到它。
    /// Binds an Agentflow segment's invocation span and its superstep tracker; node scopes find it through the parent chain.
    /// </summary>
    public void BeginInvocation(Activity? span, bool captureMessageContent, AgentflowSuperstepTracker? supersteps)
    {
        if (Interlocked.Exchange(ref _begun, 1) != 0)
            throw new AgwException(ErrorCodes.AgentExecutionFailed, "The execution scope already began an invocation.");
        InvocationSpan = span;
        _captureMessageContent = captureMessageContent;
        _supersteps = supersteps;
    }

    public void RecordInvocationInput(IEnumerable<ChatMessage> messages)
    {
        if (InvocationSpan != null && CaptureMessageContent)
            InvocationSpan.SetTag(AgwTelemetry.Attributes.InputMessages, GenAIMessageSerializer.Serialize(messages));
    }

    public void RecordInvocationInput(AgwUserInput input)
    {
        if (InvocationSpan != null && CaptureMessageContent)
            InvocationSpan.SetTag(AgwTelemetry.Attributes.InputMessages, GenAIMessageSerializer.Serialize(input));
    }

    public void RecordInvocationOutput(IEnumerable<ChatMessage> messages)
    {
        if (InvocationSpan != null && CaptureMessageContent)
            InvocationSpan.SetTag(AgwTelemetry.Attributes.OutputMessages, GenAIMessageSerializer.Serialize(messages));
    }

    /// <summary>
    /// 作用域推进到新的 Step：结束当前 Step span，启动 step {stepIndex}。没有调用 span 时不创建 Step span。
    /// The scope advanced to a new step: ends the current step span and starts step {stepIndex}. Without an invocation span no step span is created.
    /// </summary>
    public void OnStepAdvanced(int stepIndex)
    {
        if (InvocationSpan is not { } invocation)
            return;
        lock (_stepGate)
        {
            EndStepLocked();
            _step = ExecutionActivities.StartStep(invocation, stepIndex, resumed: false);
            _stepIndex = stepIndex;
            if (_step != null && _nextStepInput != null)
                _step.SetTag(AgwTelemetry.Attributes.InputMessages, GenAIMessageSerializer.Serialize(_nextStepInput));
            _nextStepInput = null;
        }
    }

    /// <summary>
    /// External Agent 本次运行转发的消息，写入下一个 Step span 的输入。
    /// The messages an External Agent run forwarded, recorded as the next step span's input.
    /// </summary>
    public void SetNextStepInput(IReadOnlyList<ChatMessage> messages)
    {
        if (InvocationSpan == null || !CaptureMessageContent)
            return;
        lock (_stepGate)
        {
            _nextStepInput = messages;
        }
    }

    /// <summary>
    /// 读取 External Agent 输出流中的一个更新：工具调用启动工具 span，对应的工具结果结束它；assistant 输出累积为当前 Step 的输出。
    /// Reads one update of an External Agent's output stream: a tool call starts a tool span and its result ends it; assistant output accumulates as the current step's output.
    /// </summary>
    public void ObserveExternalUpdate(AgentResponseUpdate update)
    {
        if (InvocationSpan is not { } invocation)
            return;
        lock (_stepGate)
        {
            foreach (var content in update.Contents)
            {
                switch (content)
                {
                    case FunctionCallContent call:
                        AddStepOutputLocked(call);
                        StartExternalToolLocked(_step ?? invocation, call);
                        break;
                    case FunctionResultContent result when _externalTools.Remove(result.CallId, out var tool):
                        if (CaptureMessageContent)
                            tool.SetTag(
                                AgwTelemetry.Attributes.ToolCallResult,
                                GenAIMessageSerializer.SerializeValue(result.Result)
                            );
                        tool.Stop();
                        break;
                    case TextContent
                    or TextReasoningContent when (update.Role ?? ChatRole.Assistant) == ChatRole.Assistant:
                        AddStepOutputLocked(content);
                        break;
                }
            }
        }
    }

    /// <summary>
    /// 一个需要人工决定的批次第一次登记：事件加在当前 Step span，没有 Step 时加在调用 span。
    /// A batch needing human decisions registered for the first time: the event goes on the current step span, or the invocation span without a step.
    /// </summary>
    public void RecordInteractionsRequested(InteractionBatch batch) =>
        AddRequestedEvent(
            batch.BatchId,
            batch.Items.Select(item => item.Identity.InteractionId).ToArray(),
            batch.Items.Select(item => InteractionKind(item.Request)).ToArray()
        );

    /// <summary>
    /// Agentflow 或 External Agent 的一个请求交给用户等待回答：没有批次，事件位置与批次相同。
    /// One Agentflow or External Agent request handed to the user for an answer: it has no batch, and the event goes where a batch's would.
    /// </summary>
    public void RecordInteractionRequested(InteractionRequest request) =>
        AddRequestedEvent(batchId: null, [request.InteractionId], [InteractionKind(request)]);

    private void AddRequestedEvent(string? batchId, string[] interactionIds, string[] kinds)
    {
        if (InvocationSpan is not { } invocation)
            return;
        Activity target;
        lock (_stepGate)
        {
            target = _step ?? invocation;
        }
        var tags = new ActivityTagsCollection
        {
            { AgwTelemetry.Attributes.InteractionIds, interactionIds },
            { AgwTelemetry.Attributes.InteractionKinds, kinds },
        };
        if (batchId != null)
            tags.Add(AgwTelemetry.Attributes.InteractionBatchId, batchId);
        target.AddEvent(new ActivityEvent(AgwTelemetry.Events.HumanInteractionRequested, tags: tags));
    }

    /// <summary>
    /// 执行读取回答并标记为已使用：事件加在调用 span。
    /// The execution read the answers and marked them consumed: the event goes on the invocation span.
    /// </summary>
    public void RecordInteractionsAnswered(IReadOnlyCollection<string> interactionIds) =>
        InvocationSpan?.AddEvent(
            new ActivityEvent(
                AgwTelemetry.Events.HumanInteractionAnswered,
                tags: new ActivityTagsCollection
                {
                    { AgwTelemetry.Attributes.InteractionIds, interactionIds.ToArray() },
                }
            )
        );

    /// <summary>
    /// Steer 输入送达：事件加在 stepIndex 对应的 Step span，与 steer-delivered 消息的 stepIndex 相同。
    /// A Steer input was delivered: the event goes on the step span of stepIndex, matching the steer-delivered message's stepIndex.
    /// </summary>
    public void RecordSteerDelivered(Guid steerId, int stepIndex) =>
        EnsureStep(stepIndex)
            ?.AddEvent(
                new ActivityEvent(
                    AgwTelemetry.Events.SteerDelivered,
                    tags: new ActivityTagsCollection { { AgwTelemetry.Attributes.SteerId, steerId.ToString("D") } }
                )
            );

    /// <summary>
    /// 没有送达的 Steer 输入交还客户端。交还发生在调用 span 结束之后，所以记录为它的一个子 span。
    /// Undelivered Steer inputs went back to the client. This happens after the invocation span ended, so it is recorded as a child span of it.
    /// </summary>
    public void RecordSteerReturned(IReadOnlyList<Guid> steerIds, string turnStatus)
    {
        if (InvocationSpan is not { } invocation || steerIds.Count == 0)
            return;
        using var returned = ExecutionActivities.StartSteerReturned(invocation);
        returned?.SetTag(AgwTelemetry.Attributes.SteerId, steerIds.Select(id => id.ToString("D")).ToArray());
        returned?.SetTag(AgwTelemetry.Attributes.TurnStatus, turnStatus);
    }

    private static string InteractionKind(InteractionRequest request) =>
        request switch
        {
            ToolApprovalInteraction => "tool-approval",
            WorkflowGateInteraction => "workflow-gate",
            UserInputInteraction => "user-input",
            _ => request.GetType().Name,
        };

    /// <summary>
    /// 写入 External Agent 的 provider session id。
    /// Records the External Agent's provider session id.
    /// </summary>
    public void SetProviderSession(string providerSessionId) =>
        InvocationSpan?.SetTag(AgwTelemetry.Attributes.ProviderSessionId, providerSessionId);

    private void StartExternalToolLocked(Activity parent, FunctionCallContent call)
    {
        var tool = ExecutionActivities.StartTool(parent, call.Name, call.CallId, description: null, _conversationId);
        if (tool == null)
            return;
        if (CaptureMessageContent)
            tool.SetTag(
                AgwTelemetry.Attributes.ToolCallArguments,
                GenAIMessageSerializer.SerializeValue(call.Arguments)
            );
        _externalTools[call.CallId] = tool;
    }

    private void AddStepOutputLocked(AIContent content)
    {
        if (_step == null || !CaptureMessageContent)
            return;
        _stepOutput ??= [];
        // 流式文本按片段到达，相邻的同类文本合并为一段。
        // Streamed text arrives in pieces; adjacent text of the same kind merges into one part.
        switch (content, _stepOutput.LastOrDefault())
        {
            case (TextContent text, TextContent last):
                _stepOutput[^1] = new TextContent(last.Text + text.Text);
                break;
            case (TextReasoningContent reasoning, TextReasoningContent last):
                _stepOutput[^1] = new TextReasoningContent(last.Text + reasoning.Text);
                break;
            default:
                _stepOutput.Add(content);
                break;
        }
    }

    /// <summary>
    /// 返回当前序号的 Step span；序号为 0 时返回调用 span；这个序号的 span 已经结束时启动 agw.step.resumed = true 的同序号 span。
    /// Returns the step span of the current index; index 0 returns the invocation span; when that index's span already ended, a step span with agw.step.resumed = true starts.
    /// </summary>
    public Activity? EnsureStep(int stepIndex)
    {
        if (InvocationSpan is not { } invocation)
            return null;
        if (stepIndex == 0)
            return invocation;
        lock (_stepGate)
        {
            if (_step != null && _stepIndex == stepIndex)
                return _step;
            EndStepLocked();
            _step = ExecutionActivities.StartStep(invocation, stepIndex, resumed: true);
            _stepIndex = stepIndex;
            return _step;
        }
    }

    /// <summary>
    /// Agent 的一次运行结束（完成、停在人工交互或失败）：结束当前 Step span。
    /// One Agent run ended (completed, stopped at a human interaction or failed): ends the current step span.
    /// </summary>
    public void EndRun()
    {
        lock (_stepGate)
        {
            foreach (var tool in _externalTools.Values)
            {
                tool.SetTag(AgwTelemetry.Attributes.ToolOutcome, ToolOutcomeNoResult);
                tool.Stop();
            }
            _externalTools.Clear();
            EndStepLocked();
        }
    }

    private void EndStepLocked()
    {
        if (_step != null && _stepOutput is { Count: > 0 })
            _step.SetTag(
                AgwTelemetry.Attributes.OutputMessages,
                GenAIMessageSerializer.Serialize([new ChatMessage(ChatRole.Assistant, _stepOutput)])
            );
        _stepOutput = null;
        _step?.Stop();
        _step = null;
    }

    /// <summary>
    /// 结束调用 span：先结束仍在运行的 Step span，再写入结局与失败信息；只结束一次。
    /// Ends the invocation span: first ends a running step span, then records the outcome and failure; it ends once.
    /// </summary>
    public void EndInvocation(string? outcome, Exception? failure) =>
        EndInvocation(new InvocationEnd(outcome, failure?.GetType().FullName, failure?.Message));

    private void EndInvocation(InvocationEnd end)
    {
        if (InvocationSpan is not { } span || Interlocked.Exchange(ref _ended, 1) != 0)
            return;
        EndRun();
        _supersteps?.End();
        if (end.Outcome != null)
            span.SetTag(AgwTelemetry.Attributes.SegmentOutcome, end.Outcome);
        if (end.ErrorType != null)
        {
            span.SetStatus(ActivityStatusCode.Error, end.ErrorDescription);
            span.SetTag(AgwTelemetry.Attributes.ErrorType, end.ErrorType);
        }
        span.Stop();
    }

    /// <summary>
    /// 包装 Segment 的消息流：结束时按照 scope.Outcome 写入结局与 assistant 输出并结束 Segment span；异常或报告的失败为 failed，取消（包括取消后正常结束的流）与提前停止为 cancelled。
    /// Wraps a segment's message stream: at the end it records the outcome from scope.Outcome and the assistant output, then ends the segment span; an exception or a reported failure is failed, cancellation (including a stream that ends normally after cancellation) or an early stop is cancelled.
    /// </summary>
    public static IAsyncEnumerable<AgwMessage> RunSegment(
        ExecutionScope scope,
        IAsyncEnumerable<AgwMessage> source,
        CancellationToken cancellationToken = default
    )
    {
        var telemetry = scope.Telemetry;
        var output = telemetry.InvocationSpan != null && telemetry.CaptureMessageContent ? new StringBuilder() : null;
        return TrackInvocation(
            telemetry,
            source,
            message =>
            {
                if (output == null || message.Role != AiRole.Assistant)
                    return;
                foreach (var text in message.Contents.OfType<AgwTextContent>())
                    output.Append(text.Content);
            },
            () =>
            {
                if (output is { Length: > 0 })
                    telemetry.RecordInvocationOutput([new ChatMessage(ChatRole.Assistant, output.ToString())]);
                // Agentflow 在中断时停止读取 Workflow 事件，流正常结束；Workflow 错误作为 Failed 结局报告。
                // An interrupted Agentflow stops reading Workflow events and its stream ends normally; a Workflow error is reported as a Failed outcome.
                if (cancellationToken.IsCancellationRequested)
                    return new InvocationEnd(OutcomeCancelled);
                return scope.Outcome switch
                {
                    { Status: TurnOutcomeStatus.WaitingForHuman } => new InvocationEnd(OutcomeWaitingForHuman),
                    { Status: TurnOutcomeStatus.Failed } failed => new InvocationEnd(
                        OutcomeFailed,
                        ReportedFailureType,
                        failed.ErrorMessage
                    ),
                    _ => new InvocationEnd(OutcomeCompleted),
                };
            },
            recordsOutcome: true,
            cancellationToken
        );
    }

    /// <summary>
    /// 包装后台 Agent 或节点的输出流：结束时写入 Agent 的响应消息并结束调用 span；异常写入失败状态。
    /// Wraps the output stream of a background Agent or node: at the end it records the Agent's response messages and ends the invocation span; an exception records the failure.
    /// </summary>
    public static IAsyncEnumerable<AgentResponseUpdate> RunAgent(
        ExecutionScope scope,
        IAsyncEnumerable<AgentResponseUpdate> source,
        CancellationToken cancellationToken = default
    )
    {
        var telemetry = scope.Telemetry;
        var updates =
            telemetry.InvocationSpan != null && telemetry.CaptureMessageContent
                ? new List<AgentResponseUpdate>()
                : null;
        return TrackInvocation(
            telemetry,
            source,
            update => updates?.Add(update),
            () =>
            {
                if (updates != null)
                    telemetry.RecordInvocationOutput(updates.ToAgentResponse().Messages);
                return new InvocationEnd(Outcome: null);
            },
            recordsOutcome: false,
            cancellationToken
        );
    }

    private static async IAsyncEnumerable<T> TrackInvocation<T>(
        ExecutionTelemetry telemetry,
        IAsyncEnumerable<T> source,
        Action<T> observe,
        Func<InvocationEnd> complete,
        bool recordsOutcome,
        [EnumeratorCancellation] CancellationToken cancellationToken
    )
    {
        var ended = false;
        await using var enumerator = source.GetAsyncEnumerator(cancellationToken);
        try
        {
            while (true)
            {
                bool moved;
                try
                {
                    moved = await enumerator.MoveNextAsync().ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    ended = true;
                    telemetry.EndInvocation(recordsOutcome ? OutcomeCancelled : null, null);
                    throw;
                }
                catch (Exception exception)
                {
                    ended = true;
                    telemetry.EndInvocation(recordsOutcome ? OutcomeFailed : null, exception);
                    throw;
                }
                if (!moved)
                    break;
                observe(enumerator.Current);
                yield return enumerator.Current;
            }

            ended = true;
            telemetry.EndInvocation(complete());
        }
        finally
        {
            if (!ended)
                telemetry.EndInvocation(recordsOutcome ? OutcomeCancelled : null, null);
        }
    }

    /// <summary>
    /// 调用 span 的结局；ErrorType 不为空时 span 状态为 Error。
    /// The ending of an invocation span; a non-null ErrorType sets the span status to Error.
    /// </summary>
    private readonly record struct InvocationEnd(
        string? Outcome,
        string? ErrorType = null,
        string? ErrorDescription = null
    );
}
