using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using Agw.Agents.Execution.Turns;
using Agw.Shared.Exceptions;
using Agw.Shared.Utils;

namespace Agw.Agents.Execution.Agentflows.Messaging;

/// <summary>
/// 运行中 Agentflow Turn 的节点状态快照，Statuses 按 turnSequence 排列。
/// The node status snapshot of a running Agentflow turn. Statuses are in turnSequence order.
/// </summary>
public sealed record AgentflowNodeStatusSnapshot
{
    public AgentflowNodeStatusSnapshot(
        Guid turnId,
        Guid agentflowId,
        int agentflowRevision,
        IReadOnlyList<AgentflowNodeStatusEntry> statuses
    )
    {
        TurnId = turnId;
        AgentflowId = agentflowId;
        AgentflowRevision = agentflowRevision;
        Statuses = statuses;
    }

    public Guid TurnId { get; }
    public Guid AgentflowId { get; }
    public int AgentflowRevision { get; }
    public IReadOnlyList<AgentflowNodeStatusEntry> Statuses { get; }

    public IReadOnlyList<AgentExecutionStatusEntry> Executions { get; init; } = [];

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public AgentflowTodoSnapshot? Todo { get; init; }
}

public sealed record AgentExecutionStatusEntry
{
    public required Guid ExecutionId { get; init; }
    public required string NodeId { get; init; }
    public required string NodePath { get; init; }
    public required string NodeName { get; init; }
    public int ActivationIndex { get; init; }
    public Guid AgentId { get; init; }
    public required string Status { get; init; }
    public bool Steerable { get; init; }
    public string? PermissionMode { get; init; }
    public IReadOnlyList<string> InteractionIds { get; init; } = [];
}

public sealed record AgentflowNodeStatusEntry(string NodeId, string Status, string? InteractionId)
{
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? Round { get; init; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? ActiveMemberId { get; init; }
}

internal static class AgentflowNodeStatusSnapshotReader
{
    public static AgentflowNodeStatusSnapshot? Read(IEnumerable<AgwMessage> messages)
    {
        using var entries = messages.GetEnumerator();
        if (!entries.MoveNext() || !AgwMessageClassifier.IsTurnStart(entries.Current))
            throw new AgwException(ErrorCodes.AgentExecutionFailed, "Node status snapshot is missing the turn start.");

        var start = entries.Current;
        var agentType = ReadProperty(start, AgwMessageClassifier.AgentTypeKey);
        if (agentType == AgwMessageClassifier.AgentTypeValue)
            return null;
        if (
            agentType != AgwMessageClassifier.AgentflowTypeValue
            || !Guid.TryParse(ReadProperty(start, AgwMessageClassifier.TurnIdKey), out var turnId)
            || turnId == Guid.Empty
            || !Guid.TryParse(ReadProperty(start, AgwMessageClassifier.AgentIdKey), out var agentflowId)
            || agentflowId == Guid.Empty
        )
            throw new AgwException(
                ErrorCodes.AgentExecutionFailed,
                "Node status snapshot has an invalid turn identity."
            );
        var revision = ReadRevision(start);
        var statuses = new List<AgentflowNodeStatusEntry>();
        var executions = new OrderedDictionary<Guid, AgentExecutionStatusEntry>();
        OrderedDictionary<string, AgentflowTodoRun> activeRuns = new(StringComparer.Ordinal);
        long? todoSequence = null;
        while (entries.MoveNext())
        {
            var message = entries.Current;
            switch (AgwMessageClassifier.GetMessageType(message))
            {
                case AgwMessageTypes.TurnFinished:
                    return null;
                case AgwMessageTypes.AgentflowNodeStatus:
                    statuses.Add(ReadStatus(message));
                    break;
                case AgwMessageTypes.AgentExecutionStatus:
                    var execution = ReadExecutionStatus(message);
                    executions.TryGetValue(execution.ExecutionId, out var previous);
                    var pending = execution.Status switch
                    {
                        AgwAgentflowNodeStatus.Waiting => (previous?.InteractionIds ?? [])
                            .Union(execution.InteractionIds, StringComparer.Ordinal)
                            .ToArray(),
                        AgwAgentflowNodeStatus.Running => (previous?.InteractionIds ?? [])
                            .Except(execution.InteractionIds, StringComparer.Ordinal)
                            .ToArray(),
                        _ => [],
                    };
                    execution = execution with
                    {
                        Status = pending.Length > 0 ? AgwAgentflowNodeStatus.Waiting : execution.Status,
                        InteractionIds = pending,
                    };
                    executions[execution.ExecutionId] = execution;
                    break;
                case AgwMessageTypes.AgentflowTodo:
                    todoSequence = ReadTodoSequence(message);
                    ApplyTodo(message, activeRuns);
                    break;
            }
        }
        return new AgentflowNodeStatusSnapshot(turnId, agentflowId, revision, statuses)
        {
            Executions = [.. executions.Values],
            Todo = todoSequence is { } sequence ? new AgentflowTodoSnapshot(sequence, [.. activeRuns.Values]) : null,
        };
    }

