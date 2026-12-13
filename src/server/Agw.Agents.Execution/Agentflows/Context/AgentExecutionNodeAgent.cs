using System.Runtime.CompilerServices;
using System.Text.Json;
using Agw.Agents.Contracts.Execution;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Agents.Execution.Agentflows.Checkpoints.Durable;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Agentflows.Observability;
using Agw.Agents.Execution.Agentflows.Runtime;
using Agw.Agents.Execution.Agentflows.Workflows;
using Agw.Agents.Execution.Agents.ExternalAgents;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Agents.Sessions;
using Agw.Agents.Execution.Agents.Turns;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.Diagnostics;
using Agw.Agents.Execution.HumanInteraction.Durable.Contracts;
using Agw.Agents.Execution.HumanInteraction.Infrastructure.Maf;
using Agw.Agents.Execution.HumanInteraction.InProcess;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Runtimes;
using Agw.Agents.Execution.Steering;
using Agw.Agents.Execution.Turns;
using Agw.Projects.Contracts.History;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Diagnostics;
using Agw.Shared.Exceptions;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using AgentExecutionResult = Agw.Agents.Execution.Agents.Turns.AgentExecutionResult;

namespace Agw.Agents.Execution.Agentflows.Context;

internal sealed class AgentExecutionNodeAgent : AIAgent
{
    internal const string WaitTool = "agw_execution_wait";
    private const string WaitPrefix = WaitTool + ":";

    private readonly IServiceScopeFactory _services;
    private readonly AgentflowRuntime _flow;
    private readonly AgentflowAgentSessionScope _session;
    private readonly Guid _agentId;
    private readonly string _nodeId;
    private readonly string? _instructions;
    private readonly string _nodePath;
    private readonly string _topLevelNodeId;
    private readonly Guid _definitionId;
    private readonly string _definitionNodeId;
    private readonly int _definitionRevision;

    public AgentExecutionNodeAgent(
        IServiceScopeFactory services,
        AgentflowRuntime flow,
        AgentflowAgentSessionScope session,
        Guid agentId,
        string nodeId,
        string? name,
        string? instructions,
        string nodePath,
        string topLevelNodeId,
        Guid definitionId,
        string definitionNodeId,
        int definitionRevision
    )
    {
        _services = services;
        _flow = flow;
        _session = session;
        _agentId = agentId;
        _nodeId = nodeId;
        Name = string.IsNullOrWhiteSpace(name) ? nodeId : name;
        _instructions = instructions;
        _nodePath = nodePath;
        _topLevelNodeId = topLevelNodeId;
        _definitionId = definitionId;
        _definitionNodeId = definitionNodeId;
        _definitionRevision = definitionRevision;
    }

    protected override string IdCore => _nodeId;

    public override string Name { get; }

    protected override ValueTask<AgentSession> CreateSessionCoreAsync(CancellationToken cancellationToken) =>
        ValueTask.FromResult<AgentSession>(new NodeSession());

    protected override ValueTask<JsonElement> SerializeSessionCoreAsync(
        AgentSession session,
        JsonSerializerOptions? jsonSerializerOptions,
        CancellationToken cancellationToken
    ) => ValueTask.FromResult(JsonSerializer.SerializeToElement(new { }, jsonSerializerOptions));

    protected override ValueTask<AgentSession> DeserializeSessionCoreAsync(
        JsonElement sessionState,
        JsonSerializerOptions? jsonSerializerOptions,
        CancellationToken cancellationToken
    ) => ValueTask.FromResult<AgentSession>(new NodeSession());

