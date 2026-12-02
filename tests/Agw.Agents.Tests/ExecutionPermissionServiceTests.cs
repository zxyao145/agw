using System.Security.Claims;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Contracts;
using Agw.Agents.Definitions.Persistence;
using Agw.Agents.Execution.Configuration;
using Agw.Infrastructure.Data;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Exceptions;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace Agw.Agents.Tests;

public sealed class ExecutionPermissionServiceTests
{
    [Theory]
    [InlineData(EngineKind.Codex)]
    [InlineData(EngineKind.Pi)]
    public void ExternalSdk_WithoutApprovalChannel_OnlyAllowsFullAccess(EngineKind kind)
    {
        var agent = new Agent { Type = AgentType.External, ExternalAgentKind = kind };
        const ExecutionProvider provider = ExecutionProvider.InProcess;
        var capabilities = ExecutionPermissionService.ForAgent(agent, provider);
        Assert.False(capabilities.SupportsNoTools);
        Assert.Equal([AgwPermissionMode.FullAccess], capabilities.SupportedPermissionModes);
        ExecutionPermissionService.Validate(agent, provider, null);
        ExecutionPermissionService.Validate(agent, provider, AgwPermissionMode.FullAccess);
        Assert.Throws<AgwException>(() =>
            ExecutionPermissionService.Validate(agent, provider, AgwPermissionMode.AlwaysAsk)
        );
        Assert.Throws<AgwException>(() =>
            ExecutionPermissionService.Validate(agent, provider, AgwPermissionMode.AllowSameArguments)
        );
    }

    [Fact]
    public async Task NestedFlow_IntersectsCapabilitiesAndRejectsForeignOrMissingTargets()
    {
        using var owner = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner")], "test"))
        );
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(TestContext.Current.CancellationToken);
        await using var db = new AgwDbContext(
            new DbContextOptionsBuilder<AgwDbContext>().UseSqlite(connection).Options
        );
        await db.Database.EnsureCreatedAsync(TestContext.Current.CancellationToken);
        var codex = new Agent
        {
            Id = Guid.NewGuid(),
            Name = "codex",
            Type = AgentType.External,
            ExternalAgentKind = EngineKind.Codex,
            CreateBy = "owner",
        };
        var system = new Agent
        {
            Id = Guid.NewGuid(),
            Name = "system",
            Type = AgentType.System,
            CreateBy = "owner",
        };
        var foreign = new Agent
        {
            Id = Guid.NewGuid(),
            Name = "foreign",
            CreateBy = "another",
        };
        var inner = new Agentflow
        {
            Id = Guid.NewGuid(),
            Name = "inner",
            CreateBy = "owner",
            LatestRevision = 2,
            PublishedRevision = 1,
        };
        var outer = new Agentflow
        {
            Id = Guid.NewGuid(),
            Name = "outer",
            CreateBy = "owner",
            LatestRevision = 2,
            PublishedRevision = 1,
        };
        var unpublished = new Agentflow
        {
            Id = Guid.NewGuid(),
            Name = "unpublished",
            CreateBy = "owner",
            LatestRevision = 1,
        };
        var foreignFlow = new Agentflow
        {
            Id = Guid.NewGuid(),
            Name = "foreign-flow",
            CreateBy = "another",
            LatestRevision = 1,
        };
        db.Agents.AddRange(codex, foreign, system);
        db.Agentflows.AddRange(inner, outer, unpublished, foreignFlow);
        db.AgentflowRevisions.AddRange(
            new AgentflowRevision { AgentflowId = inner.Id, Revision = 1 },
            new AgentflowRevision { AgentflowId = inner.Id, Revision = 2 },
            new AgentflowRevision { AgentflowId = outer.Id, Revision = 1 },
            new AgentflowRevision { AgentflowId = outer.Id, Revision = 2 },
            new AgentflowRevision { AgentflowId = unpublished.Id, Revision = 1 },
            new AgentflowRevision { AgentflowId = foreignFlow.Id, Revision = 1 }
        );
        db.AgentflowNodes.AddRange(
            new AgentflowNode
            {
                AgentflowId = inner.Id,
                AgentflowRevision = 1,
                NodeId = "team",
                Kind = AgentflowNodeKind.ConcurrentBlock,
            },
            new AgentflowNode
            {
                AgentflowId = outer.Id,
                AgentflowRevision = 1,
                NodeId = "nested",
                Kind = AgentflowNodeKind.WorkflowAsAgent,
                RelateId = inner.Id,
            },
            new AgentflowNode
            {
                AgentflowId = outer.Id,
                AgentflowRevision = 2,
                NodeId = "system",
                Kind = AgentflowNodeKind.Agent,
                RelateId = system.Id,
            },
            new AgentflowNode
            {
                AgentflowId = unpublished.Id,
                AgentflowRevision = 1,
                NodeId = "system",
                Kind = AgentflowNodeKind.Agent,
                RelateId = system.Id,
            },
            new AgentflowNode
            {
                AgentflowId = foreignFlow.Id,
                AgentflowRevision = 1,
                NodeId = "system",
                Kind = AgentflowNodeKind.Agent,
                RelateId = system.Id,
            }
        );
        db.AgentflowBlockMembers.Add(
            new AgentflowBlockMember
            {
                AgentflowId = inner.Id,
                AgentflowRevision = 1,
                NodeId = "team",
                MemberId = "codex",
                Kind = AgentflowNodeKind.Agent,
                RelateId = codex.Id,
                Name = "Codex",
            }
        );
        var token = TestContext.Current.CancellationToken;
        await db.SaveChangesAsync(token);
        var snapshots = new AgentflowRevisionSnapshotReader(db);
        var snapshot = await snapshots.CreateRevisionSnapshotAsync(outer.Id, 0, token);
        var service = new ExecutionPermissionService(
            db,
            snapshots,
            new AgentflowAgentNodeEnumerator(db),
            Options.Create(new ExecutionProviderOptions())
        );
        var capabilities = await service.GetAsync(AgentRuntimeType.Agentflow, outer.Id, token);
        Assert.Equal([AgwPermissionMode.FullAccess], capabilities.SupportedPermissionModes);
        Assert.False(capabilities.SupportsNoTools);

