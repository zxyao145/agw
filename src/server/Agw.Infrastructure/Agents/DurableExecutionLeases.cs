using System.Data.Common;
using Agw.Agents.Application.Persistence;
using Agw.Auth.Contracts;
using Agw.Infrastructure.Data;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Infrastructure.Agents;

/// <summary>
/// 以 durable_execution 行实现租约：领取与续期是条件更新，执行写入在锁定并校验该行的短事务中提交。
/// Implements leases on the durable_execution row: claims and renewals are conditional updates, and execution writes commit in a short transaction that locks and checks the row.
/// </summary>
public sealed class DurableExecutionLeases : IDurableExecutionLeases
{
    private readonly IServiceScopeFactory _scopeFactory;
    private readonly TimeProvider _timeProvider;

    public DurableExecutionLeases(IServiceScopeFactory scopeFactory, TimeProvider timeProvider)
    {
        _scopeFactory = scopeFactory;
        _timeProvider = timeProvider;
    }

    public async Task<IReadOnlyList<Guid>> GetClaimableAsync(int limit, CancellationToken cancellationToken)
    {
        if (limit <= 0)
            throw new AgwException(ErrorCodes.InvalidParam, "limit must be positive.");
        await using var scope = _scopeFactory.CreateAsyncScope();
        var dbContext = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        var now = await DatabaseClock.GetUtcNowAsync(dbContext, _timeProvider, cancellationToken).ConfigureAwait(false);
        return await dbContext
            .DurableExecutions.AsNoTracking()
            .Where(item => item.ScopeBackfilled && item.ProjectId != null && item.ProjectConversationId != null)
            .Where(item =>
                item.Status == DurableExecutionStatus.Queued
                || item.Status == DurableExecutionStatus.Resuming
                || item.Status == DurableExecutionStatus.Running && item.LeaseExpiresAt <= now
            )
            .OrderBy(item => item.Status == DurableExecutionStatus.Running ? 0 : 1)
            .ThenBy(item => item.Id)
            .Select(item => item.Id)
            .Take(limit)
            .ToArrayAsync(cancellationToken)
            .ConfigureAwait(false);
    }

