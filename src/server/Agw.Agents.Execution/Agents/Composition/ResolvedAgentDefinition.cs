using Agw.Agents.Execution.Agents.Context.Workspace;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agents.Composition;

public sealed class ResolvedAgentDefinition
{
    public required string Id { get; init; }

    public required string Name { get; init; }

    public string? Description { get; init; }

    public string? SystemPrompt { get; init; }

    public required string ModelId { get; init; }

    /// <summary>
    /// chat span 与工具 span 是否记录消息、工具参数与结果。
    /// Whether chat and tool spans record messages, tool arguments and results.
    /// </summary>
    public required bool CaptureMessageContent { get; init; }

    public required ChatHistoryProvider ChatHistoryProvider { get; init; }

    public AIContextProvider? CompactionProvider { get; init; }

    internal AgentsMdContext? AgentsMd { get; init; }

    public int? MaxOutputTokens { get; init; }

    public ReasoningEffort? ReasoningEffort { get; init; }

    /// <summary>Structured-output format parsed once from the agent's response schema, when configured.</summary>
    public ChatResponseFormat? ResponseFormat { get; init; }
}
