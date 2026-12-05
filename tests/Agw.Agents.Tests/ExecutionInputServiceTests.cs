using System.Security.Claims;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Agw.Shared.Tooling;

namespace Agw.Agents.Tests;

public sealed class ExecutionInputServiceTests
{
    [Fact]
    public async Task ExecutionInputService_Agentflow_UsesNodeEngines()
    {
        using var owner = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner")], "test"))
        );
        await using var persistence = await TurnPersistenceTestKit.CreateAsync();
        await using var database = persistence.CreateContext();
        var a2a = CreateAgent(EngineKind.A2A, "owner");
        var system = CreateAgent(EngineKind.Maf, "owner");
        var a2aFlow = CreateFlow("A2A only");
        var mixedFlow = CreateFlow("A2A and System");
        database.Agents.AddRange(a2a, system);
        database.Agentflows.AddRange(a2aFlow, mixedFlow);
        database.AgentflowRevisions.AddRange(
            new AgentflowRevision { AgentflowId = a2aFlow.Id, Revision = 1 },
            new AgentflowRevision { AgentflowId = mixedFlow.Id, Revision = 1 }
        );
        database.AgentflowNodes.AddRange(
            CreateNode(a2aFlow.Id, 1, "remote", AgentflowNodeKind.Agent, a2a.Id),
            CreateNode(mixedFlow.Id, 1, "remote", AgentflowNodeKind.Agent, a2a.Id),
            CreateNode(mixedFlow.Id, 1, "local", AgentflowNodeKind.Agent, system.Id)
        );
        await database.SaveChangesAsync(TestContext.Current.CancellationToken);
        var service = persistence.CreateExecutionInputService(database);

        var a2aCapabilities = await service.GetAsync(
            AgentRuntimeType.Agentflow,
            a2aFlow.Id,
            cancellationToken: TestContext.Current.CancellationToken
        );
        var mixedCapabilities = await service.GetAsync(
            AgentRuntimeType.Agentflow,
            mixedFlow.Id,
            cancellationToken: TestContext.Current.CancellationToken
        );

