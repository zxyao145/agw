using System.Data.Common;
using Agw.Extensions.Contracts;
using Agw.Extensions.Sdk.Database;
using Agw.Shared.Exceptions;
using Microsoft.Data.Sqlite;
using Npgsql;

namespace Agw.Extensions.Infrastructure.Database;

public sealed class ExtensionDataCleanup : IExtensionDataCleanup
{
    private readonly IExtensionDatabaseConnection _database;
    private readonly ExtensionDatabaseLockCoordinator _locks;

    public ExtensionDataCleanup(IExtensionDatabaseConnection database, ExtensionDatabaseLockCoordinator locks)
    {
        _database = database;
        _locks = locks;
    }

    public async Task DeleteAsync(Guid extensionId, CancellationToken cancellationToken = default)
    {
        if (extensionId == Guid.Empty)
            throw new AgwException(ErrorCodes.InvalidParam);

        await using DbConnection connection = _database.Provider switch
        {
            ExtensionDatabaseProvider.Sqlite => new SqliteConnection(_database.ConnectionString),
            ExtensionDatabaseProvider.PostgreSql => new NpgsqlConnection(_database.ConnectionString),
            _ => throw new AgwException(ErrorCodes.UnsupportedDatabaseProvider),
        };
        await connection.OpenAsync(cancellationToken);
        await using var lease = await _locks.AcquireMigrationAccessAsync(
            extensionId,
            _database.Provider,
            connection,
            cancellationToken
        );
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        var prefix = $"zext_{extensionId:N}_";
        var tables = new List<string>();
        await using (var discover = connection.CreateCommand())
        {
            discover.Transaction = transaction;
            discover.CommandText =
                _database.Provider == ExtensionDatabaseProvider.Sqlite
                    ? "SELECT name FROM sqlite_schema WHERE type = 'table'"
                    : "SELECT tablename FROM pg_tables WHERE schemaname = current_schema()";
            await using var reader = await discover.ExecuteReaderAsync(cancellationToken);
            while (await reader.ReadAsync(cancellationToken))
            {
                var name = reader.GetString(0);
                if (name.StartsWith(prefix, StringComparison.Ordinal))
                    tables.Add(name);
            }
        }
        foreach (var table in tables)
        {
            await using var drop = connection.CreateCommand();
            drop.Transaction = transaction;
            drop.CommandText = $"DROP TABLE \"{table.Replace("\"", "\"\"")}\"";
            await drop.ExecuteNonQueryAsync(cancellationToken);
        }
        await transaction.CommitAsync(cancellationToken);
    }
}
