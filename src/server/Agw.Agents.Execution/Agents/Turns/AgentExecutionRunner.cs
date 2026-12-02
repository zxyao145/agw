using System.Runtime.CompilerServices;
using System.Text.Json;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Agents.Contracts;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Agents.Sessions;
using Agw.Agents.Execution.Agents.Tools;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.Diagnostics;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.HumanInteraction.Durable.Contracts;
using Agw.Agents.Execution.HumanInteraction.Infrastructure.Maf;
using Agw.Agents.Execution.HumanInteraction.InProcess;
using Agw.Agents.Execution.Outbound.Durable;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Steering;
using Agw.Agents.Execution.Summaries;
using Agw.Agents.Execution.Turns;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Exceptions;
using Agw.Shared.Utils;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Agents.Turns;

internal sealed class AgentExecutionRunner
{
    private readonly AgentSessionStateStore? _sessionStateStore;
    private readonly IAgentRuntimeFactory? _runtimeFactory;
    private readonly ILogger _logger;

    public AgentExecutionRunner(
        AgentSessionStateStore? sessionStateStore,
        IAgentRuntimeFactory? runtimeFactory,
        ILogger logger
    )
    {
        _sessionStateStore = sessionStateStore;
        _runtimeFactory = runtimeFactory;
        _logger = logger;
    }

