using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Contracts;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Agents.Execution.Configuration;
using Agw.Auth.Contracts;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace Agw.Agents.Definitions.Agents;

public sealed class ExecutionPermissionService
{
    private readonly IAgentsDbContext _db;
    private readonly IAgentflowRevisionSnapshotReader _snapshots;
    private readonly AgentflowAgentNodeEnumerator _agentNodes;
    private readonly ExecutionProvider _provider;

    public ExecutionPermissionService(
        IAgentsDbContext db,
        IAgentflowRevisionSnapshotReader snapshots,
        AgentflowAgentNodeEnumerator agentNodes,
        IOptions<ExecutionProviderOptions> executionOptions
    )
    {
        _db = db;
        _snapshots = snapshots;
        _agentNodes = agentNodes;
        _provider = executionOptions.Value.Provider;
    }

    public static ExecutionPermissionCapabilities ForAgent(Agent agent, ExecutionProvider provider) =>
        agent switch
        {
            var definition when ExternalAgentRules.UsesA2AEndpoint(definition) => new(
                [AgwPermissionMode.FullAccess],
                SupportsNoTools: false,
                "Remote A2A agents run their own tools; Agw permission modes do not apply."
            ),
            { Type: AgentType.External, ExternalAgentKind: EngineKind.Codex or EngineKind.Pi } => new(
                [AgwPermissionMode.FullAccess],
                SupportsNoTools: false,
                $"The current {agent.ExternalAgentKind} SDK integration supports Full access only."
            ),
            { Type: AgentType.External, ExternalAgentKind: EngineKind.ACP }
                when provider == ExecutionProvider.Distributed => new(
                [AgwPermissionMode.FullAccess],
                SupportsNoTools: false,
                "ACP agents support Full access only with the Distributed execution provider."
            ),
            _ => new(
                [AgwPermissionMode.FullAccess, AgwPermissionMode.AlwaysAsk, AgwPermissionMode.AllowSameArguments],
                SupportsNoTools: agent.Type == AgentType.System || agent.ExternalAgentKind == EngineKind.ClaudeCode
            ),
        };

    public static void Validate(Agent agent, ExecutionProvider provider, AgwPermissionMode? mode) =>
        Validate(ForAgent(agent, provider), mode);

    public static void Validate(ExecutionPermissionCapabilities capabilities, AgwPermissionMode? mode)
    {
        if (mode.HasValue && !capabilities.SupportedPermissionModes.Contains(mode.Value))
            throw new AgwException(
                ErrorCodes.InvalidParam,
                capabilities.Reason ?? "This permission mode is not supported."
            );
    }

    public Task<ExecutionPermissionCapabilities> GetAsync(
        AgentRuntimeType type,
        Guid id,
        CancellationToken ct = default
    ) => GetAsync(type, id, agentflowRevision: null, ct: ct);

    public async Task<ExecutionPermissionCapabilities> GetAsync(
        AgentRuntimeType type,
        Guid id,
        int? agentflowRevision,
        CancellationToken ct = default
    )
    {
        var owner = UserInfoUtil.RequiredUserId;
        if (agentflowRevision is <= 0)
        {
            throw new AgwException(ErrorCodes.InvalidParam);
        }

        if (type == AgentRuntimeType.Agent)
        {
            if (agentflowRevision.HasValue)
            {
                throw new AgwException(ErrorCodes.InvalidParam);
            }

            var agent =
                await _db.Agents.AsNoTracking().SingleOrDefaultAsync(a => a.Id == id && a.CreateBy == owner, ct)
                ?? throw new AgwException(ErrorCodes.ResourceNotFound);
            return ForAgent(agent, _provider);
        }
        if (type != AgentRuntimeType.Agentflow)
            throw new AgwException(ErrorCodes.InvalidParam);
        var snapshot = await _snapshots.CreateRevisionSnapshotAsync(id, agentflowRevision ?? 0, ct);
        return await GetAgentflowAsync(id, snapshot, ct);
    }

