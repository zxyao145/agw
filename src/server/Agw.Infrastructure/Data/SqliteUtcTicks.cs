using System.Data.Common;
using System.Globalization;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore.Diagnostics;

namespace Agw.Infrastructure.Data;

internal sealed class SqliteUtcTicks : DbConnectionInterceptor
{
    public const string Name = "agw_utc_ticks";
    public static readonly SqliteUtcTicks Instance = new();

    private SqliteUtcTicks() { }

    public static long FromTimestamp(DateTimeOffset timestamp) => timestamp.UtcTicks;

    public static string ToSortableText(string timestamp) =>
        DateTimeOffset
            .Parse(timestamp, CultureInfo.InvariantCulture)
            .ToUniversalTime()
            .ToString("yyyy-MM-dd HH:mm:ss.FFFFFFF", CultureInfo.InvariantCulture);

    public override void ConnectionOpened(DbConnection connection, ConnectionEndEventData eventData) =>
        Register(connection);

    public override Task ConnectionOpenedAsync(
        DbConnection connection,
        ConnectionEndEventData eventData,
        CancellationToken cancellationToken = default
    )
    {
        Register(connection);
        return Task.CompletedTask;
    }

    internal static void Register(DbConnection connection)
    {
        if (connection is not SqliteConnection sqlite)
            return;
        sqlite.CreateFunction(
            Name,
            (string timestamp) => DateTimeOffset.Parse(timestamp, CultureInfo.InvariantCulture).UtcTicks,
            isDeterministic: true
        );
        sqlite.CreateFunction(
            "agw_utc_sort_text",
            (string timestamp) => ToSortableText(timestamp),
            isDeterministic: true
        );
    }
}
