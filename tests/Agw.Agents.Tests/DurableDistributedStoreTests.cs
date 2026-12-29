using Agw.Agents.Application.Persistence;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.HumanInteraction;
using Agw.Agents.Execution.HumanInteraction.Durable.Contracts;
using Agw.Agents.Execution.Inbound.Connections;
using Agw.Agents.Execution.Messaging.Durable;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Runtimes.Durable.Contracts;
using Agw.Agents.Execution.Steering;
using Agw.Agents.Execution.Turns;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using StackExchange.Redis;

namespace Agw.Agents.Tests;

/// <summary>
/// 生产 Durable 路径在真实 PostgreSQL 与 Redis 上的行为：数据库时间、行锁与投影。需要隔离的测试服务器，未配置时跳过。
/// The production durable path on real PostgreSQL and Redis: database time, row locks and the projection. Requires isolated test servers and is skipped when they are not configured.
/// </summary>
public sealed class DurableDistributedStoreTests : IDisposable
{
    private readonly IDisposable _user = TurnPersistenceTestKit.EnterUser();

    public static bool PostgresEnabled => !string.IsNullOrWhiteSpace(DurableTestConnections.PostgresConnectionString);

    public static bool RedisEnabled => !string.IsNullOrWhiteSpace(DurableTestConnections.RedisConnectionString);

