using System.Threading.Channels;
using Agw.Agents.Execution.Agentflows.Checkpoints.Durable;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.HumanInteraction.Durable.Contracts;
using Agw.Agents.Execution.Steering;
using Agw.Agents.Execution.Turns;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.Logging;
using AgentExecutionResult = Agw.Agents.Execution.Agents.Turns.AgentExecutionResult;

namespace Agw.Agents.Execution.Agentflows.Context;

internal sealed class AgentExecutionRegistry
{
    private readonly ILogger _logger;

    public AgentExecutionRegistry(ILogger logger)
    {
        ArgumentNullException.ThrowIfNull(logger);
        _logger = logger;
    }

    public int MaxPending { get; init; } = SteerExecutionOptions.DefaultMaxPendingPerTurn;

    public int SegmentIndex { get; init; }

    public IReadOnlyList<DurableResolvedInteraction> ResolvedInteractions { get; init; } = [];

    public IReadOnlyList<InteractionRequest> PendingInteractions { get; init; } = [];

    public IReadOnlyList<DurablePendingInteraction> PendingInteractionDetails { get; init; } = [];

    public ChannelReader<bool>? Renewals { get; init; }

    public CancellationToken CancellationToken { get; set; }

    private readonly Lock _gate = new();
    private readonly Dictionary<string, int> _activations = new(StringComparer.Ordinal);
    private readonly Dictionary<string, int> _modelCalls = new(StringComparer.Ordinal);
    private readonly Dictionary<Guid, Instance> _instances = [];
    private readonly Dictionary<string, AgentExecutionNodeAgent> _nodes = new(StringComparer.Ordinal);
    private readonly Dictionary<Guid, Guid> _acceptedSteers = [];
    private readonly Dictionary<Guid, Guid> _restoredExecutions = [];
    private readonly HashSet<(Guid ExecutionId, string MessageId)> _publishedMessages = [];

    public int NextActivation(string nodePath, int previousActivations = 0)
    {
        int activation;
        lock (_gate)
        {
            activation = _activations.GetValueOrDefault(nodePath, previousActivations);
            _activations[nodePath] = activation + 1;
        }
        _logger.LogDebug("Allocated activation {ActivationIndex} for node {NodePath}.", activation, nodePath);
        return activation;
    }

    public void EnsureNextActivation(string nodePath, int nextActivation)
    {
        lock (_gate)
            _activations[nodePath] = Math.Max(_activations.GetValueOrDefault(nodePath), nextActivation);
    }

    public void RegisterNode(string path, AgentExecutionNodeAgent node)
    {
        _nodes.Add(path, node);
        _logger.LogDebug("Registered Agentflow execution node {NodePath}.", path);
    }

    public AgentExecutionNodeAgent GetNode(string path) =>
        _nodes.TryGetValue(path, out var node)
            ? node
            : throw new AgwException(ErrorCodes.AgentExecutionFailed, $"Execution node '{path}' is unavailable.");

    public Instance Register(Guid executionId, SteerInbox? steers, bool continuing, string? nodePath = null)
    {
        Instance instance;
        lock (_gate)
        {
            instance = new Instance(executionId, steers, nodePath);
            if (
                continuing
                && _instances.TryGetValue(executionId, out var previous)
                && previous.Result.Task.IsCompletedSuccessfully
                && previous.Result.Task.Result.Status == Agents.Turns.AgentExecutionStatus.WaitingForHuman
            )
                _instances[executionId] = instance;
            else
                _instances.Add(executionId, instance);
        }
        _logger.LogInformation(
            "Registered execution {ExecutionId} at node {NodePath}; continuing {Continuing}.",
            executionId,
            nodePath,
            continuing
        );
        return instance;
    }

    public int NextModelCall(string nodeKey)
    {
        lock (_gate)
        {
            var index = _modelCalls.GetValueOrDefault(nodeKey);
            _modelCalls[nodeKey] = index + 1;
            return index;
        }
    }

    public Instance Find(Guid executionId)
    {
        lock (_gate)
            return _instances.TryGetValue(executionId, out var instance)
                ? instance
                : throw new AgwException(
                    ErrorCodes.InvalidParam,
                    "The execution instance does not belong to this turn."
                );
    }

