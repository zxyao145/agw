using Agw.Agents.Execution.Commands.Abstracts;

namespace Agw.Agents.Execution.Commands.Mode;

public sealed class SetModeCommand : AgentRunCommand
{
    public Guid AgentId { get; set; }

    public string Mode { get; set; } = string.Empty;

    public Guid? AgentflowId { get; set; }

    public string? NodePath { get; set; }

    public int? AgentflowRevision { get; set; }
}
