using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Contracts;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Agents.Execution.Configuration;
using Agw.Auth.Contracts;
using Agw.Projects.Contracts.Runtime;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Exceptions;
using Agw.Shared.Tooling;
using Agw.Tools;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace Agw.Agents.Definitions.Agents;

/// <summary>
/// 查询执行目标在 Turn 运行期间接收输入的能力；目标必须属于当前用户。
/// Queries whether an execution target accepts input while a turn runs; the target must belong to the current user.
/// </summary>
public sealed class ExecutionInputService
{
    private readonly IAgentsDbContext _db;
    private readonly IAgentflowRevisionSnapshotReader _snapshots;
    private readonly AgentflowAgentNodeEnumerator _agentNodes;
    private readonly IProjectRuntimeFacade _projects;
    private readonly IProjectDefaultResolver _projectDefaults;
    private readonly ExecutionProvider _provider;

    public ExecutionInputService(
        IAgentsDbContext db,
        IAgentflowRevisionSnapshotReader snapshots,
        AgentflowAgentNodeEnumerator agentNodes,
        IProjectRuntimeFacade projects,
        IProjectDefaultResolver projectDefaults,
        IOptions<ExecutionProviderOptions> executionOptions
    )
    {
        _db = db;
        _snapshots = snapshots;
        _agentNodes = agentNodes;
        _projects = projects;
        _projectDefaults = projectDefaults;
        _provider = executionOptions.Value.Provider;
    }

    public Task<ExecutionInputCapabilities> GetAsync(
        AgentRuntimeType type,
        Guid id,
        CancellationToken cancellationToken = default
    ) => GetAsync(type, id, agentflowRevision: null, projectId: null, cancellationToken);

    public async Task<ExecutionInputCapabilities> GetAsync(
        AgentRuntimeType type,
        Guid id,
        int? agentflowRevision,
        Guid? projectId,
        CancellationToken cancellationToken = default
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
                await _db
                    .Agents.AsNoTracking()
                    .SingleOrDefaultAsync(
                        candidate => candidate.Id == id && candidate.CreateBy == owner,
                        cancellationToken
                    )
                ?? throw new AgwException(ErrorCodes.ResourceNotFound);
            return ExecutionInputCapabilities.ForEngine(
                agent.Type == AgentType.System ? EngineKind.Maf : agent.ExternalAgentKind,
                _provider
            );
        }

        if (type != AgentRuntimeType.Agentflow)
            throw new AgwException(ErrorCodes.InvalidParam);

        var snapshot = await _snapshots
            .CreateRevisionSnapshotAsync(id, agentflowRevision ?? 0, cancellationToken)
            .ConfigureAwait(false);
        var agentNodes = await _agentNodes.EnumerateAsync(id, snapshot, cancellationToken).ConfigureAwait(false);
        var agentIds = agentNodes.Select(node => node.AgentId).Distinct().ToArray();
        var agents = await _db
            .Agents.AsNoTracking()
            .Where(agent => agentIds.Contains(agent.Id))
            .ToListAsync(cancellationToken);
        if (agents.Count != agentIds.Length)
        {
            throw new AgwException(ErrorCodes.ResourceNotFound);
        }

        ProjectRuntimeSnapshot? project = null;
        var resolvedProjectId =
            projectId ?? await _projectDefaults.ResolveDefaultProjectIdAsync(cancellationToken).ConfigureAwait(false);
        if (resolvedProjectId.HasValue)
        {
            project = await _projects
                .GetForCurrentUserAsync(resolvedProjectId.Value, cancellationToken)
                .ConfigureAwait(false);
            if (project is null)
            {
                throw new AgwException(ErrorCodes.ResourceNotFound);
            }
        }

