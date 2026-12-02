namespace Agw.Agents.Definitions.Contracts;

public sealed record ExecutionPermissionCapabilities(
    IReadOnlyList<AgwPermissionMode> SupportedPermissionModes,
    bool SupportsNoTools,
    string? Reason = null
)
{
    public IReadOnlyList<AgentflowNodePermissionCapability> AgentNodes { get; init; } = [];
}

public sealed record AgentflowNodePermissionCapability
{
    public AgentflowNodePermissionCapability(
        string nodePath,
        string nodeName,
        Guid agentId,
        IReadOnlyList<AgwPermissionMode> supportedPermissionModes,
        bool supportsNoTools,
        string? reason
    )
    {
        NodePath = nodePath;
        NodeName = nodeName;
        AgentId = agentId;
        SupportedPermissionModes = supportedPermissionModes;
        SupportsNoTools = supportsNoTools;
        Reason = reason;
    }

    public string NodePath { get; init; }
    public string NodeName { get; init; }
    public Guid AgentId { get; init; }
    public IReadOnlyList<AgwPermissionMode> SupportedPermissionModes { get; init; }
    public bool SupportsNoTools { get; init; }
    public string? Reason { get; init; }
}
