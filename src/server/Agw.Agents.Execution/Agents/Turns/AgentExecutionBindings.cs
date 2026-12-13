using Agw.Agents.Definitions.Contracts;
using Agw.Agents.Execution.Agents.ExternalAgents;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.HumanInteraction.InProcess;
using Agw.Agents.Execution.Runtimes;
using Agw.Agents.Execution.Steering;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Execution.Agents.Turns;

internal sealed record AgentExecutionBinding
{
    public bool InstanceResultOnly { get; init; }
    public required IInteractionHandler Handler { get; init; }
    public IHumanInteractionChannel? Channel { get; init; }
    public IInteractionRequestRegistry? Requests { get; init; }
    public ISteerInbox? Steers { get; init; }
}

internal static class AgentExecutionBindings
{
    internal static bool CanSteer(ExecutionSettings settings, EngineKind engine, ExecutionProvider provider) =>
        settings.HumanInteractionPolicy == HumanInteractionPolicy.Allow
        && ExecutionInputCapabilities.ForEngine(engine, provider).SupportsSteer;

    internal static AgentExecutionBinding Create(
        ExecutionSettings settings,
        ExecutionScope scope,
        AgentRuntime runtime,
        Func<ISteerInbox?> createSteerInbox,
        InProcessInteractionSession? liveSession = null,
        IInteractionRequestRegistry? registry = null
    )
    {
        var provider = scope.Context.Provider;
        if (provider == ExecutionProvider.Distributed && !EngineKinds.SupportsDistributedExecution(runtime.EngineKind))
            throw new AgwException(
                ErrorCodes.AgentExecutionFailed,
                "Distributed execution supports System Agents, A2A Agents and ACP Agents."
            );
        var resultOnly = settings.ResultOnly;
        if (
            !resultOnly
            && (
                settings.HumanInteractionPolicy == HumanInteractionPolicy.Reject
                || settings.HumanInteractionPolicy == HumanInteractionPolicy.AllowAskUserQuestion
                    && runtime.EngineKind != EngineKind.Maf
            )
        )
            return new AgentExecutionBinding { Handler = new UnattendedInteractionHandler() };

        var requests = registry ?? scope.InteractionRequests ?? new InteractionRequestRegistry();
        var steers = CanSteer(settings, runtime.EngineKind, provider) ? createSteerInbox() : null;
        if (
            provider == ExecutionProvider.InProcess
            && runtime.EngineKind != EngineKind.Maf
            && !resultOnly
            && (liveSession ?? scope.InteractionChannel as InProcessInteractionSession) is { } inProcess
        )
            return new AgentExecutionBinding
            {
                Handler = inProcess,
                Channel = inProcess,
                Requests = inProcess.Requests,
                Steers = steers,
            };

        return new AgentExecutionBinding
        {
            InstanceResultOnly = resultOnly,
            Handler = new PendingInteractionHandler(settings.HumanInteractionPolicy, requests, !resultOnly),
            Channel = new ResolvedHumanInteractionChannel(scope.Interactions, !resultOnly),
            Requests = requests,
            Steers = steers,
        };
    }
}
