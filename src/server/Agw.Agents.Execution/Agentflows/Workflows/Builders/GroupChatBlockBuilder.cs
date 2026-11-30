using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Context;
using Agw.Shared.Extensions;
using Microsoft.Agents.AI;
using Microsoft.Agents.AI.Workflows;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agentflows.Workflows.Builders;

internal static class GroupChatBlockBuilder
{
    /// <summary>
    /// 构建按轮询顺序协作并受最大轮次限制的 GroupChat Block 执行器。
    /// </summary>
    internal static ExecutorBinding? Build(AgentflowBlockBuildContext context)
    {
        var participants = AgentflowBlockBuildSupport.ResolveParticipants(context);
        if (participants == null)
        {
            return null;
        }

        var config = AgentflowDefinitionJson.ReadOptions<GroupChatBlockOptions>(context.BlockNode);
        var maxRounds = Math.Max(1, config.MaxRounds ?? 10);
        var memberIdsByAgentId = participants.ToDictionary(
            participant => participant.Agent.Id,
            participant => participant.Member.MemberId,
            StringComparer.Ordinal
        );
        var workflow = AgentWorkflowBuilder
            .CreateGroupChatBuilderWith(agents => new ReportingGroupChatManager(
                agents,
                context,
                memberIdsByAgentId,
                maxRounds
            ))
            .AddParticipants(participants.Select(participant => participant.Agent))
            .Build();

        return AgentflowBlockBuildSupport.BindWorkflow(context, workflow);
    }

    private sealed class ReportingGroupChatManager : RoundRobinGroupChatManager
    {
        private readonly AgentflowBlockBuildContext _context;
        private readonly IReadOnlyDictionary<string, string> _memberIdsByAgentId;
        private readonly bool _hasMultipleParticipants;

        public ReportingGroupChatManager(
            IReadOnlyList<AIAgent> agents,
            AgentflowBlockBuildContext context,
            IReadOnlyDictionary<string, string> memberIdsByAgentId,
            int maxRounds
        )
            : base(agents, (manager, _, _) => ValueTask.FromResult(manager.IterationCount >= maxRounds))
        {
            _context = context;
            _memberIdsByAgentId = memberIdsByAgentId;
            _hasMultipleParticipants = agents.Count > 1;
            MaximumIterationCount = maxRounds;
        }

        protected override async ValueTask<AIAgent> SelectNextAgentAsync(
            IReadOnlyList<ChatMessage> history,
            CancellationToken cancellationToken = default
        )
        {
            var agent = await base.SelectNextAgentAsync(history, cancellationToken).ConfigureAwait(false);
            // SDK 在重复选中同一位参与者时结束群聊，并在调度下一位参与者前递增计数。
            // The SDK ends the chat on a repeated speaker and increments the count before dispatching a new speaker.
            if (
                (_hasMultipleParticipants || IterationCount == 0)
                && ExecutionScope.Current?.Context.TurnTargetId == _context.AgentflowId
                && _context.SessionScope?.StatusObserver is { } observer
            )
                await observer(
                        AgentflowMessageMapper.CreateNodeStatusMessage(
                            _context.BlockNode.NodeId,
                            AgwAgentflowNodeStatus.Running,
                            interactionId: null,
                            Guid.CreateVersion7().Normalize(),
                            round: IterationCount + 1,
                            activeMemberId: _memberIdsByAgentId[agent.Id]
                        ),
                        cancellationToken
                    )
                    .ConfigureAwait(false);

            return agent;
        }
    }
}
