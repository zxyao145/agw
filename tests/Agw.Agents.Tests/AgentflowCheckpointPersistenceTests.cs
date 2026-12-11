using System.Security.Claims;
using System.Text.Json;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Contracts.Execution;
using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Infrastructure.Agents;
using Agw.Infrastructure.Data;
using Agw.Infrastructure.Projects;
using Agw.Projects.Contracts.Execution;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Tests;

public sealed class AgentflowCheckpointPersistenceTests
{
    [Theory]
    [InlineData(typeof(AgentflowCheckpointPersistence))]
    [InlineData(typeof(ProjectDeletionCoordinator))]
    [InlineData(typeof(DurableExecutionStore))]
    public void Construction_MissingScopeMaintenance_FailsInsteadOfFallingBack(Type serviceType)
    {
        // Arrange
        var services = new ServiceCollection();
        services.AddScoped(_ => new AgwDbContext(
            new DbContextOptionsBuilder<AgwDbContext>().UseSqlite("Data Source=:memory:").Options
        ));
        services.AddScoped<DbContext>(provider => provider.GetRequiredService<AgwDbContext>());
        services.AddScoped<IAgentsDbContext>(provider => provider.GetRequiredService<AgwDbContext>());
        services.AddScoped<IAgentConversationChangesWriter>(provider => provider.GetRequiredService<AgwDbContext>());
        services.AddSingleton<IApplicationLock>(InMemoryApplicationLock.Shared);
        services.AddSingleton(TimeProvider.System);
        services.AddScoped(serviceType);
        using var provider = services.BuildServiceProvider();
        using var scope = provider.CreateScope();

        // Act
        var exception = Assert.Throws<InvalidOperationException>(() =>
            scope.ServiceProvider.GetRequiredService(serviceType)
        );

        // Assert
        Assert.Contains(nameof(IDurableExecutionScopeMaintenance), exception.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ExecuteAsync_CommitFalse_DoesNotPersistStagedChanges()
    {
        // Arrange
        var cancellationToken = TestContext.Current.CancellationToken;
        using var userScope = UserInfoUtil.Push(
            new ClaimsPrincipal(
                new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], authenticationType: "Test")
            )
        );
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = new DbContextOptionsBuilder<AgwDbContext>().UseSqlite(connection).Options;
        await using var dbContext = new AgwDbContext(options);
        await dbContext.Database.EnsureCreatedAsync(cancellationToken);
        using var projectServices = new AgentflowCheckpointPersistenceTestServices(dbContext, TimeProvider.System);
        var persistence = new AgentflowCheckpointPersistence(
            dbContext,
            TestDurablePersistence.Create(dbContext),
            new Agw.Projects.Infrastructure.ConversationTurnStore(dbContext, TimeProvider.System),
            projectServices.ProviderSessions,
            TimeProvider.System
        );
        var checkpointId = Guid.CreateVersion7();

        // Act
        var result = await persistence.ExecuteAsync(
            (session, _) =>
            {
                session.Agents.AgentflowCheckpoints.Add(
                    new AgentflowCheckpointRecord
                    {
                        Id = checkpointId,
                        ProjectId = Guid.CreateVersion7(),
                        ProjectConversationId = Guid.CreateVersion7(),
                        ContextId = "context",
                        TaskId = Guid.CreateVersion7(),
                        AgentflowId = Guid.CreateVersion7(),
                        UserId = "tester",
                        BoundarySequence = 0,
                        AgentflowRevision = 1,
                        RuntimeVersion = AgentflowCheckpointRuntime.Version,
                        MarkersJson = "[]",
                        CheckpointJson = "{}",
                    }
                );
                return Task.FromResult(
                    new AgentflowCheckpointPersistenceResult<string>("not-committed", Commit: false)
                );
            },
            cancellationToken
        );
        dbContext.ChangeTracker.Clear();

        // Assert
        Assert.Equal("not-committed", result);
        Assert.Null(
            await dbContext.AgentflowCheckpoints.SingleOrDefaultAsync(
                checkpoint => checkpoint.Id == checkpointId,
                cancellationToken
            )
        );
    }