    protected override async Task<AgentResponse> RunCoreAsync(
        IEnumerable<ChatMessage> messages,
        AgentSession? session = null,
        AgentRunOptions? options = null,
        CancellationToken cancellationToken = default
    )
    {
        var parent = ExecutionScope.Required;
        var registry = parent.Executions ?? throw new AgwException(ErrorCodes.ExecutionContextMissing);
        var inputs = messages.ToList();
        var continuationId = inputs
            .SelectMany(message => message.Contents)
            .Select(content =>
                content switch
                {
                    ToolApprovalResponseContent approval => approval.ToolCall.CallId,
                    FunctionResultContent result => result.CallId,
                    _ => null,
                }
            )
            .Select(ReadWaitExecutionId)
            .FirstOrDefault(executionId => executionId.HasValue);
        DurableExecutionInstanceRecord? saved = null;
        if (continuationId is { } waitingId)
        {
            var resumedId = registry.ResolveRestoredExecution(waitingId);
            if (registry.TryFind(resumedId) is { } resumedInstance)
            {
                var resumed = await resumedInstance.Result.Task.WaitAsync(cancellationToken).ConfigureAwait(false);
                return resumed.Status == AgentExecutionStatus.Completed
                    ? ToResponse(resumed.FinalResponse)
                    : CreateWaitResponse(resumedId);
            }

            var guard = parent.WriteGuard ?? throw new AgwException(ErrorCodes.DurableExecutionConflict);
            saved =
                await guard
                    .RunAsync(
                        (services, token) =>
                            services
                                .GetRequiredService<DurableExecutionInstanceStore>()
                                .FindAsync(parent.Context.TurnId, resumedId, token),
                        cancellationToken
                    )
                    .ConfigureAwait(false)
                ?? throw new AgwException(ErrorCodes.DurableExecutionConflict);
        }

        var sessionKey = new AgentflowNodeSessionKey(_flow.AgentflowId, _nodePath, Name);
        if (saved != null && saved.AgentflowNodeId != sessionKey.SessionKey)
            throw new AgwException(ErrorCodes.DurableExecutionConflict, "The wait handle belongs to a different node.");
        var activation =
            saved?.ActivationIndex
            ?? registry.NextActivation(
                _nodePath,
                await CountPreviousActivationsAsync(parent, sessionKey.SessionKey, registry, cancellationToken)
            );
        var node = CreateNode(parent, activation, saved?.Id ?? Guid.CreateVersion7());
        var input = AgentflowMessageTransforms.CreatePortableAgentInput(inputs, new HashSet<string>());
        if (saved != null)
        {
            var restored = DurableExecutionJson.DeserializeRequired<DurableExecutionInstanceInput>(
                saved.InputJson,
                "node input"
            );
            input = [.. restored.Messages];
            options = restored.CreateHostOptions();
        }
        else
        {
            input = AgentflowMessageTransforms.PrepareNodeInputs(input);
            await ObserveInputsAsync(input, cancellationToken).ConfigureAwait(false);
        }
        var instanceReady = new TaskCompletionSource<AgentExecutionRegistry.Instance>(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        var running = RunInstanceAsync(
            parent,
            registry,
            node,
            input,
            options,
            saved,
            null,
            null,
            instanceReady,
            registry.CancellationToken
        );
        var instance = await instanceReady.Task.WaitAsync(cancellationToken).ConfigureAwait(false);
        var completed = await Task.WhenAny(running, instance.Waiting.Task)
            .WaitAsync(cancellationToken)
            .ConfigureAwait(false);
        if (completed == running && (await running.ConfigureAwait(false)).Status == AgentExecutionStatus.Completed)
            return ToResponse((await running.ConfigureAwait(false)).FinalResponse);

        return CreateWaitResponse(instance.ExecutionId);
    }

    private static AgentResponse CreateWaitResponse(Guid executionId)
    {
        var waitId = WaitPrefix + executionId.ToString("N");
        return ToResponse([
            new ChatMessage(
                ChatRole.Assistant,
                [new ToolApprovalRequestContent(waitId, new FunctionCallContent(waitId, WaitTool))]
            ),
        ]);
    }

    internal static bool IsWaitMessage(ChatMessage message) =>
        message.Contents.Count == 1
        && message.Contents[0] is ToolApprovalRequestContent { ToolCall: FunctionCallContent { Name: WaitTool } };

    private AgentflowNodeExecution CreateNode(ExecutionScope parent, int activation, Guid executionId) =>
        new(
            parent.Context.TurnTargetId,
            _topLevelNodeId,
            Name,
            activation,
            MafApprovalAdapter.GetWorkflowRequestScope(this)
        )
        {
            ExecutionId = executionId,
            NodePath = _nodePath,
        };

    internal Task<AgentExecutionResult> ResumeDurableAsync(
        ExecutionScope parent,
        DurableExecutionInstanceRecord instance,
        IReadOnlyList<DurableResolvedInteraction> answers,
        CancellationToken cancellationToken
    )
    {
        var registry = parent.Executions ?? throw new AgwException(ErrorCodes.ExecutionContextMissing);
        var input = DurableExecutionJson.DeserializeRequired<DurableExecutionInstanceInput>(
            instance.InputJson,
            "node input"
        );
        return RunInstanceAsync(
            parent,
            registry,
            CreateNode(parent, instance.ActivationIndex, instance.Id),
            input.Messages,
            input.CreateHostOptions(),
            instance,
            answers,
            null,
            null,
            cancellationToken
        );
    }

    internal async Task<Guid> AllocateRestoredExecutionIdAsync(
        ExecutionScope parent,
        AgentExecutionRecoveryPoint point,
        CancellationToken cancellationToken
    )
    {
        if (parent.WriteGuard is { } guard)
        {
            var key = AgentflowNodePathRules.SessionKey(_flow.AgentflowId, _nodePath);
            var existing = await guard
                .RunAsync(
                    (services, token) =>
                        services
                            .GetRequiredService<DurableExecutionInstanceStore>()
                            .FindByActivationAsync(parent.Context.TurnId, key, point.ActivationIndex, token),
                    cancellationToken
                )
                .ConfigureAwait(false);
            if (existing != null)
                return existing.Id;
        }
        return Guid.CreateVersion7();
    }

    internal Task<AgentExecutionResult> ResumeNamedAsync(
        ExecutionScope parent,
        AgentExecutionRecoveryPoint point,
        Guid executionId,
        CancellationToken cancellationToken
    )
    {
        var registry = parent.Executions!;
        registry.RecordRestoredExecution(point.ExecutionId, executionId);
        registry.EnsureNextActivation(_nodePath, point.ActivationIndex + 1);
        if (point.FinalResponse is { } final)
        {
            var completed = new AgentExecutionResult(AgentExecutionStatus.Completed, final, []);
            var instance = registry.Register(executionId, null, continuing: false, _nodePath);
            registry.Close(executionId);
            instance.Result.TrySetResult(completed);
            return Task.FromResult(completed);
        }

        var input = DurableExecutionJson.DeserializeRequired<DurableExecutionInstanceInput>(
            point.InputJson,
            "node input"
        );
        return RunInstanceAsync(
            parent,
            registry,
            CreateNode(parent, point.ActivationIndex, executionId),
            input.Messages,
            input.CreateHostOptions(),
            null,
            null,
            point,
            null,
            cancellationToken
        );
    }

    internal async Task<AgentExecutionRecoveryPoint> CreateRecoveryPointAsync(
        DurableExecutionInstanceRecord record,
        Guid callExecutionId,
        CancellationToken cancellationToken
    )
    {
        await using var services = _services.CreateAsyncScope();
        var agent =
            await services
                .ServiceProvider.GetRequiredService<AgentAppService>()
                .GetAgentForCurrentUserAsync(_agentId)
                .ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.ResourceNotFound, $"Agent '{Name}' could not be found.");
        cancellationToken.ThrowIfCancellationRequested();
        var input = DurableExecutionJson.DeserializeRequired<DurableExecutionInstanceInput>(
            record.InputJson,
            "node input"
        );
        var checkpoint =
            EngineKinds.Resolve(agent) == EngineKind.Maf && record.CheckpointJson is { } json
                ? DurableExecutionJson.DeserializeRequired<AgentTurnCheckpoint>(json, "node checkpoint")
                : null;
        var final = record.ResultJson is { } result
            ? DurableExecutionJson.DeserializeRequired<IReadOnlyList<ChatMessage>>(result, "node response")
            : null;
        return new AgentExecutionRecoveryPoint(
            _nodePath,
            record.ActivationIndex,
            callExecutionId,
            AgentflowNodePathRules.HistoryScope(_flow.AgentflowId, _nodePath),
            final == null ? checkpoint?.HistoryThroughSequence ?? input.HistoryBoundary : long.MaxValue,
            record.InputJson,
            checkpoint is { Kind: TurnCheckpointKind.AwaitingInput } ? checkpoint : null,
            final
        );
    }

