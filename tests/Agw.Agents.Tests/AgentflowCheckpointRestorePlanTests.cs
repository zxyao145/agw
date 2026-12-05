using System.Security.Claims;
using System.Text.Json;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Contracts.Execution;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Agents.Execution.Agentflows.Checkpoints.Durable;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Turns;
using Agw.Infrastructure.Agents;
using Agw.Infrastructure.Data;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Projects;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Tests;

public sealed class AgentflowCheckpointRestorePlanTests
{
    [Fact]
    public async Task BuildAsync_UsesPinnedNodesRecoveryPointsAndScopedHistory()
    {
        using var user = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner")], "test"))
        );
        using var database = new TestAgentDatabase();
        var conversationId = Guid.CreateVersion7();
        var project = new Project
        {
            Id = Guid.CreateVersion7(),
            Name = "Project",
            CreateBy = "owner",
        };
        database.Context.Projects.Add(project);
        database.Context.ProjectConversations.Add(
            new ProjectConversation
            {
                Id = conversationId,
                ProjectId = project.Id,
                ContextId = "context",
                CreateBy = "owner",
                Project = project,
            }
        );
        var flow = new Agentflow
        {
            Id = Guid.CreateVersion7(),
            Name = "root",
            CreateBy = "owner",
            LatestRevision = 1,
            PublishedRevision = 1,
        };
        var claude = CreateAgent("claude", EngineKind.ClaudeCode);
        var a2a = CreateAgent("a2a", EngineKind.A2A);
        var codex = CreateAgent("codex", EngineKind.Codex);
        var finishedPi = CreateAgent("finished-pi", EngineKind.Pi);
        var idlePi = CreateAgent("idle-pi", EngineKind.Pi);
        database.Context.Agentflows.Add(flow);
        database.Context.AgentflowRevisions.Add(new AgentflowRevision { AgentflowId = flow.Id, Revision = 1 });
        database.Context.Agents.AddRange(claude, a2a, codex, finishedPi, idlePi);
        database.Context.AgentflowNodes.AddRange(
            CreateNode(flow.Id, "claude-wait", "Claude wait", claude.Id),
            CreateNode(flow.Id, "a2a-advanced", "A2A advanced", a2a.Id),
            CreateNode(flow.Id, "codex-advanced", "Codex advanced", codex.Id),
            CreateNode(flow.Id, "finished", "Finished Pi", finishedPi.Id),
            CreateNode(flow.Id, "idle", "Idle Pi", idlePi.Id)
        );
        database.Context.ProjectConversationChatHistories.AddRange(
            CreateHistory(conversationId, "a2a-advanced", flow.Id, 11),
            CreateHistory(conversationId, "codex-advanced", flow.Id, 12)
        );
        var token = TestContext.Current.CancellationToken;
        await database.Context.SaveChangesAsync(token);

        var revisionSnapshot = new AgentflowRevisionSnapshot(1, []);
        var checkpoint = new AgentflowCheckpointSnapshot(
            Guid.CreateVersion7(),
            null,
            flow.Id,
            10,
            1,
            AgentflowCheckpointRuntime.Version,
            [],
            revisionSnapshot,
            new DurableAgentflowCheckpoint
            {
                SessionId = "session",
                CheckpointId = "checkpoint",
                Payload = JsonSerializer.SerializeToElement(new { }),
                RecoveryPoints =
                [
                    CreateRecoveryPoint(
                        flow.Id,
                        "claude-wait",
                        executionId: Guid.CreateVersion7(),
                        finalResponse: null
                    ),
                    CreateRecoveryPoint(
                        flow.Id,
                        "finished",
                        executionId: Guid.CreateVersion7(),
                        finalResponse: [new ChatMessage(ChatRole.Assistant, "finished")]
                    ),
                ],
            }
        );
        using var projectServices = new AgentflowCheckpointPersistenceTestServices(
            database.Context,
            TimeProvider.System
        );
        var persistence = new AgentflowCheckpointPersistence(
            database.Context,
            TestDurablePersistence.Create(database.Context),
            new Agw.Projects.Infrastructure.ConversationTurnStore(database.Context, TimeProvider.System),
            projectServices.ProviderSessions,
            TimeProvider.System
        );
        var builder = new AgentflowCheckpointRestorePlanBuilder(
            database.Context,
            new AgentflowAgentNodeEnumerator(database.Context),
            persistence
        );

        var plan = await builder.BuildAsync(conversationId, checkpoint, token);

        var affectedByPath = plan.AffectedExternalNodes.ToDictionary(node => node.NodePath, StringComparer.Ordinal);
        Assert.Equal(
            ["a2a-advanced", "claude-wait", "codex-advanced"],
            affectedByPath.Keys.Order(StringComparer.Ordinal)
        );
        Assert.Equal("waiting-at-checkpoint", affectedByPath["claude-wait"].Reason);
        Assert.Equal("history-advanced-after-checkpoint", affectedByPath["a2a-advanced"].Reason);
        Assert.Equal("history-advanced-after-checkpoint", affectedByPath["codex-advanced"].Reason);
        Assert.DoesNotContain("finished", affectedByPath.Keys);
        Assert.DoesNotContain("idle", affectedByPath.Keys);
        Assert.Equal(
            [AgentflowNodePathRules.SessionKey(flow.Id, "claude-wait")],
            plan.ProviderBindingSessionKeysToDelete
        );
        Assert.Equal([AgentflowNodePathRules.SessionKey(flow.Id, "a2a-advanced")], plan.AgentSessionKeysToDelete);
        Assert.Equal(3, plan.RetainedRuntimeSessionKeysToRelease.Count);
        Assert.Equal(2, plan.ScopedHistoryBoundaries.Count);
        Assert.Equal(3, plan.ScopedHistoryBoundaries[AgentflowNodePathRules.HistoryScope(flow.Id, "claude-wait")]);
        Assert.Equal(3, plan.ScopedHistoryBoundaries[AgentflowNodePathRules.HistoryScope(flow.Id, "finished")]);
    }

    private static Agent CreateAgent(string name, EngineKind engine) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            Name = name,
            Type = AgentType.External,
            ExternalAgentKind = engine,
            CreateBy = "owner",
        };

    private static AgentflowNode CreateNode(Guid flowId, string nodeId, string name, Guid agentId) =>
        new()
        {
            AgentflowId = flowId,
            AgentflowRevision = 1,
            NodeId = nodeId,
            Name = name,
            Kind = AgentflowNodeKind.Agent,
            RelateId = agentId,
        };

    private static ProjectConversationChatHistory CreateHistory(
        Guid conversationId,
        string nodePath,
        Guid flowId,
        long sequence
    ) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            ConversationId = conversationId,
            TaskId = Guid.CreateVersion7(),
            Status = TaskExecutionStatus.Succeeded,
            ConversationSequence = sequence,
            HistoryScope = AgentflowNodePathRules.HistoryScope(flowId, nodePath),
            ConversationPayload = "{}",
            CreateTime = TimeProvider.System.GetUtcNow(),
        };

    private static AgentExecutionRecoveryPoint CreateRecoveryPoint(
        Guid flowId,
        string nodePath,
        Guid executionId,
        IReadOnlyList<ChatMessage>? finalResponse
    ) =>
        new(
            nodePath,
            0,
            executionId,
            AgentflowNodePathRules.HistoryScope(flowId, nodePath),
            3,
            "{}",
            null,
            finalResponse
        );
}