    [Fact]
    public async Task AcceptResumeTurnAsync_Checkpoint_CopiesEntireDependencySnapshot()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        using var userScope = UserInfoUtil.Push(
            new ClaimsPrincipal(
                new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], authenticationType: "Test")
            )
        );
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = new DbContextOptionsBuilder<AgwDbContext>().UseSqlite(connection).Options;
        await using var dbContext = new AgwDbContext(options);
        await dbContext.Database.EnsureCreatedAsync(cancellationToken);
        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var checkpoint = new AgentflowCheckpointRecord
        {
            Id = Guid.CreateVersion7(),
            ProjectId = projectId,
            ProjectConversationId = conversationId,
            ContextId = "context",
            TaskId = Guid.CreateVersion7(),
            AgentflowId = Guid.CreateVersion7(),
            AgentflowRevision = 3,
            RuntimeVersion = AgentflowCheckpointRuntime.Version,
            UserId = "tester",
            BoundarySequence = 0,
            MarkersJson = "[]",
            CheckpointJson = "{}",
            CreateBy = "tester",
        };
        dbContext.Projects.Add(
            new Project
            {
                Id = projectId,
                Name = "Project",
                CreateBy = "tester",
            }
        );
        dbContext.ProjectConversations.Add(
            new ProjectConversation
            {
                Id = conversationId,
                ProjectId = projectId,
                ContextId = "context",
                Title = "Conversation",
                CreateBy = "tester",
            }
        );
        dbContext.AgentflowCheckpoints.Add(checkpoint);
        await dbContext.SaveChangesAsync(cancellationToken);
        using var projectServices = new AgentflowCheckpointPersistenceTestServices(dbContext, TimeProvider.System);
        var persistence = new AgentflowCheckpointPersistence(
            dbContext,
            TestDurablePersistence.Create(dbContext),
            new Agw.Projects.Infrastructure.ConversationTurnStore(dbContext, TimeProvider.System),
            projectServices.ProviderSessions,
            TimeProvider.System
        );
        var snapshot = new AgentflowRevisionSnapshot(
            3,
            [
                new AgentflowDependencyRevision(
                    checkpoint.AgentflowId,
                    3,
                    "nested-node",
                    null,
                    Guid.CreateVersion7(),
                    7
                ),
                new AgentflowDependencyRevision(
                    checkpoint.AgentflowId,
                    3,
                    "block-node",
                    "member-1",
                    Guid.CreateVersion7(),
                    4
                ),
            ]
        );
        var resumeTurnId = Guid.CreateVersion7();

        await persistence.ExecuteAsync(
            async (session, token) =>
            {
                await session.AcceptResumeTurnAsync(resumeTurnId, checkpoint, snapshot, token);
                return new AgentflowCheckpointPersistenceResult<bool>(true, Commit: true);
            },
            cancellationToken
        );

        var turn = await dbContext.ProjectConversationTurns.SingleAsync(
            item => item.Id == resumeTurnId,
            cancellationToken
        );
        Assert.Equal(3, turn.Extra.AgentflowRevision);
        Assert.Equal(
            snapshot.Dependencies,
            turn.Extra.AgentflowDependencies!.Select(dependency => new AgentflowDependencyRevision(
                dependency.ParentAgentflowId,
                dependency.ParentRevision,
                dependency.ParentNodeId,
                dependency.BlockMemberId,
                dependency.TargetAgentflowId,
                dependency.TargetRevision
            ))
        );
    }

    [Fact]
    public async Task TrimAfterCheckpointAsync_Mutation_TrimsScopedHistoryAndDeletesExternalSessions()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        using var userScope = UserInfoUtil.Push(
            new ClaimsPrincipal(
                new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], authenticationType: "Test")
            )
        );
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = new DbContextOptionsBuilder<AgwDbContext>().UseSqlite(connection).Options;
        await using var dbContext = new AgwDbContext(options);
        await dbContext.Database.EnsureCreatedAsync(cancellationToken);
        var project = new Project
        {
            Id = Guid.CreateVersion7(),
            Name = "Project",
            CreateBy = "tester",
        };
        var conversation = new ProjectConversation
        {
            Id = Guid.CreateVersion7(),
            ProjectId = project.Id,
            ContextId = "context",
            CreateBy = "tester",
            Project = project,
        };
        var agent = new Agent
        {
            Id = Guid.CreateVersion7(),
            Name = "external",
            Type = AgentType.External,
            CreateBy = "tester",
        };
        var taskId = Guid.CreateVersion7();
        dbContext.Projects.Add(project);
        dbContext.ProjectConversations.Add(conversation);
        dbContext.Agents.Add(agent);
        dbContext.ProjectConversationChatHistories.AddRange(
            CreateHistory(conversation.Id, taskId, "scope-a", 50),
            CreateHistory(conversation.Id, taskId, "scope-a", 90),
            CreateHistory(conversation.Id, taskId, "scope-b", 90),
            CreateHistory(conversation.Id, taskId, "scope-b", 101)
        );
        dbContext.ProjectConversationBindings.AddRange(
            CreateBinding(conversation.Id, agent.Id, "provider-delete", "thread-delete"),
            CreateBinding(conversation.Id, agent.Id, "provider-retain", "thread-retain")
        );
        dbContext.AgentSessionStates.AddRange(
            CreateSession(conversation.Id, agent.Id, "agent-delete"),
            CreateSession(conversation.Id, agent.Id, "agent-retain")
        );
        await dbContext.SaveChangesAsync(cancellationToken);
        using var projectServices = new AgentflowCheckpointPersistenceTestServices(dbContext, TimeProvider.System);
        var persistence = CreatePersistence(dbContext, projectServices.ProviderSessions);
        var mutation = new AgentflowCheckpointMutation(
            new Dictionary<string, long>(StringComparer.Ordinal) { ["scope-a"] = 80 },
            ["provider-delete"],
            ["agent-delete"],
            []
        );

        await persistence.ExecuteAsync(
            async (session, token) =>
            {
                await session.TrimAfterCheckpointAsync(conversation.Id, 100, mutation, token);
                return new AgentflowCheckpointPersistenceResult<bool>(true, Commit: true);
            },
            cancellationToken
        );

        var history = await dbContext
            .ProjectConversationChatHistories.AsNoTracking()
            .Where(item => item.ConversationId == conversation.Id)
            .OrderBy(item => item.ConversationSequence)
            .ToArrayAsync(cancellationToken);
        var bindings = await dbContext
            .ProjectConversationBindings.AsNoTracking()
            .Where(item => item.ProjectConversationId == conversation.Id)
            .ToArrayAsync(cancellationToken);
        var sessions = await dbContext
            .AgentSessionStates.AsNoTracking()
            .Where(item => item.ProjectConversationId == conversation.Id)
            .ToArrayAsync(cancellationToken);
        var historyRevision = await dbContext
            .ProjectConversations.AsNoTracking()
            .Where(item => item.Id == conversation.Id)
            .Select(item => item.HistoryRevision)
            .SingleAsync(cancellationToken);
        Assert.Equal([50L, 90L], history.Select(item => item.ConversationSequence));
        Assert.Equal(["scope-a", "scope-b"], history.Select(item => item.HistoryScope));
        Assert.Equal(1, historyRevision);
        Assert.Equal(["provider-retain"], bindings.Select(item => item.AgentflowNodeId));
        Assert.Equal(["agent-retain"], sessions.Select(item => item.AgentflowNodeId));
    }

    [Fact]
    public async Task TrimAfterCheckpointAsync_ProviderRebind_ReplacesExpectedThreadWithRetainedPrefix()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        using var userScope = UserInfoUtil.Push(
            new ClaimsPrincipal(
                new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], authenticationType: "Test")
            )
        );
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = new DbContextOptionsBuilder<AgwDbContext>().UseSqlite(connection).Options;
        await using var dbContext = new AgwDbContext(options);
        await dbContext.Database.EnsureCreatedAsync(cancellationToken);
        var project = new Project
        {
            Id = Guid.CreateVersion7(),
            Name = "Project",
            CreateBy = "tester",
        };
        var conversation = new ProjectConversation
        {
            Id = Guid.CreateVersion7(),
            ProjectId = project.Id,
            ContextId = "context",
            CreateBy = "tester",
            Project = project,
        };
        var agent = new Agent
        {
            Id = Guid.CreateVersion7(),
            Name = "codex",
            Type = AgentType.External,
            ExternalAgentKind = EngineKind.Codex,
            CreateBy = "tester",
        };
        var binding = CreateBinding(conversation.Id, agent.Id, "node-session", "thread-before");
        binding.ProviderTurnsJson = JsonSerializer.Serialize(
            new[]
            {
                new ProjectProviderTurn("turn-one", Guid.CreateVersion7()),
                new ProjectProviderTurn("turn-two", Guid.CreateVersion7()),
            },
            new JsonSerializerOptions(JsonSerializerDefaults.Web)
        );
        dbContext.Projects.Add(project);
        dbContext.ProjectConversations.Add(conversation);
        dbContext.Agents.Add(agent);
        dbContext.ProjectConversationBindings.Add(binding);
        await dbContext.SaveChangesAsync(cancellationToken);
        using var projectServices = new AgentflowCheckpointPersistenceTestServices(dbContext, TimeProvider.System);
        var persistence = CreatePersistence(dbContext, projectServices.ProviderSessions);
        var sessionKey = new AgentflowCheckpointProviderRebind(
            agent.Id,
            "node-session",
            "thread-before",
            "thread-after",
            retainCount: 1
        );
        var mutation = new AgentflowCheckpointMutation(
            new Dictionary<string, long>(StringComparer.Ordinal),
            [],
            [],
            [sessionKey]
        );

        await persistence.ExecuteAsync(
            async (session, token) =>
            {
                await session.TrimAfterCheckpointAsync(conversation.Id, 0, mutation, token);
                return new AgentflowCheckpointPersistenceResult<bool>(true, Commit: true);
            },
            cancellationToken
        );

        var bindings = await dbContext
            .ProjectConversationBindings.AsNoTracking()
            .Where(item => item.ProjectConversationId == conversation.Id)
            .OrderBy(item => item.IsActive)
            .ToArrayAsync(cancellationToken);
        var active = Assert.Single(bindings, item => item.IsActive);
        var archived = Assert.Single(bindings, item => !item.IsActive);
        var turns = JsonSerializer.Deserialize<ProjectProviderTurn[]>(
            active.ProviderTurnsJson!,
            new JsonSerializerOptions(JsonSerializerDefaults.Web)
        );
        Assert.Equal("thread-after", active.ProviderSessionId);
        Assert.Equal("thread-before", archived.ProviderSessionId);
        Assert.Equal("turn-one", Assert.Single(turns!).ProviderTurnId);

        var staleMutation = new AgentflowCheckpointMutation(
            new Dictionary<string, long>(StringComparer.Ordinal),
            [],
            [],
            [new AgentflowCheckpointProviderRebind(agent.Id, "node-session", "thread-before", "thread-stale", 1)]
        );
        var conflict = await Assert.ThrowsAsync<AgwException>(() =>
            persistence.ExecuteAsync(
                async (session, token) =>
                {
                    await session.TrimAfterCheckpointAsync(conversation.Id, 0, staleMutation, token);
                    return new AgentflowCheckpointPersistenceResult<bool>(true, Commit: true);
                },
                cancellationToken
            )
        );
        Assert.Equal(ErrorCodes.ConversationSessionConflict.Code, conflict.Code);
        var activeAfterConflict = await dbContext
            .ProjectConversationBindings.AsNoTracking()
            .SingleAsync(item => item.ProjectConversationId == conversation.Id && item.IsActive, cancellationToken);
        Assert.Equal("thread-after", activeAfterConflict.ProviderSessionId);
    }

    private static AgentflowCheckpointPersistence CreatePersistence(
        AgwDbContext dbContext,
        IProjectProviderSessionFacade providerSessions
    ) =>
        new(
            dbContext,
            TestDurablePersistence.Create(dbContext),
            new Agw.Projects.Infrastructure.ConversationTurnStore(dbContext, TimeProvider.System),
            providerSessions,
            TimeProvider.System
        );

    private static ProjectConversationChatHistory CreateHistory(
        Guid conversationId,
        Guid taskId,
        string historyScope,
        long sequence
    ) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            ConversationId = conversationId,
            TaskId = taskId,
            Status = TaskExecutionStatus.Succeeded,
            ConversationSequence = sequence,
            HistoryScope = historyScope,
            ConversationPayload = "{}",
            CreateTime = TimeProvider.System.GetUtcNow(),
        };

    private static ProjectConversationBinding CreateBinding(
        Guid conversationId,
        Guid agentId,
        string sessionKey,
        string providerSessionId
    ) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            ProjectConversationId = conversationId,
            AgentId = agentId,
            ExternalAgentName = "codex",
            ProviderSessionId = providerSessionId,
            AgentflowNodeId = sessionKey,
            IsActive = true,
            CreateBy = "tester",
            CreateTime = TimeProvider.System.GetUtcNow(),
        };

    private static AgentSessionStateEntry CreateSession(Guid conversationId, Guid agentId, string sessionKey) =>
        new()
        {
            ProjectConversationId = conversationId,
            AgentId = agentId,
            AgentflowNodeId = sessionKey,
            SerializedSession = "{}",
            UpdatedAt = TimeProvider.System.GetUtcNow(),
        };
}
