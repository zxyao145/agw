using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;

namespace Agw.Agents.Definitions.Agents;

public sealed record AgentflowAgentNode(string NodePath, string NodeName, Guid AgentId);

public sealed class AgentflowAgentNodeEnumerator
{
    private readonly IAgentsDbContext _db;

    public AgentflowAgentNodeEnumerator(IAgentsDbContext db)
    {
        _db = db;
    }

    public async Task<IReadOnlyList<AgentflowAgentNode>> EnumerateAsync(
        Guid agentflowId,
        AgentflowRevisionSnapshot snapshot,
        CancellationToken cancellationToken
    )
    {
        if (snapshot.RootRevision <= 0)
        {
            throw new AgwException(ErrorCodes.AgentflowRevisionNotFound);
        }

        var agents = new List<AgentflowAgentNode>();
        await EnumerateDefinitionAsync(
                agentflowId,
                snapshot.RootRevision,
                parentNodePath: null,
                new HashSet<Guid> { agentflowId },
                snapshot,
                agents,
                cancellationToken
            )
            .ConfigureAwait(false);
        return agents;
    }

    private async Task EnumerateDefinitionAsync(
        Guid agentflowId,
        int revision,
        string? parentNodePath,
        IReadOnlySet<Guid> ancestors,
        AgentflowRevisionSnapshot snapshot,
        ICollection<AgentflowAgentNode> agents,
        CancellationToken cancellationToken
    )
    {
        var nodes = await _db
            .AgentflowNodes.AsNoTracking()
            .Where(node => node.AgentflowId == agentflowId && node.AgentflowRevision == revision)
            .ToListAsync(cancellationToken)
            .ConfigureAwait(false);
        var members = await _db
            .AgentflowBlockMembers.AsNoTracking()
            .Where(member => member.AgentflowId == agentflowId && member.AgentflowRevision == revision)
            .OrderBy(member => member.SortOrder)
            .ToListAsync(cancellationToken)
            .ConfigureAwait(false);

        foreach (var node in nodes)
        {
            var nodePath = AgentflowNodePathRules.Append(parentNodePath, node.NodeId);
            if (node.Kind == AgentflowNodeKind.Agent)
            {
                agents.Add(
                    new AgentflowAgentNode(
                        nodePath,
                        node.Name ?? node.NodeId,
                        node.RelateId ?? throw new AgwException(ErrorCodes.InvalidParam)
                    )
                );
            }
            else if (node.Kind == AgentflowNodeKind.WorkflowAsAgent)
            {
                var targetAgentflowId = node.RelateId ?? throw new AgwException(ErrorCodes.InvalidParam);
                var targetRevision = snapshot.GetTargetRevision(
                    agentflowId,
                    revision,
                    node.NodeId,
                    blockMemberId: null
                );
                await EnumerateNestedDefinitionAsync(
                        targetAgentflowId,
                        targetRevision,
                        nodePath,
                        ancestors,
                        snapshot,
                        agents,
                        cancellationToken
                    )
                    .ConfigureAwait(false);
            }
        }

        foreach (var member in members)
        {
            if (member.Kind is not (AgentflowNodeKind.Agent or AgentflowNodeKind.WorkflowAsAgent))
            {
                continue;
            }

            var memberPath = AgentflowNodePathRules.Append(
                parentNodePath,
                AgentflowNodePathRules.MemberSegment(member.NodeId, member.MemberId)
            );
            if (member.Kind == AgentflowNodeKind.Agent)
            {
                agents.Add(new AgentflowAgentNode(memberPath, member.Name, member.RelateId));
            }
            else
            {
                var targetRevision = snapshot.GetTargetRevision(agentflowId, revision, member.NodeId, member.MemberId);
                await EnumerateNestedDefinitionAsync(
                        member.RelateId,
                        targetRevision,
                        memberPath,
                        ancestors,
                        snapshot,
                        agents,
                        cancellationToken
                    )
                    .ConfigureAwait(false);
            }
        }
    }

    private Task EnumerateNestedDefinitionAsync(
        Guid targetAgentflowId,
        int targetRevision,
        string parentNodePath,
        IReadOnlySet<Guid> ancestors,
        AgentflowRevisionSnapshot snapshot,
        ICollection<AgentflowAgentNode> agents,
        CancellationToken cancellationToken
    )
    {
        if (ancestors.Contains(targetAgentflowId))
        {
            throw new AgwException(ErrorCodes.InvalidParam, $"Nested Agentflow cycle at '{targetAgentflowId}'.");
        }

        var nestedAncestors = new HashSet<Guid>(ancestors) { targetAgentflowId };
        return EnumerateDefinitionAsync(
            targetAgentflowId,
            targetRevision,
            parentNodePath,
            nestedAncestors,
            snapshot,
            agents,
            cancellationToken
        );
    }
}
