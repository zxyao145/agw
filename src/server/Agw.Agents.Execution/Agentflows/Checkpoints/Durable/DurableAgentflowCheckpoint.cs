using System.Text.Json;
using Agw.Agents.Execution.Turns;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agentflows.Checkpoints.Durable;

/// <summary>
/// 可跨 Server 持久化并恢复的 Agentflow JSON checkpoint。
/// </summary>
internal sealed record DurableAgentflowCheckpoint
{
    /// <summary>
    /// 获取 checkpoint 所属的 workflow session 标识。
    /// </summary>
    public required string SessionId { get; init; }

    /// <summary>
    /// 获取 checkpoint 标识。
    /// </summary>
    public required string CheckpointId { get; init; }

    /// <summary>
    /// 获取父 checkpoint 的 workflow session 标识。
    /// </summary>
    public string? ParentSessionId { get; init; }

    /// <summary>
    /// 获取父 checkpoint 标识。
    /// </summary>
    public string? ParentCheckpointId { get; init; }

    /// <summary>
    /// 获取 MAF 生成的 checkpoint JSON 内容。
    /// </summary>
    public required JsonElement Payload { get; init; }

    public IReadOnlyList<AgentExecutionRecoveryPoint> RecoveryPoints { get; init; } = [];

    public IReadOnlyDictionary<Guid, Guid> RestoredExecutions { get; init; } = new Dictionary<Guid, Guid>();

    public IReadOnlyDictionary<string, int> CodexProviderTurnCounts { get; init; } = new Dictionary<string, int>();
}

internal sealed record AgentExecutionRecoveryPoint(
    string NodePath,
    int ActivationIndex,
    Guid ExecutionId,
    string HistoryScope,
    long HistoryBoundary,
    string InputJson,
    AgentTurnCheckpoint? InstanceCheckpoint,
    IReadOnlyList<ChatMessage>? FinalResponse
);
