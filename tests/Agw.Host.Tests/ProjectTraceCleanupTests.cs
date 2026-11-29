using Agw.Agents.Definitions.Facades;
using Agw.Files;
using Agw.Files.Abstracts;
using Agw.Infrastructure.Data;
using Agw.Infrastructure.Projects;
using Agw.Integrations.Application.Facades;
using Agw.Projects.Application;
using Agw.Projects.Domain.Services;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Runtime;
using Agw.Skills.Application.Facades;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Hybrid;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Agw.Host.Tests;

public class ProjectTraceCleanupTests
{
    [Fact]
    public async Task ClearRecordsAsync_ContextHasTraces_RemovesOnlyContextTraces()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = await OpenConnectionAsync(cancellationToken);
        await using var dbContext = await CreateDbContextAsync(connection, cancellationToken);
        var projectId = Guid.CreateVersion7();
        await SeedProjectConversationsAndTracesAsync(dbContext, projectId, cancellationToken);
        var service = CreateProjectConversationService(dbContext);
        var conversationId = await dbContext
            .ProjectConversations.Where(conversation =>
                conversation.ProjectId == projectId && conversation.ContextId == "context-1"
            )
            .Select(conversation => conversation.Id)
            .SingleAsync(cancellationToken);
        var otherConversationId = await dbContext
            .ProjectConversations.Where(conversation =>
                conversation.ProjectId == projectId && conversation.ContextId == "context-2"
            )
            .Select(conversation => conversation.Id)
            .SingleAsync(cancellationToken);

        await service.ClearRecordsAsync(projectId, conversationId);

