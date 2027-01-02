using Agw.Extensions.Infrastructure.Database;
using Agw.Extensions.Sdk.Database;
using Agw.Infrastructure.Configuration;
using Agw.Infrastructure.Extensions;
using Agw.Shared.Configuration;
using Agw.Shared.Runtime;
using Microsoft.Extensions.Options;
using Xunit;

namespace Agw.Extensions.Database.Tests;

public sealed class ExtensionDataCleanupTests
{
    [Fact]
    public Task DeleteAsync_Sqlite_RemovesOnlyOwnedTables() =>
        AssertDeleteAsync(ExtensionDatabaseProvider.Sqlite, null);

    [Fact]
    [Trait("Category", "Postgres")]
    public Task DeleteAsync_PostgreSql_RemovesOnlyOwnedTables() =>
        AssertDeleteAsync(
            ExtensionDatabaseProvider.PostgreSql,
            ExtensionDatabaseMigrationTests.RequirePostgresConnectionString()
        );

    private static async Task AssertDeleteAsync(ExtensionDatabaseProvider provider, string? administrativeConnection)
    {
        var token = TestContext.Current.CancellationToken;
        await using var database = await ExtensionDatabaseMigrationTests.MigrationTestDatabase.CreateAsync(
            provider,
            administrativeConnection,
            sqliteFile: provider == ExtensionDatabaseProvider.Sqlite
        );
        var id = Guid.CreateVersion7();
        var other = Guid.CreateVersion7();
        var prefix = $"zext_{id:N}_";
        var otherTable = $"zext_{other:N}_records";
        await using (var connection = await database.OpenConnectionAsync(token))
        {
            await using var command = connection.CreateCommand();
            command.CommandText =
                $"CREATE TABLE \"{prefix}records\" (id INTEGER); "
                + $"CREATE TABLE \"{prefix}__ef_migrations_history\" (id INTEGER); "
                + $"CREATE TABLE \"{prefix}__EFMigrationsLock\" (id INTEGER); "
                + $"CREATE TABLE \"{otherTable}\" (id INTEGER); CREATE TABLE unrelated (id INTEGER);";
            await command.ExecuteNonQueryAsync(token);
        }

        var settings = Options.Create(
            new DatabaseSettings
            {
                Provider =
                    provider == ExtensionDatabaseProvider.Sqlite ? DatabaseProvider.Sqlite : DatabaseProvider.Postgres,
                ConnectionString = database.ConnectionString,
            }
        );
        var paths = AgwDataPaths.Resolve(AppContext.BaseDirectory, AppContext.BaseDirectory);
        var cleanup = new ExtensionDataCleanup(
            new ExtensionDatabaseConnection(settings, paths),
            new ExtensionDatabaseLockCoordinator()
        );
        await cleanup.DeleteAsync(id, token);
        await cleanup.DeleteAsync(id, token);

        await using var verify = await database.OpenConnectionAsync(token);
        await using var list = verify.CreateCommand();
        list.CommandText =
            provider == ExtensionDatabaseProvider.Sqlite
                ? "SELECT name FROM sqlite_schema WHERE type = 'table'"
                : "SELECT tablename FROM pg_tables WHERE schemaname = current_schema()";
        var names = new List<string>();
        await using var reader = await list.ExecuteReaderAsync(token);
        while (await reader.ReadAsync(token))
            names.Add(reader.GetString(0));
        Assert.DoesNotContain(names, name => name.StartsWith(prefix, StringComparison.Ordinal));
        Assert.Contains(otherTable, names);
        Assert.Contains("unrelated", names);
    }
}
