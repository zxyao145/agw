using System.Security.Claims;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Agents.Definitions.Facades;
using Agw.Auth.Application;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;

namespace Agw.Agents.Tests;

public sealed class AgentCatalogFacadeTests
{
    [Fact]
    public async Task ListDiscoverableAsync_OwnedAgents_MatchesNameLookupAndDescriptionRules()
    {
        using var scope = SignIn();
        using var database = new TestAgentDatabase();
        var token = TestContext.Current.CancellationToken;
        var db = database.Context;
        var prompt = new string('x', 200);
        db.Agents.AddRange(
            CreateAgent("z", prompt + "more"),
            CreateAgent("b", prompt),
            CreateAgent("a", " \t "),
            CreateAgent("other", "private", "another-user")
        );
        await db.SaveChangesAsync(token);
        db.ChangeTracker.Clear();
        var catalog = new AgentCatalogFacade(db, new UserInfoService());

        var agents = await catalog.ListDiscoverableAsync(token);

        Assert.Equal(["a", "b", "z"], agents.Select(agent => agent.Name));
        Assert.Equal(["An AI agent", prompt, prompt + "..."], agents.Select(agent => agent.DiscoveryDescription));
        Assert.Equal("Agent z", agents[2].DisplayName);
        Assert.Equal(agents[2], await catalog.FindDiscoverableByNameAsync(" z ", token));
        Assert.Null(await catalog.FindDiscoverableByNameAsync("other", token));
        Assert.Empty(db.ChangeTracker.Entries());
    }

    [Fact]
    public async Task UsesAnyModelProviderAsync_MultipleFlows_MatchesOnlyEachOwnersCurrentRevisions()
    {
        using var scope = SignIn();
        using var database = new TestAgentDatabase();
        var token = TestContext.Current.CancellationToken;
        var db = database.Context;
        var flow = CreateFlow("flow", 3, 2);
        var foreign = CreateFlow("other", 1, 0, "another-user");
        var other = CreateFlow("second", 1, 0);
        db.Agentflows.AddRange(flow, foreign, other);
        var draftId = Guid.CreateVersion7();
        var publishedId = Guid.CreateVersion7();
        var unusedId = Guid.CreateVersion7();
        db.AgentflowNodes.AddRange(
            Output(flow, 3, draftId),
            Output(flow, 1, unusedId),
            Output(foreign, 1, unusedId),
            Output(other, 0, unusedId),
            new AgentflowNode
            {
                AgentflowId = flow.Id,
                AgentflowRevision = 2,
                NodeId = "publish",
                Kind = AgentflowNodeKind.PublishEvents,
                CreateBy = flow.CreateBy,
                ConfigJson = AgentflowDefinitionJson.WriteOptions(
                    new PublishEventsOptions(new PublishEventsFixedFields(), ["subject"], publishedId)
                ),
            }
        );
        await db.SaveChangesAsync(token);
        var catalog = new AgentCatalogFacade(db, new UserInfoService());

        Assert.True(await catalog.UsesAnyModelProviderAsync([draftId], token));
        Assert.True(await catalog.UsesAnyModelProviderAsync([publishedId], token));
        Assert.False(await catalog.UsesAnyModelProviderAsync([unusedId], token));
    }

    private static IDisposable SignIn() =>
        UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner")], "Test"))
        );

    private static Agent CreateAgent(string name, string prompt, string owner = "owner") =>
        new()
        {
            Id = Guid.CreateVersion7(),
            Name = name,
            DisplayName = $"Agent {name}",
            SystemPrompt = prompt,
            CreateBy = owner,
        };

    private static Agentflow CreateFlow(string name, int latest, int published, string owner = "owner") =>
        new()
        {
            Id = Guid.CreateVersion7(),
            Name = name,
            CreateBy = owner,
            LatestRevision = latest,
            PublishedRevision = published,
        };

    private static AgentflowNode Output(Agentflow flow, int revision, Guid providerId) =>
        new()
        {
            AgentflowId = flow.Id,
            AgentflowRevision = revision,
            NodeId = "output",
            Kind = AgentflowNodeKind.Output,
            CreateBy = flow.CreateBy,
            SummaryModelProviderId = providerId,
        };
}