    public void Dispose() => _user.Dispose();

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires an isolated PostgreSQL test server.")]
    [Trait("Category", "Postgres")]
    public async Task SubmitHumanResponseAsync_TwoHostsAnswerSameQuestion_OnlyOneAnswerCommits()
    {
        var token = TestContext.Current.CancellationToken;
        await using var first = await TurnPersistenceTestKit.CreatePostgresAsync(
            DurableTestConnections.PostgresConnectionString!
        );
        await using var second = first.CreatePeer();
        var id = await AcceptQueuedAsync(first);
        var lease = await ClaimAsync(first, id, "worker-a", TimeSpan.FromSeconds(30));
        using var ownership = new CancellationTokenSource();
        var input = InteractionTestData.Input("shared");
        await first
            .Leases.CreateGuard(lease, ownership)
            .RunAsync(
                (services, ct) =>
                    services
                        .GetRequiredService<DurableExecutionStore>()
                        .ApplySegmentResultAsync(
                            new DurableExecutionSegmentResult
                            {
                                TurnId = id,
                                SegmentIndex = 0,
                                Status = DurableExecutionSegmentStatus.WaitingForHuman,
                                PendingInteractions = [input],
                            },
                            ct
                        ),
                token
            );
        var delivery = new QuestionDelivery(
            Guid.CreateVersion7(),
            new(Guid.CreateVersion7(), "feishu", "binding"),
            "om_1"
        );
        await first.Leases.RunLockedAsync(
            id,
            (services, ct) =>
                services
                    .GetRequiredService<DurableExecutionStore>()
                    .CheckOrRecordDeliveryAsync(id, TurnPersistenceTestKit.UserId, "shared", delivery, ct),
            token
        );
        var pending = await second
            .ResolveScoped<DurableExecutionStore>()
            .GetAuthorizedAsync(id, TurnPersistenceTestKit.UserId, token);
        Assert.Equal(delivery, Assert.Single(Assert.Single(pending.PendingInteractionDetails).Deliveries));
        var request = new SubmitDurableHumanResponseRequest(
            id,
            new UserInputResponse
            {
                InteractionId = input.InteractionId,
                Cancelled = false,
                ResponseData = System.Text.Json.JsonSerializer.SerializeToElement(
                    new { answers = new Dictionary<string, string> { ["Color?"] = "Blue" } }
                ),
            }
        );
        var results = await Task.WhenAll(
            first.Coordinator.SubmitHumanResponseAsync(request, TurnPersistenceTestKit.UserId, token),
            second.Coordinator.SubmitHumanResponseAsync(request, TurnPersistenceTestKit.UserId, token)
        );
        Assert.Single(results, accepted => accepted);
        var snapshot = await first.ResolveScoped<DurableExecutionStore>().GetAsync(id, token);
        Assert.Single(snapshot.Responses);
        Assert.Equal(DurableExecutionStatus.Resuming, snapshot.Status);
        Assert.Single(await second.ReadEventsAsync(id), e => e.MessageType == AgwMessageTypes.InteractionResolved);
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires an isolated PostgreSQL test server.")]
    public async Task Postgres_AppendAsync_MixedMessages_StoresMessageTypes()
    {
        await using var kit = await TurnPersistenceTestKit.CreatePostgresAsync(
            DurableTestConnections.PostgresConnectionString!
        );
        var turnId = await AcceptQueuedAsync(kit);

        await AppendMixedEventsAsync(kit, turnId);

        var records = await kit.ReadEventsAsync(turnId);
        Assert.Equal(
            [
                AgwMessageTypes.TurnStart,
                AgwMessageTypes.AgentflowNodeStatus,
                null,
                AgwMessageTypes.AgentflowNodeStatus,
                AgwMessageTypes.TurnFinished,
            ],
            records.Select(record => record.MessageType)
        );
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires an isolated PostgreSQL test server.")]
    public async Task Postgres_ReadByTypesAsync_MixedEvents_ReturnsRequestedTypesInSequence()
    {
        await using var kit = await TurnPersistenceTestKit.CreatePostgresAsync(
            DurableTestConnections.PostgresConnectionString!
        );
        var turnId = await AcceptQueuedAsync(kit);
        await AppendMixedEventsAsync(kit, turnId);
        await using var scope = kit.Services.CreateAsyncScope();

        var events = await DurableExecutionEvents.ReadByTypesAsync(
            scope.ServiceProvider.GetRequiredService<IAgentsDbContext>(),
            turnId,
            [AgwMessageTypes.TurnStart, AgwMessageTypes.AgentflowNodeStatus],
            TestContext.Current.CancellationToken
        );

        Assert.Equal([1L, 2L, 4L], events.Select(entry => entry.Sequence));
        Assert.Equal(
            [AgwMessageTypes.TurnStart, AgwMessageTypes.AgentflowNodeStatus, AgwMessageTypes.AgentflowNodeStatus],
            events.Select(entry => AgwMessageClassifier.GetMessageType(entry.Message))
        );
    }

    [Fact(
        SkipUnless = nameof(PostgresEnabled),
        Skip = "Configure an isolated PostgreSQL server with CREATE DATABASE permission in .scratch/postgres-tests.json."
    )]
    public async Task Postgres_ReadAgentflowNodeStatusesAsync_RunningAgentTurn_ReturnsNull()
    {
        await using var kit = await TurnPersistenceTestKit.CreatePostgresAsync(
            DurableTestConnections.PostgresConnectionString!
        );
        var task = await kit.SeedConversationAsync();
        var runningTurnId = await AcceptQueuedAsync(kit, task);
        await ClaimAsync(kit, runningTurnId, "worker-a", TimeSpan.FromSeconds(30));

        Assert.Equal(DurableExecutionStatus.Running, (await kit.ReadExecutionAsync(runningTurnId)).Status);
        Assert.Null(
            await kit.Coordinator.ReadAgentflowNodeStatusesAsync(
                task.ProjectId,
                task.ProjectConversationId,
                runningTurnId,
                TestContext.Current.CancellationToken
            )
        );
    }

    [Fact(
        SkipUnless = nameof(PostgresEnabled),
        Skip = "Configure an isolated PostgreSQL server with CREATE DATABASE permission in .scratch/postgres-tests.json or AGW_TEST_POSTGRES_CONNECTION_STRING."
    )]
    public async Task Postgres_ConcurrentCommits_AssignContiguousSequences()
    {
        // Arrange
        await using var kit = await TurnPersistenceTestKit.CreatePostgresAsync(
            DurableTestConnections.PostgresConnectionString!
        );
        var id = await AcceptQueuedAsync(kit);
        var lease = await ClaimAsync(kit, id, "worker-a", TimeSpan.FromSeconds(30));
        using var ownership = new CancellationTokenSource();
        var guard = kit.Leases.CreateGuard(lease, ownership);

        // Act
        var committed = await Task.WhenAll(
            Enumerable
                .Range(0, 32)
                .Select(index => Task.Run(() => AppendAsync(guard, id, lease.Epoch, $"event-{index}")))
        );

        // Assert
        Assert.Equal(
            Enumerable.Range(2, 32).Select(value => (long)value),
            committed.Select(entries => Assert.Single(entries).Sequence).Order()
        );
        Assert.Equal(33, (await kit.ReadExecutionAsync(id)).LastEventSequence);
        Assert.False(ownership.IsCancellationRequested);
    }

    [Fact(
        SkipUnless = nameof(PostgresEnabled),
        Skip = "Configure an isolated PostgreSQL server with CREATE DATABASE permission in .scratch/postgres-tests.json or AGW_TEST_POSTGRES_CONNECTION_STRING."
    )]
    public async Task Postgres_ExpiredLease_TakeoverRejectsOldInstanceWrites()
    {
        // Arrange
        var token = TestContext.Current.CancellationToken;
        await using var kit = await TurnPersistenceTestKit.CreatePostgresAsync(
            DurableTestConnections.PostgresConnectionString!
        );
        var id = await AcceptQueuedAsync(kit);
        var oldLease = await ClaimAsync(kit, id, "worker-a", TimeSpan.FromSeconds(1));
        while (!(await kit.Leases.GetClaimableAsync(10, token)).Contains(id))
            await Task.Delay(TimeSpan.FromMilliseconds(200), token);
        var newLease = await ClaimAsync(kit, id, "worker-b", TimeSpan.FromSeconds(30));
        using var oldOwnership = new CancellationTokenSource();
        var oldGuard = kit.Leases.CreateGuard(oldLease, oldOwnership);

        // Act
        var eventError = await Assert.ThrowsAsync<AgwException>(() =>
            AppendAsync(oldGuard, id, oldLease.Epoch, "late")
        );
        var resultError = await Assert.ThrowsAsync<AgwException>(() =>
            oldGuard.RunAsync(
                (services, writeToken) =>
                    services
                        .GetRequiredService<DurableExecutionStore>()
                        .ApplySegmentResultAsync(
                            new DurableExecutionSegmentResult
                            {
                                TurnId = id,
                                SegmentIndex = 0,
                                Status = DurableExecutionSegmentStatus.Completed,
                            },
                            writeToken
                        ),
                token
            )
        );

        // Assert
        Assert.Equal(ErrorCodes.DurableExecutionConflict.Code, eventError.Code);
        Assert.Equal(ErrorCodes.DurableExecutionConflict.Code, resultError.Code);
        Assert.True(oldOwnership.IsCancellationRequested);
        Assert.Equal(oldLease.Epoch + 1, newLease.Epoch);
        var record = await kit.ReadExecutionAsync(id);
        Assert.Equal(DurableExecutionStatus.Running, record.Status);
        Assert.Equal("worker-b", record.WorkerId);
        Assert.Equal(1, record.LastEventSequence);
        using var newOwnership = new CancellationTokenSource();
        var current = await AppendAsync(kit.Leases.CreateGuard(newLease, newOwnership), id, newLease.Epoch, "current");
        Assert.Equal(2, Assert.Single(current).Sequence);
    }

    [Fact(
        SkipUnless = nameof(PostgresEnabled),
        Skip = "Configure an isolated PostgreSQL server with CREATE DATABASE permission in .scratch/postgres-tests.json or AGW_TEST_POSTGRES_CONNECTION_STRING."
    )]
    [Trait("Category", "Postgres")]
    public async Task Postgres_DurableSteerInbox_TakeoverLeavesPendingSteerForNewLease()
    {
        var token = TestContext.Current.CancellationToken;
        await using var kit = await TurnPersistenceTestKit.CreatePostgresAsync(
            DurableTestConnections.PostgresConnectionString!
        );
        var task = await kit.SeedConversationAsync();
        var turnId = await AcceptQueuedAsync(kit, task);
        var oldLease = await ClaimAsync(kit, turnId, "worker-a", TimeSpan.FromSeconds(1));
        var steerId = Guid.CreateVersion7();
        await kit.Coordinator.SteerAsync(
            turnId,
            TurnPersistenceTestKit.UserId,
            task.ProjectConversationId,
            steerId,
            TurnPersistenceTestKit.CreateInput("continue after takeover"),
            token
        );

        while (!(await kit.Leases.GetClaimableAsync(10, token)).Contains(turnId))
            await Task.Delay(TimeSpan.FromMilliseconds(200), token);
        var newLease = await ClaimAsync(kit, turnId, "worker-b", TimeSpan.FromSeconds(30));
        using var oldOwnership = new CancellationTokenSource();
        var oldInbox = new DurableSteerInbox(kit.Leases.CreateGuard(oldLease, oldOwnership), turnId, segmentIndex: 0);

        var error = await Assert.ThrowsAsync<AgwException>(async () => await oldInbox.TakePendingAsync(token));

        Assert.Equal(ErrorCodes.DurableExecutionConflict.Code, error.Code);
        Assert.True(oldOwnership.IsCancellationRequested);
        using var newOwnership = new CancellationTokenSource();
        var newInbox = new DurableSteerInbox(kit.Leases.CreateGuard(newLease, newOwnership), turnId, segmentIndex: 0);
        Assert.Equal(steerId, Assert.Single(await newInbox.TakePendingAsync(token)).SteerId);

        await using var context = kit.CreateContext();
        var delivered = await context
            .DurableExecutionSteers.AsNoTracking()
            .Where(steer => steer.Id == steerId)
            .Select(steer => new
            {
                steer.Status,
                steer.StepIndex,
                steer.SegmentIndex,
            })
            .SingleAsync(token);
        Assert.Equal(DurableExecutionSteerStatus.Delivered, delivered.Status);
        Assert.Equal(0, delivered.StepIndex);
        Assert.Equal(0, delivered.SegmentIndex);
    }

    [Fact(
        SkipUnless = nameof(RedisEnabled),
        Skip = "Configure an isolated Redis server in .scratch/redis-tests.json or AGW_TEST_REDIS_CONNECTION_STRING."
    )]
    public async Task Redis_Projection_FillsGapsFromCommittedEventsAndReadsContiguously()
    {
        // Arrange
        var token = TestContext.Current.CancellationToken;
        await using var redis = await ConnectionMultiplexer.ConnectAsync(DurableTestConnections.RedisConnectionString!);
        await using var kit = await TurnPersistenceTestKit.CreateAsync(
            executionOptions: new ExecutionRuntimeOptions
            {
                Provider = ExecutionProvider.Distributed,
                Distributed = new DistributedExecutionOptions
                {
                    EventStream = new ExecutionEventStreamOptions { Provider = ExecutionEventStreamProvider.Redis },
                },
            },
            configure: services =>
            {
                services.AddSingleton<IConnectionMultiplexer>(redis);
                services.AddSingleton<RedisExecutionEventProjection>();
            }
        );
        var id = await AcceptQueuedAsync(kit);
        var key = new RedisKey($"agw:turn:{id:N}:events");
        try
        {
            var lease = await ClaimAsync(kit, id, "worker-a", TimeSpan.FromSeconds(30));
            using var ownership = new CancellationTokenSource();
            var guard = kit.Leases.CreateGuard(lease, ownership);
            await AppendAsync(guard, id, lease.Epoch, "second");
            var latest = await AppendAsync(guard, id, lease.Epoch, "third");
            var eventLog = kit.Services.GetRequiredService<DurableExecutionEventLog>();
            var projection = kit.Services.GetRequiredService<RedisExecutionEventProjection>();

            // Act
            await eventLog.PublishAsync(id, latest, token);
            await eventLog.PublishAsync(id, latest, token);

            // Assert
            Assert.Equal(3, await projection.GetLastSequenceAsync(id, token));
            Assert.Equal([1L, 2L, 3L], (await projection.ReadAsync(id, 0, token)).Select(entry => entry.Sequence));
            Assert.Equal(3, await redis.GetDatabase().StreamLengthAsync(key));
            var read = await eventLog.ReadAsync(id, 1, token);
            Assert.Equal([2L, 3L], read.Select(entry => entry.Sequence));
            Assert.Equal(
                ["second", "third"],
                read.Select(entry => Assert.IsType<AgwTextContent>(Assert.Single(entry.Message.Contents)).Content)
            );
        }
        finally
        {
            await redis.GetDatabase().KeyDeleteAsync(key);
        }
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires an isolated PostgreSQL test server.")]
    [Trait("Category", "Postgres")]
    public async Task TryReleaseAsync_RacingRenewalAndRelease_CannotResurrectOldOwner()
    {
        var token = TestContext.Current.CancellationToken;
        await using var first = await TurnPersistenceTestKit.CreatePostgresAsync(
            DurableTestConnections.PostgresConnectionString!
        );
        await using var peer = first.CreatePeer();
        var duration = TimeSpan.FromSeconds(30);
        var id = await AcceptQueuedAsync(first);
        var old = await ClaimAsync(first, id, "first", duration);
        var renew = first.Leases.RenewAsync(old, duration, token);
        var releases = await Task.WhenAll(
            first.Leases.TryReleaseAsync(old, token),
            peer.Leases.TryReleaseAsync(old, token)
        );
        await renew;
        Assert.Single(releases, released => released);
        Assert.False(await first.Leases.RenewAsync(old, duration, token));
        using var lost = new CancellationTokenSource();
        var guard = first.Leases.CreateGuard(old, lost);
        var conflict = await Assert.ThrowsAsync<AgwException>(() =>
            guard.RunAsync((_, _) => Task.FromResult(true), token)
        );
        Assert.Equal(ErrorCodes.DurableExecutionConflict.Code, conflict.Code);
        Assert.True(lost.IsCancellationRequested);
        var next = await ClaimAsync(peer, id, "second", duration);
        Assert.Equal(old.Epoch + 1, next.Epoch);
        Assert.False(await first.Leases.TryReleaseAsync(old, token));
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires an isolated PostgreSQL test server.")]
    [Trait("Category", "Postgres")]
    public async Task RunLeasedSegmentAsync_Shutdown_ReleasesOnlyAfterStreamExits()
    {
        var token = TestContext.Current.CancellationToken;
        var client = new UsageReportingChatClient();
        await using var first = await TurnPersistenceTestKit.CreatePostgresAsync(
            DurableTestConnections.PostgresConnectionString!,
            new ExecutionRuntimeOptions(),
            services => DurableUsageTestServices.Add(services, client)
        );
        await using var peer = first.CreatePeer();
        var agent = Guid.CreateVersion7();
        await DurableUsageTestServices.SeedAgentAsync(first, agent);
        var id = await AcceptQueuedAsync(first, await first.SeedConversationAsync(), agent);
        var duration = TimeSpan.FromSeconds(30);
        var old = await ClaimAsync(first, id, "worker-a", duration);
        using var stop = new CancellationTokenSource();
        var running = first.Coordinator.RunLeasedSegmentAsync(old, stop.Token);
        try
        {
            await client.UsageReported.WaitAsync(TimeSpan.FromSeconds(30), token);
            await stop.CancelAsync();
            Assert.Null(await peer.Leases.TryClaimAsync(id, "worker-b", duration, token));
        }
        finally
        {
            client.ReleaseExit();
        }
        await running.WaitAsync(TimeSpan.FromSeconds(5), token);
        var next = await ClaimAsync(peer, id, "worker-b", duration);
        Assert.Equal(old.Epoch + 1, next.Epoch);
        Assert.False(await first.Leases.RenewAsync(old, duration, token));
        Assert.True(await peer.Leases.RenewAsync(next, duration, token));
        Assert.Equal(DurableExecutionStatus.Running, (await peer.ReadExecutionAsync(id)).Status);
    }

    [Fact(
        SkipUnless = nameof(PostgresEnabled),
        Skip = "Configure an isolated PostgreSQL server with CREATE DATABASE permission in .scratch/postgres-tests.json or AGW_TEST_POSTGRES_CONNECTION_STRING."
    )]
    [Trait("Category", "Postgres")]
    public async Task Postgres_InterruptFromAnotherInstance_CountsUsageAfterWorkerExits()
    {
        // Arrange: instance A runs a segment that has reported usage; instance B shares the database.
        // 准备：实例 A 运行的 Segment 已经报告用量；实例 B 与它共用数据库。
        var token = TestContext.Current.CancellationToken;
        var options = new ExecutionRuntimeOptions
        {
            Distributed = new DistributedExecutionOptions { LeaseSeconds = 30, LeaseRenewSeconds = 1 },
        };
        var client = new UsageReportingChatClient();
        await using var instanceA = await TurnPersistenceTestKit.CreatePostgresAsync(
            DurableTestConnections.PostgresConnectionString!,
            options,
            services => DurableUsageTestServices.Add(services, client)
        );
        await using var instanceB = instanceA.CreatePeer(options);
        var agentId = Guid.CreateVersion7();
        await DurableUsageTestServices.SeedAgentAsync(instanceA, agentId);
        var task = await instanceA.SeedConversationAsync();
        var id = await AcceptQueuedAsync(instanceA, task, agentId);
        var lease = await ClaimAsync(instanceA, id, "worker-a", TimeSpan.FromSeconds(30));
        var running = instanceA.Coordinator.RunLeasedSegmentAsync(lease, CancellationToken.None);
        await client.UsageReported.WaitAsync(TimeSpan.FromSeconds(30), token);

        // Act: B interrupts; A stops at its next failed renewal and exits once released.
        // 执行：B 中断；A 在下一次续租失败时停止，放行后退出。
        Assert.True(await instanceB.Coordinator.InterruptAsync(id, TurnPersistenceTestKit.UserId, reason: null, token));
        var whileWorkerRuns = await DurableUsageTestServices.ReadConversationUsageAsync(instanceB, task);
        client.ReleaseExit();
        await running.WaitAsync(TimeSpan.FromSeconds(30), token);
        var afterWorkerExits = await DurableUsageTestServices.ReadConversationUsageAsync(instanceB, task);

        // Assert
        Assert.Equal([id], whileWorkerRuns.UnsettledTurnIds);
        Assert.Equal(0, whileWorkerRuns.TotalTokenCount);
        Assert.Empty(afterWorkerExits.UnsettledTurnIds);
        Assert.Equal(9, afterWorkerExits.TotalTokenCount);
        Assert.Null((await instanceB.ReadExecutionAsync(id)).InterruptedLeaseEpoch);
    }

    [Fact(
        SkipUnless = nameof(PostgresEnabled),
        Skip = "Configure an isolated PostgreSQL server with CREATE DATABASE permission in .scratch/postgres-tests.json or AGW_TEST_POSTGRES_CONNECTION_STRING."
    )]
    [Trait("Category", "Postgres")]
    public async Task Postgres_InterruptWithStoppedHolder_CountsUsageAfterLeaseDuration()
    {
        // Arrange: instance A holds a valid lease and wrote usage, then stopped before the interrupt.
        // 准备：实例 A 持有有效的租约并写入了用量，在中断之前已经停止。
        var token = TestContext.Current.CancellationToken;
        var options = new ExecutionRuntimeOptions
        {
            Distributed = new DistributedExecutionOptions { LeaseSeconds = 5 },
        };
        await using var kit = await TurnPersistenceTestKit.CreatePostgresAsync(
            DurableTestConnections.PostgresConnectionString!,
            options
        );
        var task = await kit.SeedConversationAsync();
        var id = await AcceptQueuedAsync(kit, task);
        await ClaimAsync(kit, id, "worker-a", TimeSpan.FromSeconds(5));
        await DurableUsageTestServices.AddUsageAsync(kit, task, id, 40);

        // Act
        var interruptedAfter = TimeProvider.System.GetUtcNow();
        Assert.True(await kit.Coordinator.InterruptAsync(id, TurnPersistenceTestKit.UserId, reason: null, token));
        var beforeDeadline = await DurableUsageTestServices.ReadConversationUsageAsync(kit, task);
        var turn = await kit.ReadTurnAsync(id);
        var remaining = turn.UsageSettlesAt!.Value - TimeProvider.System.GetUtcNow();
        if (remaining > TimeSpan.Zero)
            await Task.Delay(remaining + TimeSpan.FromMilliseconds(100), token);
        var afterDeadline = await DurableUsageTestServices.ReadConversationUsageAsync(kit, task);

        // Assert: usage settles one lease duration after the interrupt committed.
        // 断言：用量在中断提交之后一个租约时长结算。
        Assert.InRange(
            turn.UsageSettlesAt!.Value,
            interruptedAfter + TimeSpan.FromSeconds(5),
            turn.FinishedAt!.Value + TimeSpan.FromSeconds(5)
        );
        Assert.Equal([id], beforeDeadline.UnsettledTurnIds);
        Assert.Equal(0, beforeDeadline.TotalTokenCount);
        Assert.Empty(afterDeadline.UnsettledTurnIds);
        Assert.Equal(40, afterDeadline.TotalTokenCount);
    }

    private static Task AppendMixedEventsAsync(TurnPersistenceTestKit kit, Guid turnId)
    {
        var scopeId = turnId.ToString("D");
        var running = AgentflowMessageMapper.CreateNodeStatusMessage(
            "input",
            AgwAgentflowNodeStatus.Running,
            null,
            scopeId
        );
        var completed = AgentflowMessageMapper.CreateNodeStatusMessage(
            "input",
            AgwAgentflowNodeStatus.Completed,
            null,
            scopeId
        );
        var text = new AgwMessage(
            Guid.CreateVersion7().ToString("D"),
            "agent",
            AiRole.Assistant,
            [new AgwTextContent { Content = "text" }]
        );
        return kit.Leases.RunLockedAsync(
            turnId,
            (services, token) =>
                DurableExecutionEvents.AppendAsync(
                    services.GetRequiredService<IAgentsDbContext>(),
                    services.GetRequiredService<IDurableExecutionEventSequence>(),
                    turnId,
                    leaseEpoch: 0,
                    segmentIndex: 0,
                    [
                        PendingExecutionEvent.Create(running),
                        PendingExecutionEvent.Create(text),
                        PendingExecutionEvent.Create(completed),
                        PendingExecutionEvent.Create(TurnMessageFactory.CreateFinished(AgwTurnStatus.Completed)),
                    ],
                    lookupCommitted: false,
                    token
                ),
            TestContext.Current.CancellationToken
        );
    }

    private static async Task<Guid> AcceptQueuedAsync(
        TurnPersistenceTestKit kit,
        AgentExecutionTask? task = null,
        Guid? agentId = null
    )
    {
        task ??= await kit.SeedConversationAsync();
        var targetId = agentId ?? Guid.CreateVersion7();
        if (!agentId.HasValue)
            await kit.SeedAgentAsync(targetId);
        var accepted = await kit.CreateAcceptance(
                projectTasks: null,
                new AgentExecutionFacadeTests.WorkspaceProjects(),
                kit.Coordinator
            )
            .AcceptAsync(
                new TurnAcceptanceRequest(
                    TurnPersistenceTestKit.UserId,
                    TurnId: null,
                    new ExecutionTarget(targetId, AgentRuntimeType.Agent),
                    task.ProjectConversationId,
                    TurnPersistenceTestKit.CreateInput("hello"),
                    TurnPersistenceTestKit.CreateSettings(task.ProjectId, task.ProjectConversationId),
                    Stream: true
                )
                {
                    Task = task,
                },
                TestContext.Current.CancellationToken
            );
        return accepted.Request.TurnId;
    }

    private static async Task<DurableLease> ClaimAsync(
        TurnPersistenceTestKit kit,
        Guid turnId,
        string workerId,
        TimeSpan duration
    ) =>
        Assert.IsType<DurableLease>(
            await kit.Leases.TryClaimAsync(turnId, workerId, duration, TestContext.Current.CancellationToken)
        );

    private static Task<IReadOnlyList<TurnBroadcastEntry>> AppendAsync(
        IExecutionWriteGuard guard,
        Guid turnId,
        long leaseEpoch,
        string text
    ) =>
        guard.RunAsync(
            (services, token) =>
                DurableExecutionEvents.AppendAsync(
                    services.GetRequiredService<IAgentsDbContext>(),
                    services.GetRequiredService<IDurableExecutionEventSequence>(),
                    turnId,
                    leaseEpoch,
                    0,
                    [
                        PendingExecutionEvent.Create(
                            new AgwMessage(
                                Guid.CreateVersion7().ToString("D"),
                                "agent",
                                AiRole.Assistant,
                                [new AgwTextContent { Content = text }]
                            )
                        ),
                    ],
                    lookupCommitted: false,
                    token
                ),
            TestContext.Current.CancellationToken
        );
}