    public async Task<DurableLease?> TryClaimAsync(
        Guid turnId,
        string workerId,
        TimeSpan leaseDuration,
        CancellationToken cancellationToken
    )
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(workerId);
        await using var scope = _scopeFactory.CreateAsyncScope();
        var dbContext = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        await using var transaction = await dbContext
            .Database.BeginTransactionAsync(cancellationToken)
            .ConfigureAwait(false);
        var now = await DatabaseClock.GetUtcNowAsync(dbContext, _timeProvider, cancellationToken).ConfigureAwait(false);
        var expiresAt = now + leaseDuration;
        var version = Guid.CreateVersion7();
        var claimed = await dbContext
            .DurableExecutions.Where(item => item.Id == turnId)
            .Where(item =>
                item.Status == DurableExecutionStatus.Queued
                || item.Status == DurableExecutionStatus.Resuming
                || item.Status == DurableExecutionStatus.Running && item.LeaseExpiresAt <= now
            )
            .ExecuteUpdateAsync(
                setters =>
                    setters
                        .SetProperty(item => item.Status, DurableExecutionStatus.Running)
                        .SetProperty(item => item.WorkerId, workerId)
                        .SetProperty(item => item.LeaseEpoch, item => item.LeaseEpoch + 1)
                        .SetProperty(item => item.LeaseExpiresAt, expiresAt)
                        .SetProperty(item => item.StateChangedAt, now)
                        .SetProperty(item => item.StateVersion, version),
                cancellationToken
            )
            .ConfigureAwait(false);
        if (claimed != 1)
            return null;
        var epoch = await dbContext
            .DurableExecutions.AsNoTracking()
            .Where(item => item.Id == turnId)
            .Select(item => item.LeaseEpoch)
            .SingleAsync(cancellationToken)
            .ConfigureAwait(false);
        await transaction.CommitAsync(cancellationToken).ConfigureAwait(false);
        return new DurableLease(turnId, workerId, epoch);
    }

    public async Task<IReadOnlyList<DurableLease>> TryClaimBatchAsync(
        string workerId,
        TimeSpan leaseDuration,
        int limit,
        IReadOnlyCollection<Guid> excludedTurnIds,
        int consecutiveTakeovers,
        CancellationToken cancellationToken
    )
    {
        if (!UserInfoUtil.IsSystemScopeActive)
            throw new AgwException(
                ErrorCodes.AuthenticationRequired,
                "Batch durable execution claims require a system scope."
            );
        ArgumentException.ThrowIfNullOrWhiteSpace(workerId);
        ArgumentNullException.ThrowIfNull(excludedTurnIds);
        if (limit <= 0)
            throw new AgwException(ErrorCodes.InvalidParam, "limit must be positive.");

        await using var scope = _scopeFactory.CreateAsyncScope();
        var dbContext = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        if (!dbContext.Database.IsNpgsql())
            throw new AgwException(
                ErrorCodes.UnsupportedDatabaseProvider,
                "Batch durable execution claims require PostgreSQL."
            );

        await using var transaction = await dbContext
            .Database.BeginTransactionAsync(cancellationToken)
            .ConfigureAwait(false);
        var now = await DatabaseClock.GetUtcNowAsync(dbContext, _timeProvider, cancellationToken).ConfigureAwait(false);
        var expiresAt = now + leaseDuration;
        await using var command = dbContext.Database.GetDbConnection().CreateCommand();
        // 每四个竞争名额中给普通任务一次机会。行号在锁定候选之后计算，空队列不占名额。
        // Interleave one ready turn per three takeovers. Rank locked candidates only; empty queues cost no slots.
        command.CommandText = """
            WITH ready AS MATERIALIZED (
                SELECT id
                FROM durable_execution
                WHERE scope_backfilled = TRUE
                  AND project_id IS NOT NULL
                  AND project_conversation_id IS NOT NULL
                  AND status IN (0, 3)
                  AND id <> ALL(@excludedTurnIds)
                ORDER BY id
                LIMIT @limit
                FOR UPDATE SKIP LOCKED
            ), expired AS MATERIALIZED (
                SELECT id
                FROM durable_execution
                WHERE scope_backfilled = TRUE
                  AND project_id IS NOT NULL
                  AND project_conversation_id IS NOT NULL
                  AND status = 1
                  AND lease_expires_at <= @now
                  AND id <> ALL(@excludedTurnIds)
                ORDER BY id
                LIMIT @limit
                FOR UPDATE SKIP LOCKED
            ), ranked AS (
                SELECT id, FALSE AS takeover, 4 * row_number() OVER (ORDER BY id) - 1 AS priority FROM ready
                UNION ALL
                SELECT id, TRUE, position + position / 3
                FROM (
                    SELECT id, row_number() OVER (ORDER BY id) - 1 + @streak AS position FROM expired
                ) AS interrupted
            ), candidates AS MATERIALIZED (
                SELECT id, takeover, priority FROM ranked ORDER BY priority LIMIT @limit
            ), claimed AS (
                UPDATE durable_execution AS execution
                SET status = 1,
                    worker_id = @workerId,
                    lease_epoch = execution.lease_epoch + 1,
                    lease_expires_at = @expiresAt,
                    state_changed_at = @now,
                    state_version = gen_random_uuid()
                FROM candidates
                WHERE execution.id = candidates.id
                RETURNING execution.id, execution.lease_epoch
            )
            SELECT claimed.id, claimed.lease_epoch, candidates.takeover
            FROM claimed
            JOIN candidates USING (id)
            ORDER BY candidates.priority, candidates.id
            """;
        command.Transaction = dbContext.Database.CurrentTransaction!.GetDbTransaction();
        AddParameter(command, "now", now);
        AddParameter(command, "expiresAt", expiresAt);
        AddParameter(command, "workerId", workerId);
        AddParameter(command, "limit", limit);
        AddParameter(command, "streak", Math.Clamp(consecutiveTakeovers, 0, 3));
        AddParameter(command, "excludedTurnIds", excludedTurnIds.ToArray());

        var leases = new List<DurableLease>();
        await using (var reader = await command.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false))
        {
            while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
                leases.Add(
                    new DurableLease(reader.GetGuid(0), workerId, reader.GetInt64(1))
                    {
                        IsTakeover = reader.GetBoolean(2),
                    }
                );
        }
        await transaction.CommitAsync(cancellationToken).ConfigureAwait(false);
        return leases;
    }

    public async Task<bool> RenewAsync(DurableLease lease, TimeSpan leaseDuration, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(lease);
        await using var scope = _scopeFactory.CreateAsyncScope();
        var dbContext = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        var now = await DatabaseClock.GetUtcNowAsync(dbContext, _timeProvider, cancellationToken).ConfigureAwait(false);
        var expiresAt = now + leaseDuration;
        return await Held(dbContext, lease, now)
                .ExecuteUpdateAsync(
                    setters => setters.SetProperty(item => item.LeaseExpiresAt, expiresAt),
                    cancellationToken
                )
                .ConfigureAwait(false) == 1;
    }

    public async Task<bool> TryReleaseAsync(DurableLease lease, CancellationToken cancellationToken)
    {
        await using var scope = _scopeFactory.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
        var now = await DatabaseClock.GetUtcNowAsync(db, _timeProvider, cancellationToken).ConfigureAwait(false);
        var count = await Held(db, lease, now)
            .ExecuteUpdateAsync(
                setters =>
                    setters
                        .SetProperty(item => item.WorkerId, (string?)null)
                        .SetProperty(item => item.LeaseExpiresAt, now),
                cancellationToken
            )
            .ConfigureAwait(false);
        if (count == 0)
            return false;

        // 过期的 Running 可以直接领取。现有触发器不会因租约更新而唤醒其他实例。
        // Expired Running rows are claimable. The existing trigger ignores lease-only updates.
        if (db.Database.IsNpgsql())
            await db
                .Database.ExecuteSqlRawAsync("SELECT pg_notify('agw_durable_ready', '')", cancellationToken)
                .ConfigureAwait(false);
        await transaction.CommitAsync(cancellationToken).ConfigureAwait(false);
        return true;
    }

    public IExecutionWriteGuard CreateGuard(DurableLease lease, CancellationTokenSource ownershipLost) =>
        new WriteGuard(_scopeFactory, _timeProvider, lease, ownershipLost);

    public async Task<T> RunLockedAsync<T>(
        Guid turnId,
        Func<IServiceProvider, CancellationToken, Task<T>> write,
        CancellationToken cancellationToken
    )
    {
        ArgumentNullException.ThrowIfNull(write);
        await using var scope = _scopeFactory.CreateAsyncScope();
        var dbContext = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        await using var transaction = await dbContext
            .Database.BeginTransactionAsync(cancellationToken)
            .ConfigureAwait(false);
        var locked = await dbContext
            .DurableExecutions.Where(item => item.Id == turnId)
            .ExecuteUpdateAsync(
                setters => setters.SetProperty(item => item.LeaseEpoch, item => item.LeaseEpoch),
                cancellationToken
            )
            .ConfigureAwait(false);
        if (locked != 1)
            throw new AgwException(ErrorCodes.DurableExecutionNotFound);
        var result = await write(scope.ServiceProvider, cancellationToken).ConfigureAwait(false);
        await transaction.CommitAsync(cancellationToken).ConfigureAwait(false);
        return result;
    }

    /// <summary>
    /// 仍由这份租约持有的可写记录：WorkerId 与 LeaseEpoch 一致、租约未到期、状态为 Running。
    /// The writable record still held by this lease: matching WorkerId and LeaseEpoch, an unexpired lease and the Running status.
    /// </summary>
    private static IQueryable<DurableExecutionRecord> Held(
        AgwDbContext dbContext,
        DurableLease lease,
        DateTimeOffset now
    ) =>
        dbContext.DurableExecutions.Where(item =>
            item.Id == lease.TurnId
            && item.WorkerId == lease.WorkerId
            && item.LeaseEpoch == lease.Epoch
            && item.Status == DurableExecutionStatus.Running
            && item.LeaseExpiresAt > now
        );

    private static void AddParameter(DbCommand command, string name, object value)
    {
        var parameter = command.CreateParameter();
        parameter.ParameterName = name;
        parameter.Value = value;
        command.Parameters.Add(parameter);
    }

    private sealed class WriteGuard : IExecutionWriteGuard
    {
        private readonly IServiceScopeFactory _scopeFactory;
        private readonly TimeProvider _timeProvider;
        private readonly DurableLease _lease;
        private readonly CancellationTokenSource _ownershipLost;

        public WriteGuard(
            IServiceScopeFactory scopeFactory,
            TimeProvider timeProvider,
            DurableLease lease,
            CancellationTokenSource ownershipLost
        )
        {
            _scopeFactory = scopeFactory;
            _timeProvider = timeProvider;
            _lease = lease;
            _ownershipLost = ownershipLost;
        }

        public async Task<T> RunAsync<T>(
            Func<IServiceProvider, CancellationToken, Task<T>> write,
            CancellationToken cancellationToken
        )
        {
            ArgumentNullException.ThrowIfNull(write);
            await using var scope = _scopeFactory.CreateAsyncScope();
            var dbContext = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
            await using var transaction = await dbContext
                .Database.BeginTransactionAsync(cancellationToken)
                .ConfigureAwait(false);
            var now = await DatabaseClock
                .GetUtcNowAsync(dbContext, _timeProvider, cancellationToken)
                .ConfigureAwait(false);
            // 空更新锁定执行行：领取、释放与本次写入更新同一行，检查与提交之间不会被其他实例接管。
            // The empty update locks the execution row: claims, releases and this write update the same row, so no other instance can take over between the check and the commit.
            var locked = await Held(dbContext, _lease, now)
                .ExecuteUpdateAsync(
                    setters => setters.SetProperty(item => item.LeaseEpoch, item => item.LeaseEpoch),
                    cancellationToken
                )
                .ConfigureAwait(false);
            if (locked != 1)
            {
                await _ownershipLost.CancelAsync().ConfigureAwait(false);
                throw new AgwException(
                    ErrorCodes.DurableExecutionConflict,
                    "The execution lease is no longer held by this instance."
                );
            }
            var result = await write(scope.ServiceProvider, cancellationToken).ConfigureAwait(false);
            await transaction.CommitAsync(cancellationToken).ConfigureAwait(false);
            return result;
        }
    }
}
