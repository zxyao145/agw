using System.Diagnostics;
using System.Net;
using System.Security.Claims;
using Agw.Agents.Definitions.Facades;
using Agw.Auth.Application;
using Agw.Infrastructure.Data;
using Agw.Infrastructure.Projects;
using Agw.Infrastructure.Tests;
using Agw.Projects.Application.ExecutionTraces;
using Agw.Projects.Application.Persistence;
using Agw.Shared.Configuration;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Agw.Tests;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Npgsql;

namespace Agw.Projects.Tests.ExecutionTraces;

public sealed class ExecutionTraceQueryTests
{
    private static readonly DateTimeOffset Start = new(2026, 11, 28, 10, 20, 8, TimeSpan.Zero);

    public static bool PostgresEnabled => IsolatedTestConnections.Postgres != null;

    [Fact]
    public async Task ListAsync_Sqlite_FiltersByUtcInstantAndPagesByTurnId()
    {
        using var database = SqliteTestDatabase.Create("execution-traces");
        await AssertTraceQueriesAsync(DatabaseProvider.Sqlite, database.ConnectionString());
        Assert.Equal(
            0L,
            database.ExecuteScalar(
                "SELECT COUNT(*) FROM project_conversation_turn WHERE started_at NOT LIKE '%+00:00' OR finished_at NOT LIKE '%+00:00'"
            )
        );
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires an isolated PostgreSQL test database.")]
    public async Task ListAsync_Postgres_FiltersByUtcInstantAndPagesByTurnId()
    {
        var token = TestContext.Current.CancellationToken;
        var settings = new NpgsqlConnectionStringBuilder(IsolatedTestConnections.Postgres!) { Pooling = false };
        var databaseName = $"agw_trace_query_{Guid.NewGuid():N}";
        await using var admin = new NpgsqlConnection(settings.ConnectionString);
        await admin.OpenAsync(token);
        await using (var create = new NpgsqlCommand($"CREATE DATABASE {databaseName}", admin))
            await create.ExecuteNonQueryAsync(token);
        try
        {
            settings.Database = databaseName;
            await AssertTraceQueriesAsync(DatabaseProvider.Postgres, settings.ConnectionString);
        }
        finally
        {
            await using var drop = new NpgsqlCommand($"DROP DATABASE {databaseName} WITH (FORCE)", admin);
            await drop.ExecuteNonQueryAsync(CancellationToken.None);
        }
    }

    private static async Task AssertTraceQueriesAsync(DatabaseProvider provider, string connectionString)
    {
        var token = TestContext.Current.CancellationToken;
        var options = new DbContextOptionsBuilder<AgwDbContext>();
        AgwDbContextOptionsConfigurator.Configure(options, provider, connectionString);
        await using var context = new AgwDbContext(options.Options);
        await context.Database.MigrateAsync(token);

        using var owner = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner")], "test"))
        );
        var projectId = Guid.NewGuid();
        var conversationId = Guid.NewGuid();
        var agentId = Guid.NewGuid();
        var agentflowId = Guid.NewGuid();
        AddConversation(context, projectId, conversationId, "owner", "owner");
        var foreignConversationId = Guid.NewGuid();
        AddConversation(context, Guid.NewGuid(), foreignConversationId, "another-user", "owner");
        context.Agents.Add(
            new Agent
            {
                Id = agentId,
                Name = "agent",
                DisplayName = "Order assistant",
                CreateBy = "owner",
            }
        );
        context.Agentflows.Add(
            new Agentflow
            {
                Id = agentflowId,
                Name = "Fulfillment",
                CreateBy = "owner",
            }
        );

        var utcStart = Start.AddTicks(10);
        var first = Guid.Parse("00000000-0000-7000-8000-000000000001");
        var sameTime = Enumerable
            .Range(2, 11)
            .Select(index => Guid.Parse($"00000000-0000-7000-8000-{index:D12}"))
            .ToArray();
        var localStart = utcStart.ToOffset(TimeSpan.FromMinutes(345));
        AddTurn(first, conversationId, agentflowId, AgentRuntimeType.Agentflow, localStart, ValidTraceParent());
        foreach (var (id, index) in sameTime.Select((id, index) => (id, index)))
        {
            var started = utcStart.ToOffset(TimeSpan.FromHours(index % 2 == 0 ? -5 : 8));
            AddTurn(id, conversationId, agentId, AgentRuntimeType.Agent, started, ValidTraceParent(), running: true);
        }
        AddTurn(Guid.NewGuid(), conversationId, agentId, AgentRuntimeType.Agent, Start, ValidTraceParent());
        var foreignTurnId = Guid.NewGuid();
        AddTurn(foreignTurnId, foreignConversationId, agentId, AgentRuntimeType.Agent, utcStart, ValidTraceParent());
        var unsampled = ValidTraceParent()[..^2] + "00";
        var invalid = new string?[]
        {
            null,
            unsampled,
            "00-00000000000000000000000000000000-0123456789abcdef-01",
            "00-0123456789abcdef0123456789abcdef-0000000000000000-01",
            "00-0123456789abcdef0123456789abcdeg-0123456789abcdef-01",
        };
        foreach (var traceParent in invalid)
            AddTurn(Guid.NewGuid(), conversationId, agentId, AgentRuntimeType.Agent, utcStart, traceParent);
        await context.SaveChangesAsync(token);
        context.ChangeTracker.Clear();

        var persisted = await context
            .ProjectConversationTurns.AsNoTracking()
            .SingleAsync(turn => turn.Id == first, token);
        Assert.True(utcStart.EqualsExact(persisted.StartedAt));
        Assert.True(utcStart.AddSeconds(12).EqualsExact(persisted.FinishedAt!.Value));
        Assert.True(Start.AddMinutes(1).EqualsExact(persisted.UsageSettlesAt!.Value));

        await using var services = new ServiceCollection()
            .AddLogging()
            .AddTempoExecutionTraceReader(new ConfigurationBuilder().Build())
            .BuildServiceProvider();
        var user = new UserInfoService();
        var store = new ExecutionTraceTurnStore(context, user);
        var queries = new ExecutionTraceQueryService(
            store,
            new AgentCatalogFacade(context, user),
            services.GetRequiredService<IExecutionTraceReader>(),
            services.GetRequiredService<IOptions<ExecutionTraceProjectionOptions>>(),
            services.GetRequiredService<ILogger<ExecutionTraceQueryService>>()
        );

        var from = Start.AddTicks(1).ToOffset(TimeSpan.FromHours(8));
        var to = utcStart.ToOffset(TimeSpan.FromHours(-5));
        var page = await queries.ListAsync(
            new()
            {
                ProjectId = projectId,
                ConversationId = conversationId,
                FromUtc = from,
                ToUtc = to,
                PageSize = 10,
            },
            token
        );
        Assert.Equal(12, page.Total);
        Assert.Equal(sameTime.Reverse().Take(10), page.Items.Select(turn => turn.TurnId));
        Assert.All(
            page.Items,
            turn =>
            {
                Assert.Equal("Order assistant", turn.TargetName);
                Assert.Equal("running", turn.Status);
                Assert.Null(turn.FinishedAtUtc);
                Assert.Equal(utcStart, turn.StartedAtUtc);
                Assert.Equal(TimeSpan.Zero, turn.StartedAtUtc.Offset);
            }
        );

        var next = await queries.ListAsync(
            new()
            {
                FromUtc = from,
                ToUtc = to,
                PageIndex = 2,
                PageSize = 10,
            },
            token
        );
        Assert.Equal(12, next.Total);
        Assert.Equal([sameTime[0], first], next.Items.Select(turn => turn.TurnId));
        var flow = Assert.Single(
            (
                await queries.ListAsync(
                    new()
                    {
                        TargetType = "agentflow",
                        AgentflowId = agentflowId,
                        FromUtc = utcStart,
                        ToUtc = utcStart,
                    },
                    token
                )
            ).Items
        );
        Assert.Equal("Fulfillment", flow.TargetName);
        Assert.Equal(utcStart.AddSeconds(12), flow.FinishedAtUtc);
        Assert.Matches("^[0-9a-f]{32}$", flow.TraceId);

        var detail = await queries.GetDetailAsync(first, token);
        Assert.Equal(flow, detail.Summary);
        Assert.Equal("notConfigured", detail.TraceDataState);
        Assert.Empty(detail.Nodes);

        foreach (var id in new[] { foreignTurnId, Guid.NewGuid() })
        {
            var summaryError = await Assert.ThrowsAsync<AgwException>(() => queries.GetDetailAsync(id, token));
            var contentError = await Assert.ThrowsAsync<AgwException>(() =>
                queries.GetNodeAsync(id, "step:123", token)
            );
            Assert.Equal(HttpStatusCode.NotFound, summaryError.StatusCode);
            Assert.Equal(summaryError.Code, contentError.Code);
        }

        void AddTurn(
            Guid id,
            Guid conversation,
            Guid target,
            AgentRuntimeType targetType,
            DateTimeOffset started,
            string? traceParent,
            bool running = false
        ) =>
            context.ProjectConversationTurns.Add(
                new ProjectConversationTurn
                {
                    Id = id,
                    ProjectConversationId = conversation,
                    TargetId = target,
                    RuntimeType = targetType,
                    StartedAt = started,
                    FinishedAt = running ? null : started.AddSeconds(12),
                    UsageSettlesAt = running ? null : Start.AddMinutes(1).ToOffset(started.Offset),
                    Status = running ? ProjectConversationTurnStatus.Running : ProjectConversationTurnStatus.Completed,
                    TraceParent = traceParent,
                }
            );
    }

    private static string ValidTraceParent() =>
        $"00-{ActivityTraceId.CreateRandom().ToHexString()}-{ActivitySpanId.CreateRandom().ToHexString()}-01";

    private static void AddConversation(
        AgwDbContext context,
        Guid projectId,
        Guid conversationId,
        string projectOwner,
        string conversationOwner
    )
    {
        context.Projects.Add(
            new Project
            {
                Id = projectId,
                Name = projectOwner,
                CreateBy = projectOwner,
            }
        );
        context.ProjectConversations.Add(
            new ProjectConversation
            {
                Id = conversationId,
                ProjectId = projectId,
                ContextId = conversationId.ToString(),
                CreateBy = conversationOwner,
            }
        );
    }
}
