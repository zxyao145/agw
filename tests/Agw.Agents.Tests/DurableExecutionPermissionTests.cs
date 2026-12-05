using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Persistence;
using Agw.Agents.Execution.Commands.Exec;
using Agw.Agents.Execution.Commands.Permission;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.Inbound.Connections;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Runtimes.Durable;
using Agw.Agents.Execution.Turns;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Exceptions;
using Agw.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Tests;

public sealed class DurableExecutionPermissionTests
{
    public static bool PostgresEnabled => !string.IsNullOrWhiteSpace(DurableTestConnections.PostgresConnectionString);

    [Theory]
    [InlineData(true, false, false)]
    [InlineData(false, true, false)]
    [InlineData(false, false, true)]
    [InlineData(true, true, false)]
    [InlineData(true, false, true)]
    [InlineData(false, true, true)]
    public async Task SetPermissionModeAsync_PartialNodeFields_ReturnsInvalidParam(
        bool includeFlow,
        bool includePath,
        bool includeAgent
    )
    {
        using var owner = TurnPersistenceTestKit.EnterUser();
        await using var persistence = await TurnPersistenceTestKit.CreateAsync(
            executionOptions: new ExecutionRuntimeOptions { Provider = ExecutionProvider.Distributed }
        );
        var token = TestContext.Current.CancellationToken;
        var task = await persistence.SeedConversationAsync();
        var settings = TurnPersistenceTestKit.CreateSettings(task.ProjectId, task.ProjectConversationId);
        var projectTasks = persistence.CreateProjectTasks();
        var sink = persistence.Broadcasts.GetOrCreate(Guid.CreateVersion7(), TurnPersistenceTestKit.UserId);
        await using var connection = new ExecutionConnectionContext(
            TurnPersistenceTestKit.UserId,
            sink,
            CancellationToken.None,
            persistence.CreateAcceptance(projectTasks, persistence.CreateProjectRuntime(), persistence.Coordinator),
            projectTasks,
            persistence.CreateConversationAccess(),
            inProcessCoordinators: null,
            durableCoordinator: persistence.Coordinator
        );
        await connection.ApplySettingsAsync(settings, token);
        var originalSettings = connection.Settings;

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            connection.SetPermissionModeAsync(
                new SetPermissionModeCommand
                {
                    AgentflowId = includeFlow ? Guid.CreateVersion7() : null,
                    NodePath = includePath ? "review" : null,
                    AgentId = includeAgent ? Guid.CreateVersion7() : null,
                    PermissionMode = AgwPermissionMode.AlwaysAsk,
                },
                token
            )
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
        Assert.Same(originalSettings, connection.Settings);
    }

    [Fact]
    public async Task StartTurnAsync_WithPendingMode_SavesModeForOnlyTheNextTurn()
    {
        using var owner = TurnPersistenceTestKit.EnterUser();
        await using var persistence = await TurnPersistenceTestKit.CreateAsync(
            executionOptions: new ExecutionRuntimeOptions { Provider = ExecutionProvider.Distributed }
        );
        var token = TestContext.Current.CancellationToken;
        var task = await persistence.SeedConversationAsync();
        var agentId = Guid.CreateVersion7();
        await persistence.SeedAgentAsync(agentId);
        var projectTasks = persistence.CreateProjectTasks();
        var acceptance = persistence.CreateAcceptance(
            projectTasks,
            persistence.CreateProjectRuntime(),
            persistence.Coordinator
        );
        var sink = persistence.Broadcasts.GetOrCreate(Guid.CreateVersion7(), TurnPersistenceTestKit.UserId);
        var transport = new ConversationTestTransport(
            persistence.Services,
            new DurableTurnOutputSource(persistence.Coordinator)
        );
        await using var connection = new ExecutionConnectionContext(
            TurnPersistenceTestKit.UserId,
            sink,
            CancellationToken.None,
            acceptance,
            projectTasks,
            persistence.CreateConversationAccess(),
            inProcessCoordinators: null,
            durableCoordinator: persistence.Coordinator,
            connectionId: transport.Register(sink),
            conversations: transport.Conversations
        );
        await connection.ApplySettingsAsync(
            TurnPersistenceTestKit.CreateSettings(task.ProjectId, task.ProjectConversationId),
            token
        );
        await connection.SetModeAsync(agentId, "plan", token);
        var first = new ExecCommand(AgentRuntimeType.Agent, TurnPersistenceTestKit.CreateInput("first"))
        {
            AgentId = agentId,
            ConversationId = task.ProjectConversationId,
        };
        var second = new ExecCommand(AgentRuntimeType.Agent, TurnPersistenceTestKit.CreateInput("second"))
        {
            AgentId = agentId,
            ConversationId = task.ProjectConversationId,
        };

        await connection.StartTurnAsync(first, token);
        Assert.True(
            await persistence.Coordinator.InterruptAsync(
                first.TurnId!.Value,
                TurnPersistenceTestKit.UserId,
                null,
                token
            )
        );
        await connection.StartTurnAsync(second, token);

        var store = persistence.ResolveScoped<DurableExecutionStore>();
        Assert.Equal("plan", (await store.GetAsync(first.TurnId.Value, token)).Manifest.RequestedMode);
        Assert.Null((await store.GetAsync(second.TurnId!.Value, token)).Manifest.RequestedMode);
    }