        Assert.False(a2aCapabilities.SupportsSteer);
        Assert.Equal("No node in this Agentflow accepts input while it is running.", a2aCapabilities.Reason);
        Assert.True(mixedCapabilities.SupportsSteer);
        Assert.Null(mixedCapabilities.Reason);
    }

    [Fact]
    public async Task ExecutionInputService_Agentflow_UsesRequestedRevision()
    {
        using var owner = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner")], "test"))
        );
        await using var persistence = await TurnPersistenceTestKit.CreateAsync();
        await using var database = persistence.CreateContext();
        var a2a = CreateAgent(EngineKind.A2A, "owner");
        var system = CreateAgent(EngineKind.Maf, "owner");
        var flow = CreateFlow("Revision flow", latestRevision: 2);
        database.Agents.AddRange(a2a, system);
        database.Agentflows.Add(flow);
        database.AgentflowRevisions.AddRange(
            new AgentflowRevision { AgentflowId = flow.Id, Revision = 1 },
            new AgentflowRevision { AgentflowId = flow.Id, Revision = 2 }
        );
        database.AgentflowNodes.AddRange(
            CreateNode(flow.Id, 1, "remote", AgentflowNodeKind.Agent, a2a.Id),
            CreateNode(flow.Id, 2, "local", AgentflowNodeKind.Agent, system.Id)
        );
        await database.SaveChangesAsync(TestContext.Current.CancellationToken);
        var service = persistence.CreateExecutionInputService(database);

        var published = await service.GetAsync(
            AgentRuntimeType.Agentflow,
            flow.Id,
            cancellationToken: TestContext.Current.CancellationToken
        );
        var editor = await service.GetAsync(
            AgentRuntimeType.Agentflow,
            flow.Id,
            agentflowRevision: 2,
            projectId: null,
            cancellationToken: TestContext.Current.CancellationToken
        );

        Assert.Equal(1, published.AgentflowRevision);
        Assert.False(published.SupportsSteer);
        Assert.Equal(2, editor.AgentflowRevision);
        Assert.True(editor.SupportsSteer);
        Assert.Contains(editor.AgentNodes, node => node.NodeName == "local" && node.AgentId == system.Id);
        var invalidRevision = await Assert.ThrowsAsync<AgwException>(() =>
            service.GetAsync(
                AgentRuntimeType.Agentflow,
                flow.Id,
                agentflowRevision: 0,
                projectId: null,
                cancellationToken: TestContext.Current.CancellationToken
            )
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, invalidRevision.Code);
    }

    [Fact]
    public async Task ExecutionInputService_Agentflow_ListsAgentNodesWithProjectTools()
    {
        using var owner = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner")], "test"))
        );
        await using var persistence = await TurnPersistenceTestKit.CreateAsync();
        await using var database = persistence.CreateContext();
        var agent = CreateAgent(EngineKind.Maf, "owner");
        var flow = CreateFlow("Mode flow");
        var projectId = Guid.NewGuid();
        database.Agents.Add(agent);
        database.Agentflows.Add(flow);
        database.AgentflowRevisions.Add(new AgentflowRevision { AgentflowId = flow.Id, Revision = 1 });
        database.AgentflowNodes.Add(CreateNode(flow.Id, 1, "review", AgentflowNodeKind.Agent, agent.Id));
        database.Projects.Add(
            new Project
            {
                Id = projectId,
                Name = "Project",
                CreateBy = "owner",
                Tools = [new ToolBlockValue { Definition = new ModeToolBlockDefinition() }],
            }
        );
        await database.SaveChangesAsync(TestContext.Current.CancellationToken);
        var service = persistence.CreateExecutionInputService(database);

        var capabilities = await service.GetAsync(
            AgentRuntimeType.Agentflow,
            flow.Id,
            agentflowRevision: null,
            projectId,
            TestContext.Current.CancellationToken
        );

        var node = Assert.Single(capabilities.AgentNodes);
        Assert.Equal("review", node.NodePath);
        Assert.True(node.SupportsMode);
        Assert.Equal("execute", node.DefaultMode);
    }

    [Fact]
    public async Task ExecutionInputService_Agentflow_MarksTurnInputReceivers()
    {
        using var owner = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner")], "test"))
        );
        await using var persistence = await TurnPersistenceTestKit.CreateAsync();
        await using var database = persistence.CreateContext();
        var agent = CreateAgent(EngineKind.Maf, "owner");
        var flow = CreateFlow("Receiver flow");
        var nestedFlow = CreateFlow("Nested flow");
        database.Agents.Add(agent);
        database.Agentflows.AddRange(flow, nestedFlow);
        database.AgentflowRevisions.AddRange(
            new AgentflowRevision { AgentflowId = flow.Id, Revision = 1 },
            new AgentflowRevision { AgentflowId = nestedFlow.Id, Revision = 1 }
        );
        database.AgentflowNodes.AddRange(
            CreateNode(flow.Id, 1, "input", AgentflowNodeKind.Input),
            CreateNode(flow.Id, 1, "prompt", AgentflowNodeKind.PromptAdapter),
            CreateNode(flow.Id, 1, "first", AgentflowNodeKind.Agent, agent.Id),
            CreateNode(flow.Id, 1, "clear", AgentflowNodeKind.ClearMessages),
            CreateNode(flow.Id, 1, "after-clear", AgentflowNodeKind.Agent, agent.Id),
            CreateNode(flow.Id, 1, "team", AgentflowNodeKind.ConcurrentBlock),
            CreateNode(flow.Id, 1, "nested", AgentflowNodeKind.WorkflowAsAgent, nestedFlow.Id),
            CreateNode(nestedFlow.Id, 1, "input", AgentflowNodeKind.Input),
            CreateNode(nestedFlow.Id, 1, "prompt", AgentflowNodeKind.PromptAdapter),
            CreateNode(nestedFlow.Id, 1, "first", AgentflowNodeKind.Agent, agent.Id),
            CreateNode(nestedFlow.Id, 1, "clear", AgentflowNodeKind.ClearMessages),
            CreateNode(nestedFlow.Id, 1, "after-clear", AgentflowNodeKind.Agent, agent.Id)
        );
        database.AgentflowEdges.AddRange(
            CreateEdge(flow.Id, "input", "prompt"),
            CreateEdge(flow.Id, "prompt", "first"),
            CreateEdge(flow.Id, "first", "clear"),
            CreateEdge(flow.Id, "clear", "after-clear"),
            CreateEdge(nestedFlow.Id, "input", "prompt"),
            CreateEdge(nestedFlow.Id, "prompt", "first"),
            CreateEdge(nestedFlow.Id, "first", "clear"),
            CreateEdge(nestedFlow.Id, "clear", "after-clear")
        );
        database.AgentflowBlockMembers.AddRange(
            new AgentflowBlockMember
            {
                AgentflowId = flow.Id,
                AgentflowRevision = 1,
                NodeId = "team",
                MemberId = "one",
                Kind = AgentflowNodeKind.Agent,
                RelateId = agent.Id,
                Name = "One",
            },
            new AgentflowBlockMember
            {
                AgentflowId = flow.Id,
                AgentflowRevision = 1,
                NodeId = "team",
                MemberId = "two",
                Kind = AgentflowNodeKind.Agent,
                RelateId = agent.Id,
                Name = "Two",
            }
        );
        await database.SaveChangesAsync(TestContext.Current.CancellationToken);
        var service = persistence.CreateExecutionInputService(database);

        var capabilities = await service.GetAsync(
            AgentRuntimeType.Agentflow,
            flow.Id,
            cancellationToken: TestContext.Current.CancellationToken
        );

        var nodes = capabilities.AgentNodes.ToDictionary(node => node.NodePath);
        Assert.True(nodes["first"].ReceivesTurnInput);
        Assert.False(nodes["after-clear"].ReceivesTurnInput);
        Assert.True(nodes["team.one"].ReceivesTurnInput);
        Assert.True(nodes["team.two"].ReceivesTurnInput);
        Assert.True(nodes["nested/first"].ReceivesTurnInput);
        Assert.False(nodes["nested/after-clear"].ReceivesTurnInput);
    }

    [Fact]
    public async Task ExecutionInputService_RevisionForAgentTargetOrNonPositive_ReturnsInvalidParam()
    {
        using var owner = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner")], "test"))
        );
        await using var persistence = await TurnPersistenceTestKit.CreateAsync();
        await using var database = persistence.CreateContext();
        var agent = CreateAgent(EngineKind.Maf, "owner");
        database.Agents.Add(agent);
        await database.SaveChangesAsync(TestContext.Current.CancellationToken);
        var service = persistence.CreateExecutionInputService(database);

        var nonPositive = await Assert.ThrowsAsync<AgwException>(() =>
            service.GetAsync(
                AgentRuntimeType.Agentflow,
                Guid.NewGuid(),
                agentflowRevision: -1,
                projectId: null,
                cancellationToken: TestContext.Current.CancellationToken
            )
        );
        var agentRevision = await Assert.ThrowsAsync<AgwException>(() =>
            service.GetAsync(
                AgentRuntimeType.Agent,
                agent.Id,
                agentflowRevision: 1,
                projectId: null,
                cancellationToken: TestContext.Current.CancellationToken
            )
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, nonPositive.Code);
        Assert.Equal(ErrorCodes.InvalidParam.Code, agentRevision.Code);
    }

    private static Agent CreateAgent(EngineKind engine, string owner) =>
        new()
        {
            Id = Guid.NewGuid(),
            Name = engine.ToString(),
            Type = engine == EngineKind.Maf ? AgentType.System : AgentType.External,
            ExternalAgentKind = engine,
            CreateBy = owner,
        };

    private static Agentflow CreateFlow(string name, int latestRevision = 1) =>
        new()
        {
            Id = Guid.NewGuid(),
            Name = name,
            LatestRevision = latestRevision,
            PublishedRevision = 1,
            CreateBy = "owner",
        };

    private static AgentflowNode CreateNode(
        Guid agentflowId,
        int revision,
        string nodeId,
        AgentflowNodeKind kind,
        Guid? relateId = null
    ) =>
        new()
        {
            AgentflowId = agentflowId,
            AgentflowRevision = revision,
            NodeId = nodeId,
            Kind = kind,
            RelateId = relateId,
            Name = nodeId,
        };

    private static AgentflowEdge CreateEdge(Guid agentflowId, string sourceNodeId, string targetNodeId) =>
        new()
        {
            AgentflowId = agentflowId,
            AgentflowRevision = 1,
            EdgeId = Guid.NewGuid().ToString("N"),
            SourceNodeId = sourceNodeId,
            TargetNodeId = targetNodeId,
        };
}