    private static async Task<int> CountPreviousActivationsAsync(
        ExecutionScope scope,
        string key,
        AgentExecutionRegistry registry,
        CancellationToken cancellationToken
    ) =>
        scope.WriteGuard is { } guard && registry.SegmentIndex > 0
            ? await guard
                .RunAsync(
                    (services, token) =>
                        services
                            .GetRequiredService<DurableExecutionInstanceStore>()
                            .CountBeforeSegmentAsync(scope.Context.TurnId, key, registry.SegmentIndex, token),
                    cancellationToken
                )
                .ConfigureAwait(false)
            : 0;

    private async Task<AgentExecutionResult> RunInstanceAsync(
        ExecutionScope parent,
        AgentExecutionRegistry registry,
        AgentflowNodeExecution node,
        IReadOnlyList<ChatMessage> messages,
        AgentRunOptions? options,
        DurableExecutionInstanceRecord? saved,
        IReadOnlyList<DurableResolvedInteraction>? resumedAnswers,
        AgentExecutionRecoveryPoint? recoveryPoint,
        TaskCompletionSource<AgentExecutionRegistry.Instance>? instanceReady,
        CancellationToken cancellationToken
    )
    {
        AgentExecutionRegistry.Instance? instance = null;
        ExecutionScope? scope = null;
        AgentflowNodeExecutionActivityScope? activity = null;
        Exception? failure = null;
        InProcessInteractionSession? liveSession = null;
        RetainedNodeRuntime? runtimeLease = null;
        var todoSource = new AgentflowTodoSource(_topLevelNodeId, _nodePath);
        string? todoRunId = null;
        try
        {
            var key = new AgentflowNodeSessionKey(_flow.AgentflowId, node.NodePath!, Name);
            var permission = _flow.Settings.ResolveNodePermission(_flow.AgentflowId, key.NodePath, _agentId);
            var settings = _flow.Settings.WithPermissionSnapshot(permission.Mode, permission.Version);
            runtimeLease = await AcquireRuntimeAsync(key, settings, parent.WriteGuard == null, cancellationToken)
                .ConfigureAwait(false);
            var runtime = runtimeLease.Runtime;
            var runner = runtimeLease.Runner;
            if (EngineKinds.RequiresWorkspace(runtime.EngineKind))
                await AgentRuntimeFactoryUtil
                    .ValidateWorkspaceAsync(runtimeLease.WorkspaceAccess, parent.WorkspaceSnapshot, cancellationToken)
                    .ConfigureAwait(false);
            if (saved == null && recoveryPoint == null)
            {
                var guidance =
                    runtime.AsksUserQuestions
                    && settings.HumanInteractionPolicy != HumanInteractionPolicy.Reject
                    && !settings.ResultOnly
                        ? $"""
                            You are the "{Name}" step of a workflow. Your final reply is passed to the next step, and the user cannot reply to it.
                            When you need an answer or a decision from the user before you can finish, ask with your tool for asking the user questions, then continue with the answer.
                            Do not end your reply with a question for the user.
                            """
                        : null;
                messages = AgentflowMessageTransforms.ApplyInstructions(messages, _instructions, guidance);
            }
            var writeGuard = parent.WriteGuard;
            var durableInput = DurableExecutionInstanceInput.Create(messages, options);
            if (recoveryPoint != null)
            {
                var source = DurableExecutionJson.DeserializeRequired<DurableExecutionInstanceInput>(
                    recoveryPoint.InputJson,
                    "node input"
                );
                durableInput = durableInput with
                {
                    HistoryBoundary = source.HistoryBoundary,
                    RestoredHistory = recoveryPoint.InstanceCheckpoint is { } wait
                        ? [.. source.RestoredHistory, new TurnHistoryBoundary(wait.TurnId, wait.HistoryThroughSequence)]
                        : source.RestoredHistory,
                };
            }
            else if (saved == null)
            {
                var historyBoundary = await ReadHistoryBoundaryAsync(parent, key, cancellationToken)
                    .ConfigureAwait(false);
                durableInput = durableInput with { HistoryBoundary = historyBoundary };
            }
            string? requestedMode = null;
            if (writeGuard != null)
            {
                saved ??= await writeGuard
                    .RunAsync(
                        (transactionServices, token) =>
                            transactionServices
                                .GetRequiredService<DurableExecutionInstanceStore>()
                                .OpenOrFindAsync(
                                    new DurableExecutionInstanceRecord
                                    {
                                        Id = node.ExecutionId,
                                        TurnId = parent.Context.TurnId,
                                        AgentflowNodeId = key.SessionKey,
                                        NodePath = key.NodePath,
                                        ActivationIndex = node.ActivationIndex,
                                        SegmentIndex = registry.SegmentIndex,
                                        Steerable = AgentExecutionBindings.CanSteer(
                                            settings,
                                            runtime.EngineKind,
                                            ExecutionProvider.Distributed
                                        ),
                                        InputJson = DurableExecutionJson.Serialize(durableInput),
                                    },
                                    modeToken =>
                                        transactionServices
                                            .GetRequiredService<IAgentflowNodeModeRequestStore>()
                                            .TakeAsync(_session.ConversationId, key.SessionKey, _agentId, modeToken),
                                    token
                                ),
                        cancellationToken
                    )
                    .ConfigureAwait(false);
                var savedInput = DurableExecutionJson.DeserializeRequired<DurableExecutionInstanceInput>(
                    saved.InputJson,
                    "node input"
                );
                if (!durableInput.Matches(savedInput))
                    throw new AgwException(
                        ErrorCodes.AgentExecutionFailed,
                        $"Execution '{key.NodePath}' activation {node.ActivationIndex} has different node input."
                    );
                node = node with { ExecutionId = saved.Id };
                durableInput = savedInput;
                requestedMode = saved.RequestedMode;
            }
            else if (_session.ConversationId != Guid.Empty && recoveryPoint == null)
            {
                requestedMode = await runtimeLease
                    .NodeModes.TakeAsync(_session.ConversationId, key.SessionKey, _agentId, cancellationToken)
                    .ConfigureAwait(false);
            }

            var binding = AgentExecutionBindings.Create(
                settings,
                parent,
                runtime,
                () =>
                    writeGuard is null ? new SteerInbox(registry.MaxPending)
                    : saved!.Steerable
                        ? new DurableSteerInbox(
                            writeGuard,
                            parent.Context.TurnId,
                            node.ExecutionId,
                            registry.SegmentIndex
                        )
                    : null
            );
            scope = parent.CreateNodeScope(
                node,
                _agentId,
                runtime.EngineKind,
                binding,
                settings.PermissionMode,
                settings.PermissionVersion
            );
            var capture = scope.Telemetry.CaptureMessageContent;
            activity = AgentflowNodeExecutionActivity.StartAgent(
                _definitionId,
                _definitionRevision,
                _definitionNodeId,
                Name,
                _agentId,
                runtime.Agent.Name,
                capture ? messages : null,
                parent.Context.Node == null
                    ? parent.Telemetry.Supersteps?.EnsureSpan()
                    : System.Diagnostics.Activity.Current
            );
            scope.Telemetry.BeginInvocation(activity.Activity, capture);
            activity.Activity?.SetTag(AgwTelemetry.Attributes.TurnId, scope.Context.TurnId.ToString());
            activity.Activity?.SetTag(
                AgwTelemetry.Attributes.ConversationId,
                scope.Context.ProjectConversationId.ToString()
            );
            activity.Activity?.SetTag(AgwTelemetry.Attributes.NodeActivationIndex, node.ActivationIndex);
            activity.Activity?.SetTag(AgwTelemetry.Attributes.NodePath, node.NodePath);
            activity.Activity?.SetTag(AgwTelemetry.Attributes.AgentEngine, runtime.EngineKind.ToString());
            if (runtime.EngineKind == EngineKind.Maf)
                activity.Activity?.SetTag(AgwTelemetry.Attributes.SessionHistoryScope, key.HistoryScope);
            instance = registry.Register(
                node.ExecutionId,
                binding.Steers as SteerInbox,
                resumedAnswers != null,
                _nodePath
            );
            var savedResult = saved?.ResultJson;
            if (savedResult != null)
            {
                var replayed = new AgentExecutionResult(
                    AgentExecutionStatus.Completed,
                    DurableExecutionJson.DeserializeRequired<IReadOnlyList<ChatMessage>>(savedResult, "node response"),
                    []
                );
                registry.Close(node.ExecutionId);
                instance.Result.TrySetResult(replayed);
                instanceReady?.TrySetResult(instance);
                return replayed;
            }
            AgentTurnCheckpoint? checkpoint = null;
            if (writeGuard != null)
            {
                if (saved?.CheckpointJson is { } checkpointJson)
                    checkpoint = DurableExecutionJson.DeserializeRequired<AgentTurnCheckpoint>(
                        checkpointJson,
                        "node checkpoint"
                    );
                scope.SetInstanceCheckpointStore(
                    new DurableExecutionInstanceCheckpointStore(writeGuard, node.ExecutionId),
                    checkpoint?.StepIndex ?? 0
                );
            }
            else
            {
                instance.EngineKind = runtime.EngineKind;
                instance.RecoveryPoint = new AgentExecutionRecoveryPoint(
                    _nodePath,
                    node.ActivationIndex,
                    node.ExecutionId,
                    key.HistoryScope,
                    durableInput.HistoryBoundary,
                    DurableExecutionJson.Serialize(durableInput),
                    null,
                    null
                );
                scope.SetInstanceCheckpointStore(
                    new InMemoryTurnCheckpointStore(),
                    recoveryPoint?.InstanceCheckpoint?.StepIndex ?? 0
                );
                instance.Checkpoints = scope.Checkpoints;
            }

            IReadOnlyList<DurableResolvedInteraction>? answers = null;
            if (checkpoint is { Kind: TurnCheckpointKind.AwaitingInput })
            {
                var answerIds = checkpoint
                    .PendingInteractions.Select(interaction => interaction.InteractionId)
                    .ToHashSet(StringComparer.Ordinal);
                answers = resumedAnswers;
                if (answers == null)
                {
                    var pending = registry
                        .PendingInteractions.Where(request => answerIds.Contains(request.InteractionId))
                        .ToArray();
                    if (pending.Length == 0)
                        throw new AgwException(
                            ErrorCodes.DurableExecutionConflict,
                            "The stored node requests could not be recovered."
                        );
                    var waiting = new AgentExecutionResult(AgentExecutionStatus.WaitingForHuman, [], pending);
                    instance.Result.TrySetResult(waiting);
                    instanceReady?.TrySetResult(instance);
                    return waiting;
                }
                if (!answerIds.SetEquals(answers.Select(answer => answer.Request.InteractionId)))
                    throw new AgwException(
                        ErrorCodes.DurableExecutionConflict,
                        "The stored node answers could not be recovered."
                    );
                foreach (var answer in answers)
                    await scope.Interactions.TryResolveAsync(answer.Response, cancellationToken).ConfigureAwait(false);
                await runtime
                    .RestoreSessionAsync(
                        JsonSerializer.Deserialize<JsonElement>(checkpoint.SerializedSession),
                        cancellationToken
                    )
                    .ConfigureAwait(false);
            }
            else if (recoveryPoint?.InstanceCheckpoint is { } restored)
            {
                scope.SetInstanceCheckpointStore(scope.Checkpoints, restored.StepIndex);
                await runtime
                    .RestoreSessionAsync(
                        JsonSerializer.Deserialize<JsonElement>(restored.SerializedSession),
                        cancellationToken
                    )
                    .ConfigureAwait(false);
            }
            scope.ObserveInteractionWaitAsync = async (waiting, interactions, token) =>
            {
                await PublishAsync(
                        AgentExecutionStatusMessage.Create(
                            scope,
                            waiting ? AgwAgentflowNodeStatus.Waiting : AgwAgentflowNodeStatus.Running,
                            interactions
                        ),
                        token
                    )
                    .ConfigureAwait(false);
                if (waiting && writeGuard == null)
                    instance.Waiting.TrySetResult();
            };
            liveSession = binding.Channel as InProcessInteractionSession;
            liveSession?.RegisterPermissionState(
                node.ExecutionId,
                scope.Permissions,
                scope.ObserveInteractionWaitAsync
            );
            instanceReady?.TrySetResult(instance);
            await PublishAsync(
                    AgentExecutionStatusMessage.Create(
                        scope,
                        AgwAgentflowNodeStatus.Running,
                        resumedAnswers?.Select(answer => answer.Request.InteractionId).ToArray() ?? []
                    ),
                    cancellationToken
                )
                .ConfigureAwait(false);
            todoRunId = Guid.CreateVersion7().ToString("N");
            await PublishAsync(
                    AgentflowTodoMessages.Create(AgentflowTodoMessages.Started, todoRunId, todoSource),
                    cancellationToken
                )
                .ConfigureAwait(false);
            var execution = runner.Start(
                scope,
                runtime,
                new AgentExecutionInput
                {
                    RequestMessages = messages,
                    HostOptions = options,
                    ResolvedInteractions = answers,
                    RestoredWait = checkpoint == null ? recoveryPoint?.InstanceCheckpoint : null,
                    RequestedMode = checkpoint == null ? requestedMode : null,
                    HistoryScope = key.HistoryScope,
                    HistoryBoundary = durableInput.HistoryBoundary,
                    RestoredHistory = durableInput.RestoredHistory,
                },
                cancellationToken
            );
            await foreach (var message in execution.Messages.ConfigureAwait(false))
            {
                if (binding.InstanceResultOnly && !ResultOnlyMessageSink.ShouldWrite(message))
                    continue;
                var properties =
                    message.AdditionalProperties == null
                        ? new AdditionalPropertiesDictionary()
                        : new AdditionalPropertiesDictionary(message.AdditionalProperties);
                if (AgentflowTodoMessages.CreateUpdatedFromToolSnapshot(properties, todoRunId, todoSource) is { } todo)
                    await PublishAsync(todo, cancellationToken).ConfigureAwait(false);
                AgentExecutionStatusMessage.Attribute(properties, node);
                registry.RecordPublished(node.ExecutionId, message.MessageId);
                await PublishAsync(message with { AdditionalProperties = properties }, cancellationToken)
                    .ConfigureAwait(false);
            }
            var result = await execution.Result.ConfigureAwait(false);
            if (result.Status == AgentExecutionStatus.Completed)
            {
                foreach (var message in result.FinalResponse)
                {
                    message.AdditionalProperties ??= [];
                    AgentExecutionStatusMessage.Attribute(message.AdditionalProperties, node);
                    if (binding.InstanceResultOnly && !AgwMessageClassifier.IsResult(message))
                        message.AdditionalProperties[AgentExecutionStatusMessage.ResultOnlyHidden] = true;
                }
                if (writeGuard != null)
                    await writeGuard
                        .RunAsync(
                            async (transactionServices, token) =>
                            {
                                await transactionServices
                                    .GetRequiredService<DurableExecutionInstanceStore>()
                                    .CompleteAsync(
                                        parent.Context.TurnId,
                                        node.ExecutionId,
                                        DurableExecutionJson.Serialize(result.FinalResponse),
                                        token
                                    )
                                    .ConfigureAwait(false);
                                if (resumedAnswers?.FirstOrDefault() is { } answer)
                                    await transactionServices
                                        .GetRequiredService<DurableExecutionStore>()
                                        .RemovePendingAsync(parent.Context.TurnId, answer.ResumeUnitId, token)
                                        .ConfigureAwait(false);
                                return true;
                            },
                            cancellationToken
                        )
                        .ConfigureAwait(false);
                await CloseAsync(scope, registry, AgwAgentflowNodeStatus.Completed, AgwTurnStatus.Completed)
                    .ConfigureAwait(false);
                scope.Telemetry.RecordInvocationOutput(result.FinalResponse);
                activity.Complete();
                if (writeGuard == null)
                {
                    _flow.Retain(key.SessionKey, runtimeLease);
                    runtimeLease = null;
                }
            }
            else
            {
                activity.WaitForHuman();
            }
            await PublishAsync(
                    AgentflowTodoMessages.Create(AgentflowTodoMessages.Ended, todoRunId, todoSource),
                    cancellationToken
                )
                .ConfigureAwait(false);
            todoRunId = null;
            instance.Result.TrySetResult(result);
            return result;
        }
        catch (Exception exception)
        {
            failure = exception;
            if (exception is not OperationCanceledException)
                activity?.Fail(exception);
            instanceReady?.TrySetException(exception);
            if (instance != null && scope != null)
            {
                try
                {
                    await CloseAsync(
                            scope,
                            registry,
                            AgwAgentflowNodeStatus.Failed,
                            exception is OperationCanceledException ? AgwTurnStatus.Interrupted : AgwTurnStatus.Failed
                        )
                        .ConfigureAwait(false);
                }
                finally
                {
                    instance.Result.TrySetException(exception);
                }
            }
            throw;
        }
        finally
        {
            scope?.Telemetry.EndInvocation(null, failure is OperationCanceledException ? null : failure);
            activity?.Dispose();
            liveSession?.UnregisterPermissionState(node.ExecutionId);
            try
            {
                if (todoRunId != null && !cancellationToken.IsCancellationRequested)
                    await PublishAsync(
                            AgentflowTodoMessages.Create(AgentflowTodoMessages.Ended, todoRunId, todoSource),
                            cancellationToken
                        )
                        .ConfigureAwait(false);
            }
            finally
            {
                if (runtimeLease != null)
                    await runtimeLease.DisposeAsync().ConfigureAwait(false);
            }
        }
    }