        var editorSnapshot = await snapshots.CreateRevisionSnapshotAsync(outer.Id, 2, token);
        var editorCapabilities = await service.GetAgentflowAsync(outer.Id, editorSnapshot, token);
        Assert.Equal(Enum.GetValues<AgwPermissionMode>(), editorCapabilities.SupportedPermissionModes);
        Assert.True(editorCapabilities.SupportsNoTools);
        Assert.Equal(2, editorSnapshot.RootRevision);
        var editorQueryCapabilities = await service.GetAsync(AgentRuntimeType.Agentflow, outer.Id, 2, token);
        Assert.Equal(editorCapabilities.SupportedPermissionModes, editorQueryCapabilities.SupportedPermissionModes);
        Assert.Equal(editorCapabilities.SupportsNoTools, editorQueryCapabilities.SupportsNoTools);
        Assert.Equal(editorCapabilities.Reason, editorQueryCapabilities.Reason);
        var zeroRevisionError = await Assert.ThrowsAsync<AgwException>(() =>
            service.GetAsync(AgentRuntimeType.Agentflow, outer.Id, 0, token)
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, zeroRevisionError.Code);

        var unpublishedError = await Assert.ThrowsAsync<AgwException>(() =>
            service.GetAsync(AgentRuntimeType.Agentflow, unpublished.Id, token)
        );
        Assert.Equal(ErrorCodes.AgentflowNotPublished.Code, unpublishedError.Code);
        Assert.Equal(
            Enum.GetValues<AgwPermissionMode>(),
            (await service.GetAsync(AgentRuntimeType.Agentflow, unpublished.Id, 1, token)).SupportedPermissionModes
        );
        var foreignFlowError = await Assert.ThrowsAsync<AgwException>(() =>
            service.GetAsync(AgentRuntimeType.Agentflow, foreignFlow.Id, 1, token)
        );
        Assert.Equal(ErrorCodes.ResourceNotFound.Code, foreignFlowError.Code);
        var agentRevisionError = await Assert.ThrowsAsync<AgwException>(() =>
            service.GetAsync(AgentRuntimeType.Agent, codex.Id, 1, token)
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, agentRevisionError.Code);

