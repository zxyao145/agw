using System.Data.Common;
using System.Diagnostics;
using System.Security.Claims;
using System.Text.Json;
using Agw.Agents.Application.Persistence;
using Agw.Infrastructure.Agents;
using Agw.Infrastructure.Data;
using Agw.Infrastructure.Projects;
using Agw.Infrastructure.Tests;
using Agw.Projects.Application.Persistence;
using Agw.Shared.Configuration;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Diagnostics;
using Agw.Shared.Exceptions;
using Agw.Shared.Utils;
using Agw.Tests;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;

namespace Agw.Projects.Tests.ExecutionTraces;

public sealed class DatabaseExecutionTracePersistenceTests
{
    private static readonly DateTimeOffset StartTime = new(2026, 11, 28, 10, 20, 8, TimeSpan.Zero);

    public static bool PostgresEnabled => IsolatedTestConnections.Postgres is not null;

    [Fact]
    public async Task WriteAsync_DuplicateConcurrentSpans_PersistsEncryptedPayloadOnceAndReadsIt()
    {
        using var database = SqliteTestDatabase.Create("execution-trace-persistence");
        var token = TestContext.Current.CancellationToken;
        var options = CreateOptions(database.ConnectionString());
        await using var context = new AgwDbContext(options);
        await context.Database.EnsureCreatedAsync(token);
        var identity = await SeedTurnAsync(context, "owner", generation: 7, token);
        var payload = CreatePayload();
        var span = CreateSpan(identity, "model.request", payload);
        var writer = new ExecutionTraceWriter(context, InMemoryApplicationLock.Shared);

        await writer.WriteAsync([span], token);
        await using (var firstContext = new AgwDbContext(options))
        await using (var secondContext = new AgwDbContext(options))
        {
            await Task.WhenAll(
                new ExecutionTraceWriter(firstContext, InMemoryApplicationLock.Shared).WriteAsync([span], token),
                new ExecutionTraceWriter(secondContext, InMemoryApplicationLock.Shared).WriteAsync([span], token)
            );
        }

        var persisted = await context
            .Traces.IgnoreQueryFilters([UserScopeQueryFilterNames.UserScope])
            .AsNoTracking()
            .SingleAsync(token);
        Assert.Equal(payload, persisted.PayloadJson);
        var storedPayload = Assert.IsType<string>(database.ExecuteScalar("SELECT payload FROM trace"));
        Assert.NotEqual(payload, storedPayload);
        Assert.Equal(1, Convert.ToInt32(database.ExecuteScalar("SELECT COUNT(*) FROM trace")));

        ExecutionTraceReadResult result;
        using (
            UserInfoUtil.Push(
                new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner")], "test"))
            )
        )
        {
            var reader = new DatabaseExecutionTraceReader(context, NullLogger<DatabaseExecutionTraceReader>.Instance);
            result = await reader.ReadAsync(identity.TraceId, token);
        }
        Assert.Equal(ExecutionTraceDataState.Available, result.State);
        var readSpan = Assert.Single(result.Spans);
        Assert.Equal(span.SpanId, readSpan.SpanId);
        Assert.Equal("gpt-5", readSpan.Attributes["gen_ai.request.model"].GetString());
        Assert.Equal("model.message", Assert.Single(readSpan.Events).Name);
        Assert.Equal("ok", readSpan.StatusDescription);
        Assert.Equal(ToUnixNanoseconds(span.StartTimeUtc), readSpan.StartTimeUnixNano);
        Assert.Equal(ToUnixNanoseconds(span.EndTimeUtc), readSpan.EndTimeUnixNano);
    }

    [Fact]
    public async Task ReadAsync_InvalidStoredPayload_PreservesJsonException()
    {
        using var database = SqliteTestDatabase.Create("execution-trace-invalid-payload");
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(CreateOptions(database.ConnectionString()));
        await context.Database.EnsureCreatedAsync(token);
        var identity = await SeedTurnAsync(context, "owner", generation: 1, token);
        var writer = new ExecutionTraceWriter(context, InMemoryApplicationLock.Shared);
        await writer.WriteAsync([CreateSpan(identity, "model.request", "{")], token);
        using var user = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner")], "test"))
        );
        var reader = new DatabaseExecutionTraceReader(context, NullLogger<DatabaseExecutionTraceReader>.Instance);

        var exception = await Assert.ThrowsAsync<AgwException>(() => reader.ReadAsync(identity.TraceId, token));