    private async Task<long> ReadHistoryBoundaryAsync(
        ExecutionScope parent,
        AgentflowNodeSessionKey key,
        CancellationToken cancellationToken
    )
    {
        if (parent.History is not { } buffer)
            return -1;
        await using var services = _services.CreateAsyncScope();
        var history = await services
            .ServiceProvider.GetRequiredService<IConversationHistoryStore>()
            .ReadAsync(buffer.Scope, key.HistoryScope, buffer, cancellationToken)
            .ConfigureAwait(false);
        return history.Select(item => item.Sequence ?? -1).DefaultIfEmpty(-1).Max();
    }

    private async Task<RetainedNodeRuntime> AcquireRuntimeAsync(
        AgentflowNodeSessionKey key,
        ExecutionSettings settings,
        bool retain,
        CancellationToken cancellationToken
    )
    {
        if (retain && _flow.TakeRetainedRuntime(key.SessionKey) is { } previous)
        {
            try
            {
                var permissionVersionChanged =
                    previous.Runtime.EngineKind != EngineKind.Maf
                    && previous.NodePermissionVersion != settings.PermissionVersion;
                if (
                    !permissionVersionChanged
                    && await previous
                        .Factory.IsRuntimeCurrentAsync(previous.Runtime, cancellationToken)
                        .ConfigureAwait(false)
                )
                {
                    previous.Logger.LogInformation(
                        "Reused Agent runtime for node {NodePath} with permission version {PermissionVersion}.",
                        key.NodePath,
                        settings.PermissionVersion
                    );
                    return previous;
                }
                previous.Logger.LogInformation(
                    "Recreating Agent runtime for node {NodePath} because {Reason} at permission version {PermissionVersion}.",
                    key.NodePath,
                    permissionVersionChanged ? "permission_version_changed" : "runtime_definition_changed",
                    settings.PermissionVersion
                );
            }
            catch
            {
                await previous.DisposeAsync().ConfigureAwait(false);
                throw;
            }
            await previous.DisposeAsync().ConfigureAwait(false);
        }

        var services = _services.CreateAsyncScope();
        try
        {
            var factory = services.ServiceProvider.GetRequiredService<IAgentRuntimeFactory>();
            var runtime =
                await factory
                    .CreateRuntimeAsync(_agentId, _flow.Task, settings, cancellationToken, key)
                    .ConfigureAwait(false)
                ?? throw new AgwException(ErrorCodes.AgentExecutionFailed, $"Agent '{Name}' could not be created.");
            var lease = new RetainedNodeRuntime(services, runtime, settings.PermissionVersion);
            lease.Logger.LogInformation(
                "Created Agent runtime for node {NodePath} with engine {Engine} and permission version {PermissionVersion}.",
                key.NodePath,
                runtime.EngineKind,
                settings.PermissionVersion
            );
            return lease;
        }
        catch
        {
            await services.DisposeAsync().ConfigureAwait(false);
            throw;
        }
    }

