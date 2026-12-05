using System.Text.Json;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Contracts.Execution;
using Agw.Agents.Contracts.Messages;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.HumanInteraction.Durable.Contracts;
using Agw.Agents.Execution.HumanInteraction.Infrastructure.Maf;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Runtimes.Durable.Contracts;
using Agw.Agents.Execution.Steering;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Exceptions;
using Agw.Shared.Runtime;
using Microsoft.Agents.AI;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Tests;

public sealed partial class DurableExecutionStoreTests
{
    [Fact]
    public async Task DurableExecutionCoordinator_ReadWithCursor_ReplaysUnansweredRequests()
    {
        var token = TestContext.Current.CancellationToken;
        var (turnId, messageId) = await CreateWaitingInteractionEventAsync();

        await using var reader = _kit.Coordinator.ReadAsync(turnId, UserId, 2, token).GetAsyncEnumerator(token);

        Assert.True(await reader.MoveNextAsync());
        Assert.Equal(2, reader.Current.Sequence);
        Assert.Equal(messageId, reader.Current.Message.MessageId);
        Assert.True(AgwMessageClassifier.IsInteractionRequest(reader.Current.Message));
    }

    [Fact]
    public async Task DurableExecutionCoordinator_ReadWithCursor_DoesNotReplayAnsweredRequest()
    {
        var token = TestContext.Current.CancellationToken;
        var (turnId, _) = await CreateWaitingInteractionEventAsync();
        await Store.SubmitHumanResponseAsync(
            new(
                turnId,
                new UserInputResponse
                {
                    InteractionId = "cursor-request",
                    Cancelled = false,
                    ResponseData = JsonSerializer.SerializeToElement(
                        new { answers = new Dictionary<string, string?> { ["Color?"] = "blue" } }
                    ),
                }
            ),
            UserId,
            token
        );
        var lease = await ClaimAsync(turnId);
        var snapshot = await Store.GetAsync(turnId, token);
        await ApplyAsync(
            lease,
            new()
            {
                TurnId = turnId,
                SegmentIndex = snapshot.SegmentIndex,
                Status = DurableExecutionSegmentStatus.Completed,
            }
        );

        await using var reader = _kit.Coordinator.ReadAsync(turnId, UserId, 2, token).GetAsyncEnumerator(token);

        Assert.True(await reader.MoveNextAsync());
        Assert.True(AgwMessageClassifier.IsTurnFinished(reader.Current.Message));
        Assert.False(AgwMessageClassifier.IsInteractionRequest(reader.Current.Message));
    }

    [Fact]
    public async Task DurableExecutionCoordinator_ReadWithEmptyCursor_ReadsRequestOnceInEventOrder()
    {
        var token = TestContext.Current.CancellationToken;
        var (turnId, messageId) = await CreateWaitingInteractionEventAsync();
        await using var reader = _kit.Coordinator.ReadAsync(turnId, UserId, 0, token).GetAsyncEnumerator(token);

        Assert.True(await reader.MoveNextAsync());
        Assert.Equal(1, reader.Current.Sequence);
        Assert.True(AgwMessageClassifier.IsTurnStart(reader.Current.Message));
        Assert.True(await reader.MoveNextAsync());
        Assert.Equal(2, reader.Current.Sequence);
        Assert.Equal(messageId, reader.Current.Message.MessageId);
        Assert.True(AgwMessageClassifier.IsInteractionRequest(reader.Current.Message));
    }