    [Fact]
    public async Task SetPermissionModeAsync_DurableReconnect_UsesAcceptedUnpublishedRevisionSnapshot()
    {
        using var owner = TurnPersistenceTestKit.EnterUser();
        var clock = new ManualTimeProvider();
        await using var persistence = await TurnPersistenceTestKit.CreateAsync(
            clock: clock,
            executionOptions: new ExecutionRuntimeOptions { Provider = ExecutionProvider.Distributed },
            configure: services =>
            {
                services.AddScoped<AgentflowAgentNodeEnumerator>();
                services.AddScoped<ExecutionPermissionService>();
            }
        );
        var token = TestContext.Current.CancellationToken;
        var task = await persistence.SeedConversationAsync();
        var rootId = Guid.CreateVersion7();
        var dependencyId = Guid.CreateVersion7();
        var codexId = Guid.CreateVersion7();
        var systemId = Guid.CreateVersion7();
        await SeedAgentflowsAsync(persistence, rootId, dependencyId, codexId, systemId);

        var permissions = persistence.ResolveScoped<ExecutionPermissionService>();
        var projectTasks = persistence.CreateProjectTasks();
        var acceptance = persistence.CreateAcceptance(
            projectTasks,
            persistence.CreateProjectRuntime(),
            persistence.Coordinator,
            permissions
        );
        var settings = TurnPersistenceTestKit.CreateSettings(task.ProjectId, task.ProjectConversationId);
        var accepted = await acceptance.AcceptAsync(
            new TurnAcceptanceRequest(
                TurnPersistenceTestKit.UserId,
                null,
                new ExecutionTarget(rootId, AgentRuntimeType.Agentflow),
                task.ProjectConversationId,
                TurnPersistenceTestKit.CreateInput("input"),
                settings,
                Stream: true
            )
            {
                Task = task,
                RequestedAgentflowRevision = 2,
            },
            token
        );

        Assert.Equal(2, accepted.Request.AgentflowSnapshot!.RootRevision);
        Assert.Equal(1, Assert.Single(accepted.Request.AgentflowSnapshot.Dependencies).TargetRevision);

        await PublishNewerRevisionsAsync(persistence, rootId, dependencyId, token);
        Assert.Contains(
            AgwPermissionMode.AlwaysAsk,
            (await permissions.GetAsync(AgentRuntimeType.Agentflow, rootId, token)).SupportedPermissionModes
        );

        var sink = persistence.Broadcasts.GetOrCreate(Guid.CreateVersion7(), TurnPersistenceTestKit.UserId);
        var transport = new ConversationTestTransport(
            persistence.Services,
            new DurableTurnOutputSource(persistence.Coordinator)
        );
        await using var connection = new ExecutionConnectionContext(
            TurnPersistenceTestKit.UserId,
            sink,
            CancellationToken.None,
            acceptance,
            projectTasks,
            persistence.CreateConversationAccess(),
            inProcessCoordinators: null,
            durableCoordinator: persistence.Coordinator,
            permissions: permissions,
            connectionId: transport.Register(sink),
            conversations: transport.Conversations
        );
        await connection.ApplySettingsAsync(settings, token);
        Assert.Equal(accepted.Request.TurnId, (await connection.SubscribeConversationAsync(null, token)).ActiveTurnId);
        var originalSettings = connection.Settings;

        var exception = await Assert.ThrowsAsync<AgwException>(() =>
            connection.SetPermissionModeAsync(AgwPermissionMode.AlwaysAsk, token)
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, exception.Code);
        Assert.Same(originalSettings, connection.Settings);

        await connection.SetPermissionModeAsync(
            new SetPermissionModeCommand
            {
                AgentflowId = dependencyId,
                NodePath = "system-agent",
                AgentId = systemId,
                PermissionMode = AgwPermissionMode.AlwaysAsk,
            },
            token
        );

        var leaseDuration = TimeSpan.FromSeconds(30);
        var firstLease = Assert.IsType<DurableLease>(
            await persistence.Leases.TryClaimAsync(accepted.Request.TurnId, "worker-a", leaseDuration, token)
        );
        var store = persistence.ResolveScoped<DurableExecutionStore>();
        var firstClaim = Assert.IsType<DurableExecutionSnapshot>(
            await store.LoadClaimedAsync(accepted.Request.TurnId, token)
        );

        clock.Advance(leaseDuration + TimeSpan.FromSeconds(1));

        var reclaimedLease = Assert.IsType<DurableLease>(
            await persistence.Leases.TryClaimAsync(accepted.Request.TurnId, "worker-b", leaseDuration, token)
        );
        var reclaimed = Assert.IsType<DurableExecutionSnapshot>(
            await store.LoadClaimedAsync(accepted.Request.TurnId, token)
        );

        Assert.Equal(firstLease.Epoch + 1, reclaimedLease.Epoch);
        Assert.Equal(firstClaim.Manifest.AgentflowRevision, reclaimed.Manifest.AgentflowRevision);
        Assert.Equal(firstClaim.Manifest.AgentflowDependencies, reclaimed.Manifest.AgentflowDependencies);
        Assert.Equal(2, reclaimed.Manifest.AgentflowRevision);
        Assert.Equal(1, Assert.Single(reclaimed.Manifest.AgentflowDependencies!).TargetRevision);
        Assert.Empty(reclaimed.Manifest.Settings.NodePermissionModes);
        var selection = Assert.Single(reclaimed.Manifest.Settings.NextNodePermissionModes!);
        Assert.Equal(dependencyId, selection.AgentflowId);
        Assert.Equal(systemId, selection.AgentId);

        await using var definitionContext = persistence.CreateContext();
        var dependency = Assert.Single(reclaimed.Manifest.AgentflowDependencies!);
        Assert.Equal(dependencyId, dependency.TargetAgentflowId);
        var pinnedNodes = await new AgentflowDefinitionReader(definitionContext).ListNodesAsync(
            dependency.TargetAgentflowId,
            dependency.TargetRevision,
            token
        );
        var pinnedNode = Assert.Single(pinnedNodes);
        Assert.Equal("codex-agent", pinnedNode.NodeId);
        Assert.Equal(codexId, pinnedNode.RelateId);
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "A PostgreSQL test connection is required.")]
    public async Task Postgres_AcceptedSnapshot_ResolvesNestedDefinitionAtPinnedRevision()
    {
        using var owner = TurnPersistenceTestKit.EnterUser();
        await using var persistence = await TurnPersistenceTestKit.CreatePostgresAsync(
            DurableTestConnections.PostgresConnectionString!
        );
        var token = TestContext.Current.CancellationToken;
        var task = await persistence.SeedConversationAsync();
        var rootId = Guid.CreateVersion7();
        var dependencyId = Guid.CreateVersion7();
        var codexId = Guid.CreateVersion7();
        var systemId = Guid.CreateVersion7();
        await SeedAgentflowsAsync(persistence, rootId, dependencyId, codexId, systemId);
        var acceptance = persistence.CreateAcceptance(
            persistence.CreateProjectTasks(),
            persistence.CreateProjectRuntime(),
            persistence.Coordinator
        );
        var accepted = await acceptance.AcceptAsync(
            new TurnAcceptanceRequest(
                TurnPersistenceTestKit.UserId,
                null,
                new ExecutionTarget(rootId, AgentRuntimeType.Agentflow),
                task.ProjectConversationId,
                TurnPersistenceTestKit.CreateInput("input"),
                TurnPersistenceTestKit.CreateSettings(task.ProjectId, task.ProjectConversationId),
                Stream: true
            )
            {
                Task = task,
                RequestedAgentflowRevision = 2,
            },
            token
        );

        await PublishNewerRevisionsAsync(persistence, rootId, dependencyId, token);

        var manifest = (
            await persistence.ResolveScoped<DurableExecutionStore>().GetAsync(accepted.Request.TurnId, token)
        ).Manifest;
        Assert.Equal(2, manifest.AgentflowRevision);
        var dependency = Assert.Single(manifest.AgentflowDependencies!);
        Assert.Equal(1, dependency.TargetRevision);

        await using var definitionContext = persistence.CreateContext();
        var nodes = await new AgentflowDefinitionReader(definitionContext).ListNodesAsync(
            dependency.TargetAgentflowId,
            dependency.TargetRevision,
            token
        );
        var pinnedNode = Assert.Single(nodes);
        Assert.Equal("codex-agent", pinnedNode.NodeId);
        Assert.Equal(codexId, pinnedNode.RelateId);
    }

    private static async Task SeedAgentflowsAsync(
        TurnPersistenceTestKit persistence,
        Guid rootId,
        Guid dependencyId,
        Guid codexId,
        Guid systemId
    )
    {
        await persistence.SeedAgentflowAsync(rootId);
        await persistence.SeedAgentflowAsync(dependencyId);
        var now = persistence.Clock.GetUtcNow();
        await using var db = persistence.CreateContext();
        var root = await db.Agentflows.IgnoreQueryFilters().SingleAsync(item => item.Id == rootId);
        var dependency = await db.Agentflows.IgnoreQueryFilters().SingleAsync(item => item.Id == dependencyId);
        root.LatestRevision = 3;
        dependency.LatestRevision = 2;
        db.Agents.AddRange(
            new Agent
            {
                Id = codexId,
                Name = "codex",
                Type = AgentType.External,
                ExternalAgentKind = EngineKind.Codex,
                CreateBy = TurnPersistenceTestKit.UserId,
                CreateTime = now,
            },
            new Agent
            {
                Id = systemId,
                Name = "system",
                Type = AgentType.System,
                CreateBy = TurnPersistenceTestKit.UserId,
                CreateTime = now,
            }
        );
        db.AgentflowRevisions.AddRange(
            new AgentflowRevision
            {
                AgentflowId = rootId,
                Revision = 2,
                CreateBy = TurnPersistenceTestKit.UserId,
                CreateTime = now,
            },
            new AgentflowRevision
            {
                AgentflowId = rootId,
                Revision = 3,
                CreateBy = TurnPersistenceTestKit.UserId,
                CreateTime = now,
            },
            new AgentflowRevision
            {
                AgentflowId = dependencyId,
                Revision = 2,
                CreateBy = TurnPersistenceTestKit.UserId,
                CreateTime = now,
            }
        );
        db.AgentflowNodes.AddRange(
            CreateNode(rootId, 2, "editor-nested", AgentflowNodeKind.WorkflowAsAgent, dependencyId, now),
            CreateNode(rootId, 3, "published-nested", AgentflowNodeKind.WorkflowAsAgent, dependencyId, now),
            CreateNode(dependencyId, 1, "codex-agent", AgentflowNodeKind.Agent, codexId, now),
            CreateNode(dependencyId, 2, "system-agent", AgentflowNodeKind.Agent, systemId, now)
        );
        await db.SaveChangesAsync(TestContext.Current.CancellationToken);
    }

    private static async Task PublishNewerRevisionsAsync(
        TurnPersistenceTestKit persistence,
        Guid rootId,
        Guid dependencyId,
        CancellationToken cancellationToken
    )
    {
        await using var db = persistence.CreateContext();
        var root = await db.Agentflows.IgnoreQueryFilters().SingleAsync(item => item.Id == rootId, cancellationToken);
        var dependency = await db
            .Agentflows.IgnoreQueryFilters()
            .SingleAsync(item => item.Id == dependencyId, cancellationToken);
        root.PublishedRevision = 3;
        dependency.PublishedRevision = 2;
        await db.SaveChangesAsync(cancellationToken);
    }

    private static AgentflowNode CreateNode(
        Guid agentflowId,
        int revision,
        string nodeId,
        AgentflowNodeKind kind,
        Guid relateId,
        DateTimeOffset now
    ) =>
        new()
        {
            AgentflowId = agentflowId,
            AgentflowRevision = revision,
            NodeId = nodeId,
            Kind = kind,
            RelateId = relateId,
            Name = nodeId,
            CreateBy = TurnPersistenceTestKit.UserId,
            CreateTime = now,
        };
}