    internal AgentExecution Start(
        ExecutionScope scope,
        AgentRuntime runtime,
        AgentExecutionInput input,
        CancellationToken cancellationToken
    )
    {
        var completion = new TaskCompletionSource<AgentExecutionResult>(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        return new AgentExecution(
            scope.RunStreaming(RunAsync(scope, runtime, input, completion, cancellationToken)),
            completion.Task
        );
    }

    private async IAsyncEnumerable<AgwMessage> RunAsync(
        ExecutionScope scope,
        AgentRuntime runtime,
        AgentExecutionInput input,
        TaskCompletionSource<AgentExecutionResult> completion,
        [EnumeratorCancellation] CancellationToken cancellationToken
    )
    {
        AgentExecutionResult? result = null;
        IAsyncEnumerator<AgwMessage>? stream = null;
        try
        {
            LogExecutionState(scope, runtime, input.ResolvedInteractions is { Count: > 0 } ? "resumed" : "started");
            stream = ExecuteAsync(scope, runtime, input, value => result = value, cancellationToken)
                .GetAsyncEnumerator(cancellationToken);
            while (true)
            {
                bool hasNext;
                try
                {
                    hasNext = await stream.MoveNextAsync().ConfigureAwait(false);
                }
                catch (OperationCanceledException exception)
                {
                    completion.TrySetCanceled(exception.CancellationToken);
                    throw;
                }
                catch (Exception exception)
                {
                    completion.TrySetException(exception);
                    _ = completion.Task.Exception;
                    throw;
                }

                if (!hasNext)
                    break;
                yield return stream.Current;
            }
            LogExecutionState(scope, runtime, result!.Status.ToString());
            completion.TrySetResult(result);
        }
        finally
        {
            completion.TrySetCanceled(cancellationToken);
            if (stream != null)
                await stream.DisposeAsync().ConfigureAwait(false);
        }
    }

    private void LogExecutionState(ExecutionScope scope, AgentRuntime runtime, string status) =>
        _logger.LogInformation(
            "Execution {ExecutionId} on turn {TurnId} at node {NodePath} for engine {Engine} entered {ExecutionStatus}.",
            scope.ExecutionId,
            scope.Context.TurnId,
            scope.Context.Node?.NodePath,
            runtime.EngineKind,
            status
        );

    private async IAsyncEnumerable<AgwMessage> ExecuteAsync(
        ExecutionScope scope,
        AgentRuntime runtime,
        AgentExecutionInput input,
        Action<AgentExecutionResult> complete,
        [EnumeratorCancellation] CancellationToken cancellationToken
    )
    {
        new MafPermissionState(scope.Permissions).Register(runtime.Session);
        if (!string.IsNullOrWhiteSpace(input.RequestedMode))
        {
            var factory = _runtimeFactory ?? throw new AgwException(ErrorCodes.AgentExecutionFailed);
            await factory.SetModeAsync(runtime, input.RequestedMode, cancellationToken).ConfigureAwait(false);
        }

        if (runtime.Agent.GetService<AgentModeProvider>() is { } modeProvider && scope.Context.AgentId is { } agentId)
        {
            yield return await CreateModeStatusMessageAsync(
                    modeProvider,
                    runtime.Session,
                    agentId,
                    scope.Context.Node == null ? null : scope.Context.TurnTargetId,
                    scope.Context.Node?.NodePath,
                    cancellationToken
                )
                .ConfigureAwait(false);
        }

        if (input.RestoredWait is { } checkpoint)
        {
            var batch = RestoreInteractionBatch(scope, checkpoint);
            await scope
                .Interactions.RegisterBatchAsync(batch, scope.Permissions.Current, cancellationToken)
                .ConfigureAwait(false);
            await SaveCheckpointAsync(scope, runtime, TurnCheckpointKind.AwaitingInput, cancellationToken)
                .ConfigureAwait(false);
            var interactionIds = batch.Items.Select(item => item.Request.InteractionId).ToArray();
            LogExecutionState(scope, runtime, "waiting_for_human");
            if (scope.Output is not DurableEventSink && scope.ObserveInteractionWaitAsync is { } observe)
                await observe(true, interactionIds, cancellationToken).ConfigureAwait(false);
            if (!await scope.Interactions.WaitForAnswersAsync(batch.BatchId, cancellationToken).ConfigureAwait(false))
            {
                complete(
                    new AgentExecutionResult(
                        AgentExecutionStatus.WaitingForHuman,
                        [],
                        batch.Items.Select(item => item.Request).ToArray()
                    )
                );
                yield break;
            }
            if (scope.ObserveInteractionWaitAsync is { } resumed)
                await resumed(false, interactionIds, cancellationToken).ConfigureAwait(false);
            LogExecutionState(scope, runtime, "resumed");
            input = input with
            {
                ResolvedInteractions = scope
                    .Interactions.Snapshot()
                    .Entries.Where(entry => entry.BatchId == batch.BatchId)
                    .Select(entry => new DurableResolvedInteraction(entry.Request, entry.Response!)
                    {
                        ResumeUnitId = entry.BatchId,
                        PermissionMode = entry.PermissionMode,
                    })
                    .ToArray(),
            };
        }

        var replySession = runtime.Session as IUserReplyAwaitingSession;
        var replyAgent = runtime.Agent.GetService<IUserReplyAwaitingAgent>();
        if (
            replySession?.ReplyRecord is { } previous
            && previous.ExecutionId != scope.ExecutionId
            && replyAgent != null
        )
            await replyAgent.AbandonUserReplyAsync(runtime.Session).ConfigureAwait(false);
        var cancelledReply = replySession?.ReplyRecord is { } pendingReply
            ? input.ResolvedInteractions?.SingleOrDefault(item =>
                item.Request is UserInputInteraction { InputKind: AgentUserReply.InputKind }
                && item.Request.Source.CallId == pendingReply.CallId
            )
            : null;
        if (
            cancelledReply?.Response is UserInputResponse { Cancelled: true }
            && replySession?.ReplyRecord != null
            && replyAgent != null
        )
        {
            await replyAgent.AbandonUserReplyAsync(runtime.Session).ConfigureAwait(false);
            await SaveRuntimeSessionAsync(runtime, cancellationToken).ConfigureAwait(false);
            await scope
                .Interactions.MarkConsumedAsync([cancelledReply.Request.InteractionId], cancellationToken)
                .ConfigureAwait(false);
            await SaveCheckpointAsync(
                    scope,
                    runtime,
                    TurnCheckpointKind.TurnCompleted,
                    cancellationToken,
                    cancelledReply.ResumeUnitId
                )
                .ConfigureAwait(false);
            complete(new AgentExecutionResult(AgentExecutionStatus.Completed, [], []));
            yield break;
        }

        var requestMessages = await CreateRequestMessagesAsync(scope, input, runtime, replySession, cancellationToken)
            .ConfigureAwait(false);
        scope.Telemetry.RecordInvocationInput(requestMessages);
        var waiting = false;
        try
        {
            await foreach (
                var message in RunStepsAsync(
                    scope,
                    runtime,
                    input,
                    requestMessages,
                    result =>
                    {
                        waiting = result.Status == AgentExecutionStatus.WaitingForHuman;
                        complete(result);
                    },
                    cancellationToken
                )
            )
                yield return message;
        }
        finally
        {
            if (
                !waiting
                && replySession?.ReplyRecord != null
                && replyAgent != null
                && scope.Context.Provider == ExecutionProvider.InProcess
            )
                await replyAgent.AbandonUserReplyAsync(runtime.Session).ConfigureAwait(false);
            await SaveRuntimeSessionAsync(runtime, CancellationToken.None).ConfigureAwait(false);
        }
    }

    internal static async ValueTask<AgwMessage> CreateModeStatusMessageAsync(
        AgentModeProvider modeProvider,
        AgentSession session,
        Guid agentId,
        Guid? agentflowId,
        string? nodePath,
        CancellationToken cancellationToken
    )
    {
        var properties = new AdditionalPropertiesDictionary
        {
            ["type"] = AgwMessageTypes.ModeStatus,
            ["agentId"] = agentId.ToString("D"),
            ["mode"] = await modeProvider.GetModeAsync(session, cancellationToken).ConfigureAwait(false),
        };
        if (agentflowId is { } flowId && nodePath is not null)
        {
            properties["agentflowId"] = flowId.ToString("D");
            properties["nodePath"] = nodePath;
            properties["pending"] = false;
        }

        return new AgwMessage(
            Guid.CreateVersion7().ToString("N"),
            Constants.DefaultAgentAuthor,
            AiRole.System,
            [],
            properties
        );
    }

    private static InteractionBatch RestoreInteractionBatch(ExecutionScope scope, AgentTurnCheckpoint checkpoint)
    {
        var savedIds = checkpoint.PendingInteractions.ToDictionary(item => item.InteractionId, StringComparer.Ordinal);
        var scopeId = scope.Context.Node?.ProviderScopeId ?? InteractionIdentity.StandaloneNodeId;
        var items = checkpoint
            .PendingRequests.Select(pending =>
            {
                var saved = savedIds[pending.Request.InteractionId];
                var source = pending.Request.Source with { ExecutionId = scope.ExecutionId, ProviderScopeId = scopeId };
                var interactionId = InteractionIdentity.ForProviderRequest(
                    scope.ExecutionId,
                    scopeId,
                    saved.ProviderRequestId
                );
                InteractionRequest request = pending.Request switch
                {
                    UserInputInteraction input => scope.InteractionRequests?.Register(
                        saved.ProviderRequestId,
                        new UserInputRequest(input.InputKind, input.Prompt, input.Payload)
                        {
                            Source = source,
                            Arguments = input.Arguments,
                        }
                    ) ?? throw new AgwException(ErrorCodes.ExecutionContextMissing),
                    ToolApprovalInteraction approval => approval with
                    {
                        InteractionId = interactionId,
                        Source = source,
                    },
                    _ => throw new AgwException(
                        ErrorCodes.DurableExecutionConflict,
                        "The stored interaction cannot be restored in an Agent."
                    ),
                };
                return new InteractionBatchItem(
                    saved with
                    {
                        InteractionId = request.InteractionId,
                        TurnId = scope.Context.TurnId,
                        ExecutionId = scope.ExecutionId,
                    },
                    request
                );
            })
            .ToArray();
        if (items.Length == 0)
            throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                "The stored Agent checkpoint has no pending request."
            );
        return new InteractionBatch(
            InteractionIdentity.ForBatch(
                scope.ExecutionId,
                scopeId,
                items.Select(item => item.Identity.ProviderRequestId)
            ),
            items
        );
    }