        var receivers = await FindTurnInputReceiversAsync(id, snapshot, cancellationToken).ConfigureAwait(false);
        var agentsById = agents.ToDictionary(agent => agent.Id);
        var inputNodes = agentNodes
            .Select(node =>
            {
                var agent = agentsById[node.AgentId];
                var tools = ToolValueResolution.Resolve(agent.Tools, project?.Tools);
                var supportsMode = tools.ToolBlocks.Any(block =>
                    block.GetDefinitionName() == ToolBlockDefinitionNames.Mode
                );
                return new AgentflowInputNode(
                    node.NodePath,
                    node.NodeName,
                    node.AgentId,
                    supportsMode,
                    supportsMode ? ModeToolBlockDefinition.ExecuteModeName : null,
                    receivers.Contains(node.NodePath)
                );
            })
            .ToArray();
        return ExecutionInputCapabilities.ForAgentflow(
            agents.Select(agent => agent.Type == AgentType.System ? EngineKind.Maf : agent.ExternalAgentKind),
            _provider
        ) with
        {
            AgentflowRevision = snapshot.RootRevision,
            AgentNodes = inputNodes,
        };
    }

    private async Task<IReadOnlySet<string>> FindTurnInputReceiversAsync(
        Guid agentflowId,
        AgentflowRevisionSnapshot snapshot,
        CancellationToken cancellationToken
    )
    {
        var receivers = new HashSet<string>(StringComparer.Ordinal);
        await TraverseDefinitionAsync(
                agentflowId,
                snapshot.RootRevision,
                parentNodePath: null,
                new HashSet<Guid> { agentflowId },
                snapshot,
                receivers,
                cancellationToken
            )
            .ConfigureAwait(false);
        return receivers;
    }

    private async Task<bool> TraverseDefinitionAsync(
        Guid agentflowId,
        int revision,
        string? parentNodePath,
        IReadOnlySet<Guid> ancestors,
        AgentflowRevisionSnapshot snapshot,
        ISet<string> receivers,
        CancellationToken cancellationToken
    )
    {
        var nodes = await _db
            .AgentflowNodes.AsNoTracking()
            .Where(node => node.AgentflowId == agentflowId && node.AgentflowRevision == revision)
            .ToListAsync(cancellationToken)
            .ConfigureAwait(false);
        var edges = await _db
            .AgentflowEdges.AsNoTracking()
            .Where(edge => edge.AgentflowId == agentflowId && edge.AgentflowRevision == revision)
            .ToListAsync(cancellationToken)
            .ConfigureAwait(false);
        var members = await _db
            .AgentflowBlockMembers.AsNoTracking()
            .Where(member => member.AgentflowId == agentflowId && member.AgentflowRevision == revision)
            .ToListAsync(cancellationToken)
            .ConfigureAwait(false);
        var nodesById = nodes.ToDictionary(node => node.NodeId, StringComparer.Ordinal);
        var outgoing = edges
            .GroupBy(edge => edge.SourceNodeId)
            .ToDictionary(
                group => group.Key,
                group => group.Select(edge => edge.TargetNodeId).ToArray(),
                StringComparer.Ordinal
            );
        var incomingIds = edges.Select(edge => edge.TargetNodeId).ToHashSet(StringComparer.Ordinal);
        var membersByNode = members
            .GroupBy(member => member.NodeId)
            .ToDictionary(group => group.Key, group => group.ToArray(), StringComparer.Ordinal);
        var visited = new HashSet<string>(StringComparer.Ordinal);
        var found = false;

        foreach (var root in nodes.Where(node => !incomingIds.Contains(node.NodeId)))
            found |= await VisitNodeAsync(root).ConfigureAwait(false);

        return found;

        async Task<bool> VisitNodeAsync(AgentflowNode node)
        {
            if (!visited.Add(node.NodeId))
                return false;

            var nodePath = AgentflowNodePathRules.Append(parentNodePath, node.NodeId);
            switch (node.Kind)
            {
                case AgentflowNodeKind.Agent:
                    receivers.Add(nodePath);
                    return true;
                case AgentflowNodeKind.WorkflowAsAgent:
                    if (
                        await VisitNestedAsync(
                                node.RelateId ?? throw new AgwException(ErrorCodes.InvalidParam),
                                nodePath,
                                node.NodeId,
                                memberId: null
                            )
                            .ConfigureAwait(false)
                    )
                        return true;
                    break;
                case AgentflowNodeKind.ConcurrentBlock:
                case AgentflowNodeKind.HandoffBlock:
                case AgentflowNodeKind.GroupChatBlock:
                case AgentflowNodeKind.MagenticBlock:
                    if (await VisitBlockAsync(node.NodeId).ConfigureAwait(false))
                        return true;
                    break;
                case AgentflowNodeKind.ClearMessages:
                case AgentflowNodeKind.Output:
                    return false;
            }

            if (!outgoing.TryGetValue(node.NodeId, out var targetIds))
                return false;

            var targetFound = false;
            foreach (var targetId in targetIds)
            {
                if (nodesById.TryGetValue(targetId, out var target))
                    targetFound |= await VisitNodeAsync(target).ConfigureAwait(false);
            }
            return targetFound;
        }

        async Task<bool> VisitBlockAsync(string nodeId)
        {
            if (!membersByNode.TryGetValue(nodeId, out var blockMembers))
                return false;

            var blockFound = false;
            foreach (var member in blockMembers)
            {
                var memberPath = AgentflowNodePathRules.Append(
                    parentNodePath,
                    AgentflowNodePathRules.MemberSegment(member.NodeId, member.MemberId)
                );
                if (member.Kind == AgentflowNodeKind.Agent)
                {
                    receivers.Add(memberPath);
                    blockFound = true;
                }
                else if (member.Kind == AgentflowNodeKind.WorkflowAsAgent)
                {
                    blockFound |= await VisitNestedAsync(member.RelateId, memberPath, member.NodeId, member.MemberId)
                        .ConfigureAwait(false);
                }
            }
            return blockFound;
        }

        Task<bool> VisitNestedAsync(Guid targetAgentflowId, string nodePath, string nodeId, string? memberId)
        {
            var targetRevision = snapshot.GetTargetRevision(agentflowId, revision, nodeId, memberId);
            if (ancestors.Contains(targetAgentflowId))
                throw new AgwException(ErrorCodes.InvalidParam, $"Nested Agentflow cycle at '{targetAgentflowId}'.");

            return TraverseDefinitionAsync(
                targetAgentflowId,
                targetRevision,
                nodePath,
                new HashSet<Guid>(ancestors) { targetAgentflowId },
                snapshot,
                receivers,
                cancellationToken
            );
        }
    }
}
