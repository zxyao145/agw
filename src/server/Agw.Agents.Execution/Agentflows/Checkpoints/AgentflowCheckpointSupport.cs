using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Agents.Execution.Agentflows.Checkpoints.Durable;
using Agw.Agents.Execution.Agentflows.Workflows;
using Agw.Shared.Exceptions;
using Microsoft.Agents.AI.Workflows;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Agentflows.Checkpoints;

/// <summary>
/// 共享 Checkpoint 操作；待处理请求和恢复状态由每次 Turn 执行持有。
/// Shared checkpoint operations; pending requests and resume state belong to each turn execution.
/// </summary>
public sealed class AgentflowCheckpointSupport
{
    private readonly ILogger<AgentflowCheckpointSupport> _logger;
    private readonly AgentflowCheckpointStore? _checkpointStore;

    public AgentflowCheckpointSupport(
        ILogger<AgentflowCheckpointSupport> logger,
        AgentflowCheckpointStore? checkpointStore = null
    )
    {
        _logger = logger;
        _checkpointStore = checkpointStore;
    }

    internal bool IsAvailable => _checkpointStore != null;

    private static string CreateCheckpointSessionId(Guid agentflowId, Guid turnId) =>
        $"agentflow-{agentflowId:N}-turn-{turnId:N}";

    internal static async ValueTask<CheckpointedStreamingRun> StartCheckpointedRunAsync(
        Workflow workflow,
        List<ChatMessage> messages,
        Guid agentflowId,
        Guid turnId,
        DurableAgentflowCheckpoint? resumeCheckpoint,
        Action? onCheckpointCreated,
        CancellationToken cancellationToken
    )
    {
        var store = new DurableAgentflowCheckpointStore(resumeCheckpoint, onCheckpointCreated);
        var checkpointManager = CheckpointManager.CreateJson(store);
        if (resumeCheckpoint == null)
        {
            var run = await InProcessExecution
                .RunStreamingAsync(
                    workflow,
                    messages,
                    checkpointManager,
                    CreateCheckpointSessionId(agentflowId, turnId),
                    cancellationToken
                )
                .ConfigureAwait(false);
            return new CheckpointedStreamingRun(run, store);
        }

        var checkpoint =
            await checkpointManager
                .GetLatestCheckpointAsync(resumeCheckpoint.SessionId, cancellationToken)
                .ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.AgentExecutionFailed, "Agentflow checkpoint could not be restored.");
        var resumedRun = await InProcessExecution
            .ResumeStreamingAsync(workflow, checkpoint, checkpointManager, cancellationToken)
            .ConfigureAwait(false);
        return new CheckpointedStreamingRun(resumedRun, store);
    }

    internal async Task<RecordedAgentflowCheckpoint?> RecordCheckpointAsync(
        Guid? sourceTurnId,
        Guid projectId,
        Guid conversationId,
        string contextId,
        Guid taskId,
        Guid agentflowId,
        int agentflowRevision,
        AgentflowRevisionSnapshot revisionSnapshot,
        string userId,
        bool isDurable,
        DurableAgentflowCheckpointStore runCheckpointStore,
        CheckpointInfo? frameworkCheckpoint,
        IReadOnlyDictionary<string, string> checkpointMarkers,
        CancellationToken cancellationToken,
        IReadOnlyDictionary<string, string> markerNodeIds,
        IReadOnlyList<AgentExecutionRecoveryPoint> recoveryPoints
    )
    {
        if (
            _checkpointStore == null
            || conversationId == Guid.Empty
            || checkpointMarkers.Count == 0
            || frameworkCheckpoint == null
        )
        {
            return null;
        }

        var checkpoint = runCheckpointStore.FindCheckpoint(
            frameworkCheckpoint.SessionId,
            frameworkCheckpoint.CheckpointId
        );
        if (checkpoint == null)
        {
            _logger.LogWarning("Agentflow checkpoint markers were emitted without a persisted framework checkpoint.");
            return null;
        }

        return await _checkpointStore
            .RecordAsync(
                sourceTurnId,
                projectId,
                conversationId,
                contextId,
                taskId,
                agentflowId,
                agentflowRevision,
                revisionSnapshot,
                userId,
                isDurable,
                checkpoint with
                {
                    RecoveryPoints = recoveryPoints,
                },
                checkpointMarkers,
                cancellationToken,
                markerNodeIds
            )
            .ConfigureAwait(false);
    }

    internal sealed record CheckpointedStreamingRun(StreamingRun Run, DurableAgentflowCheckpointStore Store);

    internal static bool TryCreateCheckpointRequest(
        ExternalRequest request,
        IReadOnlyDictionary<string, CheckpointRequestNode> checkpointNodes,
        out PendingCheckpointRequest checkpointRequest
    )
    {
        if (!checkpointNodes.TryGetValue(request.PortInfo.PortId, out var checkpointNode))
        {
            checkpointRequest = null!;
            return false;
        }

        var messages =
            request.TryGetDataAs<List<ChatMessage>>(out var requestedMessages) && requestedMessages != null
                ? requestedMessages
                : [];
        checkpointRequest = new PendingCheckpointRequest(request, checkpointNode.NodeId, checkpointNode.Name, messages);
        return true;
    }

    internal static IReadOnlyDictionary<string, string> CreateCheckpointMarkers(
        IEnumerable<PendingCheckpointRequest> requests
    ) =>
        requests
            .GroupBy(item => item.NodePath, StringComparer.Ordinal)
            .ToDictionary(group => group.Key, group => group.First().CheckpointName, StringComparer.Ordinal);

    internal static async Task ContinueCheckpointRequestsAsync(
        StreamingRun run,
        IEnumerable<PendingCheckpointRequest> requests,
        CancellationToken cancellationToken
    )
    {
        foreach (var request in requests)
        {
            var response =
                request.CallId == null
                    ? request.Request.CreateResponse(request.Messages)
                    : request.Request.CreateResponse(new FunctionResultContent(request.CallId, request.Messages));
            await run.SendResponseAsync(response).ConfigureAwait(false);
        }
    }

    internal sealed record PendingCheckpointRequest(
        ExternalRequest Request,
        string NodeId,
        string CheckpointName,
        List<ChatMessage> Messages
    )
    {
        public string NodePath { get; init; } = AgentflowNodePathRules.EncodeSegment(NodeId);
        public string? CallId { get; init; }
    }

    internal void LogCheckpoint(
        SuperStepCompletedEvent completed,
        IReadOnlyDictionary<string, string> checkpointMarkers
    )
    {
        var completion = completed.CompletionInfo;
        var checkpoint = completion?.Checkpoint;
        if (completion == null || checkpoint == null)
        {
            return;
        }

        foreach (var (nodeId, checkpointName) in checkpointMarkers)
        {
            _logger.LogInformation(
                "Agentflow named checkpoint {CheckpointName} ({CheckpointNodeId}) created as {CheckpointId} for session {CheckpointSessionId} at superstep {SuperStep}",
                checkpointName,
                nodeId,
                checkpoint.CheckpointId,
                checkpoint.SessionId,
                completed.StepNumber
            );
        }
    }
}