    private async Task<IReadOnlyList<ChatMessage>> CreateRequestMessagesAsync(
        ExecutionScope scope,
        AgentExecutionInput input,
        AgentRuntime runtime,
        IUserReplyAwaitingSession? replySession,
        CancellationToken cancellationToken
    )
    {
        if (input.ResolvedInteractions == null)
            return input.RequestMessages;
        if (replySession?.ReplyRecord is { } reply)
        {
            var resolved =
                input.ResolvedInteractions.SingleOrDefault(item =>
                    item.Request is UserInputInteraction { InputKind: AgentUserReply.InputKind }
                    && item.Request.Source.CallId == reply.CallId
                ) ?? throw new AgwException(ErrorCodes.DurableExecutionConflict, "The stored A2A reply is missing.");
            var message = AgentUserReply.ReadAnswer(resolved.Response);
            var messageId = resolved.ReplyMessageId ?? Guid.CreateVersion7().ToString("N");
            replySession.ReplyRecord = reply with { ReplyMessageId = messageId };
            if (scope.WriteGuard is { } guard)
            {
                if (resolved.ReplyMessageId == null)
                    await guard
                        .RunAsync(
                            async (services, token) =>
                            {
                                await services
                                    .GetRequiredService<DurableExecutionStore>()
                                    .AddPendingAsync(
                                        scope.Context.TurnId,
                                        [
                                            new DurablePendingInteraction(
                                                resolved.Request,
                                                resolved.ResumeUnitId,
                                                resolved.PermissionMode,
                                                messageId
                                            ),
                                        ],
                                        token
                                    )
                                    .ConfigureAwait(false);
                                return true;
                            },
                            cancellationToken
                        )
                        .ConfigureAwait(false);
                else if (runtime.Agent.GetService<IUserReplyAwaitingAgent>() is { } replyAgent)
                    await replyAgent.ReconcileUserReplyAsync(runtime.Session, cancellationToken).ConfigureAwait(false);
            }
            await SaveRuntimeSessionAsync(runtime, cancellationToken).ConfigureAwait(false);
            return [message];
        }
        return [CreateApprovalResponseMessage(input.ResolvedInteractions, scope.Permissions.Current, runtime.Session)];
    }

    private Task SaveRuntimeSessionAsync(AgentRuntime runtime, CancellationToken cancellationToken) =>
        runtime.SessionStateScope != null && _sessionStateStore != null
            ? _sessionStateStore.SaveAsync(
                runtime.EngineKind,
                runtime.SessionStateScope,
                runtime.Agent,
                runtime.Session,
                cancellationToken
            )
            : Task.CompletedTask;