    private async Task CloseAsync(
        ExecutionScope scope,
        AgentExecutionRegistry registry,
        string status,
        string turnStatus
    )
    {
        var returned = registry.Close(scope.Context.Node!.ExecutionId);
        foreach (var entry in returned)
        {
            await scope
                .Output.WriteAsync(
                    SteerMessages.CreateReturned(scope, entry, SteerMessages.ToReturnReason(turnStatus)),
                    CancellationToken.None
                )
                .ConfigureAwait(false);
            SteerMetrics.RecordInProcessTerminal(scope, entry, SteerTerminalOutcome.Returned);
        }
        var terminal = AgentExecutionStatusMessage.Create(scope, status, []);
        if (status == AgwAgentflowNodeStatus.Completed)
            await PublishAsync(terminal, CancellationToken.None).ConfigureAwait(false);
        else
            await scope.Output.WriteAsync(terminal, CancellationToken.None).ConfigureAwait(false);
    }

    private ValueTask PublishAsync(AgwMessage message, CancellationToken token) =>
        _session.StatusObserver?.Invoke(message, token) ?? ValueTask.CompletedTask;

    private async ValueTask ObserveInputsAsync(IReadOnlyList<ChatMessage> input, CancellationToken cancellationToken)
    {
        if (_session.InputObserver is not { } observer)
            return;

        foreach (var message in input)
        {
            if (
                AgentflowMessageTransforms.IsNodeInput(message)
                && !AgentExecutionStatusMessage.IsHidden(message)
                && !ConversationHistoryMetadata.IsPersistenceExcluded(message)
                && !ConversationHistoryMetadata.IsModelHistoryExcluded(message)
                && !ConversationHandoffMetadata.IsHandoffMessage(message)
                && message.Contents.All(content => content is TextContent or DataContent or UriContent)
                && message.GetAgentRequestMessageSourceType() == AgentRequestMessageSourceType.External
            )
                await observer(message, cancellationToken).ConfigureAwait(false);
        }
    }

