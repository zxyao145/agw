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
        // 准备真实数据库行锁，让领取操作等待。
        // Arrange real database row locks that keep lease claims waiting.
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
        var requests = new List<ExecutionRequest>();
        for (var index = 0; index < limit + 2; index++)
            requests.Add(await AcceptAsync(kit, index));

        await using var locked = kit.CreateContext();
        await using var transaction = await locked.Database.BeginTransactionAsync(token);
        await locked.DurableExecutions.ExecuteUpdateAsync(
            setters => setters.SetProperty(record => record.LeaseEpoch, record => record.LeaseEpoch),
            token
        );

        // 同一本地入口与 Worker 使用的调度方法并发领取。
        // Act through the shared local and worker scheduling entry.
        var starts = requests.Select(request => scheduler.TryStartAsync(request.TurnId, token)).ToArray();
        try
        {
            Assert.Equal(limit, scheduler.RunningCount);
            Assert.All(await Task.WhenAll(starts.Skip(limit)), started => Assert.False(started));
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
            await Task.WhenAll(starts).WaitAsync(TimeSpan.FromSeconds(15), token);
            await scheduler.WaitAllAsync().WaitAsync(TimeSpan.FromSeconds(15), token);
        }

        // 此环境没有模型运行服务，执行失败后名额必须释放。
        // Assert execution releases capacity when model runtime services are unavailable.
        Assert.Equal(0, scheduler.RunningCount);
        Assert.All(await Task.WhenAll(starts.Take(limit)), started => Assert.True(started));
        Assert.True(await scheduler.TryStartAsync(requests[^1].TurnId, token));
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
            kit.Leases.TryClaimBatchAsync("worker-without-system-scope", TimeSpan.FromMinutes(2), 1, [], token)
        );
        Assert.Equal(ErrorCodes.AuthenticationRequired.Code, unscoped.Code);
        var firstBatch = await ClaimBatchAsync(kit, "worker-a", 4, token);

        // 确认 Queued 与 Resuming 按 ID 排在一起，过期 Running 补足名额。
        // Assert Queued and Resuming share ID order, then expired Running fills the remaining slot.
        Assert.Equal(new[] { ids[0], ids[1], ids[2], ids[3] }, firstBatch.Select(lease => lease.TurnId));
        Assert.Equal(4L, Assert.Single(firstBatch.Where(lease => lease.TurnId == ids[3])).Epoch);
        await using (var context = kit.CreateContext())
        {
            var claimed = await context
                .DurableExecutions.Where(record => ids.Take(4).Contains(record.Id))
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
            var priorities = batch
                .Select(lease => lease.TurnId == ids[4] ? (Priority: 2, lease.TurnId) : (Priority: 1, lease.TurnId))
                .ToArray();
            Assert.Equal(priorities.OrderBy(item => item.Priority).ThenBy(item => item.TurnId), priorities);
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
            .Leases.TryClaimBatchAsync(workerId, TimeSpan.FromMinutes(2), limit, Array.Empty<Guid>(), cancellationToken)
            .ConfigureAwait(false);
    }
}