    /// <summary>
    /// 逐个 Step 推进：Agent 管线交出的人工审批批次登记到待处理集合，回答齐全后继续同一个 Step；集合不在进程内等待时结束本 Segment。全部完成后写出工具状态快照与 Result。
    /// Advances Step by Step: the human approval batch handed out by the Agent pipeline is registered in the pending set and the same Step continues once fully answered; when the set does not wait in process the segment ends. Completion writes the tool state snapshots and the Result.
    /// </summary>
    private async IAsyncEnumerable<AgwMessage> RunStepsAsync(
        ExecutionScope scope,
        AgentRuntime runtime,
        AgentExecutionInput input,
        IReadOnlyList<ChatMessage> requestMessages,
        Action<AgentExecutionResult> complete,
        [EnumeratorCancellation] CancellationToken cancellationToken
    )
    {
        var turnPersistence = new ToolTurnPersistence(
            runtime.Agent,
            runtime.Session,
            (messages, token) => PersistToolBlockMessagesAsync(runtime, messages, token)
        );
        try
        {
            IEnumerable<ChatMessage> currentRequestMessages = requestMessages;
            IReadOnlyList<ChatMessage> finalResponseMessages = [];
            var resumedIds = input
                .ResolvedInteractions?.Select(item => item.Request.InteractionId)
                .ToHashSet(StringComparer.Ordinal);
            IReadOnlyCollection<string> answered =
                resumedIds == null
                    ? []
                    : scope
                        .Interactions.Snapshot()
                        .Entries.Where(entry =>
                            entry.Status == PendingInteractionStatus.Answered
                            && resumedIds.Contains(entry.Identity.InteractionId)
                        )
                        .Select(entry => entry.Identity.InteractionId)
                        .ToArray();
            var declinedBatches = 0;
            var runOptions = ExecutionRunOptions.With(input.HostOptions, scope.Context);
            while (true)
            {
                var approvals = new List<ToolApprovalRequestContent>();
                var responseUpdates = new List<AgentResponseUpdate>();
                await foreach (
                    var update in runtime.Agent.RunStreamingAsync(
                        currentRequestMessages,
                        runtime.Session,
                        runOptions,
                        cancellationToken
                    )
                )
                {
                    // 外部引擎在运行中接收的 Steer 输入：向客户端写出用户消息与 steer-delivered，不计入本次响应。
                    // A Steer input the external engine accepted mid-run: the user message and steer-delivered go to the client and stay out of this response.
                    if (SteerDelivery.GetDeliveredEntry(update) is { } steered)
                    {
                        scope.Telemetry.RecordSteerDelivered(steered.SteerId, scope.StepIndex);
                        yield return SteerMessages.CreateUserMessage(scope, steered);
                        yield return SteerMessages.CreateDelivered(scope, steered, scope.StepIndex);
                        SteerMetrics.RecordInProcessTerminal(scope, steered, SteerTerminalOutcome.Delivered);
                        continue;
                    }
                    turnPersistence.Record(ToolStateSnapshots.ToMessage(update));
                    responseUpdates.Add(update);
                    approvals.AddRange(update.Contents.OfType<ToolApprovalRequestContent>());

                    var aiMessage = update.ToAiMessage();
                    if (aiMessage?.Contents.Count > 0)
                    {
                        yield return aiMessage;
                    }
                }
                finalResponseMessages = responseUpdates.ToAgentResponse().Messages.ToList();

                // 上一批回答对应的调用已经在本 Step 产生结果。
                // The calls answered by the previous batch produced their results in this Step.
                if (answered.Count > 0)
                {
                    await scope.Interactions.MarkConsumedAsync(answered, cancellationToken).ConfigureAwait(false);
                    answered = [];
                }
                if (approvals.Count == 0)
                {
                    if (
                        runtime.Session is IUserReplyAwaitingSession { AwaitingUserReply: true } remote
                        && (
                            scope.InteractionChannel
                            is InProcessInteractionSession
                                or ResolvedHumanInteractionChannel { AllowsInteraction: true }
                        )
                    )
                    {
                        var reply = await RequestA2AUserReplyAsync(
                                scope,
                                runtime,
                                remote,
                                input.ResolvedInteractions,
                                cancellationToken
                            )
                            .ConfigureAwait(false);
                        if (reply.Pending is { } pendingReply)
                        {
                            complete(
                                new AgentExecutionResult(AgentExecutionStatus.WaitingForHuman, [], [pendingReply])
                            );
                            yield break;
                        }
                        if (reply.Answer == null)
                            break;
                        currentRequestMessages = [reply.Answer];
                        answered = reply.InteractionId == null ? [] : [reply.InteractionId];
                        continue;
                    }
                    // 模型不再请求工具：此时到达的 Steer 作为新的 Step 继续同一个 Turn，没有则关闭集合后结束。
                    // The model requests no more tools: Steer inputs that arrived meanwhile continue the same turn as a new Step; with none the inbox closes and the turn ends.
                    if (
                        scope.Steers is { } steers
                        && await steers.TakePendingOrCloseAsync(cancellationToken) is { Count: > 0 } late
                    )
                    {
                        currentRequestMessages = await SteerDelivery.DeliverAsync(scope, late, cancellationToken);
                        continue;
                    }
                    break;
                }

                var decision = await DecideBatchAsync(scope, runtime, approvals, cancellationToken)
                    .ConfigureAwait(false);
                if (decision.Waiting.Count > 0)
                {
                    await SaveCheckpointAsync(
                            scope,
                            runtime,
                            TurnCheckpointKind.AwaitingInput,
                            cancellationToken,
                            input.ResolvedInteractions?.FirstOrDefault()?.ResumeUnitId
                        )
                        .ConfigureAwait(false);
                    complete(new AgentExecutionResult(AgentExecutionStatus.WaitingForHuman, [], decision.Waiting));
                    yield break;
                }
                if (decision.Answered.Count == 0 && ++declinedBatches >= PendingInteractionSet.MaxToolApprovalRounds)
                {
                    throw new AgwException(
                        ErrorCodes.AgentExecutionFailed,
                        $"Tool approval exceeded the limit of {PendingInteractionSet.MaxToolApprovalRounds} rounds."
                    );
                }

                answered = decision.Answered;
                currentRequestMessages = [new ChatMessage(ChatRole.User, decision.Responses) { AuthorName = "human" }];
            }

            // 模型不再请求：在 Result 与终态之前保存 TurnCompleted，恢复时直接生成 Result。
            // The model made no further request: save TurnCompleted before the Result and terminal state so recovery only generates the Result.
            await SaveCheckpointAsync(scope, runtime, TurnCheckpointKind.TurnCompleted, cancellationToken)
                .ConfigureAwait(false);
            var stateSnapshots = await turnPersistence.CompleteAsync(CancellationToken.None).ConfigureAwait(false);
            foreach (var stateSnapshot in stateSnapshots)
            {
                if (stateSnapshot.ToAiMessage() is { } stateMessage)
                {
                    yield return stateMessage;
                }
            }

            var result = await CreateResultAsync(runtime, input.ResultInput, finalResponseMessages, cancellationToken)
                .ConfigureAwait(false);
            if (result?.ToAiMessage() is { } resultMessage)
            {
                yield return resultMessage;
                finalResponseMessages = [.. finalResponseMessages, result];
            }
            complete(new AgentExecutionResult(AgentExecutionStatus.Completed, finalResponseMessages, []));
        }
        finally
        {
            if (!turnPersistence.CompletionAttempted)
            {
                try
                {
                    await turnPersistence.CompleteAsync(CancellationToken.None).ConfigureAwait(false);
                }
                catch (Exception exception)
                {
                    _logger.LogError(exception, "Failed to persist Tool state while finalizing an Agent stream.");
                }
            }
        }
    }

