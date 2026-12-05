using System.Runtime.CompilerServices;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Agents.Sessions;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.Diagnostics;
using Agw.Agents.Execution.Messaging;
using Agw.Agents.Execution.Turns;
using Agw.Projects.Contracts.History;
using Agw.Shared.Diagnostics;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Agw.Agents.Execution.Agents.Turns;

public sealed class AgentTurnExecutor
{
    private readonly IConversationHistoryStore? _historyStore;
    private readonly IConversationHandoffProvider? _conversationHandoffProvider;
    private readonly bool _captureMessageContent;

    public AgentTurnExecutor(
        IConversationHistoryStore? historyStore,
        AgentSessionStateStore? sessionStateStore,
        IConversationHandoffProvider? conversationHandoffProvider,
        IOptions<AgwTelemetryOptions> telemetryOptions,
        ILogger<AgentTurnExecutor> logger,
        IAgentRuntimeFactory? runtimeFactory = null
    )
    {
        _historyStore = historyStore;
        _conversationHandoffProvider = conversationHandoffProvider;
        _captureMessageContent = telemetryOptions.Value.CaptureMessageContent;
        Runner = new AgentExecutionRunner(sessionStateStore, runtimeFactory, logger);
    }

    internal AgentExecutionRunner Runner { get; }

    internal IAsyncEnumerable<AgwMessage> RunAsync(
        ExecutionScope scope,
        AgentRuntime runtime,
        TurnInput input,
        CancellationToken cancellationToken
    )
    {
        ArgumentNullException.ThrowIfNull(scope);
        ArgumentNullException.ThrowIfNull(runtime);
        ArgumentNullException.ThrowIfNull(input);
        var segment = ExecutionActivities.StartSegment(
            scope,
            AgwTelemetry.ParseTraceParent(input.TraceParent),
            "invoke_agent",
            runtime.Agent.Name,
            input.SegmentIndex
        );
        if (runtime.EngineKind == EngineKind.Maf)
            segment?.SetTag(AgwTelemetry.Attributes.SessionHistoryScope, "conversation");
        scope.Telemetry.BeginInvocation(segment, _captureMessageContent);
        if (runtime.ProviderSession?.PersistedProviderSessionId is { } providerSessionId)
            scope.Telemetry.SetProviderSession(providerSessionId);
        return scope.RunStreaming(
            ExecutionTelemetry.RunSegment(
                scope,
                TurnHistory.RunAsync(
                    scope,
                    _historyStore,
                    new ConversationHistoryScope
                    {
                        ProjectId = runtime._projectId,
                        ContextId = runtime._contextId,
                        Generation = scope.Generation,
                        IsExecutionBound = runtime.SessionStateScope?.ProjectConversationId != Guid.Empty,
                    },
                    RunWithHistoryAsync(scope, runtime, input, cancellationToken),
                    cancellationToken
                ),
                cancellationToken
            )
        );
    }

    private async IAsyncEnumerable<AgwMessage> RunWithHistoryAsync(
        ExecutionScope scope,
        AgentRuntime runtime,
        TurnInput input,
        [EnumeratorCancellation] CancellationToken cancellationToken
    )
    {
        var execution = Runner.Start(
            scope,
            runtime,
            new AgentExecutionInput
            {
                RequestMessages =
                    input.Resume == null
                        ? await CreateExecutionInputMessagesAsync(runtime, input.UserInput, cancellationToken)
                            .ConfigureAwait(false)
                        : [],
                ResolvedInteractions = input.Resume?.ResolvedInteractions,
                RequestedMode = input.RequestedMode,
                ResultInput = input.UserInput,
            },
            cancellationToken
        );
        await foreach (var message in execution.Messages.ConfigureAwait(false))
            yield return message;

        var result = await execution.Result.ConfigureAwait(false);
        if (scope.History is { } history)
            await history.FlushAsync(CancellationToken.None).ConfigureAwait(false);
        scope.ReportOutcome(
            result.Status == AgentExecutionStatus.Completed
                ? TurnOutcome.Completed with
                {
                    StepCount = scope.StepIndex,
                }
                : new TurnOutcome(TurnOutcomeStatus.WaitingForHuman)
                {
                    PendingInteractions = result.PendingInteractions,
                    StepCount = scope.StepIndex,
                }
        );
    }

    private async Task<List<ChatMessage>> CreateExecutionInputMessagesAsync(
        AgentRuntime runtime,
        AgwUserInput input,
        CancellationToken cancellationToken
    )
    {
        var sessionScope = runtime.SessionStateScope;
        if (sessionScope == null)
            return [AgwMessageUtil.CreateUserChatMessage(input)];

        var handoff =
            _conversationHandoffProvider == null
                ? ConversationHandoff.Empty
                : await _conversationHandoffProvider
                    .CreateAsync(
                        sessionScope.ProjectConversationId,
                        AgentRuntimeType.Agent,
                        sessionScope.AgentId,
                        cancellationToken
                    )
                    .ConfigureAwait(false);
        return AgwMessageUtil.CreateExecutionInputMessages(
            input,
            AgentRuntimeType.Agent,
            sessionScope.AgentId,
            handoff
        );
    }
}