    private static AgentExecutionStatusEntry ReadExecutionStatus(AgwMessage message)
    {
        return JsonUtil.Deserialize<AgentExecutionStatusEntry>(JsonUtil.Serialize(message.AdditionalProperties))
            ?? throw new AgwException(ErrorCodes.AgentExecutionFailed, "Execution status is missing.");
    }

    private static void ApplyTodo(AgwMessage message, OrderedDictionary<string, AgentflowTodoRun> activeRuns)
    {
        var phase = ReadProperty(message, AgentflowTodoMessages.PhaseKey);
        if (phase == AgentflowTodoMessages.Reset)
        {
            activeRuns.Clear();
            return;
        }

        var runId = ReadProperty(message, AgentflowTodoMessages.RunIdKey);
        if (string.IsNullOrWhiteSpace(runId))
            throw new AgwException(ErrorCodes.AgentExecutionFailed, "Todo event is missing the run ID.");

        switch (phase)
        {
            case AgentflowTodoMessages.Started:
                var source = ReadTodoProperty<AgentflowTodoSource>(message, AgentflowTodoMessages.SourceKey);
                activeRuns.TryAdd(runId, new AgentflowTodoRun(runId, source, []));
                break;
            case AgentflowTodoMessages.Updated:
                if (activeRuns.TryGetValue(runId, out var run))
                {
                    var items = ReadTodoProperty<IReadOnlyList<AgentflowTodoItem>>(
                        message,
                        AgentflowTodoMessages.ItemsKey
                    );
                    activeRuns[runId] = run with { Items = items };
                }
                break;
            case AgentflowTodoMessages.Ended:
                activeRuns.Remove(runId);
                break;
            default:
                throw new AgwException(ErrorCodes.AgentExecutionFailed, "Todo event has an invalid phase.");
        }
    }

    private static long ReadTodoSequence(AgwMessage message) =>
        long.TryParse(
            ReadProperty(message, TurnMessageFactory.TurnSequenceKey),
            CultureInfo.InvariantCulture,
            out var sequence
        )
        && sequence > 0
            ? sequence
            : throw new AgwException(ErrorCodes.AgentExecutionFailed, "Todo event is missing the turn sequence.");

    private static T ReadTodoProperty<T>(AgwMessage message, string key)
        where T : class
    {
        if (message.AdditionalProperties?.TryGetValue(key, out var value) != true)
            throw new AgwException(ErrorCodes.AgentExecutionFailed, $"Todo event is missing the '{key}' property.");
        return (value is JsonElement json ? JsonUtil.Deserialize<T>(json.GetRawText()) : value as T)
            ?? throw new AgwException(ErrorCodes.AgentExecutionFailed, $"Todo event has an invalid '{key}' property.");
    }

    private static int ReadRevision(AgwMessage start)
    {
        if (
            !int.TryParse(
                ReadProperty(start, AgwMessageClassifier.AgentflowRevisionKey),
                NumberStyles.Integer,
                CultureInfo.InvariantCulture,
                out var revision
            )
            || revision <= 0
        )
            throw new AgwException(
                ErrorCodes.AgentExecutionFailed,
                "Node status snapshot has an invalid Agentflow revision."
            );

        return revision;
    }

    private static AgentflowNodeStatusEntry ReadStatus(AgwMessage message)
    {
        var nodeId = ReadProperty(message, AgwMessageClassifier.NodeIdKey);
        var status = ReadProperty(message, AgwMessageClassifier.StatusKey);
        if (
            string.IsNullOrWhiteSpace(nodeId)
            || status
                is not (
                    AgwAgentflowNodeStatus.Running
                    or AgwAgentflowNodeStatus.Waiting
                    or AgwAgentflowNodeStatus.Completed
                    or AgwAgentflowNodeStatus.Failed
                )
        )
            throw new AgwException(
                ErrorCodes.AgentExecutionFailed,
                "Node status snapshot contains an invalid node status."
            );

        int? round = null;
        if (ReadProperty(message, AgwMessageClassifier.RoundKey) is { } value)
        {
            if (
                status != AgwAgentflowNodeStatus.Running
                || !int.TryParse(value, CultureInfo.InvariantCulture, out var currentRound)
                || currentRound <= 0
            )
                throw new AgwException(
                    ErrorCodes.AgentExecutionFailed,
                    "Node status snapshot contains an invalid round."
                );
            round = currentRound;
        }

        var activeMemberId = ReadProperty(message, AgwMessageClassifier.ActiveMemberIdKey);
        if (activeMemberId is not null && (round is null || activeMemberId.Length == 0))
            throw new AgwException(
                ErrorCodes.AgentExecutionFailed,
                "Node status snapshot contains an invalid active member ID."
            );

        return new AgentflowNodeStatusEntry(
            nodeId,
            status,
            ReadProperty(message, AgwMessageClassifier.InteractionIdKey)
        )
        {
            Round = round,
            ActiveMemberId = activeMemberId,
        };
    }

    private static string? ReadProperty(AgwMessage message, string key) =>
        message.AdditionalProperties?.TryGetValue(key, out var value) == true ? value?.ToString() : null;
}