        Assert.Equal(ErrorCodes.ExecutionTraceUnavailable.Code, exception.Code);
        Assert.IsType<JsonException>(exception.InnerException);
    }

    [Fact]
    public async Task WriteAsync_MismatchedTurnProjectConversationGenerationOwnerOrTraceId_DiscardsSpan()
    {
        using var database = SqliteTestDatabase.Create("execution-trace-stale-write");
        var token = TestContext.Current.CancellationToken;
        var options = CreateOptions(database.ConnectionString());
        await using var context = new AgwDbContext(options);
        await context.Database.EnsureCreatedAsync(token);
        var identity = await SeedTurnAsync(context, "owner", generation: 7, token);
        var staleGeneration = CreateSpan(identity with { Generation = 6 }, "step.execute", CreatePayload());
        var foreignOwner = CreateSpan(identity with { OwnerUserId = "other-user" }, "step.execute", CreatePayload());
        var wrongTurn = CreateSpan(identity with { TurnId = Guid.CreateVersion7() }, "step.execute", CreatePayload());
        var wrongProject = CreateSpan(
            identity with
            {
                ProjectId = Guid.CreateVersion7(),
            },
            "step.execute",
            CreatePayload()
        );
        var wrongConversation = CreateSpan(
            identity with
            {
                ConversationId = Guid.CreateVersion7(),
            },
            "step.execute",
            CreatePayload()
        );
        var wrongTraceId = CreateSpan(
            identity with
            {
                TraceId = ActivityTraceId.CreateRandom().ToHexString(),
            },
            "step.execute",
            CreatePayload()
        );

        await new ExecutionTraceWriter(context, InMemoryApplicationLock.Shared).WriteAsync(
            [staleGeneration, foreignOwner, wrongTurn, wrongProject, wrongConversation, wrongTraceId],
            token
        );

        Assert.Empty(
            await context
                .Traces.IgnoreQueryFilters([UserScopeQueryFilterNames.UserScope])
                .AsNoTracking()
                .ToListAsync(token)
        );
    }

    [Fact]
    public async Task WriteAsync_MultipleTraceGroups_ProjectsTurnStateOncePerProjectOwner()
    {
        using var database = SqliteTestDatabase.Create("execution-trace-batched-turn-projection");
        var token = TestContext.Current.CancellationToken;
        var interceptor = new TurnProjectionCommandInterceptor();
        var options = CreateOptions(database.ConnectionString(), interceptor);
        await using var context = new AgwDbContext(options);
        await context.Database.EnsureCreatedAsync(token);
        var firstIdentity = await SeedTurnAsync(context, "first-owner", generation: 1, token);
        var secondIdentity = await SeedTurnAsync(context, "second-owner", generation: 3, token);
        interceptor.Reset();
        var spans = new[]
        {
            CreateSpan(firstIdentity, "step.execute", CreatePayload()),
            CreateSpan(
                firstIdentity with
                {
                    TraceId = ActivityTraceId.CreateRandom().ToHexString(),
                },
                "step.execute",
                CreatePayload()
            ),
            CreateSpan(
                firstIdentity with
                {
                    TraceId = ActivityTraceId.CreateRandom().ToHexString(),
                },
                "step.execute",
                CreatePayload()
            ),
            CreateSpan(secondIdentity, "step.execute", CreatePayload()),
            CreateSpan(
                secondIdentity with
                {
                    TraceId = ActivityTraceId.CreateRandom().ToHexString(),
                },
                "step.execute",
                CreatePayload()
            ),
        };

        await new ExecutionTraceWriter(context, InMemoryApplicationLock.Shared).WriteAsync(spans, token);

        Assert.Equal(2, interceptor.TurnProjectionCount);
        Assert.Equal(
            2,
            await context
                .Traces.IgnoreQueryFilters([UserScopeQueryFilterNames.UserScope])
                .AsNoTracking()
                .CountAsync(token)
        );
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires an isolated PostgreSQL test database.")]
    public async Task WriteAsync_Postgres_LocksOwnedProjectForShareAndDeduplicatesConcurrentSpans()
    {
        var token = TestContext.Current.CancellationToken;
        var settings = new NpgsqlConnectionStringBuilder(IsolatedTestConnections.Postgres!) { Pooling = false };
        var databaseName = $"agw_trace_write_{Guid.CreateVersion7():N}";
        await using var admin = new NpgsqlConnection(settings.ConnectionString);
        await admin.OpenAsync(token);
        await using (var create = new NpgsqlCommand($"CREATE DATABASE {databaseName}", admin))
        {
            await create.ExecuteNonQueryAsync(token);
        }

        try
        {
            settings.Database = databaseName;
            var options = new DbContextOptionsBuilder<AgwDbContext>();
            AgwDbContextOptionsConfigurator.Configure(options, DatabaseProvider.Postgres, settings.ConnectionString);
            await using var context = new AgwDbContext(options.Options);
            await context.Database.MigrateAsync(token);
            var ownerUserId = $"trace-owner-{Guid.CreateVersion7():N}";
            using var userScope = UserInfoUtil.Push(
                new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, ownerUserId)], "test"))
            );
            var identity = await SeedTurnAsync(context, ownerUserId, generation: 1, token);
            var span = CreateSpan(identity, "step.execute", CreatePayload());
            await using var concurrentContext = new AgwDbContext(options.Options);

            await Task.WhenAll(
                new ExecutionTraceWriter(context, InMemoryApplicationLock.Shared).WriteAsync([span], token),
                new ExecutionTraceWriter(concurrentContext, InMemoryApplicationLock.Shared).WriteAsync([span], token)
            );

            Assert.Equal(
                1,
                await context
                    .Traces.IgnoreQueryFilters([UserScopeQueryFilterNames.UserScope])
                    .AsNoTracking()
                    .CountAsync(token)
            );
        }
        finally
        {
            await using var drop = new NpgsqlCommand($"DROP DATABASE {databaseName} WITH (FORCE)", admin);
            await drop.ExecuteNonQueryAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task WriteAsync_TurnFinishForRunningTurn_DiscardsSpanUntilResubmittedForCompletedTurn()
    {
        using var database = SqliteTestDatabase.Create("execution-trace-turn-finish");
        var token = TestContext.Current.CancellationToken;
        var options = CreateOptions(database.ConnectionString());
        await using var context = new AgwDbContext(options);
        await context.Database.EnsureCreatedAsync(token);
        var identity = await SeedTurnAsync(context, "owner", generation: 2, token);
        var finish = CreateSpan(identity, AgwTelemetry.TurnFinishSpanName, CreatePayload());
        var writer = new ExecutionTraceWriter(context, InMemoryApplicationLock.Shared);

        await writer.WriteAsync([finish], token);
        Assert.Empty(
            await context
                .Traces.IgnoreQueryFilters([UserScopeQueryFilterNames.UserScope])
                .AsNoTracking()
                .ToListAsync(token)
        );

        using (
            UserInfoUtil.Push(
                new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner")], "test"))
            )
        )
        {
            var turn = await context.ProjectConversationTurns.SingleAsync(turn => turn.Id == identity.TurnId, token);
            turn.Status = ProjectConversationTurnStatus.Completed;
            await context.SaveChangesAsync(token);
        }
        await writer.WriteAsync([finish], token);

        Assert.Single(
            await context
                .Traces.IgnoreQueryFilters([UserScopeQueryFilterNames.UserScope])
                .AsNoTracking()
                .ToListAsync(token)
        );
    }

    [Fact]
    public async Task WriteAsync_ConcurrentConversationClear_DiscardsOldGenerationSpans()
    {
        using var database = SqliteTestDatabase.Create("execution-trace-cleanup-race");
        var token = TestContext.Current.CancellationToken;
        var options = CreateOptions(database.ConnectionString());
        await using var context = new AgwDbContext(options);
        await context.Database.EnsureCreatedAsync(token);
        var identity = await SeedTurnAsync(context, "owner", generation: 4, token);
        var span = CreateSpan(identity, "step.execute", CreatePayload());
        var lateSpan = CreateSpan(identity, "step.execute", CreatePayload());
        var writer = new ExecutionTraceWriter(context, InMemoryApplicationLock.Shared);
        using var userScope = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner")], "test"))
        );

        await writer.WriteAsync([span], token);
        await using var cleanupContext = new AgwDbContext(options);
        var target = new ProjectConversationDeletionTarget(
            identity.ProjectId,
            identity.ConversationId,
            identity.ContextId,
            identity.OwnerUserId
        );
        var (clear, write) = await StartConcurrentClearAndWriteAsync(
            TestProjectPersistence.CreateDeletionCoordinator(cleanupContext),
            target,
            writer,
            lateSpan,
            token
        );

        await Task.WhenAll(clear, write);
        Assert.True(await clear);
        await writer.WriteAsync([lateSpan], token);
        Assert.Empty(await context.Traces.AsNoTracking().ToListAsync(token));
        var conversation = await context.ProjectConversations.AsNoTracking().SingleAsync(token);
        Assert.Equal(identity.Generation + 1, conversation.Generation);
    }

    private static async Task<(Task<bool> Clear, Task Write)> StartConcurrentClearAndWriteAsync(
        ProjectDeletionCoordinator coordinator,
        ProjectConversationDeletionTarget target,
        ExecutionTraceWriter writer,
        ExecutionTraceWrite span,
        CancellationToken cancellationToken
    )
    {
        await using var lease = await InMemoryApplicationLock.Shared.AcquireAsync(
            ProjectLifecycleLock.GetResourceName(target.ProjectId),
            cancellationToken
        );
        var clear = coordinator.ClearConversationRecordsAsync(target, cancellationToken);
        var write = writer.WriteAsync([span], cancellationToken);
        Assert.False(clear.IsCompleted);
        Assert.False(write.IsCompleted);
        return (clear, write);
    }

    private static DbContextOptions<AgwDbContext> CreateOptions(
        string connectionString,
        DbCommandInterceptor? commandInterceptor = null
    )
    {
        var options = new DbContextOptionsBuilder<AgwDbContext>();
        AgwDbContextOptionsConfigurator.Configure(options, DatabaseProvider.Sqlite, connectionString);
        if (commandInterceptor is not null)
        {
            options.AddInterceptors(commandInterceptor);
        }
        return options.Options;
    }

    private static async Task<ExecutionTraceIdentity> SeedTurnAsync(
        AgwDbContext context,
        string ownerUserId,
        int generation,
        CancellationToken cancellationToken
    )
    {
        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var turnId = Guid.CreateVersion7();
        var contextId = $"context-{conversationId:N}";
        var traceId = ActivityTraceId.CreateRandom().ToHexString();
        var rootSpanId = ActivitySpanId.CreateRandom().ToHexString();
        var traceParent = $"00-{traceId}-{rootSpanId}-01";
        context.Projects.Add(
            new()
            {
                Id = projectId,
                Name = "Trace project",
                CreateBy = ownerUserId,
            }
        );
        context.ProjectConversations.Add(
            new()
            {
                Id = conversationId,
                ProjectId = projectId,
                ContextId = contextId,
                Title = "Trace conversation",
                Generation = generation,
                CreateBy = ownerUserId,
            }
        );
        context.ProjectConversationTurns.Add(
            new()
            {
                Id = turnId,
                ProjectConversationId = conversationId,
                TargetId = Guid.CreateVersion7(),
                RuntimeType = AgentRuntimeType.Agent,
                Status = ProjectConversationTurnStatus.Running,
                InputMessageId = Guid.CreateVersion7(),
                FirstSequence = 1,
                StepCount = 0,
                StartedAt = StartTime,
                TraceParent = traceParent,
            }
        );
        await context.SaveChangesAsync(cancellationToken);
        return new ExecutionTraceIdentity(
            ownerUserId,
            projectId,
            conversationId,
            turnId,
            generation,
            contextId,
            traceId
        );
    }

    private static ExecutionTraceWrite CreateSpan(ExecutionTraceIdentity identity, string name, string payload) =>
        new()
        {
            Identity = new ExecutionTraceActivityIdentity
            {
                OwnerUserId = identity.OwnerUserId,
                ProjectId = identity.ProjectId,
                ConversationId = identity.ConversationId,
                TurnId = identity.TurnId,
                Generation = identity.Generation,
            },
            TraceId = identity.TraceId,
            SpanId = ActivitySpanId.CreateRandom().ToHexString(),
            ParentSpanId = ActivitySpanId.CreateRandom().ToHexString(),
            Name = name,
            Source = AgwTelemetry.GenAISourceName,
            StartTimeUtc = StartTime,
            EndTimeUtc = StartTime.AddMilliseconds(25),
            StatusCode = (int)ActivityStatusCode.Ok,
            PayloadJson = payload,
        };

    private static string CreatePayload() =>
        JsonSerializer.Serialize(
            new
            {
                attributes = new Dictionary<string, string> { ["gen_ai.request.model"] = "gpt-5" },
                events = new[]
                {
                    new
                    {
                        name = "model.message",
                        attributes = new Dictionary<string, string> { ["content"] = "hello" },
                    },
                },
                statusDescription = "ok",
            },
            WebJsonOptions.Default
        );

    private static long ToUnixNanoseconds(DateTimeOffset value) =>
        checked((value.UtcTicks - DateTimeOffset.UnixEpoch.UtcTicks) * 100);

    private sealed record ExecutionTraceIdentity(
        string OwnerUserId,
        Guid ProjectId,
        Guid ConversationId,
        Guid TurnId,
        int Generation,
        string ContextId,
        string TraceId
    );

    private sealed class TurnProjectionCommandInterceptor : DbCommandInterceptor
    {
        public int TurnProjectionCount { get; private set; }

        public void Reset() => TurnProjectionCount = 0;

        public override ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(
            DbCommand command,
            CommandEventData eventData,
            InterceptionResult<DbDataReader> result,
            CancellationToken cancellationToken = default
        )
        {
            if (command.CommandText.Contains("project_conversation_turn", StringComparison.Ordinal))
            {
                TurnProjectionCount++;
            }

            return base.ReaderExecutingAsync(command, eventData, result, cancellationToken);
        }
    }
}