    [Fact]
    public async Task DurableSteerStore_TerminalMetrics_UsePendingDurationAndIgnoreReplay()
    {
        var token = TestContext.Current.CancellationToken;
        var turnId = await RegisterAsync();
        var snapshot = await Store.GetAsync(turnId, token);
        var steerStore = _kit.ResolveScoped<DurableSteerStore>();
        using var metrics = new SteerMetricTestListener();

        static bool HasLabels(IReadOnlyDictionary<string, string?> tags, string outcome) =>
            tags["engine"] == "maf" && tags["outcome"] == outcome && tags["runtime_type"] == "agent";

        var deliveredId = Guid.CreateVersion7();
        await steerStore.OfferAsync(
            turnId,
            UserId,
            snapshot.Manifest.Task.ProjectConversationId,
            new(deliveredId, TurnPersistenceTestKit.CreateInput("delivered")),
            maxPending: 8,
            cancellationToken: token
        );
        await using (var context = _kit.CreateContext())
        {
            var row = await context.DurableExecutionSteers.SingleAsync(item => item.Id == deliveredId, token);
            row.CreateTime = _clock.GetUtcNow();
            await context.SaveChangesAsync(token);
        }
        _clock.Advance(TimeSpan.FromSeconds(13));

        var lease = await ClaimAsync(turnId);
        using var ownership = new CancellationTokenSource();
        var guard = _kit.Leases.CreateGuard(lease, ownership);
        var scope = ExecutionTestScopes.Scope(
            ExecutionTestScopes.Context(
                projectId: snapshot.Manifest.Task.ProjectId,
                contextId: snapshot.Manifest.Task.ContextId,
                userId: UserId,
                generation: snapshot.Manifest.Task.Generation,
                agentId: snapshot.Manifest.AgentId,
                runtimeType: AgentRuntimeType.Agent,
                engineKind: EngineKind.Maf,
                provider: ExecutionProvider.Distributed,
                conversationId: snapshot.Manifest.Task.ProjectConversationId
            ) with
            {
                TurnId = turnId,
            }
        );
        scope.AdvanceStep();
        scope.AdvanceStep();
        scope.AdvanceStep();
        using var scopePush = scope.Push();
        var inbox = new DurableSteerInbox(guard, turnId, segmentIndex: 0);
        Assert.Equal(deliveredId, Assert.Single(await inbox.TakePendingAsync(token)).SteerId);

        var replayInbox = new DurableSteerInbox(guard, turnId, segmentIndex: 0);
        var replay = await replayInbox.TakePendingAsync(token);
        Assert.Equal(deliveredId, Assert.Single(replay).SteerId);
        Assert.Null(Assert.Single(replay).DurablePendingDuration);
        Assert.Single(
            metrics.PendingDurations.Where(measurement =>
                measurement.Value == 13 && HasLabels(measurement.Tags, "delivered")
            )
        );

        var returnedId = Guid.CreateVersion7();
        await steerStore.OfferAsync(
            turnId,
            UserId,
            snapshot.Manifest.Task.ProjectConversationId,
            new(returnedId, TurnPersistenceTestKit.CreateInput("returned")),
            maxPending: 8,
            cancellationToken: token
        );
        await using (var context = _kit.CreateContext())
        {
            var row = await context.DurableExecutionSteers.SingleAsync(item => item.Id == returnedId, token);
            row.CreateTime = _clock.GetUtcNow();
            await context.SaveChangesAsync(token);
        }
        _clock.Advance(TimeSpan.FromSeconds(17));

        Assert.True(await _kit.Coordinator.InterruptAsync(turnId, UserId, "test", token));
        Assert.Contains(
            metrics.PendingDurations,
            measurement => measurement.Value == 17 && HasLabels(measurement.Tags, "returned")
        );
        Assert.Contains(metrics.Totals, measurement => HasLabels(measurement.Tags, "delivered"));
        Assert.Contains(metrics.Totals, measurement => HasLabels(measurement.Tags, "returned"));
    }

    [Fact]
    public async Task DurableExecutionStore_OneResumeUnitAnswered_EntersResuming()
    {
        var token = TestContext.Current.CancellationToken;
        var id = await RegisterAsync(AgwPermissionMode.AlwaysAsk);
        var request = InteractionTestData.Tool("request-1");
        const string resumeUnitId = "execution-1";
        await WaitForResumeUnitsAsync(
            id,
            [new DurablePendingInteraction(request, resumeUnitId, AgwPermissionMode.AllowSameArguments)]
        );

        var answered = await Store.SubmitHumanResponseAsync(
            new(
                id,
                new ToolApprovalDecision
                {
                    InteractionId = request.InteractionId,
                    Approved = true,
                    Scope = ApprovalScope.AlwaysTool,
                }
            ),
            UserId,
            token
        );
        var unit = Assert.Single(await Store.ReadAnsweredResumeUnitsAsync(id, new HashSet<string>(), token));

        Assert.Equal(DurableExecutionStatus.Resuming, answered.Status);
        Assert.Equal(resumeUnitId, unit.ResumeUnitId);
        Assert.Equal(AgwPermissionMode.AllowSameArguments, Assert.Single(unit.Interactions).PermissionMode);
        Assert.Equal(
            ApprovalScope.AlwaysArguments,
            Assert.IsType<ToolApprovalDecision>(Assert.Single(answered.Responses)).Scope
        );
    }