    private async Task<A2AReplyDecision> RequestA2AUserReplyAsync(
        ExecutionScope scope,
        AgentRuntime runtime,
        IUserReplyAwaitingSession remote,
        IReadOnlyList<DurableResolvedInteraction>? previousAnswers,
        CancellationToken cancellationToken
    )
    {
        var request = AgentUserReply.CreateRequest(
            scope,
            scope.Context.Node?.NodeName ?? runtime.Agent.Name ?? "Agent",
            remote.QuestionMessage ?? string.Empty
        );
        remote.ReplyRecord = new UserReplyRecord
        {
            ExecutionId = scope.ExecutionId,
            CallId = request.Source.CallId!,
            StatusMessageId = remote.QuestionMessageId,
            StatusTime = remote.QuestionTime,
        };
        await SaveRuntimeSessionAsync(runtime, cancellationToken).ConfigureAwait(false);
        if (scope.InteractionChannel is InProcessInteractionSession session)
        {
            var response = await session.RequestAsync(request, cancellationToken).ConfigureAwait(false);
            if (response.Cancelled)
                return new A2AReplyDecision(null, null, null);
            remote.ReplyRecord = remote.ReplyRecord with { ReplyMessageId = Guid.CreateVersion7().ToString("N") };
            return new A2AReplyDecision(AgentUserReply.ReadAnswer(response), null, null);
        }

        var providerRequestId = request.Source.CallId!;
        var scopeId = request.Source.ProviderScopeId ?? InteractionIdentity.StandaloneNodeId;
        var interaction =
            scope.InteractionRequests?.Register(providerRequestId, request)
            ?? throw new AgwException(ErrorCodes.DurableExecutionConflict);
        var identity = new InteractionIdentity
        {
            InteractionId = interaction.InteractionId,
            TurnId = scope.Context.TurnId,
            ExecutionId = scope.ExecutionId,
            NodeId = request.Source.NodeId ?? InteractionIdentity.StandaloneNodeId,
            ActivationIndex = scope.Context.Node?.ActivationIndex ?? 0,
            StepIndex = scope.StepIndex,
            ProviderRequestId = providerRequestId,
            CallId = providerRequestId,
        };
        var batch = new InteractionBatch(
            InteractionIdentity.ForBatch(scope.ExecutionId, scopeId, [providerRequestId]),
            [new InteractionBatchItem(identity, interaction)]
        );
        await scope
            .Interactions.RegisterBatchAsync(batch, scope.Context.PermissionMode, cancellationToken)
            .ConfigureAwait(false);
        await SaveCheckpointAsync(
                scope,
                runtime,
                TurnCheckpointKind.AwaitingInput,
                cancellationToken,
                previousAnswers?.FirstOrDefault()?.ResumeUnitId
            )
            .ConfigureAwait(false);
        if (scope.Output is not DurableEventSink && scope.ObserveInteractionWaitAsync is { } observe)
            await observe(true, [interaction.InteractionId], cancellationToken).ConfigureAwait(false);
        return new A2AReplyDecision(null, interaction, null);
    }