    internal static Guid? ReadWaitExecutionId(string? callId) =>
        callId?.StartsWith(WaitPrefix, StringComparison.Ordinal) == true
        && Guid.TryParseExact(callId.AsSpan(WaitPrefix.Length), "N", out var executionId)
            ? executionId
            : null;

    private static AgentResponse ToResponse(IReadOnlyList<ChatMessage> messages) =>
        new() { Messages = [.. messages], ResponseId = Guid.CreateVersion7().ToString("D") };

    protected override async IAsyncEnumerable<AgentResponseUpdate> RunCoreStreamingAsync(
        IEnumerable<ChatMessage> messages,
        AgentSession? session = null,
        AgentRunOptions? options = null,
        [EnumeratorCancellation] CancellationToken cancellationToken = default
    )
    {
        var response = await RunCoreAsync(messages, session, options, cancellationToken).ConfigureAwait(false);
        foreach (var message in response.Messages)
            yield return new AgentResponseUpdate
            {
                MessageId = message.MessageId,
                ResponseId = response.ResponseId,
                Role = message.Role,
                AuthorName = message.AuthorName,
                Contents = message.Contents,
                CreatedAt = message.CreatedAt,
                AdditionalProperties = message.AdditionalProperties,
            };
    }

    private sealed class NodeSession : AgentSession;
}