    [Fact]
    public async Task DurableExecutionStore_IndependentResumeUnits_ResumeAsEachUnitIsAnswered()
    {
        var token = TestContext.Current.CancellationToken;
        var id = await RegisterAsync();
        var first = InteractionTestData.Tool("first-unit");
        var second = InteractionTestData.Tool("second-unit");
        await WaitForResumeUnitsAsync(
            id,
            [
                new DurablePendingInteraction(first, "first-execution", AgwPermissionMode.AlwaysAsk),
                new DurablePendingInteraction(second, "second-execution", AgwPermissionMode.AlwaysAsk),
            ]
        );

        var answered = await Store.SubmitHumanResponseAsync(
            new(
                id,
                new ToolApprovalDecision
                {
                    InteractionId = first.InteractionId,
                    Approved = true,
                    Scope = ApprovalScope.Once,
                }
            ),
            UserId,
            token
        );
        var resume = Assert.Single(await Store.ReadAnsweredResumeUnitsAsync(id, new HashSet<string>(), token));

        Assert.Equal(DurableExecutionStatus.Resuming, answered.Status);
        Assert.Equal("first-execution", resume.ResumeUnitId);
        Assert.Equal(first.InteractionId, Assert.Single(resume.Interactions).Request.InteractionId);
        Assert.Equal(second.InteractionId, Assert.Single(answered.GetUnansweredInteractions()).InteractionId);
    }

    [Fact]
    public async Task DurableExecutionStore_LegacyPendingState_UsesManifestPermissionMode()
    {
        var token = TestContext.Current.CancellationToken;
        var id = await RegisterAsync(AgwPermissionMode.AlwaysAsk);
        var request = InteractionTestData.Tool("legacy-pending");
        await WaitForResumeUnitsAsync(
            id,
            [new DurablePendingInteraction(request, "new-execution-id", AgwPermissionMode.AllowSameArguments)]
        );
        await ReplaceInteractionStateAsync(id, new DurableInteractionState { Pending = [request] });

        var snapshot = await Store.GetAsync(id, token);
        var detail = Assert.Single(snapshot.PendingInteractionDetails);
        var answered = await Store.SubmitHumanResponseAsync(
            new(
                id,
                new ToolApprovalDecision
                {
                    InteractionId = request.InteractionId,
                    Approved = true,
                    Scope = ApprovalScope.AlwaysTool,
                }
            ),
            UserId,
            token
        );
        var resume = answered.CreateSegmentInput();

        Assert.Equal(request.InteractionId, detail.ResumeUnitId);
        Assert.Equal(AgwPermissionMode.AlwaysAsk, detail.PermissionMode);
        Assert.Equal(ApprovalScope.Once, Assert.IsType<ToolApprovalDecision>(Assert.Single(answered.Responses)).Scope);
        Assert.Equal(request.InteractionId, Assert.Single(resume.ResolvedInteractions).Request.InteractionId);
    }

    [Fact]
    public async Task DurableExecutionStore_PendingDetailsOnly_StateUsesDetailedRequests()
    {
        var token = TestContext.Current.CancellationToken;
        var id = await RegisterAsync();
        var request = InteractionTestData.Tool("details-only");
        var detail = new DurablePendingInteraction(request, "details-unit", AgwPermissionMode.AlwaysAsk);
        await WaitForResumeUnitsAsync(id, [detail]);
        await ReplaceInteractionStateAsync(id, new DurableInteractionState { PendingDetails = [detail] });

        var snapshot = await Store.GetAsync(id, token);

        var savedRequest = Assert.Single(snapshot.PendingInteractions);
        var savedDetail = Assert.Single(snapshot.PendingInteractionDetails);
        InteractionRequest expectedRequest = request;
        Assert.Equal(DurableExecutionJson.Serialize(expectedRequest), DurableExecutionJson.Serialize(savedRequest));
        Assert.Equal(detail.ResumeUnitId, savedDetail.ResumeUnitId);
        Assert.Equal(detail.PermissionMode, savedDetail.PermissionMode);
        Assert.Equal(
            DurableExecutionJson.Serialize(expectedRequest),
            DurableExecutionJson.Serialize(savedDetail.Request)
        );
    }

