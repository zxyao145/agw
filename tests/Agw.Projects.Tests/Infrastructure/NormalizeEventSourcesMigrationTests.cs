using Agw.Infrastructure.Data;
using Agw.Shared.Configuration;
using Agw.Tests;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Npgsql;

namespace Agw.Infrastructure.Tests;

public sealed class NormalizeEventSourcesMigrationTests
{
    public static bool PostgresEnabled => !string.IsNullOrWhiteSpace(IsolatedTestConnections.Postgres);

    [Fact]
    public async Task Upgrade_Sqlite_RemovesOnlyLeadingSlashes()
    {
        var options = new DbContextOptionsBuilder<AgwDbContext>();
        AgwDbContextOptionsConfigurator.Configure(options, DatabaseProvider.Sqlite, "Data Source=:memory:");
        await using var db = new AgwDbContext(options.Options);
        await db.Database.OpenConnectionAsync(TestContext.Current.CancellationToken);
        await VerifyUpgradeAsync(db);
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires an isolated PostgreSQL test server.")]
    public async Task Upgrade_Postgres_RemovesOnlyLeadingSlashes()
    {
        var target = new NpgsqlConnectionStringBuilder(IsolatedTestConnections.Postgres)
        {
            Database = $"agw_normalize_event_sources_{Guid.NewGuid():N}",
            Pooling = false,
        };
        var options = new DbContextOptionsBuilder<AgwDbContext>();
        AgwDbContextOptionsConfigurator.Configure(options, DatabaseProvider.Postgres, target.ConnectionString);
        await using var db = new AgwDbContext(options.Options);
        try
        {
            await VerifyUpgradeAsync(db);
        }
        finally
        {
            await db.Database.EnsureDeletedAsync(CancellationToken.None);
        }
    }

    private static async Task VerifyUpgradeAsync(AgwDbContext db)
    {
        var token = TestContext.Current.CancellationToken;
        var migrator = db.GetService<IMigrator>();
        await migrator.MigrateAsync("AddProjectIcon", token);
        var sourceId = Guid.CreateVersion7();
        var now = new DateTimeOffset(2026, 12, 27, 0, 0, 0, TimeSpan.Zero);
        await db.Database.ExecuteSqlInterpolatedAsync(
            $"""
            INSERT INTO event_source (id, name, kind, ce_source, config_json, enabled, version, create_time, create_by)
            VALUES ({sourceId}, 'agw.execution', 4, '/agw/executions', {"{}"}, {true}, 0, {now}, 'owner')
            """,
            token
        );
        foreach (var source in new[] { "/agw/executions", "/external/a/b", "https://example.test/a%2Fb", "urn:test" })
        {
            await db.Database.ExecuteSqlInterpolatedAsync(
                $"""
                INSERT INTO event (id, source_id, ce_spec_version, ce_source, ce_id, type, ce_data_is_binary,
                    received_at, chain_id, hops, dispatch_state, matched_count, recover_after, create_time, create_by)
                VALUES ({Guid.CreateVersion7()}, {sourceId}, '1.0', {source}, 'same-id', 'demo.updated', {false},
                    {now}, {Guid.CreateVersion7()}, 0, 0, 0, {now}, {now}, 'owner')
                """,
                token
            );
        }

        await migrator.MigrateAsync("NormalizeEventSources", token);

        Assert.Equal(
            "agw/executions",
            Assert.Single(
                await db.Database.SqlQueryRaw<string>("SELECT ce_source FROM event_source").ToArrayAsync(token)
            )
        );
        var sources = await db
            .Database.SqlQueryRaw<string>("SELECT ce_source FROM event WHERE ce_id = 'same-id'")
            .ToArrayAsync(token);
        Assert.Equal(
            ["agw/executions", "external/a/b", "https://example.test/a%2Fb", "urn:test"],
            sources.Order(StringComparer.Ordinal)
        );
    }
}
