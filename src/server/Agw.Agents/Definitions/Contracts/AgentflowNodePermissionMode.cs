namespace Agw.Agents.Definitions.Contracts;

public sealed record AgentflowNodePermissionMode
{
    public AgentflowNodePermissionMode(
        Guid agentflowId,
        string nodePath,
        Guid agentId,
        AgwPermissionMode? permissionMode
    )
    {
        AgentflowId = agentflowId;
        NodePath = nodePath;
        AgentId = agentId;
        PermissionMode = permissionMode;
    }

    public Guid AgentflowId { get; init; }
    public string NodePath { get; init; }
    public Guid AgentId { get; init; }
    public AgwPermissionMode? PermissionMode { get; init; }

    public static AgwPermissionMode? Resolve(
        IReadOnlyList<AgentflowNodePermissionMode> modes,
        Guid agentflowId,
        string nodePath,
        Guid agentId,
        AgwPermissionMode? turnMode
    ) =>
        modes
            .FirstOrDefault(mode =>
                mode.AgentflowId == agentflowId
                && string.Equals(mode.NodePath, nodePath, StringComparison.Ordinal)
                && mode.AgentId == agentId
            )
            ?.PermissionMode
        ?? turnMode;
}