    [Fact]
    public async Task DurableExecutionStore_PendingProjectionMismatch_RejectsPersistedState()
    {
        var token = TestContext.Current.CancellationToken;
        var id = await RegisterAsync();
        var request = InteractionTestData.Tool("mismatched-pending");
        var detail = new DurablePendingInteraction(
            request with
            {
                Prompt = "Different prompt",
            },
            "mismatched-unit",
            AgwPermissionMode.AlwaysAsk
        );
        await WaitForResumeUnitsAsync(id, [detail]);
        await ReplaceInteractionStateAsync(
            id,
            new DurableInteractionState { Pending = [request], PendingDetails = [detail] }
        );

        var exception = await Assert.ThrowsAsync<AgwException>(() => Store.GetAsync(id, token));

        Assert.Equal(ErrorCodes.DurableExecutionConflict.Code, exception.Code);
    }

    [Fact]
    public async Task DurableExecutionStore_PartialBatchAnswered_StaysWaiting()
    {
        var token = TestContext.Current.CancellationToken;
        var id = await RegisterAsync();
        var requests = new[] { InteractionTestData.Tool("first"), InteractionTestData.Tool("second") };
        const string resumeUnitId = "batch-1";
        await WaitForResumeUnitsAsync(
            id,
            requests
                .Select(request => new DurablePendingInteraction(request, resumeUnitId, AgwPermissionMode.AlwaysAsk))
                .ToArray()
        );

        var answered = await Store.SubmitHumanResponseAsync(
            new(
                id,
                new ToolApprovalDecision
                {
                    InteractionId = "first",
                    Approved = true,
                    Scope = ApprovalScope.Once,
                }
            ),
            UserId,
            token
        );

        Assert.Equal(DurableExecutionStatus.WaitingForHuman, answered.Status);
        Assert.Empty(await Store.ReadAnsweredResumeUnitsAsync(id, new HashSet<string>(), token));
    }

    [Fact]
    public async Task DurableExecutionStore_AnswerWhileRunning_AcceptedForRegisteredRequest()
    {
        var token = TestContext.Current.CancellationToken;
        var id = await RegisterAsync();
        var lease = await ClaimAsync(id);
        var request = InteractionTestData.Tool("running-request");
        var pending = new DurablePendingInteraction(request, "execution-running", AgwPermissionMode.AlwaysAsk);
        await AddPendingUnderLeaseAsync(lease, id, [pending]);

        var answered = await Store.SubmitHumanResponseAsync(
            new(
                id,
                new ToolApprovalDecision
                {
                    InteractionId = request.InteractionId,
                    Approved = true,
                    Scope = ApprovalScope.Once,
                }
            ),
            UserId,
            token
        );

        Assert.Equal(DurableExecutionStatus.Running, answered.Status);
        Assert.Single(answered.Responses);
        Assert.Single(await Store.ReadAnsweredResumeUnitsAsync(id, new HashSet<string>(), token));
    }

    [Fact]
    public async Task DurableExecutionStore_AddPending_ReclaimedLease_RejectsOldInstance()
    {
        var token = TestContext.Current.CancellationToken;
        var id = await RegisterAsync();
        var oldLease = await ClaimAsync(id, "worker-a");
        _clock.Advance(LeaseDuration + TimeSpan.FromSeconds(1));
        var newLease = await ClaimAsync(id, "worker-b");
        var request = InteractionTestData.Tool("stale-request");

        var exception = await Assert.ThrowsAsync<AgwException>(() =>
            AddPendingUnderLeaseAsync(
                oldLease,
                id,
                [new DurablePendingInteraction(request, "stale-unit", AgwPermissionMode.AlwaysAsk)]
            )
        );

        Assert.Equal(ErrorCodes.DurableExecutionConflict.Code, exception.Code);
        Assert.Equal(2, newLease.Epoch);
        Assert.Empty((await Store.GetAsync(id, token)).PendingInteractionDetails);
    }

