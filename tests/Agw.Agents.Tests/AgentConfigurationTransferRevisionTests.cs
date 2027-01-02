using System.Security.Claims;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.Services;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Agents.Definitions.Persistence;
using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Auth.Application;
using Agw.Providers.Application.Facades;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;

namespace Agw.Agents.Tests;

public sealed class AgentConfigurationTransferRevisionTests
{
    [Fact]
    public async Task SaveTransfer_UnpublishedOverwrite_PreservesPublishedRevision()
    {
        using var database = new TestAgentDatabase();
        using var owner = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner")], "test"))
        );
        var db = database.Context;
        var user = new UserInfoService();
        var agentId = Guid.CreateVersion7();
        db.Agents.Add(
            new Agent
            {
                Id = agentId,
                Name = "agent",
                CreateBy = "owner",
            }
        );
        await db.SaveChangesAsync(TestContext.Current.CancellationToken);
        var service = new AgentflowAppService(
            db,
            db,
            new AgentflowDefinitionDomainService(
                new AgentDefinitionRepository(db, user),
                new ModelProviderReferenceFacade(db, user)
            ),
            new AgentflowRevisionUsageReader(
                db,
                new ConversationTurnStore(db, TimeProvider.System),
                new AgentflowRevisionSnapshotReader(db)
            ),
            TimeProvider.System,
            user,
            InMemoryApplicationLock.Shared
        );
        var flowId = Guid.CreateVersion7();
        await using (
            var definitionLock = await AgentDefinitionLock.AcquireScopeAsync(
                InMemoryApplicationLock.Shared,
                user.RequiredUserId,
                TestContext.Current.CancellationToken
            )
        )
        {
            await using var transaction = await db.Database.BeginTransactionAsync(definitionLock.Token);
            await service.SaveTransferInDefinitionScopeAsync(
                flowId,
                false,
                "flow",
                null,
                "prompt",
                true,
                true,
                Definition(agentId, "published"),
                definitionLock.Token
            );
            await service.SaveTransferInDefinitionScopeAsync(
                flowId,
                true,
                "flow",
                null,
                "prompt",
                true,
                false,
                Definition(agentId, "draft"),
                definitionLock.Token
            );
            await transaction.CommitAsync(definitionLock.Token);
        }
        var published = await service.GetDetailAsync(flowId, 1, TestContext.Current.CancellationToken);
        var draft = await service.GetDetailAsync(flowId, 2, TestContext.Current.CancellationToken);
        Assert.Equal(1, published.Agentflow.PublishedRevision);
        Assert.Equal(2, published.Agentflow.LatestRevision);
        Assert.Equal(
            "published",
            published.Definition.Nodes.Single(node => node.Kind == AgentflowNodeKind.Agent).Instructions
        );
        Assert.Equal("draft", draft.Definition.Nodes.Single(node => node.Kind == AgentflowNodeKind.Agent).Instructions);
    }

    private static AgentflowDefinition Definition(Guid agentId, string instructions) =>
        new(
            [
                new AgentflowNode
                {
                    NodeId = "input",
                    Kind = AgentflowNodeKind.Input,
                    RoutingStrategy = AgentflowRoutingStrategy.Direct,
                },
                new AgentflowNode
                {
                    NodeId = "agent",
                    Kind = AgentflowNodeKind.Agent,
                    RelateId = agentId,
                    Instructions = instructions,
                    RoutingStrategy = AgentflowRoutingStrategy.Direct,
                },
                new AgentflowNode
                {
                    NodeId = "output",
                    Kind = AgentflowNodeKind.Output,
                    RoutingStrategy = AgentflowRoutingStrategy.Direct,
                    ConfigJson = AgentflowDefinitionJson.WriteOptions(new OutputOptions(false)),
                },
            ],
            [
                new AgentflowEdge
                {
                    EdgeId = "first",
                    SourceNodeId = "input",
                    TargetNodeId = "agent",
                    ConditionJson = "[]",
                },
                new AgentflowEdge
                {
                    EdgeId = "second",
                    SourceNodeId = "agent",
                    TargetNodeId = "output",
                    ConditionJson = "[]",
                },
            ],
            []
        );
}