        var traces = await dbContext.Traces.ToListAsync(cancellationToken);
        Assert.Equal(2, traces.Count);
        Assert.Contains(traces, trace => trace.ConversationId == otherConversationId);
        Assert.Contains(traces, trace => trace.ConversationId == null && trace.LegacyContextId == "context-1");
    }

    [Fact]
    public async Task DeleteAsync_ContextHasTraces_RemovesOnlyContextTraces()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = await OpenConnectionAsync(cancellationToken);
        await using var dbContext = await CreateDbContextAsync(connection, cancellationToken);
        var projectId = Guid.CreateVersion7();
        await SeedProjectConversationsAndTracesAsync(dbContext, projectId, cancellationToken);
        var service = CreateProjectConversationService(dbContext);
        var conversationId = await dbContext
            .ProjectConversations.Where(conversation =>
                conversation.ProjectId == projectId && conversation.ContextId == "context-1"
            )
            .Select(conversation => conversation.Id)
            .SingleAsync(cancellationToken);
        var otherConversationId = await dbContext
            .ProjectConversations.Where(conversation =>
                conversation.ProjectId == projectId && conversation.ContextId == "context-2"
            )
            .Select(conversation => conversation.Id)
            .SingleAsync(cancellationToken);

        await service.DeleteAsync(projectId, conversationId);

        var traces = await dbContext.Traces.ToListAsync(cancellationToken);
        Assert.Equal(2, traces.Count);
        Assert.Contains(traces, trace => trace.ConversationId == otherConversationId);
        Assert.Contains(traces, trace => trace.ConversationId == null && trace.LegacyContextId == "context-1");
    }

    [Fact]
    public async Task DeleteAllAsync_ProjectHasTraces_RemovesOnlyProjectTraces()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = await OpenConnectionAsync(cancellationToken);
        await using var dbContext = await CreateDbContextAsync(connection, cancellationToken);
        var projectId = Guid.CreateVersion7();
        var otherProjectId = Guid.CreateVersion7();
        await SeedProjectConversationsAndTracesAsync(dbContext, projectId, cancellationToken);
        await SeedProjectConversationsAndTracesAsync(dbContext, otherProjectId, cancellationToken, "other-");
        var service = CreateProjectConversationService(dbContext);

        await service.DeleteAllAsync(projectId);

        var traces = await dbContext.Traces.ToListAsync(cancellationToken);
        Assert.Equal(4, traces.Count);
        Assert.All(traces, trace => Assert.Equal(otherProjectId, trace.ProjectId));
    }

    [Fact]
    public async Task DeleteAsync_ProjectHasTraces_RemovesOnlyProjectTraces()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = await OpenConnectionAsync(cancellationToken);
        await using var dbContext = await CreateDbContextAsync(connection, cancellationToken);
        var projectId = Guid.CreateVersion7();
        var otherProjectId = Guid.CreateVersion7();
        await SeedProjectConversationsAndTracesAsync(dbContext, projectId, cancellationToken);
        await SeedProjectConversationsAndTracesAsync(dbContext, otherProjectId, cancellationToken, "other-");
        var service = CreateProjectService(dbContext);

        await service.DeleteAsync(projectId);

        var traces = await dbContext.Traces.ToListAsync(cancellationToken);
        Assert.Equal(4, traces.Count);
        Assert.All(traces, trace => Assert.Equal(otherProjectId, trace.ProjectId));
    }

    private static async Task<SqliteConnection> OpenConnectionAsync(CancellationToken cancellationToken)
    {
        var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        return connection;
    }

    private static async Task<AgwDbContext> CreateDbContextAsync(
        SqliteConnection connection,
        CancellationToken cancellationToken
    )
    {
        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(connection)
            .UseSnakeCaseNamingConvention()
            .Options;
        var dbContext = new AgwDbContext(options);
        await dbContext.Database.EnsureCreatedAsync(cancellationToken);
        return dbContext;
    }

    private static async Task SeedProjectConversationsAndTracesAsync(
        AgwDbContext dbContext,
        Guid projectId,
        CancellationToken cancellationToken,
        string contextPrefix = ""
    )
    {
        dbContext.Projects.Add(
            new Project
            {
                Id = projectId,
                Name = $"Project-{projectId:N}",
                Type = ProjectType.UserDefined,
                CreateBy = "tester",
                CreateTime = TimeProvider.System.GetUtcNow(),
            }
        );
        var firstConversation = CreateProjectConversation(projectId, $"{contextPrefix}context-1");
        var secondConversation = CreateProjectConversation(projectId, $"{contextPrefix}context-2");
        dbContext.ProjectConversations.AddRange(firstConversation, secondConversation);
        dbContext.Traces.AddRange(
            CreateTrace(projectId, firstConversation.Id),
            CreateTrace(projectId, secondConversation.Id),
            CreateLegacyTrace(projectId, $"{contextPrefix}context-1", firstConversation.Id),
            CreateLegacyTrace(projectId, $"{contextPrefix}context-1")
        );
        await dbContext.SaveChangesAsync(cancellationToken);
    }

    private static ProjectConversation CreateProjectConversation(Guid projectId, string contextId) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            ProjectId = projectId,
            ContextId = contextId,
            Title = contextId,
            CreateBy = "tester",
            CreateTime = TimeProvider.System.GetUtcNow(),
        };

    private static ExecutionTrace CreateTrace(Guid projectId, Guid conversationId) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            StartTimeUtc = TimeProvider.System.GetUtcNow(),
            ProjectId = projectId,
            ConversationId = conversationId,
            TurnId = Guid.CreateVersion7(),
            TraceId = System.Diagnostics.ActivityTraceId.CreateRandom().ToHexString(),
            SpanId = System.Diagnostics.ActivitySpanId.CreateRandom().ToHexString(),
            Name = "step.execute",
            Source = "Agw.Execution",
            EndTimeUtc = TimeProvider.System.GetUtcNow(),
            StatusCode = 0,
            PayloadJson = "{}",
        };

    private static ExecutionTrace CreateLegacyTrace(Guid projectId, string contextId, Guid? conversationId = null) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            StartTimeUtc = TimeProvider.System.GetUtcNow(),
            ProjectId = projectId,
            ConversationId = conversationId,
            LegacyContextId = contextId,
            AgentflowId = Guid.CreateVersion7(),
            NodeId = "node-1",
            NodeKind = AgentflowNodeKind.Agent,
            Input = "input",
            DurationMilliseconds = 1,
            Status = AgentflowNodeExecutionStatus.Succeeded,
        };

    private static ProjectConversationAppService CreateProjectConversationService(AgwDbContext dbContext)
    {
        var userInfo = new TestUserInfoService();
        return new ProjectConversationAppService(
            dbContext,
            new ProjectResolver(dbContext, userInfo),
            new ProjectDeletionCoordinator(
                dbContext,
                Agw.Shared.Coordination.InMemoryApplicationLock.Shared,
                new Agw.Infrastructure.Agents.DurableExecutionScopeMaintenance(
                    dbContext,
                    TimeProvider.System,
                    Microsoft
                        .Extensions
                        .Logging
                        .Abstractions
                        .NullLogger<Agw.Infrastructure.Agents.DurableExecutionScopeMaintenance>
                        .Instance
                ),
                TimeProvider.System
            ),
            TimeProvider.System
        );
    }

    private static ProjectAppService CreateProjectService(AgwDbContext dbContext)
    {
        var userInfo = new TestUserInfoService();
        var dataPaths = AgwDataPaths.Resolve(
            Path.Combine(AppContext.BaseDirectory, ".scratch", "project-trace-cleanup-data"),
            Path.Combine(AppContext.BaseDirectory, ".scratch", "project-trace-cleanup-home")
        );
        var services = new ServiceCollection();
        services.AddSingleton(dataPaths);
        services.AddFiles(new ConfigurationBuilder().Build());
        using var provider = services.BuildServiceProvider();
        return new ProjectAppService(
            dbContext,
            new ProjectResourceBindingDomainService(
                new AgentCatalogFacade(dbContext, userInfo),
                new SkillReferenceFacade(dbContext, userInfo),
                new ConnectionReferenceFacade(dbContext, userInfo)
            ),
            new ProjectDeletionCoordinator(
                dbContext,
                Agw.Shared.Coordination.InMemoryApplicationLock.Shared,
                new Agw.Infrastructure.Agents.DurableExecutionScopeMaintenance(
                    dbContext,
                    TimeProvider.System,
                    Microsoft
                        .Extensions
                        .Logging
                        .Abstractions
                        .NullLogger<Agw.Infrastructure.Agents.DurableExecutionScopeMaintenance>
                        .Instance
                ),
                TimeProvider.System
            ),
            new ProjectResolver(dbContext, userInfo),
            userInfo,
            dataPaths,
            provider.GetRequiredService<IProjectWorkspaceAccess>(),
            new ProjectOwnershipCache(
                new ServiceCollection()
                    .AddHybridCache()
                    .Services.BuildServiceProvider()
                    .GetRequiredService<HybridCache>()
            )
        );
    }
}