    [Fact]
    public async Task DurableExecutionStore_RemovePending_AnsweredUnit_PreservesReplyMetadata()
    {
        var token = TestContext.Current.CancellationToken;
        var id = await RegisterAsync();
        var lease = await ClaimAsync(id);
        var request = InteractionTestData.Input("reply-request");
        var pending = new DurablePendingInteraction(
            request,
            "reply-unit",
            AgwPermissionMode.AlwaysAsk,
            "reply-message"
        );
        await AddPendingUnderLeaseAsync(lease, id, [pending]);
        await Store.SubmitHumanResponseAsync(
            new(
                id,
                new UserInputResponse
                {
                    InteractionId = request.InteractionId,
                    Cancelled = false,
                    ResponseData = JsonSerializer.SerializeToElement(
                        new { answers = new Dictionary<string, string?> { ["Color?"] = "blue" } }
                    ),
                }
            ),
            UserId,
            token
        );

        using var ownership = new CancellationTokenSource();
        await _kit
            .Leases.CreateGuard(lease, ownership)
            .RunAsync(
                async (services, guardToken) =>
                {
                    await services
                        .GetRequiredService<DurableExecutionStore>()
                        .RemovePendingAsync(id, "reply-unit", guardToken);
                    return true;
                },
                token
            );
        var snapshot = await Store.GetAsync(id, token);

        Assert.Empty(snapshot.PendingInteractionDetails);
        Assert.Empty(snapshot.Responses);
        var resolved = Assert.Single(snapshot.ResolvedInputs);
        Assert.Equal("reply-message", resolved.ReplyMessageId);
    }

    [Theory]
    [InlineData(AgwPermissionMode.AlwaysAsk, ApprovalScope.Once)]
    [InlineData(AgwPermissionMode.AllowSameArguments, ApprovalScope.AlwaysArguments)]
    public async Task SubmitHumanResponseAsync_ToolScope_NormalizesBeforePersisting(
        AgwPermissionMode mode,
        ApprovalScope expected
    )
    {
        var id = await RegisterAsync(permissionMode: mode);
        await WaitForInteractionsAsync(id, [InteractionTestData.Tool("tool")]);
        var saved = await Store.SubmitHumanResponseAsync(
            new(
                id,
                new ToolApprovalDecision
                {
                    InteractionId = "tool",
                    Approved = true,
                    Scope = ApprovalScope.AlwaysTool,
                }
            ),
            UserId,
            TestContext.Current.CancellationToken
        );
        Assert.Equal(expected, Assert.IsType<ToolApprovalDecision>(Assert.Single(saved.Responses)).Scope);
    }

    [Fact]
    public async Task SetPermissionModeAsync_MixedPending_DoesNotResolveCurrentTurnInteractions()
    {
        var id = await RegisterAsync();
        await WaitForInteractionsAsync(
            id,
            [InteractionTestData.Tool("tool"), InteractionTestData.Input("input"), InteractionTestData.Gate("gate")]
        );
        var result = await Store.SetPermissionModeAsync(
            id,
            UserId,
            AgwPermissionMode.FullAccess,
            TestContext.Current.CancellationToken
        );
        Assert.Equal(DurableExecutionStatus.WaitingForHuman, result.Status);
        Assert.Equal(3, result.GetUnansweredInteractions().Count);
        Assert.Empty(result.Responses);
        Assert.Null(result.Manifest.Settings.PermissionMode);
        Assert.Equal(AgwPermissionMode.FullAccess, result.Manifest.Settings.NextPermissionMode);
        await Assert.ThrowsAsync<AgwException>(() =>
            Store.SetPermissionModeAsync(
                id,
                "foreign-owner",
                AgwPermissionMode.AlwaysAsk,
                TestContext.Current.CancellationToken
            )
        );
    }

