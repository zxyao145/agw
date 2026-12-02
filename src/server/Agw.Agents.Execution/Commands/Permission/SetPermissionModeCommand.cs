using Agw.Agents.Execution.Commands.Abstracts;

namespace Agw.Agents.Execution.Commands.Permission;

public sealed class SetPermissionModeCommand : AgentRunCommand
{
    public AgwPermissionMode? PermissionMode { get; set; }

    public Guid? AgentflowId { get; set; }

    public string? NodePath { get; set; }

    public Guid? AgentId { get; set; }
}