    private sealed record A2AReplyDecision(ChatMessage? Answer, InteractionRequest? Pending, string? InteractionId);

    /// <summary>
    /// 在已提交历史的边界保存 Turn 存档；AwaitingInput 带上当前 Step 的待答请求身份，完整原始请求随会话保存在审批批次中。
    /// Saves the turn checkpoint at a committed history boundary; AwaitingInput carries the unanswered request identities of the current Step, and the complete original requests travel with the session in the approval batch.
    /// </summary>
    private static async Task SaveCheckpointAsync(
        ExecutionScope scope,
        AgentRuntime runtime,
        TurnCheckpointKind kind,
        CancellationToken cancellationToken,
        string? previousResumeUnitId = null
    )
    {
        if (scope.Checkpoints == null)
            return;
        var barrier =
            scope.History == null
                ? null
                : await scope.History.EnterBarrierAsync(cancellationToken).ConfigureAwait(false);
        await using (barrier)
        {
            var snapshot = scope.Interactions.Snapshot();
            var session = await runtime
                .Agent.SerializeSessionAsync(runtime.Session, cancellationToken: cancellationToken)
                .ConfigureAwait(false);
            var pending =
                kind == TurnCheckpointKind.AwaitingInput
                    ? snapshot
                        .Entries.Where(entry =>
                            entry.Status == PendingInteractionStatus.Pending
                            && entry.Identity.ExecutionId == scope.ExecutionId
                        )
                        .ToArray()
                    : [];
            var checkpoint = new AgentTurnCheckpoint(
                scope.Context.TurnId,
                scope.StepIndex,
                kind,
                scope.Interactions.GetApprovalRounds(scope.ExecutionId),
                JsonSerializer.Serialize(session),
                scope.History?.CommittedSequence ?? -1,
                pending.Select(entry => entry.Identity).ToArray()
            )
            {
                PendingRequests = pending
                    .Select(entry => new DurablePendingInteraction(entry.Request, entry.BatchId, entry.PermissionMode))
                    .ToArray(),
            };
            if (pending.Length > 0 && scope.Output is DurableEventSink sink)
            {
                var requests = checkpoint.PendingRequests;
                var status =
                    scope.Context.Node == null
                        ? null
                        : AgentExecutionStatusMessage.Create(
                            scope,
                            AgwAgentflowNodeStatus.Waiting,
                            requests.Select(item => item.Request.InteractionId).ToArray()
                        );
                await sink.CommitInteractionsAsync(
                        requests,
                        status,
                        async (services, token) =>
                        {
                            if (scope.Context.Node != null)
                                await services
                                    .GetRequiredService<DurableExecutionInstanceStore>()
                                    .SaveCheckpointAsync(
                                        scope.Context.TurnId,
                                        scope.ExecutionId,
                                        DurableExecutionJson.Serialize(checkpoint),
                                        token
                                    )
                                    .ConfigureAwait(false);
                            if (
                                previousResumeUnitId != null
                                && !requests.Any(item => item.ResumeUnitId == previousResumeUnitId)
                            )
                                await services
                                    .GetRequiredService<DurableExecutionStore>()
                                    .RemovePendingAsync(scope.Context.TurnId, previousResumeUnitId, token)
                                    .ConfigureAwait(false);
                        },
                        cancellationToken
                    )
                    .ConfigureAwait(false);
            }
            else
                await scope.Checkpoints.SaveAsync(checkpoint, cancellationToken).ConfigureAwait(false);
        }
    }