    [Fact]
    public async Task SetPermissionModeAsync_Running_PreservesCurrentTurnIncludingNewBoundaries()
    {
        var token = TestContext.Current.CancellationToken;
        var id = await RegisterAsync();
        var lease = await ClaimAsync(id);
        var running = await Store.GetAsync(id, token);
        var reconnect = Agw.Agents.Execution.Runtimes.Durable.DurableExecutionCoordinator.ToStatus(
            running with
            {
                Manifest = running.Manifest with
                {
                    Settings = running.Manifest.Settings with { PermissionVersion = 5 },
                },
            }
        );
        Assert.Equal(5, reconnect.ActivePermissionVersion);
        Assert.Equal(5, reconnect.NextPermissionVersion);
        var updated = await Store.SetPermissionModeAsync(id, UserId, AgwPermissionMode.FullAccess, token);
        Assert.Equal(running.StateVersion, updated.StateVersion);
        Assert.Equal(0, updated.Manifest.Settings.PermissionVersion);
        Assert.Equal(1, updated.Manifest.Settings.NextPermissionVersion);
        var saved = await ApplyAsync(
            lease,
            new()
            {
                TurnId = id,
                SegmentIndex = 0,
                Status = DurableExecutionSegmentStatus.WaitingForHuman,
                PendingInteractions = [InteractionTestData.Tool("late-tool")],
            }
        );
        Assert.Equal(DurableExecutionStatus.WaitingForHuman, saved.Status);
        Assert.Empty(saved.Responses);
        Assert.Null(saved.Manifest.Settings.PermissionMode);
        Assert.Equal(AgwPermissionMode.FullAccess, saved.Manifest.Settings.NextPermissionMode);
    }

    [Fact]
    public async Task ApplySegmentResultAsync_NextApproval_PreservesUnconsumedInputAnswersAndCatalog()
    {
        var token = TestContext.Current.CancellationToken;
        var id = await RegisterAsync();
        var first = InteractionTestData.Input("a");
        var second = InteractionTestData.Input("b");
        await WaitForInteractionsAsync(id, [first], [first, second]);
        await Store.SubmitHumanResponseAsync(
            new(
                id,
                new UserInputResponse
                {
                    InteractionId = "a",
                    Cancelled = false,
                    ResponseData = JsonSerializer.SerializeToElement(
                        new { answers = new Dictionary<string, string?> { ["Color?"] = "A" } }
                    ),
                }
            ),
            UserId,
            token
        );
        var lease = await ClaimAsync(id);
        var running = await Store.GetAsync(id, token);
        var next = await ApplyAsync(
            lease,
            new()
            {
                TurnId = id,
                SegmentIndex = 1,
                Status = DurableExecutionSegmentStatus.WaitingForHuman,
                PendingInteractions = [second],
                InputCatalog = running.InputCatalog,
            }
        );
        Assert.Empty(next.Responses);
        Assert.Equal("a", Assert.Single(next.ResolvedInputs).Request.InteractionId);
        Assert.Equal(2, next.InputCatalog.Count);
        var answered = await Store.SubmitHumanResponseAsync(
            new(id, new UserInputResponse { InteractionId = "b", Cancelled = true }),
            UserId,
            token
        );
        var resume = answered.CreateSegmentInput();
        Assert.Equal("b", Assert.Single(resume.ResolvedInteractions).Request.InteractionId);
        Assert.Equal(["a", "b"], resume.ResolvedInputs.Select(item => item.Request.InteractionId));
    }

    /// <summary>
    /// 领取租约并提交一个等待人工的 Segment 结果。
    /// Claims the lease and commits a segment result that waits for humans.
    /// </summary>
    private async Task WaitForInteractionsAsync(
        Guid id,
        IReadOnlyList<InteractionRequest> requests,
        IReadOnlyList<UserInputInteraction>? catalog = null
    )
    {
        var lease = await ClaimAsync(id);
        var running = await Store.GetAsync(id, TestContext.Current.CancellationToken);
        await ApplyAsync(
            lease,
            new()
            {
                TurnId = id,
                SegmentIndex = running.SegmentIndex,
                Status = DurableExecutionSegmentStatus.WaitingForHuman,
                PendingInteractions = requests,
                InputCatalog = catalog ?? [],
            }
        );
    }

