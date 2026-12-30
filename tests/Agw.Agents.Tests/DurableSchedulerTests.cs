using Agw.Agents.Application.Persistence;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.Inbound.Connections;
using Agw.Agents.Execution.Runtimes.Contracts;
using Agw.Agents.Execution.Runtimes.Durable;
using Agw.Agents.Execution.Turns;
using Agw.Auth.Contracts;
using Agw.Projects.Contracts.History;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Exceptions;
using Agw.Shared.Utils;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace Agw.Agents.Tests;

public sealed class DurableSchedulerTests
{
    public static bool PostgresEnabled => !string.IsNullOrWhiteSpace(DurableTestConnections.PostgresConnectionString);

    [Theory(
        SkipUnless = nameof(PostgresEnabled),
        Skip = "Requires an isolated PostgreSQL server with CREATE DATABASE permission."
    )]
    [InlineData(1)]
    [InlineData(4)]
    public async Task Postgres_ConcurrentStarts_ReserveCapacityBeforeLeasesAndReleaseOnFailure(int limit)
    {
        // 表锁阻止领取事务提交，单独的行锁会被 SKIP LOCKED 跳过。
        // Block the claim with a table lock because SKIP LOCKED skips individual row locks.
        var token = TestContext.Current.CancellationToken;
        using var owner = TurnPersistenceTestKit.EnterUser();
        var options = new ExecutionRuntimeOptions
        {
            Distributed = new DistributedExecutionOptions { MaxConcurrentExecutions = limit },
        };
        await using var kit = await TurnPersistenceTestKit.CreatePostgresAsync(
            DurableTestConnections.PostgresConnectionString!,
            options
        );
        using var host = Microsoft.Extensions.Hosting.Host.CreateApplicationBuilder().Build();
        var scheduler = new DurableSegmentScheduler(
            kit.Services,
            host.Services.GetRequiredService<IHostApplicationLifetime>(),
            NullLogger<DurableSegmentScheduler>.Instance,
            kit.Leases,
            new DurableWorkerIdentity(),
            Options.Create(options)
        );
        for (var index = 0; index < limit + 2; index++)
            await AcceptAsync(kit, index);

        await using var locked = kit.CreateContext();
        await using var transaction = await locked.Database.BeginTransactionAsync(token);
        await locked.Database.ExecuteSqlRawAsync("LOCK TABLE durable_execution IN SHARE MODE", token);
        using var system = UserInfoUtil.PushSystemScope();
        var first = scheduler.TryStartAvailableAsync(limit, token);
        try
        {
            Assert.False(first.IsCompleted);
            Assert.Equal(
                0,
                await scheduler.TryStartAvailableAsync(limit, token).WaitAsync(TimeSpan.FromSeconds(5), token)
            );
            await using var observer = kit.CreateContext();
            Assert.All(
                await observer.DurableExecutions.ToArrayAsync(token),
                record =>
                {
                    Assert.Equal(DurableExecutionStatus.Queued, record.Status);
                    Assert.Null(record.WorkerId);
                    Assert.Null(record.LeaseExpiresAt);
                }
            );
        }
        finally
        {
            await transaction.CommitAsync(token);
            await first.WaitAsync(TimeSpan.FromSeconds(15), token);
            await scheduler.WaitAllAsync().WaitAsync(TimeSpan.FromSeconds(15), token);
        }

        // 此环境没有模型运行服务，执行失败后名额必须释放。
        // Assert execution releases capacity when model runtime services are unavailable.
        Assert.Equal(0, scheduler.RunningCount);
        Assert.Equal(limit, await first);
        Assert.Equal(1, await scheduler.TryStartAvailableAsync(1, token));
        await scheduler.WaitAllAsync().WaitAsync(TimeSpan.FromSeconds(15), token);
        Assert.Equal(0, scheduler.RunningCount);
    }