    /// <summary>
    /// 决定一个人工审批批次：决定来源可以就地给出回答；需要用户的请求作为一个批次登记，集合在进程内等待齐全或返回等待边界。
    /// Decides one human approval batch: the decision source may answer in place; requests that need a user are registered as one batch, and the set either waits in process until complete or returns a wait boundary.
    /// </summary>
    private async Task<BatchDecision> DecideBatchAsync(
        ExecutionScope scope,
        AgentRuntime runtime,
        IReadOnlyList<ToolApprovalRequestContent> approvals,
        CancellationToken cancellationToken
    )
    {
        var handler =
            scope.InteractionHandler
            ?? throw new AgwException(
                ErrorCodes.AgentExecutionFailed,
                "Tool approval requires an active interactive approval channel."
            );
        var scopeId = scope.Context.Node?.ProviderScopeId ?? InteractionIdentity.StandaloneNodeId;
        var nodeName = scope.Context.Node?.NodeName ?? runtime.Agent.Name;
        var requests = approvals
            .Select(approval =>
            {
                var request = MafApprovalAdapter.CreateRequest(
                    scope.ExecutionId,
                    approval,
                    scopeId,
                    nodeName,
                    scope.InteractionRequests
                );
                return scope.Context.Node is { } node
                    ? request with
                    {
                        Source = request.Source with
                        {
                            ExecutionId = scope.ExecutionId,
                            NodeId = node.NodeId,
                            NodePath = node.NodePath,
                            NodeName = node.NodeName,
                            ProviderScopeId = scopeId,
                        },
                    }
                    : request;
            })
            .ToArray();
        var answers = new Dictionary<string, InteractionResponse>(StringComparer.Ordinal);
        var pending = new List<InteractionBatchItem>();
        for (var index = 0; index < approvals.Count; index++)
        {
            var request = requests[index];
            var resolution = await handler.ResolveAsync(request, cancellationToken).ConfigureAwait(false);
            if (resolution is InteractionResolution.Resolved resolved)
            {
                answers[request.InteractionId] = resolved.Response;
                continue;
            }
            pending.Add(
                new InteractionBatchItem(
                    new InteractionIdentity
                    {
                        InteractionId = request.InteractionId,
                        TurnId = scope.Context.TurnId,
                        ExecutionId = scope.ExecutionId,
                        NodeId = request.Source.NodeId ?? InteractionIdentity.StandaloneNodeId,
                        ActivationIndex = scope.Context.Node?.ActivationIndex ?? 0,
                        StepIndex = scope.StepIndex,
                        ProviderRequestId = approvals[index].RequestId,
                        CallId = approvals[index].ToolCall.CallId,
                    },
                    request
                )
            );
        }

        if (pending.Count > 0)
        {
            var batch = new InteractionBatch(
                InteractionIdentity.ForBatch(
                    scope.ExecutionId,
                    scopeId,
                    approvals.Select(approval => approval.RequestId)
                ),
                pending
            );
            await scope
                .Interactions.RegisterBatchAsync(batch, scope.Context.PermissionMode, cancellationToken)
                .ConfigureAwait(false);
            if (scope.Context.Provider == ExecutionProvider.InProcess && scope.Context.Node != null)
                await SaveCheckpointAsync(scope, runtime, TurnCheckpointKind.AwaitingInput, cancellationToken)
                    .ConfigureAwait(false);
            var interactionIds = pending.Select(item => item.Identity.InteractionId).ToArray();
            LogExecutionState(scope, runtime, "waiting_for_human");
            if (scope.Output is not DurableEventSink && scope.ObserveInteractionWaitAsync is { } observe)
                await observe(true, interactionIds, cancellationToken).ConfigureAwait(false);
            if (!await scope.Interactions.WaitForAnswersAsync(batch.BatchId, cancellationToken).ConfigureAwait(false))
            {
                return new BatchDecision([], [], pending.Select(item => item.Request).ToArray());
            }
            if (scope.ObserveInteractionWaitAsync is { } resumed)
                await resumed(false, interactionIds, cancellationToken).ConfigureAwait(false);
            LogExecutionState(scope, runtime, "resumed");
            foreach (var entry in scope.Interactions.Snapshot().Entries.Where(entry => entry.BatchId == batch.BatchId))
            {
                answers[entry.Identity.InteractionId] = entry.Response!;
            }
        }

        var responses = new List<AIContent>(approvals.Count);
        for (var index = 0; index < approvals.Count; index++)
        {
            responses.Add(MafApprovalAdapter.CreateResponse(approvals[index], answers[requests[index].InteractionId]));
        }
        return new BatchDecision(responses, pending.Select(item => item.Identity.InteractionId).ToArray(), []);
    }

    /// <summary>
    /// 把已保存的人工回答还原为 MAF 工具审批响应消息。
    /// Restores the saved human answers as a MAF tool approval response message.
    /// </summary>
    private static ChatMessage CreateApprovalResponseMessage(
        IReadOnlyList<DurableResolvedInteraction> resolvedInteractions,
        AgwPermissionMode? permissionMode,
        AgentSession session
    )
    {
        if (resolvedInteractions.Count == 0)
        {
            throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                "A resumed Agent segment requires at least one persisted human response."
            );
        }