    private async Task WaitForResumeUnitsAsync(Guid id, IReadOnlyList<DurablePendingInteraction> pending)
    {
        var lease = await ClaimAsync(id);
        var running = await Store.GetAsync(id, TestContext.Current.CancellationToken);
        await ApplyAsync(
            lease,
            new()
            {
                TurnId = id,
                SegmentIndex = running.SegmentIndex,
                Status = DurableExecutionSegmentStatus.WaitingForHuman,
                PendingInteractions = pending.Select(item => item.Request).ToArray(),
                PendingInteractionDetails = pending,
            }
        );
    }

    private async Task ReplaceInteractionStateAsync(Guid id, DurableInteractionState interactionState)
    {
        var token = TestContext.Current.CancellationToken;
        await using var context = _kit.CreateContext();
        var record = await context.DurableExecutions.SingleAsync(item => item.Id == id, token);
        record.PendingInteractionsJson = DurableExecutionJson.Serialize(interactionState);
        await context.SaveChangesAsync(token);
    }

    private async Task<(Guid TurnId, string MessageId)> CreateWaitingInteractionEventAsync()
    {
        var token = TestContext.Current.CancellationToken;
        var turnId = await RegisterAsync();
        var lease = await ClaimAsync(turnId);
        var request = InteractionTestData.Input("cursor-request");
        const string messageId = "cursor-interaction-message";
        using (var ownership = new CancellationTokenSource())
        {
            await _kit
                .Leases.CreateGuard(lease, ownership)
                .RunAsync(
                    async (services, guardToken) =>
                    {
                        var committed = await DurableExecutionEvents.AppendAsync(
                            services.GetRequiredService<IAgentsDbContext>(),
                            services.GetRequiredService<IDurableExecutionEventSequence>(),
                            turnId,
                            lease.Epoch,
                            0,
                            [
                                PendingExecutionEvent.Create(
                                    InteractionMessageMapper.Create(request, messageId, turnId, turnId.ToString("D"))
                                ),
                            ],
                            lookupCommitted: false,
                            guardToken
                        );
                        Assert.Equal(2, Assert.Single(committed).Sequence);
                        return true;
                    },
                    token
                );
        }

        await ApplyAsync(
            lease,
            new()
            {
                TurnId = turnId,
                SegmentIndex = 0,
                Status = DurableExecutionSegmentStatus.WaitingForHuman,
                PendingInteractions = [request],
                PendingInteractionDetails =
                [
                    new DurablePendingInteraction(request, request.InteractionId, AgwPermissionMode.AlwaysAsk),
                ],
            }
        );
        return (turnId, messageId);
    }

    private async Task AddPendingUnderLeaseAsync(
        DurableLease lease,
        Guid turnId,
        IReadOnlyList<DurablePendingInteraction> pending
    )
    {
        using var ownership = new CancellationTokenSource();
        await _kit
            .Leases.CreateGuard(lease, ownership)
            .RunAsync(
                async (services, cancellationToken) =>
                {
                    await services
                        .GetRequiredService<DurableExecutionStore>()
                        .AddPendingAsync(turnId, pending, cancellationToken);
                    return true;
                },
                TestContext.Current.CancellationToken
            );
    }
}

public class InteractionPermissionVersionTests
{
    [Fact]
    public void Synchronize_LaterTurnReturnsToOriginalMode_RevokesPreviousGrant()
    {
        var firstTurn = new InteractionPermissionState(AgwPermissionMode.AllowSameArguments);
        var session = new PermissionSession();
        var call = new FunctionCallContent("call", "tool", new Dictionary<string, object?> { ["path"] = "a" });
        MafSessionApprovalState.Synchronize(session, firstTurn);
        MafSessionApprovalState.Record(session, call, ApprovalScope.AlwaysArguments, firstTurn.Current);
        var laterTurn = new InteractionPermissionState(AgwPermissionMode.AllowSameArguments, version: 2);
        MafSessionApprovalState.Synchronize(session, laterTurn);
        Assert.True(
            session.StateBag.TryGetValue<MafSessionGrantState>(MafSessionApprovalState.GrantStateKey, out var grants)
        );
        Assert.Empty(grants!.Grants);
        Assert.Equal(2, grants.PermissionVersion);
    }

    private sealed class PermissionSession : AgentSession;
}