        Assert.Throws<AgwException>(() =>
            ExecutionPermissionService.Validate(capabilities, AgwPermissionMode.AlwaysAsk)
        );
        inner.PublishedRevision = 2;
        outer.PublishedRevision = 2;
        await db.SaveChangesAsync(token);
        Assert.Contains(
            AgwPermissionMode.AlwaysAsk,
            (await service.GetAsync(AgentRuntimeType.Agentflow, outer.Id, token)).SupportedPermissionModes
        );
        Assert.Equal(
            [AgwPermissionMode.FullAccess],
            (await service.GetAgentflowAsync(outer.Id, snapshot, token)).SupportedPermissionModes
        );
        Assert.Equal(
            Enum.GetValues<AgwPermissionMode>(),
            (await service.GetAgentflowAsync(outer.Id, editorSnapshot, token)).SupportedPermissionModes
        );
        foreach (var id in new[] { foreign.Id, Guid.NewGuid() })
        {
            var error = await Assert.ThrowsAsync<AgwException>(() =>
                service.GetAsync(AgentRuntimeType.Agent, id, TestContext.Current.CancellationToken)
            );
            Assert.Equal(ErrorCodes.ResourceNotFound.Code, error.Code);
        }
    }

    [Fact]
    public void SystemAndClaude_SupportAllModes()
    {
        foreach (
            var agent in new[]
            {
                new Agent { Type = AgentType.System },
                new Agent { Type = AgentType.External, ExternalAgentKind = EngineKind.ClaudeCode },
            }
        )
        {
            var capabilities = ExecutionPermissionService.ForAgent(agent, ExecutionProvider.InProcess);
            Assert.Equal(Enum.GetValues<AgwPermissionMode>(), capabilities.SupportedPermissionModes);
            Assert.True(capabilities.SupportsNoTools);
        }
    }

    [Fact]
    public async Task ExecutionPermissionService_Agentflow_ListsNodesAndValidatesPerNodeModes()
    {
        using var owner = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner")], "test"))
        );
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(TestContext.Current.CancellationToken);
        await using var db = new AgwDbContext(
            new DbContextOptionsBuilder<AgwDbContext>().UseSqlite(connection).Options
        );
        await db.Database.EnsureCreatedAsync(TestContext.Current.CancellationToken);
        var system = new Agent
        {
            Id = Guid.NewGuid(),
            Name = "system",
            Type = AgentType.System,
            CreateBy = "owner",
        };
        var codex = new Agent
        {
            Id = Guid.NewGuid(),
            Name = "codex",
            Type = AgentType.External,
            ExternalAgentKind = EngineKind.Codex,
            CreateBy = "owner",
        };
        var nested = new Agentflow
        {
            Id = Guid.NewGuid(),
            Name = "nested",
            CreateBy = "owner",
            LatestRevision = 1,
            PublishedRevision = 1,
        };
        var flow = new Agentflow
        {
            Id = Guid.NewGuid(),
            Name = "root",
            CreateBy = "owner",
            LatestRevision = 1,
            PublishedRevision = 1,
        };
        db.Agents.AddRange(system, codex);
        db.Agentflows.AddRange(flow, nested);
        db.AgentflowRevisions.AddRange(
            new AgentflowRevision { AgentflowId = flow.Id, Revision = 1 },
            new AgentflowRevision { AgentflowId = nested.Id, Revision = 1 }
        );
        db.AgentflowNodes.AddRange(
            new AgentflowNode
            {
                AgentflowId = flow.Id,
                AgentflowRevision = 1,
                NodeId = "review",
                Name = "Review",
                Kind = AgentflowNodeKind.Agent,
                RelateId = system.Id,
            },
            new AgentflowNode
            {
                AgentflowId = flow.Id,
                AgentflowRevision = 1,
                NodeId = "coding",
                Name = "Coding",
                Kind = AgentflowNodeKind.Agent,
                RelateId = codex.Id,
            },
            new AgentflowNode
            {
                AgentflowId = flow.Id,
                AgentflowRevision = 1,
                NodeId = "nested/root",
                Name = "Nested workflow",
                Kind = AgentflowNodeKind.WorkflowAsAgent,
                RelateId = nested.Id,
            },
            new AgentflowNode
            {
                AgentflowId = flow.Id,
                AgentflowRevision = 1,
                NodeId = "team",
                Name = "Team",
                Kind = AgentflowNodeKind.HandoffBlock,
            },
            new AgentflowNode
            {
                AgentflowId = nested.Id,
                AgentflowRevision = 1,
                NodeId = "nested/review",
                Name = "Nested review",
                Kind = AgentflowNodeKind.Agent,
                RelateId = system.Id,
            }
        );
        db.AgentflowBlockMembers.AddRange(
            new AgentflowBlockMember
            {
                AgentflowId = flow.Id,
                AgentflowRevision = 1,
                NodeId = "team",
                MemberId = "coding/member",
                Kind = AgentflowNodeKind.Agent,
                RelateId = codex.Id,
                Name = "Coding member",
            },
            new AgentflowBlockMember
            {
                AgentflowId = flow.Id,
                AgentflowRevision = 1,
                NodeId = "team",
                MemberId = "nested/member",
                Kind = AgentflowNodeKind.WorkflowAsAgent,
                RelateId = nested.Id,
                Name = "Nested member",
            }
        );
        var token = TestContext.Current.CancellationToken;
        await db.SaveChangesAsync(token);
        var snapshots = new AgentflowRevisionSnapshotReader(db);
        var snapshot = await snapshots.CreateRevisionSnapshotAsync(flow.Id, 0, token);
        var service = new ExecutionPermissionService(
            db,
            snapshots,
            new AgentflowAgentNodeEnumerator(db),
            Options.Create(new ExecutionProviderOptions())
        );

        var capabilities = await service.GetAsync(AgentRuntimeType.Agentflow, flow.Id, token);
        var byPath = capabilities.AgentNodes.ToDictionary(node => node.NodePath, StringComparer.Ordinal);

        Assert.Equal([AgwPermissionMode.FullAccess], capabilities.SupportedPermissionModes);
        Assert.Equal(
            [AgwPermissionMode.FullAccess, AgwPermissionMode.AlwaysAsk, AgwPermissionMode.AllowSameArguments],
            byPath["review"].SupportedPermissionModes
        );
        Assert.True(byPath["review"].SupportsNoTools);
        Assert.Equal([AgwPermissionMode.FullAccess], byPath["coding"].SupportedPermissionModes);
        Assert.False(byPath["coding"].SupportsNoTools);
        Assert.Contains("Codex SDK integration", byPath["coding"].Reason);
        Assert.Contains("nested%2Froot/nested%2Freview", byPath.Keys);
        Assert.Contains("team.coding%2Fmember", byPath.Keys);
        Assert.Contains("team.nested%2Fmember/nested%2Freview", byPath.Keys);

        var unsupportedNode = await Assert.ThrowsAsync<AgwException>(() =>
            service.ValidateAgentflowAsync(
                flow.Id,
                snapshot,
                mode: null,
                [new AgentflowNodePermissionMode(flow.Id, "coding", codex.Id, AgwPermissionMode.AlwaysAsk)],
                token
            )
        );
        var unsupportedTurn = await Assert.ThrowsAsync<AgwException>(() =>
            service.ValidateAgentflowAsync(flow.Id, snapshot, AgwPermissionMode.AlwaysAsk, [], token)
        );
        Assert.Contains("Coding", unsupportedNode.Message);
        Assert.Contains("Codex SDK integration", unsupportedNode.Message);
        Assert.Contains("Coding", unsupportedTurn.Message);

        await service.ValidateAgentflowAsync(
            flow.Id,
            snapshot,
            AgwPermissionMode.FullAccess,
            [
                new AgentflowNodePermissionMode(flow.Id, "review", system.Id, AgwPermissionMode.AlwaysAsk),
                new AgentflowNodePermissionMode(flow.Id, "coding", codex.Id, AgwPermissionMode.FullAccess),
            ],
            token
        );
        await service.ValidateAgentflowAsync(
            flow.Id,
            snapshot,
            AgwPermissionMode.FullAccess,
            [
                new AgentflowNodePermissionMode(Guid.NewGuid(), "coding", codex.Id, AgwPermissionMode.AlwaysAsk),
                new AgentflowNodePermissionMode(flow.Id, "coding", Guid.NewGuid(), AgwPermissionMode.AlwaysAsk),
            ],
            token
        );
    }
}
