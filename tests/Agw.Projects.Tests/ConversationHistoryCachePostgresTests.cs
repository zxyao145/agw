using System.Security.Claims;
using System.Text.Json;
using Agw.Infrastructure.Data;
using Agw.Projects.Application.Persistence;
using Agw.Projects.Contracts.History;
using Agw.Shared.Configuration;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Entities.Projects;
using Agw.Tests;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Npgsql;

namespace Agw.Projects.Tests;

public sealed class ConversationHistoryCachePostgresTests
{
    public static bool PostgresEnabled => !string.IsNullOrWhiteSpace(IsolatedTestConnections.Postgres);

    [Trait("Category", "Postgres")]
    [Fact(
        SkipUnless = nameof(PostgresEnabled),
        Skip = "Requires an isolated PostgreSQL test database with CREATE DATABASE permission."
    )]
    public async Task ReadAsync_Postgres_CommittedCacheUsesDeltaAndRefreshesOverwrite()
    {
        var token = TestContext.Current.CancellationToken;
        var settings = new NpgsqlConnectionStringBuilder(IsolatedTestConnections.Postgres!) { Pooling = false };
        var database = $"agw_history_cache_{Guid.CreateVersion7():N}";
        await using var admin = new NpgsqlConnection(settings.ConnectionString);
        await admin.OpenAsync(token);
        await using (var create = new NpgsqlCommand($"CREATE DATABASE \"{database}\"", admin))
            await create.ExecuteNonQueryAsync(token);

        try
        {
            settings.Database = database;
            using var owner = UserInfoUtil.Push(
                new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "history-owner")], "test"))
            );
            var options = new DbContextOptionsBuilder<AgwDbContext>();
            AgwDbContextOptionsConfigurator.Configure(options, DatabaseProvider.Postgres, settings.ConnectionString);
            await using var db = new AgwDbContext(options.Options);
            await db.Database.MigrateAsync(token);
            var projectId = Guid.CreateVersion7();
            var conversationId = Guid.CreateVersion7();
            db.Projects.Add(
                new Project
                {
                    Id = projectId,
                    Name = "History cache",
                    CreateBy = "history-owner",
                }
            );
            db.ProjectConversations.Add(
                new ProjectConversation
                {
                    Id = conversationId,
                    ProjectId = projectId,
                    ContextId = "history-cache",
                    Title = "History cache",
                    CreateBy = "history-owner",
                }
            );
            await db.SaveChangesAsync(token);

            await using var services = new ServiceCollection()
                .AddScoped<IProjectsDbContext>(_ => new AgwDbContext(options.Options))
                .BuildServiceProvider();
            using var store = new ConversationHistoryStore(
                services.GetRequiredService<IServiceScopeFactory>(),
                InMemoryApplicationLock.Shared,
                NullLogger<ConversationHistoryStore>.Instance,
                TimeProvider.System,
                options: Options.Create(new ConversationHistoryOptions { EnableCommittedCache = true })
            );
            var writeScope = new ConversationMessageWriteScope
            {
                ProjectId = projectId,
                ContextId = "history-cache",
                Generation = 0,
                ProducerId = Guid.CreateVersion7(),
            };
            var historyScope = new ConversationHistoryScope
            {
                ProjectId = projectId,
                ContextId = "history-cache",
                Generation = 0,
                IsExecutionBound = false,
            };
            var firstId = Guid.CreateVersion7();
            var secondId = Guid.CreateVersion7();
            var now = TimeProvider.System.GetUtcNow();
            await store.UpsertAsync(writeScope, [Snapshot(firstId, "first", now)], token);
            Assert.Equal("first", Text(Assert.Single(await store.ReadAsync(historyScope, null, null, token))));
            var initialRevision = await db
                .ProjectConversations.AsNoTracking()
                .Where(conversation => conversation.Id == conversationId)
                .Select(conversation => conversation.HistoryRevision)
                .SingleAsync(token);

            await store.UpsertAsync(writeScope, [Snapshot(secondId, "second", now)], token);
            Assert.Equal(
                initialRevision,
                await db
                    .ProjectConversations.AsNoTracking()
                    .Where(conversation => conversation.Id == conversationId)
                    .Select(conversation => conversation.HistoryRevision)
                    .SingleAsync(token)
            );
            Assert.Equal(["first", "second"], (await store.ReadAsync(historyScope, null, null, token)).Select(Text));

            await store.UpsertAsync(writeScope, [Snapshot(firstId, "first updated", now)], token);
            Assert.Equal(
                initialRevision + 1,
                await db
                    .ProjectConversations.AsNoTracking()
                    .Where(conversation => conversation.Id == conversationId)
                    .Select(conversation => conversation.HistoryRevision)
                    .SingleAsync(token)
            );
            Assert.Equal(
                ["first updated", "second"],
                (await store.ReadAsync(historyScope, null, null, token)).Select(Text)
            );
        }
        finally
        {
            await using var drop = new NpgsqlCommand($"DROP DATABASE \"{database}\" WITH (FORCE)", admin);
            await drop.ExecuteNonQueryAsync(CancellationToken.None);
        }
    }

    private static ConversationMessageSnapshot Snapshot(Guid id, string text, DateTimeOffset createdAt) =>
        new()
        {
            MessageId = id,
            CreatedAt = createdAt,
            Metadata = [],
            Message = new ChatMessage(ChatRole.Assistant, text) { MessageId = id.ToString("D") },
        };

    private static string? Text(ConversationHistoryEntry entry) =>
        JsonSerializer
            .Deserialize<ChatMessage>(entry.Payload, new JsonSerializerOptions(JsonSerializerDefaults.Web))
            ?.Text;
}
