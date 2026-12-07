using Agw.Agents.Application.Persistence;
using Agw.Agents.Contracts.Catalog;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Agents.ExternalAgents;
using Agw.Auth.Contracts;
using Agw.Providers.Contracts;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Microsoft.EntityFrameworkCore;

namespace Agw.Agents.Definitions.Facades;

public sealed class AgentCatalogFacade
    : IAgentCatalogFacade,
        IAgentReferenceFacade,
        IAgentProviderCompatibilityFacade,
        IAgentTargetNamesFacade
{
    private readonly IAgentsDbContext _dbContext;
    private readonly IUserInfoService _userInfoService;

    public AgentCatalogFacade(IAgentsDbContext dbContext, IUserInfoService userInfoService)
    {
        _dbContext = dbContext;
        _userInfoService = userInfoService;
    }

    public async Task<IReadOnlyList<AgentDescriptor>> ListDiscoverableAsync(
        CancellationToken cancellationToken = default
    )
    {
        var ownerUserId = ResolveOwnerUserId();
        var agents = await _dbContext
            .Agents.AsNoTracking()
            .Where(agent => agent.CreateBy == ownerUserId)
            .OrderBy(agent => agent.Name)
            .ToArrayAsync(cancellationToken)
            .ConfigureAwait(false);
        return agents.Select(Map).ToArray();
    }

    public async Task<AgentDescriptor?> FindDiscoverableByNameAsync(
        string name,
        CancellationToken cancellationToken = default
    )
    {
        var normalizedName = name.Trim();
        var ownerUserId = ResolveOwnerUserId();
        var agent = await _dbContext
            .Agents.AsNoTracking()
            .SingleOrDefaultAsync(
                item => item.Name == normalizedName && item.CreateBy == ownerUserId,
                cancellationToken
            )
            .ConfigureAwait(false);
        return agent == null ? null : Map(agent);
    }

    public async Task<IReadOnlySet<Guid>> FilterExistingMcpServerIdsAsync(
        IReadOnlyCollection<Guid> serverIds,
        CancellationToken cancellationToken = default
    )
    {
        if (serverIds.Count == 0)
        {
            return new HashSet<Guid>();
        }

        var ids = serverIds.Where(id => id != Guid.Empty).Distinct().ToArray();
        var ownerUserId = ResolveOwnerUserId();
        return await _dbContext
            .McpToolServers.AsNoTracking()
            .Where(server => ids.Contains(server.Id) && server.CreateBy == ownerUserId)
            .Select(server => server.Id)
            .ToHashSetAsync(cancellationToken)
            .ConfigureAwait(false);
    }

    public async Task<bool> IsOwnedTargetAsync(
        AgentRuntimeType type,
        Guid id,
        string ownerUserId,
        CancellationToken cancellationToken = default
    )
    {
        if (id == Guid.Empty || string.IsNullOrWhiteSpace(ownerUserId))
        {
            return false;
        }

        if (
            UserInfoUtil.IsContextActive
            && !string.Equals(UserInfoUtil.RequiredUserId, ownerUserId.Trim(), StringComparison.Ordinal)
        )
        {
            return false;
        }

        return type switch
        {
            AgentRuntimeType.Agent => await _dbContext
                .Agents.AsNoTracking()
                .AnyAsync(agent => agent.Id == id && agent.CreateBy == ownerUserId, cancellationToken),
            AgentRuntimeType.Agentflow => await _dbContext
                .Agentflows.AsNoTracking()
                .AnyAsync(agentflow => agentflow.Id == id && agentflow.CreateBy == ownerUserId, cancellationToken),
            _ => false,
        };
    }

    public async Task<bool> SupportsNoToolsAsync(
        AgentRuntimeType type,
        Guid id,
        CancellationToken cancellationToken = default
    )
    {
        if (id == Guid.Empty)
        {
            return false;
        }

        var ownerUserId = ResolveOwnerUserId();
        return type switch
        {
            AgentRuntimeType.Agent => await SupportsNoToolsAgentAsync(id, ownerUserId, cancellationToken)
                .ConfigureAwait(false),
            AgentRuntimeType.Agentflow => await SupportsNoToolsAgentflowAsync(id, ownerUserId, [], cancellationToken)
                .ConfigureAwait(false),
            _ => false,
        };
    }

    public async Task<AgentCatalogMetrics> GetMetricsAsync(CancellationToken cancellationToken = default)
    {
        var ownerUserId = ResolveOwnerUserId();
        var agentCount = await _dbContext
            .Agents.CountAsync(agent => agent.CreateBy == ownerUserId, cancellationToken)
            .ConfigureAwait(false);
        var agentflowCount = await _dbContext
            .Agentflows.CountAsync(agentflow => agentflow.CreateBy == ownerUserId, cancellationToken)
            .ConfigureAwait(false);
        return new AgentCatalogMetrics(agentCount, agentflowCount);
    }

    public async Task<IReadOnlyDictionary<Guid, string>> GetTargetNamesAsync(
        AgentRuntimeType type,
        IReadOnlyCollection<Guid> targetIds,
        CancellationToken cancellationToken
    )
    {
        var owner = ResolveOwnerUserId();
        return type switch
        {
            AgentRuntimeType.Agent => await _dbContext
                .Agents.AsNoTracking()
                .Where(agent => targetIds.Contains(agent.Id) && agent.CreateBy == owner)
                .Select(agent => new
                {
                    agent.Id,
                    Name = string.IsNullOrWhiteSpace(agent.DisplayName) ? agent.Name : agent.DisplayName,
                })
                .ToDictionaryAsync(agent => agent.Id, agent => agent.Name, cancellationToken),
            AgentRuntimeType.Agentflow => await _dbContext
                .Agentflows.AsNoTracking()
                .Where(agentflow => targetIds.Contains(agentflow.Id) && agentflow.CreateBy == owner)
                .Select(agentflow => new { agentflow.Id, agentflow.Name })
                .ToDictionaryAsync(agentflow => agentflow.Id, agentflow => agentflow.Name, cancellationToken),
            _ => new Dictionary<Guid, string>(),
        };
    }

    public async Task<bool> UsesAnyModelProviderAsync(
        IReadOnlyCollection<Guid> modelProviderIds,
        CancellationToken cancellationToken = default
    )
    {
        var ids = modelProviderIds.Where(id => id != Guid.Empty).Distinct().ToArray();
        if (ids.Length == 0)
        {
            return false;
        }

        var ownerUserId = ResolveOwnerUserId();
        var usedByAgent = await _dbContext.Agents.AnyAsync(
            agent =>
                agent.CreateBy == ownerUserId
                && (
                    agent.ModelProviderId.HasValue && ids.Contains(agent.ModelProviderId.Value)
                    || agent.SummaryModelProviderId.HasValue && ids.Contains(agent.SummaryModelProviderId.Value)
                ),
            cancellationToken
        );
        if (usedByAgent)
        {
            return true;
        }

        var revisionsByAgentflow = await _dbContext
            .Agentflows.AsNoTracking()
            .Where(agentflow => agentflow.CreateBy == ownerUserId)
            .Select(agentflow => new
            {
                agentflow.Id,
                agentflow.LatestRevision,
                agentflow.PublishedRevision,
            })
            .ToListAsync(cancellationToken)
            .ConfigureAwait(false);
        foreach (
            var revisionGroup in revisionsByAgentflow
                .SelectMany(agentflow => new[] { agentflow.LatestRevision, agentflow.PublishedRevision })
                .Where(revision => revision > 0)
                .Distinct()
        )
        {
            var agentflowIds = revisionsByAgentflow
                .Where(agentflow =>
                    agentflow.LatestRevision == revisionGroup || agentflow.PublishedRevision == revisionGroup
                )
                .Select(agentflow => agentflow.Id)
                .ToArray();
            if (
                await _dbContext.AgentflowNodes.AnyAsync(
                    node =>
                        agentflowIds.Contains(node.AgentflowId)
                        && node.AgentflowRevision == revisionGroup
                        && node.Kind == AgentflowNodeKind.Output
                        && node.SummaryModelProviderId.HasValue
                        && ids.Contains(node.SummaryModelProviderId.Value),
                    cancellationToken
                )
            )
            {
                return true;
            }

            var publishEventsConfigs = await _dbContext
                .AgentflowNodes.AsNoTracking()
                .Where(node =>
                    agentflowIds.Contains(node.AgentflowId)
                    && node.AgentflowRevision == revisionGroup
                    && node.Kind == AgentflowNodeKind.PublishEvents
                )
                .Select(node => node.ConfigJson)
                .ToArrayAsync(cancellationToken)
                .ConfigureAwait(false);
            if (
                publishEventsConfigs.Any(configJson =>
                    AgentflowDefinitionJson.ReadOptions<PublishEventsOptions>(configJson)
                        is { GeneratedFields.Count: > 0, ModelProviderId: { } id }
                    && ids.Contains(id)
                )
            )
            {
                return true;
            }
        }

        return false;
    }

    public async Task EnsureCompatibleAsync(
        IReadOnlyCollection<Guid> modelProviderIds,
        ProviderType providerType,
        CancellationToken cancellationToken = default
    )
    {
        var ownerUserId = ResolveOwnerUserId();
        var kinds = await _dbContext
            .Agents.AsNoTracking()
            .Where(agent =>
                agent.CreateBy == ownerUserId
                && agent.Type == AgentType.External
                && agent.ModelProviderId.HasValue
                && modelProviderIds.Contains(agent.ModelProviderId.Value)
            )
            .Select(agent => agent.ExternalAgentKind)
            .Distinct()
            .ToListAsync(cancellationToken);
        foreach (var kind in kinds)
        {
            ExternalAgentDefaults.ValidateProviderType(kind, providerType);
        }
    }

    public async Task<IReadOnlyDictionary<Guid, IReadOnlyList<Guid>>> GetAgentIdsBySkillIdsAsync(
        IReadOnlyCollection<Guid> skillIds,
        CancellationToken cancellationToken = default
    )
    {
        if (skillIds.Count == 0)
        {
            return new Dictionary<Guid, IReadOnlyList<Guid>>();
        }

        var ids = skillIds.ToHashSet();
        var ownerUserId = ResolveOwnerUserId();
        var relations = await _dbContext
            .AgentSkillRelations.AsNoTracking()
            .Where(relation => ids.Contains(relation.SkillId) && relation.Agent!.CreateBy == ownerUserId)
            .ToListAsync(cancellationToken)
            .ConfigureAwait(false);
        return relations
            .GroupBy(relation => relation.SkillId)
            .ToDictionary(
                group => group.Key,
                group => (IReadOnlyList<Guid>)group.Select(relation => relation.AgentId).Distinct().ToArray()
            );
    }

    public async Task RemoveSkillBindingsAsync(Guid skillId, CancellationToken cancellationToken = default)
    {
        var ownerUserId = ResolveOwnerUserId();
        var relations = await _dbContext
            .AgentSkillRelations.Where(relation =>
                relation.SkillId == skillId && relation.Agent!.CreateBy == ownerUserId
            )
            .ToListAsync(cancellationToken)
            .ConfigureAwait(false);
        foreach (var relation in relations)
        {
            _dbContext.AgentSkillRelations.Remove(relation);
        }
        await _dbContext.SaveChangesAsync(cancellationToken).ConfigureAwait(false);
    }

    private string ResolveOwnerUserId() => _userInfoService.RequiredUserId;

    private async Task<bool> SupportsNoToolsAgentAsync(
        Guid agentId,
        string ownerUserId,
        CancellationToken cancellationToken
    )
    {
        var agent = await _dbContext
            .Agents.AsNoTracking()
            .Where(item => item.Id == agentId && item.CreateBy == ownerUserId)
            .Select(item => new { item.Type, item.ExternalAgentKind })
            .SingleOrDefaultAsync(cancellationToken)
            .ConfigureAwait(false);
        return agent != null
            && (
                agent.Type == AgentType.System
                || agent.ExternalAgentKind == Agw.Agents.Contracts.Execution.EngineKind.ClaudeCode
            );
    }

    private async Task<bool> SupportsNoToolsAgentflowAsync(
        Guid agentflowId,
        string ownerUserId,
        HashSet<Guid> visited,
        CancellationToken cancellationToken
    )
    {
        if (!visited.Add(agentflowId))
        {
            return true;
        }

        var flow = await _dbContext
            .Agentflows.AsNoTracking()
            .Where(item => item.Id == agentflowId && item.CreateBy == ownerUserId)
            .Select(item => new { item.PublishedRevision })
            .SingleOrDefaultAsync(cancellationToken)
            .ConfigureAwait(false);
        if (flow == null || flow.PublishedRevision < 1)
        {
            return false;
        }

        var nodes = await _dbContext
            .AgentflowNodes.AsNoTracking()
            .Where(node => node.AgentflowId == agentflowId && node.AgentflowRevision == flow.PublishedRevision)
            .Select(node => new { node.Kind, node.RelateId })
            .ToArrayAsync(cancellationToken)
            .ConfigureAwait(false);
        var members = await _dbContext
            .AgentflowBlockMembers.AsNoTracking()
            .Where(member => member.AgentflowId == agentflowId && member.AgentflowRevision == flow.PublishedRevision)
            .Select(member => new { member.Kind, member.RelateId })
            .ToArrayAsync(cancellationToken)
            .ConfigureAwait(false);
        var agentIds = nodes
            .Where(node => node.Kind == AgentflowNodeKind.Agent && node.RelateId.HasValue)
            .Select(node => node.RelateId!.Value)
            .Concat(members.Where(member => member.Kind == AgentflowNodeKind.Agent).Select(member => member.RelateId))
            .Distinct()
            .ToArray();
        if (agentIds.Length > 0)
        {
            var supportedAgentCount = await _dbContext
                .Agents.AsNoTracking()
                .Where(agent =>
                    agentIds.Contains(agent.Id)
                    && agent.CreateBy == ownerUserId
                    && (
                        agent.Type == AgentType.System
                        || agent.ExternalAgentKind == Agw.Agents.Contracts.Execution.EngineKind.ClaudeCode
                    )
                )
                .CountAsync(cancellationToken)
                .ConfigureAwait(false);
            if (supportedAgentCount != agentIds.Length)
            {
                return false;
            }
        }

        foreach (
            var nestedAgentflowId in nodes
                .Where(node => node.Kind == AgentflowNodeKind.WorkflowAsAgent && node.RelateId.HasValue)
                .Select(node => node.RelateId!.Value)
                .Concat(
                    members
                        .Where(member => member.Kind == AgentflowNodeKind.WorkflowAsAgent)
                        .Select(member => member.RelateId)
                )
                .Distinct()
        )
        {
            if (
                !await SupportsNoToolsAgentflowAsync(nestedAgentflowId, ownerUserId, visited, cancellationToken)
                    .ConfigureAwait(false)
            )
            {
                return false;
            }
        }

        return true;
    }

    private static AgentDescriptor Map(Agent agent)
    {
        var discoveryDescription =
            string.IsNullOrWhiteSpace(agent.SystemPrompt) ? "An AI agent"
            : agent.SystemPrompt.Length > 200 ? $"{agent.SystemPrompt[..200]}..."
            : agent.SystemPrompt;
        return new AgentDescriptor(agent.Id, agent.Name, agent.DisplayName, discoveryDescription);
    }
}