    public Task<ExecutionPermissionCapabilities> GetForTargetAsync(
        AgentRuntimeType type,
        Guid id,
        AgentflowRevisionSnapshot? snapshot,
        CancellationToken ct = default
    )
    {
        if (snapshot is null)
        {
            return GetAsync(type, id, ct);
        }

        if (type != AgentRuntimeType.Agentflow)
        {
            throw new AgwException(ErrorCodes.InvalidParam);
        }

        return GetAgentflowAsync(id, snapshot, ct);
    }

    public async Task<ExecutionPermissionCapabilities> GetAgentflowAsync(
        Guid agentflowId,
        AgentflowRevisionSnapshot snapshot,
        CancellationToken ct = default
    )
    {
        if (snapshot.RootRevision <= 0)
            throw new AgwException(ErrorCodes.AgentflowRevisionNotFound);

        var agentNodes = await _agentNodes.EnumerateAsync(agentflowId, snapshot, ct).ConfigureAwait(false);
        var agentIds = agentNodes.Select(node => node.AgentId).Distinct().ToArray();
        var agents = await _db.Agents.AsNoTracking().Where(agent => agentIds.Contains(agent.Id)).ToListAsync(ct);
        if (agents.Count != agentIds.Length)
        {
            throw new AgwException(ErrorCodes.ResourceNotFound);
        }

        var agentsById = agents.ToDictionary(agent => agent.Id);
        var nodeCapabilities = agentNodes
            .Select(node => (Node: node, Capabilities: ForAgent(agentsById[node.AgentId], _provider)))
            .ToArray();
        return IntersectCapabilities(nodeCapabilities.Select(item => item.Capabilities).ToArray()) with
        {
            AgentNodes = nodeCapabilities
                .Select(item => new AgentflowNodePermissionCapability(
                    item.Node.NodePath,
                    item.Node.NodeName,
                    item.Node.AgentId,
                    item.Capabilities.SupportedPermissionModes,
                    item.Capabilities.SupportsNoTools,
                    item.Capabilities.Reason
                ))
                .ToArray(),
        };
    }

    public async Task ValidateAgentflowAsync(
        Guid agentflowId,
        AgentflowRevisionSnapshot snapshot,
        AgwPermissionMode? mode,
        IReadOnlyList<AgentflowNodePermissionMode> nodePermissionModes,
        CancellationToken ct = default
    )
    {
        if (snapshot.RootRevision <= 0)
        {
            throw new AgwException(ErrorCodes.AgentflowRevisionNotFound);
        }

        var agentNodes = await _agentNodes.EnumerateAsync(agentflowId, snapshot, ct).ConfigureAwait(false);
        var agentIds = agentNodes.Select(node => node.AgentId).Distinct().ToArray();
        var agents = await _db.Agents.AsNoTracking().Where(agent => agentIds.Contains(agent.Id)).ToListAsync(ct);
        if (agents.Count != agentIds.Length)
        {
            throw new AgwException(ErrorCodes.ResourceNotFound);
        }

        var agentsById = agents.ToDictionary(agent => agent.Id);
        foreach (var node in agentNodes)
        {
            var nodeMode = AgentflowNodePermissionMode.Resolve(
                nodePermissionModes,
                agentflowId,
                node.NodePath,
                node.AgentId,
                mode
            );
            try
            {
                Validate(agentsById[node.AgentId], _provider, nodeMode);
            }
            catch (AgwException exception) when (exception.Code == ErrorCodes.InvalidParam.Code)
            {
                throw new AgwException(ErrorCodes.InvalidParam, $"{node.NodeName}: {exception.Message}");
            }
        }
    }

    private static ExecutionPermissionCapabilities IntersectCapabilities(
        IReadOnlyList<ExecutionPermissionCapabilities> agentCapabilities
    )
    {
        var supported = new HashSet<AgwPermissionMode>(Enum.GetValues<AgwPermissionMode>());
        var supportsNoTools = true;
        string? reason = null;
        foreach (var capability in agentCapabilities)
        {
            supported.IntersectWith(capability.SupportedPermissionModes);
            supportsNoTools &= capability.SupportsNoTools;
            reason ??= capability.Reason;
        }
        return new(supported.Order().ToArray(), supportsNoTools, reason);
    }
}