        var contents = new List<AIContent>(resolvedInteractions.Count);
        var batch = MafApprovalBatchAgent.ReadBatch(session);
        foreach (var resolved in resolvedInteractions)
        {
            var request = resolved.Request;
            var source = request.Source;
            if (
                string.IsNullOrWhiteSpace(source.ToolName)
                || string.IsNullOrWhiteSpace(source.CallId)
                || string.IsNullOrWhiteSpace(source.ProviderRequestId)
            )
                throw new AgwException(
                    ErrorCodes.DurableExecutionConflict,
                    "The interaction has no resumable tool identity."
                );
            ToolApprovalRequestContent approval;
            if (batch is null)
            {
                var argumentsPayload = request switch
                {
                    ToolApprovalInteraction tool => tool.Arguments,
                    UserInputInteraction userInput => userInput.Arguments ?? userInput.Payload,
                    _ => throw new AgwException(
                        ErrorCodes.DurableExecutionConflict,
                        "An Agent can only resume tool interactions."
                    ),
                };
                var arguments = argumentsPayload.HasValue
                    ? JsonUtil.Deserialize<Dictionary<string, object?>>(argumentsPayload.Value.GetRawText())
                    : null;
                approval = new ToolApprovalRequestContent(
                    source.ProviderRequestId,
                    new FunctionCallContent(source.CallId, source.ToolName, arguments)
                );
            }
            else
            {
                if (batch.ExecutionId != source.ExecutionId)
                    throw new AgwException(
                        ErrorCodes.DurableExecutionConflict,
                        "The interaction does not match its saved approval batch."
                    );
                var original = batch
                    .Items.SingleOrDefault(item =>
                        string.Equals(item.Request.RequestId, source.ProviderRequestId, StringComparison.Ordinal)
                    )
                    ?.Request;
                if (
                    original?.ToolCall is not FunctionCallContent call
                    || !string.Equals(call.CallId, source.CallId, StringComparison.Ordinal)
                    || !string.Equals(call.Name, source.ToolName, StringComparison.Ordinal)
                )
                    throw new AgwException(
                        ErrorCodes.DurableExecutionConflict,
                        "The interaction does not match its saved tool call."
                    );
                approval = original;
            }
            var decision = InteractionRules.ValidateAndNormalize(request, resolved.Response, permissionMode);
            contents.Add(MafApprovalAdapter.CreateResponse(approval, decision));
        }

        return new ChatMessage(ChatRole.User, contents) { AuthorName = "human" };
    }

    /// <summary>
    /// 一个人工审批批次的结果：交回 Agent 的原生响应、本批由用户回答的交互 ID，或需要等待的请求。
    /// The result of one human approval batch: native responses for the Agent, the interaction IDs answered by the user, or the requests still waiting.
    /// </summary>
    private sealed record BatchDecision(
        List<AIContent> Responses,
        IReadOnlyCollection<string> Answered,
        IReadOnlyList<InteractionRequest> Waiting
    );

    private static Task PersistToolBlockMessagesAsync(
        AgentRuntime runtime,
        IReadOnlyList<ChatMessage> messages,
        CancellationToken cancellationToken
    ) =>
        runtime.ConversationHistoryWriter == null || messages.Count == 0
            ? Task.CompletedTask
            : runtime.ConversationHistoryWriter.AppendAsync(
                runtime._projectId,
                runtime._contextId,
                messages,
                cancellationToken
            );

    /// <summary>
    /// 为启用摘要的 System Agent 生成 Result：配置了 ResponseSchema 时生成结构化结果，否则生成摘要。
    /// Creates the Result of a System Agent with summaries enabled: structured when a ResponseSchema is configured, a summary otherwise.
    /// </summary>
    private static async Task<ChatMessage?> CreateResultAsync(
        AgentRuntime runtime,
        AgwUserInput input,
        IReadOnlyList<ChatMessage> assistantMessages,
        CancellationToken cancellationToken
    )
    {
        if (runtime.AgentType != AgentType.System || !runtime.EnableSummary || runtime.SummaryService == null)
        {
            return null;
        }

        var assistantText = AgentTurnResultText.ExtractLastAssistantText(assistantMessages);
        if (assistantText == null)
        {
            return null;
        }

        if (runtime.UseStructuredResult)
        {
            if (runtime.SummaryService is not IAgentStructuredResultService structuredResultService)
            {
                return null;
            }

            var structuredResult = await structuredResultService
                .CreateStructuredResultAsync(assistantText, runtime._projectId, runtime._contextId, cancellationToken)
                .ConfigureAwait(false);
            return structuredResult;
        }

        if (!runtime.SummaryModelProviderId.HasValue)
        {
            return null;
        }

        var userText = string.Concat(input.Contents.OfType<AgwTextContent>().Select(content => content.Content)).Trim();
        var sourceMessages = new List<ChatMessage>();
        if (!string.IsNullOrWhiteSpace(userText))
        {
            sourceMessages.Add(new ChatMessage(ChatRole.User, userText));
        }

        sourceMessages.Add(new ChatMessage(ChatRole.Assistant, assistantText.Trim()));

        var result = await runtime
            .SummaryService.CreateResultAsync(
                runtime.SummaryModelProviderId.Value,
                sourceMessages,
                runtime._projectId,
                runtime._contextId,
                customInstructions: null,
                cancellationToken
            )
            .ConfigureAwait(false);
        return result;
    }
}
