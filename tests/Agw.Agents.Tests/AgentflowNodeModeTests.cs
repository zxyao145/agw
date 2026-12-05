using System.Security.Claims;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Agents.Execution.Agents.Sessions;
using Agw.Infrastructure.Data;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Agw.Shared.Tooling;
using Microsoft.Extensions.Logging.Abstractions;

namespace Agw.Agents.Tests;

public sealed class AgentflowNodeModeTests
{
    [Fact]
    public async Task NodeModeRequest_NodeAgentChanged_DeletedWithoutApplying()
    {
        using var owner = AsUser("owner");
        await using var persistence = await TurnPersistenceTestKit.CreateAsync();
        await using var database = persistence.CreateContext();
        var conversation = AddConversation(database, "owner");
        var store = CreateStore(database);
        var agentflowId = Guid.NewGuid();

        await store.SaveAsync(
            conversation.Id,
            agentflowId,
            "review",
            Guid.NewGuid(),
            "plan",
            TestContext.Current.CancellationToken
        );
        var mode = await store.TakeAsync(
            conversation.Id,
            AgentflowNodePathRules.SessionKey(agentflowId, "review"),
            Guid.NewGuid(),
            TestContext.Current.CancellationToken
        );
        var secondTake = await store.TakeAsync(
            conversation.Id,
            AgentflowNodePathRules.SessionKey(agentflowId, "review"),
            Guid.NewGuid(),
            TestContext.Current.CancellationToken
        );

        Assert.Null(mode);
        Assert.Null(secondTake);
    }

    [Fact]
    public async Task SetModeAsync_SamePathInTwoAgentflows_RequestsAreSeparate()
    {
        using var owner = AsUser("owner");
        await using var persistence = await TurnPersistenceTestKit.CreateAsync();
        await using var database = persistence.CreateContext();
        var conversation = AddConversation(database, "owner");
        var store = CreateStore(database);
        var firstFlowId = Guid.NewGuid();
        var secondFlowId = Guid.NewGuid();
        var firstAgentId = Guid.NewGuid();
        var secondAgentId = Guid.NewGuid();

        await store.SaveAsync(
            conversation.Id,
            firstFlowId,
            "review",
            firstAgentId,
            "plan",
            TestContext.Current.CancellationToken
        );
        await store.SaveAsync(
            conversation.Id,
            secondFlowId,
            "review",
            secondAgentId,
            "execute",
            TestContext.Current.CancellationToken
        );

        var firstMode = await store.TakeAsync(
            conversation.Id,
            AgentflowNodePathRules.SessionKey(firstFlowId, "review"),
            firstAgentId,
            TestContext.Current.CancellationToken
        );
        var secondMode = await store.TakeAsync(
            conversation.Id,
            AgentflowNodePathRules.SessionKey(secondFlowId, "review"),
            secondAgentId,
            TestContext.Current.CancellationToken
        );

        Assert.Equal("plan", firstMode);
        Assert.Equal("execute", secondMode);
    }

    [Fact]
    public async Task ListPendingAsync_OwnedConversation_ReturnsPendingModes()
    {
        await using var persistence = await TurnPersistenceTestKit.CreateAsync();
        await using var database = persistence.CreateContext();
        var ownerConversation = AddConversation(database, "owner");
        var otherConversation = AddConversation(database, "other");
        var agentflowId = Guid.NewGuid();
        await database.SaveChangesAsync(TestContext.Current.CancellationToken);
        var store = CreateStore(database);
        using (AsUser("owner"))
        {
            await store.SaveAsync(
                ownerConversation.Id,
                agentflowId,
                "review",
                Guid.NewGuid(),
                "plan",
                TestContext.Current.CancellationToken
            );
        }
        using (AsUser("other"))
        {
            await store.SaveAsync(
                otherConversation.Id,
                agentflowId,
                "review",
                Guid.NewGuid(),
                "execute",
                TestContext.Current.CancellationToken
            );
        }

        var service = new AgentflowNodeModeService(database, persistence.CreateExecutionInputService(database));
        using var owner = AsUser("owner");

        var pending = await service.ListPendingAsync(
            ownerConversation.Id,
            agentflowId,
            TestContext.Current.CancellationToken
        );
        var foreign = await service.ListPendingAsync(
            otherConversation.Id,
            agentflowId,
            TestContext.Current.CancellationToken
        );

        Assert.Equal([new AgentflowNodeModeDto("review", "plan")], pending);
        Assert.Empty(foreign);
    }

    [Fact]
    public async Task SetModeAsync_NodeAgentMismatchOrUnknownPath_ReturnsInvalidParam()
    {
        using var owner = AsUser("owner");
        await using var persistence = await TurnPersistenceTestKit.CreateAsync();
        await using var database = persistence.CreateContext();
        var agent = new Agent
        {
            Id = Guid.NewGuid(),
            Name = "reviewer",
            Type = AgentType.System,
            CreateBy = "owner",
            Tools = [new ToolBlockValue { Definition = new ModeToolBlockDefinition() }],
        };
        var flow = new Agentflow
        {
            Id = Guid.NewGuid(),
            Name = "flow",
            CreateBy = "owner",
            PublishedRevision = 1,
        };
        database.Agents.Add(agent);
        database.Agentflows.Add(flow);
        database.AgentflowRevisions.Add(new AgentflowRevision { AgentflowId = flow.Id, Revision = 1 });
        database.AgentflowNodes.Add(
            new AgentflowNode
            {
                AgentflowId = flow.Id,
                AgentflowRevision = 1,
                NodeId = "review",
                Name = "Review",
                Kind = AgentflowNodeKind.Agent,
                RelateId = agent.Id,
            }
        );
        await database.SaveChangesAsync(TestContext.Current.CancellationToken);
        var service = new AgentflowNodeModeService(database, persistence.CreateExecutionInputService(database));

        await service.ValidateAsync(flow.Id, null, "review", agent.Id, TestContext.Current.CancellationToken);
        var wrongAgent = await Assert.ThrowsAsync<AgwException>(() =>
            service.ValidateAsync(flow.Id, null, "review", Guid.NewGuid(), TestContext.Current.CancellationToken)
        );
        var unknownNode = await Assert.ThrowsAsync<AgwException>(() =>
            service.ValidateAsync(flow.Id, null, "missing", agent.Id, TestContext.Current.CancellationToken)
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, wrongAgent.Code);
        Assert.Equal(ErrorCodes.InvalidParam.Code, unknownNode.Code);
    }

    private static AgentflowNodeModeRequestStore CreateStore(AgwDbContext database) =>
        new(database, NullLogger<AgentflowNodeModeRequestStore>.Instance);

    private static ProjectConversation AddConversation(AgwDbContext database, string userId)
    {
        var project = new Project
        {
            Id = Guid.NewGuid(),
            Name = $"project-{userId}",
            CreateBy = userId,
        };
        var conversation = new ProjectConversation
        {
            Id = Guid.NewGuid(),
            ProjectId = project.Id,
            ContextId = Guid.NewGuid().ToString("N"),
            CreateBy = userId,
            Project = project,
        };
        database.Projects.Add(project);
        database.ProjectConversations.Add(conversation);
        return conversation;
    }

    private static IDisposable AsUser(string userId) =>
        UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, userId)], "test"))
        );
}