    [Fact(
        SkipUnless = nameof(PostgresEnabled),
        Skip = "Requires an isolated PostgreSQL server with CREATE DATABASE permission."
    )]
    public async Task Postgres_ConcurrentBatchClaims_PreservePriorityAndFencePreviousLease()
    {
        // 准备有序的 Queued、Resuming、过期 Running 与不可领取记录。
        // Arrange ordered Queued, Resuming, expired Running and ineligible records.
        var token = TestContext.Current.CancellationToken;
        using var owner = TurnPersistenceTestKit.EnterUser();
        var ids = Enumerable.Range(1, 12).Select(index => new Guid($"00000000-0000-0000-0000-{index:D12}")).ToArray();
        await using var kit = await TurnPersistenceTestKit.CreatePostgresAsync(
            DurableTestConnections.PostgresConnectionString!
        );
        for (var index = 0; index < 7; index++)
            await AcceptAsync(kit, index, ids[index]);

        var stateVersions = new Dictionary<Guid, Guid>();
        await using (var context = kit.CreateContext())
        {
            var records = await context
                .DurableExecutions.Where(record => ids.Take(7).Contains(record.Id))
                .ToListAsync(token);
            foreach (var record in records)
            {
                stateVersions.Add(record.Id, record.StateVersion);
                if (record.Id == ids[1])
                    record.Status = DurableExecutionStatus.Resuming;
                if (record.Id == ids[3] || record.Id == ids[4])
                {
                    record.Status = DurableExecutionStatus.Running;
                    record.WorkerId = "expired-worker";
                    record.LeaseEpoch = 3;
                    record.LeaseExpiresAt = DateTimeOffset.MinValue;
                }
                if (record.Id == ids[5])
                    record.ScopeBackfilled = false;
                if (record.Id == ids[6])
                    record.ProjectId = null;
            }
            await context.SaveChangesAsync(token);
        }

        var unscoped = await Assert.ThrowsAsync<AgwException>(() =>
            kit.Leases.TryClaimBatchAsync("worker-without-system-scope", TimeSpan.FromMinutes(2), 1, [], 0, token)
        );
        Assert.Equal(ErrorCodes.AuthenticationRequired.Code, unscoped.Code);
        var firstBatch = await ClaimBatchAsync(kit, "worker-a", 4, token);

        // 先接管过期任务，再按 ID 领取 Queued 和 Resuming。
        // Reclaim expired work first, then claim Queued and Resuming in ID order.
        Assert.Equal(new[] { ids[3], ids[4], ids[0], ids[1] }, firstBatch.Select(lease => lease.TurnId));
        Assert.Equal(4L, Assert.Single(firstBatch, lease => lease.TurnId == ids[3]).Epoch);
        await using (var context = kit.CreateContext())
        {
            var claimedIds = firstBatch.Select(lease => lease.TurnId).ToArray();
            var claimed = await context
                .DurableExecutions.Where(record => claimedIds.Contains(record.Id))
                .ToListAsync(token);
            Assert.All(claimed, record => Assert.NotEqual(stateVersions[record.Id], record.StateVersion));
            Assert.Equal(
                DurableExecutionStatus.Queued,
                await context
                    .DurableExecutions.Where(record => record.Id == ids[5])
                    .Select(record => record.Status)
                    .SingleAsync(token)
            );
            Assert.Equal(
                DurableExecutionStatus.Queued,
                await context
                    .DurableExecutions.Where(record => record.Id == ids[6])
                    .Select(record => record.Status)
                    .SingleAsync(token)
            );
        }

        for (var index = 7; index < ids.Length; index++)
            await AcceptAsync(kit, index, ids[index]);

        // 两个 worker 同时领取剩余记录，数据库行锁保证每个 Turn 只归一个 worker。
        // Contend two workers for the remaining rows; PostgreSQL row locks assign each Turn once.
        var start = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var workerA = Task.Run(async () =>
        {
            await start.Task.WaitAsync(token);
            return await ClaimBatchAsync(kit, "worker-a", 3, token);
        });
        var workerB = Task.Run(async () =>
        {
            await start.Task.WaitAsync(token);
            return await ClaimBatchAsync(kit, "worker-b", 3, token);
        });
        start.SetResult();
        var competingBatches = await Task.WhenAll(workerA, workerB);
        var competingLeases = competingBatches.SelectMany(batch => batch).ToArray();
        Assert.Equal(6, competingLeases.Length);
        Assert.Equal(6, competingLeases.Select(lease => lease.TurnId).Distinct().Count());
        foreach (var batch in competingBatches)
        {
            Assert.Equal(batch.OrderBy(lease => lease.TurnId), batch);
        }

        // 回收一份旧租约后，旧 LeaseEpoch 的写入必须被拒绝。
        // Reclaim one expired lease and reject writes fenced by its previous LeaseEpoch.
        var oldLease = competingLeases[0];
        await using (var context = kit.CreateContext())
        {
            await context
                .DurableExecutions.Where(record => record.Id == oldLease.TurnId)
                .ExecuteUpdateAsync(
                    setters => setters.SetProperty(record => record.LeaseExpiresAt, DateTimeOffset.MinValue),
                    token
                );
        }
        var newLease = Assert.Single(await ClaimBatchAsync(kit, "worker-c", 1, token));
        Assert.Equal(oldLease.TurnId, newLease.TurnId);
        Assert.Equal(oldLease.Epoch + 1, newLease.Epoch);
        using var ownershipLost = new CancellationTokenSource();
        var guard = kit.Leases.CreateGuard(oldLease, ownershipLost);
        var exception = await Assert.ThrowsAsync<AgwException>(() =>
            guard.RunAsync((_, _) => Task.FromResult(true), token)
        );
        Assert.Equal(ErrorCodes.DurableExecutionConflict.Code, exception.Code);
        Assert.True(ownershipLost.IsCancellationRequested);
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires an isolated PostgreSQL test server.")]
    public async Task TryStartAvailableAsync_OneSlotAcrossBatches_AdmitsReadyTurnAfterThreeTakeovers()
    {
        var token = TestContext.Current.CancellationToken;
        using var owner = TurnPersistenceTestKit.EnterUser();
        await using var kit = await TurnPersistenceTestKit.CreatePostgresAsync(
            DurableTestConnections.PostgresConnectionString!
        );
        using var host = Microsoft.Extensions.Hosting.Host.CreateApplicationBuilder().Build();
        var scheduler = new DurableSegmentScheduler(
            kit.Services,
            host.Services.GetRequiredService<IHostApplicationLifetime>(),
            NullLogger<DurableSegmentScheduler>.Instance,
            kit.Leases,
            new DurableWorkerIdentity(),
            Options.Create(
                new ExecutionRuntimeOptions
                {
                    Distributed = new DistributedExecutionOptions { MaxConcurrentExecutions = 1 },
                }
            )
        );
        var ready = await AcceptAsync(kit, 0);
        var interrupted = new List<Guid>();
        for (var i = 1; i <= 5; i++)
        {
            var id = (await AcceptAsync(kit, i)).TurnId;
            var lease = Assert.IsType<DurableLease>(
                await kit.Leases.TryClaimAsync(id, "old", TimeSpan.FromSeconds(30), token)
            );
            Assert.True(await kit.Leases.TryReleaseAsync(lease, token));
            Assert.False(await kit.Leases.TryReleaseAsync(lease, token));
            interrupted.Add(id);
        }
        using var system = UserInfoUtil.PushSystemScope();
        for (var i = 1; i <= 6; i++)
        {
            Assert.Equal(1, await scheduler.TryStartAvailableAsync(1, token));
            await scheduler.WaitAllAsync().WaitAsync(TimeSpan.FromSeconds(15), token);
            await using var db = kit.CreateContext();
            Assert.Equal(
                i >= 4 ? 1L : 0L,
                await db.DurableExecutions.Where(x => x.Id == ready.TurnId).Select(x => x.LeaseEpoch).SingleAsync(token)
            );
            Assert.Equal(
                i >= 4 ? i - 1 : i,
                await db.DurableExecutions.CountAsync(x => interrupted.Contains(x.Id) && x.LeaseEpoch == 2, token)
            );
        }
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires an isolated PostgreSQL test server.")]
    public async Task TryClaimBatchAsync_MixedBacklog_ContinuesRotationAndFillsRemainingSlots()
    {
        var token = TestContext.Current.CancellationToken;
        using var owner = TurnPersistenceTestKit.EnterUser();
        await using var kit = await TurnPersistenceTestKit.CreatePostgresAsync(
            DurableTestConnections.PostgresConnectionString!
        );
        var duration = TimeSpan.FromSeconds(30);
        for (var i = 0; i < 9; i++)
        {
            var request = await AcceptAsync(kit, i);
            if (i < 2)
                continue;
            var prior = Assert.IsType<DurableLease>(
                await kit.Leases.TryClaimAsync(request.TurnId, "previous", duration, token)
            );
            Assert.True(await kit.Leases.TryReleaseAsync(prior, token));
        }

        // 上一批已连续接管两次，这一批第 2 和第 6 个名额应分配给普通任务。
        // Two prior takeovers make the second and sixth slots in this batch due for ordinary work.
        using var system = UserInfoUtil.PushSystemScope();
        var batch = await kit.Leases.TryClaimBatchAsync("next", duration, 9, [], 2, token);
        Assert.Equal([true, false, true, true, true, false, true, true, true], batch.Select(x => x.IsTakeover));
        Assert.Equal(9, batch.Select(x => x.TurnId).Distinct().Count());
    }

    private static async Task<ExecutionRequest> AcceptAsync(TurnPersistenceTestKit kit, int index, Guid? turnId = null)
    {
        var token = TestContext.Current.CancellationToken;
        var task = await kit.SeedConversationAsync(contextId: $"scheduler-{index}");
        var id = turnId ?? Guid.CreateVersion7();
        var target = new ExecutionTarget(Guid.CreateVersion7(), AgentRuntimeType.Agent);
        var request = new ExecutionRequest(
            id,
            TurnPersistenceTestKit.UserId,
            target,
            task,
            TurnPersistenceTestKit.CreateSettings(task.ProjectId, task.ProjectConversationId),
            new AgwUserInput { Contents = [] },
            true,
            ProjectWorkspacePaths.CreateSnapshot(task.ProjectId, AppContext.BaseDirectory, [])
        )
        {
            Envelope = TurnPersistenceTestKit.CreateEnvelope(id, task, target),
        };
        await kit.ResolveScoped<ITurnAcceptanceWriter>()
            .AcceptAsync(
                new TurnAcceptanceWrite
                {
                    Turn = new AcceptConversationTurnRequest
                    {
                        TurnId = id,
                        ProjectId = task.ProjectId,
                        ConversationId = task.ProjectConversationId,
                        ContextId = task.ContextId,
                        Generation = 0,
                        TargetId = target.AgentId,
                        TargetType = ConversationTurnTargetType.Agent,
                    },
                    Register = (_, _) =>
                        Task.FromResult(
                            new TurnAcceptanceRegistration(
                                [],
                                kit.Coordinator.CreateRegistration(
                                    request,
                                    TurnMessageFactory.CreateStarted(request.Envelope)
                                )
                            )
                        ),
                },
                token
            );
        return request;
    }

    private static async Task<IReadOnlyList<DurableLease>> ClaimBatchAsync(
        TurnPersistenceTestKit kit,
        string workerId,
        int limit,
        CancellationToken cancellationToken
    )
    {
        using var systemScope = UserInfoUtil.PushSystemScope();
        return await kit
            .Leases.TryClaimBatchAsync(
                workerId,
                TimeSpan.FromMinutes(2),
                limit,
                Array.Empty<Guid>(),
                0,
                cancellationToken
            )
            .ConfigureAwait(false);
    }
}