    public Instance? TryFind(Guid executionId)
    {
        lock (_gate)
            return _instances.GetValueOrDefault(_restoredExecutions.GetValueOrDefault(executionId, executionId));
    }

    public void RecordRestoredExecution(Guid original, Guid current)
    {
        lock (_gate)
            _restoredExecutions[original] = current;
    }

    public Guid ResolveRestoredExecution(Guid original)
    {
        lock (_gate)
            return _restoredExecutions.GetValueOrDefault(original, original);
    }

    public IReadOnlyDictionary<Guid, Guid> GetRestoredExecutions()
    {
        lock (_gate)
            return new Dictionary<Guid, Guid>(_restoredExecutions);
    }

    public void RecordPublished(Guid executionId, string? messageId)
    {
        if (string.IsNullOrWhiteSpace(messageId))
            return;
        lock (_gate)
            _publishedMessages.Add((executionId, messageId));
    }

    public bool ShouldSuppressWorkflowMessage(AgwMessage message)
    {
        var properties = message.AdditionalProperties;
        if (
            properties?.GetValueOrDefault(AgentExecutionStatusMessage.ResultOnlyHidden)
            is true
                or System.Text.Json.JsonElement { ValueKind: System.Text.Json.JsonValueKind.True }
        )
            return true;
        if (
            message.MessageId == null
            || !Guid.TryParse(
                properties?.GetValueOrDefault(AgentExecutionStatusMessage.ExecutionIdKey)?.ToString(),
                out var id
            )
        )
            return false;
        lock (_gate)
            return _publishedMessages.Contains((id, message.MessageId));
    }

    public bool WasAccepted(Guid steerId, Guid executionId)
    {
        lock (_gate)
        {
            if (!_acceptedSteers.TryGetValue(steerId, out var previous))
                return false;
            if (previous != executionId)
                throw new AgwException(ErrorCodes.InvalidParam, "The steerId is already used by another execution.");
            return true;
        }
    }

    public void Offer(Guid executionId, Guid steerId, AgwUserInput input)
    {
        string? nodePath;
        lock (_gate)
        {
            if (WasAccepted(steerId, executionId))
                return;
            var instance = Find(executionId);
            if (instance.Closed)
                throw new AgwException(ErrorCodes.SteerNoActiveTurn);
            if (instance.Steers is not { } inbox)
                throw new AgwException(ErrorCodes.SteerNotSupported);
            SteerDelivery.Validate(input);
            switch (inbox.Offer(steerId, input))
            {
                case SteerOfferResult.Closed:
                    throw new AgwException(ErrorCodes.SteerNoActiveTurn);
                case SteerOfferResult.LimitExceeded:
                    throw new AgwException(ErrorCodes.SteerLimitExceeded);
            }
            _acceptedSteers.Add(steerId, executionId);
            nodePath = instance.NodePath;
        }
        _logger.LogInformation(
            "Accepted Steer {SteerId} for execution {ExecutionId} at node {NodePath}.",
            steerId,
            executionId,
            nodePath
        );
    }

    public IReadOnlyList<SteerEntry> Close(Guid executionId)
    {
        Instance instance;
        lock (_gate)
        {
            instance = Find(executionId);
            instance.Closed = true;
        }
        var returned = instance.Steers?.Close() ?? [];
        _logger.LogInformation(
            "Closed execution {ExecutionId} at node {NodePath}; returned {SteerCount} Steer inputs.",
            executionId,
            instance.NodePath,
            returned.Count
        );
        return returned;
    }

    public Task WaitForInstancesAsync()
    {
        lock (_gate)
            return Task.WhenAll(_instances.Values.Select(instance => instance.Result.Task));
    }

    internal sealed class Instance(Guid executionId, SteerInbox? steers, string? nodePath)
    {
        public Guid ExecutionId { get; } = executionId;

        public SteerInbox? Steers { get; } = steers;

        public string? NodePath { get; } = nodePath;

        public bool Closed { get; set; }

        public AgentExecutionRecoveryPoint? RecoveryPoint { get; set; }

        public ITurnCheckpointStore? Checkpoints { get; set; }

        public EngineKind EngineKind { get; set; }

        public TaskCompletionSource Waiting { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public TaskCompletionSource<AgentExecutionResult> Result { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
    }
}
