using Agw.Shared.Contracts.Coordination;
using Medallion.Threading.Postgres;
using Microsoft.Extensions.Logging;
using Npgsql;

namespace Agw.Infrastructure.Coordination;

/// <summary>
/// 文件操作使用事务级锁，结束事务即可释放锁。WaitAsync 在客户端等待断线通知，停止等待无需第二条连接。
/// The transaction owns the file lock. WaitAsync observes disconnects without a server query or a second connection to cancel it.
/// </summary>
internal sealed class PostgresFilePathLease : IApplicationLockLease
{
    private const int KeepAliveSeconds = 60;
    private readonly NpgsqlConnection _connection;
    private readonly NpgsqlTransaction _transaction;
    private readonly CancellationTokenSource _stop = new();
    private readonly CancellationTokenSource _lost = new();
    private readonly Task _monitor;

    private PostgresFilePathLease(NpgsqlConnection connection, NpgsqlTransaction transaction, ILogger? logger)
    {
        _connection = connection;
        _transaction = transaction;
        _monitor = MonitorAsync(logger);
    }

    public CancellationToken HandleLostToken => _lost.Token;

    public static async Task<PostgresFilePathLease> AcquireAsync(
        string connectionString,
        string name,
        ILogger? logger,
        CancellationToken cancellationToken
    )
    {
        var settings = new NpgsqlConnectionStringBuilder(connectionString) { Multiplexing = false, Enlist = false };
        if (settings.KeepAlive == 0)
        {
            settings.KeepAlive = KeepAliveSeconds;
        }

        var connection = new NpgsqlConnection(settings.ConnectionString);
        PostgresFilePathLease? lease = null;
        try
        {
            await connection.OpenAsync(cancellationToken).ConfigureAwait(false);
            var transaction = await connection.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
            var key = new PostgresAdvisoryLockKey(name, allowHashing: true);
            await PostgresDistributedLock
                .AcquireWithTransactionAsync(key, transaction, cancellationToken: cancellationToken)
                .ConfigureAwait(false);
            lease = new PostgresFilePathLease(connection, transaction, logger);
            return lease;
        }
        finally
        {
            if (lease == null)
            {
                await connection.DisposeAsync().ConfigureAwait(false);
            }
        }
    }

    private async Task MonitorAsync(ILogger? logger)
    {
        try
        {
            while (true)
            {
                await _connection.WaitAsync(_stop.Token).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (_stop.IsCancellationRequested)
        {
            return;
        }
        catch (Exception exception)
        {
            await _lost.CancelAsync().ConfigureAwait(false);
            logger?.LogError(exception, "PostgreSQL file lock connection monitoring failed");
        }
    }

    public async ValueTask DisposeAsync()
    {
        using var stop = _stop;
        using var lost = _lost;
        await using var connection = _connection.ConfigureAwait(false);
        await using var transaction = _transaction.ConfigureAwait(false);
        await stop.CancelAsync().ConfigureAwait(false);
        await _monitor.ConfigureAwait(false);
    }
}
