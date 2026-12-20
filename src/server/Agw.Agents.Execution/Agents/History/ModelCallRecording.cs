using Agw.Agents.Execution.Context;
using Agw.Shared.Exceptions;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Agents.History;

internal enum ModelCallState
{
    Created,
    Preparing,
    Prepared,
    Started,
    Completed,
    Aborted,
}

/// <summary>
/// 一次模型请求的历史登记。输入和附件属于发出请求之前的 Step，响应属于新 Step。
/// History for one model request. Inputs and attachments belong to the preceding Step, responses to the new Step.
/// </summary>
internal sealed class ModelCallRecording
{
    internal const string LocalHistoryConversationId = "_agent_local_chat_history";
    private readonly Lock _gate = new();
    private readonly ExecutionScope? _scope;
    private readonly ILogger _logger;

    internal ModelCallRecording(HistoryRecording recording, AgentSession session, ExecutionScope? scope, ILogger logger)
    {
        Recording = recording;
        Session = session;
        _scope = scope;
        _logger = logger;
        InputStepIndex = scope?.StepIndex;
    }

    internal HistoryRecording Recording { get; }
    internal AgentSession Session { get; }
    internal int? InputStepIndex { get; }
    internal int? ResponseStepIndex { get; private set; }
    internal ModelCallState State { get; private set; }

    internal void ValidateOptions(ChatOptions? options)
    {
        var sessionId = Session.GetService<ChatClientAgentSession>()?.ConversationId;
        if (IsRemote(sessionId) || IsRemote(options?.ConversationId))
            throw Failure("Provider-managed conversation history conflicts with Agw local history.");
        if (options?.AllowBackgroundResponses == true || options?.ContinuationToken != null)
            throw Failure("Background responses and continuation tokens bypass Agw local history.");
        if (options?.AdditionalProperties?.Contains<ChatHistoryProvider>() == true)
            throw Failure("Overriding the Agw chat history provider is not supported.");

        static bool IsRemote(string? id) => !string.IsNullOrEmpty(id) && id != LocalHistoryConversationId;
    }

    internal void BeginPreparation() => Transition(ModelCallState.Created, ModelCallState.Preparing);

    internal void FinishPreparation() => Transition(ModelCallState.Preparing, ModelCallState.Prepared);

    internal void RequirePrepared()
    {
        lock (_gate)
            Require(ModelCallState.Prepared);
    }

    internal ValueTask WriteAttachmentsAsync(IReadOnlyList<ChatMessage> messages, CancellationToken cancellationToken)
    {
        RequirePrepared();
        return Recording.WriteMessagesAsync(messages, InputStepIndex, cancellationToken);
    }

    internal void Start()
    {
        lock (_gate)
        {
            Require(ModelCallState.Prepared);
            ResponseStepIndex = _scope?.AdvanceStep();
            State = ModelCallState.Started;
            Recording.MarkFirstModelCall();
        }
    }

    internal void RequireStarted()
    {
        lock (_gate)
            Require(ModelCallState.Started);
    }

    internal void Complete() => Transition(ModelCallState.Started, ModelCallState.Completed);

    private void Transition(ModelCallState expected, ModelCallState next)
    {
        lock (_gate)
        {
            Require(expected);
            State = next;
        }
    }

    internal void Close()
    {
        lock (_gate)
        {
            if (State != ModelCallState.Completed)
                State = ModelCallState.Aborted;
            Recording.EndModelCall(this);
        }
    }

    private void Require(ModelCallState expected)
    {
        if (!ReferenceEquals(Recording.CurrentCall, this) || !ReferenceEquals(ExecutionScope.Current, _scope))
            throw Failure("The model call no longer belongs to this execution.");
        if (State != expected)
            throw Failure($"Model call requires state {expected}, current state is {State}.");
        if (_scope?.StepIndex != (expected == ModelCallState.Started ? ResponseStepIndex : InputStepIndex))
            throw Failure("The execution Step changed during the model call.");
    }

    internal AgwException Failure(string reason)
    {
        _logger.LogError(
            "Model history failure for agent {AgentId}, turn {TurnId}, execution {ExecutionId}, input Step {InputStepIndex}, response Step {ResponseStepIndex}, state {ModelCallState}: {FailureReason}",
            _scope?.Context.AgentId,
            _scope?.Context.TurnId,
            _scope?.ExecutionId,
            InputStepIndex,
            ResponseStepIndex,
            State,
            reason
        );
        return new AgwException(ErrorCodes.AgentExecutionFailed, reason);
    }
}
