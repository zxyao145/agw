using System.Text.Json;
using global::A2A;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Contracts.Messages;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Runtimes.Contracts;
using Agw.Agents.Execution.Runtimes.Durable;
using Agw.Agents.Tests.A2A;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace Agw.Agents.Tests;

public sealed class AgentflowDurableInstanceTests
{
    private const string UserId = "1001";
    private static readonly TimeSpan LeaseDuration = TimeSpan.FromSeconds(30);

    public static bool PostgresEnabled => DurableTestConnections.PostgresConnectionString is not null;

    [Fact]
    public async Task OpenOrFindAsync_ClosedWithoutResult_RejectsBeforeTakingModeRequest()
    {
        using var user = ExternalAgentHarness.EnterUser();
        using var database = new TestAgentDatabase();
        var turnId = Guid.CreateVersion7();
        var now = TimeProvider.System.GetUtcNow();
        database.Context.DurableExecutions.Add(
            new DurableExecutionRecord
            {
                Id = turnId,
                UserId = UserId,
                ScopeBackfilled = true,
                ManifestJson = "{}",
                StateChangedAt = now,
                StateVersion = Guid.CreateVersion7(),
                CreateBy = UserId,
                CreateTime = now,
            }
        );
        var instance = new DurableExecutionInstanceRecord
        {
            Id = Guid.CreateVersion7(),
            TurnId = turnId,
            AgentflowNodeId = "node-key",
            NodePath = "node",
            ActivationIndex = 0,
            SegmentIndex = 0,
            Status = DurableInstanceStatus.Closed,
            Steerable = true,
            InputJson = "{}",
            CreateBy = UserId,
            CreateTime = now,
        };
        database.Context.DurableExecutionInstances.Add(instance);
        await database.Context.SaveChangesAsync(TestContext.Current.CancellationToken);

        var store = new DurableExecutionInstanceStore(
            database.Context,
            NullLogger<DurableExecutionInstanceStore>.Instance
        );
        var modeRequestConsumed = false;
        var exception = await Assert.ThrowsAsync<AgwException>(() =>
            store.OpenOrFindAsync(
                new DurableExecutionInstanceRecord
                {
                    Id = Guid.CreateVersion7(),
                    TurnId = instance.TurnId,
                    AgentflowNodeId = instance.AgentflowNodeId,
                    NodePath = instance.NodePath,
                    ActivationIndex = instance.ActivationIndex,
                    SegmentIndex = 1,
                    Steerable = true,
                    InputJson = instance.InputJson,
                },
                _ =>
                {
                    modeRequestConsumed = true;
                    return Task.FromResult<string?>(null);
                },
                TestContext.Current.CancellationToken
            )
        );

        Assert.Equal(ErrorCodes.DurableExecutionConflict.Code, exception.Code);
        Assert.False(modeRequestConsumed);
    }

    [Theory(SkipUnless = nameof(PostgresEnabled), Skip = "Requires the isolated PostgreSQL test database.")]
    [InlineData(AgentRuntimeType.Agent)]
    [InlineData(AgentRuntimeType.Agentflow)]
    [Trait("Category", "Postgres")]
    public async Task AgentflowDurable_A2AReplyWaitAndResume_ReusesRemoteTask(AgentRuntimeType targetType)
    {
        using var user = ExternalAgentHarness.EnterUser();
        await using var server = await A2ATestAgentServer.StartAsync(
            new(ProtocolBindingNames.HttpJson, true, A2ARemoteAgentTurnRecoveryTests.InputRequiredHandler()),
            TestContext.Current.CancellationToken
        );
        await using var harness = await ExternalAgentHarness.CreateAsync(
            server,
            postgres: DurableTestConnections.PostgresConnectionString
        );
        Guid? agentflowId = targetType == AgentRuntimeType.Agentflow ? await CreateSingleAgentFlowAsync(harness) : null;

        var turnId = await harness.StartTurnAsync(
            "ask",
            agentId: agentflowId ?? harness.AgentId,
            runtimeType: targetType
        );
        var request = Assert.IsType<UserInputInteraction>(
            InteractionTestData.Read(
                Assert.Single(
                    (await harness.ReadDurableMessagesAsync(turnId)).Where(AgwMessageClassifier.IsInteractionRequest)
                )
            )
        );
        var waitingStatus = await harness
            .Services.GetRequiredService<DurableExecutionCoordinator>()
            .GetStatusAsync(turnId, UserId, TestContext.Current.CancellationToken);
        Assert.Equal(DurableExecutionStatus.WaitingForHuman, waitingStatus.Status);
        Assert.Equal("reply", request.InputKind);
        Assert.Equal(request.InteractionId, Assert.Single(waitingStatus.PendingInteractions).InteractionId);
        var waitingSession = await harness.ReadSessionAsync();
        Assert.Equal(TaskState.InputRequired, waitingSession.TaskState);
        Assert.NotNull(waitingSession.ContextId);
        Assert.NotNull(waitingSession.TaskId);

        DurableExecutionInstanceRecord? waitingInstance = null;
        if (targetType == AgentRuntimeType.Agentflow)
        {
            waitingInstance = await harness.QueryAsync(db =>
                db.DurableExecutionInstances.AsNoTracking()
                    .SingleAsync(
                        instance => instance.TurnId == turnId && instance.Id == request.Source.ExecutionId,
                        TestContext.Current.CancellationToken
                    )
            );
            Assert.Equal(DurableInstanceStatus.Open, waitingInstance.Status);
            Assert.Equal("a2a-node", waitingInstance.NodePath);
            Assert.NotNull(waitingInstance.CheckpointJson);
        }
        else
        {
            Assert.Equal(turnId, request.Source.ExecutionId);
        }

        await harness
            .Services.GetRequiredService<DurableExecutionCoordinator>()
            .SubmitHumanResponseAsync(
                new(
                    turnId,
                    new UserInputResponse
                    {
                        InteractionId = request.InteractionId,
                        Cancelled = false,
                        ResponseData = JsonSerializer.SerializeToElement(
                            new { input = TurnPersistenceTestKit.CreateInput("Paris") }
                        ),
                    }
                ),
                UserId,
                TestContext.Current.CancellationToken
            );
        Assert.Equal(
            DurableExecutionStatus.Resuming,
            (
                await harness
                    .Services.GetRequiredService<DurableExecutionCoordinator>()
                    .GetStatusAsync(turnId, UserId, TestContext.Current.CancellationToken)
            ).Status
        );

        await RunNextSegmentAsync(harness, turnId);

        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(turnId)).Status);
        Assert.Equal(
            DurableExecutionStatus.Completed,
            (
                await harness
                    .Services.GetRequiredService<DurableExecutionCoordinator>()
                    .GetStatusAsync(turnId, UserId, TestContext.Current.CancellationToken)
            ).Status
        );
        var continuation = A2ARemoteAgentTestClient.ReadInput(server.Requests[^1]);
        Assert.Equal(waitingSession.ContextId, continuation.ContextId);
        Assert.Equal(waitingSession.TaskId, continuation.TaskId);
        Assert.Equal(TaskState.Completed, (await harness.ReadSessionAsync()).TaskState);
        if (waitingInstance != null)
        {
            var resumedInstance = await harness.QueryAsync(db =>
                db.DurableExecutionInstances.AsNoTracking()
                    .SingleAsync(
                        instance => instance.TurnId == turnId && instance.Id == waitingInstance.Id,
                        TestContext.Current.CancellationToken
                    )
            );
            Assert.Equal(waitingInstance.Id, resumedInstance.Id);
            Assert.Equal(DurableInstanceStatus.Closed, resumedInstance.Status);
            Assert.NotNull(resumedInstance.ResultJson);
            var executionStatuses = (await harness.ReadDurableMessagesAsync(turnId))
                .Where(message => AgwMessageClassifier.GetMessageType(message) == AgwMessageTypes.AgentExecutionStatus)
                .Where(message =>
                    message.AdditionalProperties?[AgentExecutionStatusMessage.ExecutionIdKey]?.ToString()
                    == request.Source.ExecutionId?.ToString()
                )
                .Select(message => message.AdditionalProperties?[AgwMessageClassifier.StatusKey]?.ToString())
                .ToArray();
            Assert.Contains(AgwAgentflowNodeStatus.Waiting, executionStatuses);
            Assert.Contains(AgwAgentflowNodeStatus.Running, executionStatuses);
            Assert.Contains(AgwAgentflowNodeStatus.Completed, executionStatuses);
        }
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires the isolated PostgreSQL test database.")]
    [Trait("Category", "Postgres")]
    public async Task AgentflowDurable_ParallelA2ARequests_ResumeIndependentlyAndCompleteTurn()
    {
        using var user = ExternalAgentHarness.EnterUser();
        await using var server = await A2ATestAgentServer.StartAsync(
            new(ProtocolBindingNames.HttpJson, true, A2ARemoteAgentTurnRecoveryTests.InputRequiredHandler()),
            TestContext.Current.CancellationToken
        );
        await using var harness = await ExternalAgentHarness.CreateAsync(
            server,
            postgres: DurableTestConnections.PostgresConnectionString
        );
        var agentflowId = await CreateParallelAgentFlowAsync(harness);
        var turnId = await harness.StartTurnAsync("ask", agentId: agentflowId, runtimeType: AgentRuntimeType.Agentflow);

        var messages = await harness.ReadDurableMessagesAsync(turnId);
        var requests = messages
            .Where(AgwMessageClassifier.IsInteractionRequest)
            .Select(InteractionTestData.Read)
            .OfType<UserInputInteraction>()
            .ToArray();
        Assert.Equal(2, requests.Length);
        Assert.Equal(2, requests.Select(request => request.Source.ExecutionId).Distinct().Count());

        var status = await harness
            .Services.GetRequiredService<DurableExecutionCoordinator>()
            .GetStatusAsync(turnId, UserId, TestContext.Current.CancellationToken);
        Assert.Equal(DurableExecutionStatus.WaitingForHuman, status.Status);
        Assert.Equal(
            requests.Select(request => request.InteractionId).Order().ToArray(),
            status.PendingInteractions.Select(interaction => interaction.InteractionId).Order().ToArray()
        );

        var instances = await harness.QueryAsync(db =>
            db.DurableExecutionInstances.AsNoTracking()
                .Where(instance => instance.TurnId == turnId)
                .OrderBy(instance => instance.NodePath)
                .ToListAsync(TestContext.Current.CancellationToken)
        );
        Assert.Equal(["first-a2a", "second-a2a"], instances.Select(instance => instance.NodePath));
        Assert.All(instances, instance => Assert.Equal(DurableInstanceStatus.Open, instance.Status));
        Assert.Equal(
            instances.Select(instance => instance.Id).Order().ToArray(),
            requests.Select(request => request.Source.ExecutionId!.Value).Order().ToArray()
        );

        var requestsByPath = requests.ToDictionary(request =>
            instances.Single(instance => instance.Id == request.Source.ExecutionId!.Value).NodePath
        );
        var firstRequest = requestsByPath["first-a2a"];
        var secondRequest = requestsByPath["second-a2a"];
        var initialSendCount = server.Requests.Count(request => request.Method == "POST");
        Assert.Equal(2, initialSendCount);

        await SubmitReplyAsync(harness, turnId, firstRequest.InteractionId, "Paris");
        Assert.Equal(
            DurableExecutionStatus.Resuming,
            (
                await harness
                    .Services.GetRequiredService<DurableExecutionCoordinator>()
                    .GetStatusAsync(turnId, UserId, TestContext.Current.CancellationToken)
            ).Status
        );
        await RunNextSegmentAsync(harness, turnId);

        var waitingForSecond = await harness
            .Services.GetRequiredService<DurableExecutionCoordinator>()
            .GetStatusAsync(turnId, UserId, TestContext.Current.CancellationToken);
        Assert.Equal(DurableExecutionStatus.WaitingForHuman, waitingForSecond.Status);
        Assert.Equal(secondRequest.InteractionId, Assert.Single(waitingForSecond.PendingInteractions).InteractionId);
        var firstResumeInstances = await ReadInstancesAsync(harness, turnId);
        Assert.Equal(
            instances.Select(instance => instance.Id).Order().ToArray(),
            firstResumeInstances.Select(instance => instance.Id).Order().ToArray()
        );
        Assert.Equal(
            DurableInstanceStatus.Closed,
            Assert.Single(firstResumeInstances, instance => instance.NodePath == "first-a2a").Status
        );
        Assert.Equal(
            DurableInstanceStatus.Open,
            Assert.Single(firstResumeInstances, instance => instance.NodePath == "second-a2a").Status
        );
        Assert.Equal(initialSendCount + 1, server.Requests.Count(request => request.Method == "POST"));

        await SubmitReplyAsync(harness, turnId, secondRequest.InteractionId, "London");
        Assert.Equal(
            DurableExecutionStatus.Resuming,
            (
                await harness
                    .Services.GetRequiredService<DurableExecutionCoordinator>()
                    .GetStatusAsync(turnId, UserId, TestContext.Current.CancellationToken)
            ).Status
        );
        await RunNextSegmentAsync(harness, turnId);

        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(turnId)).Status);
        var completed = await harness
            .Services.GetRequiredService<DurableExecutionCoordinator>()
            .GetStatusAsync(turnId, UserId, TestContext.Current.CancellationToken);
        Assert.Equal(DurableExecutionStatus.Completed, completed.Status);
        Assert.Empty(completed.PendingInteractions);
        var completedInstances = await ReadInstancesAsync(harness, turnId);
        Assert.Equal(
            instances.Select(instance => instance.Id).Order().ToArray(),
            completedInstances.Select(instance => instance.Id).Order().ToArray()
        );
        Assert.All(completedInstances, instance => Assert.Equal(DurableInstanceStatus.Closed, instance.Status));
        Assert.Equal(initialSendCount + 2, server.Requests.Count(request => request.Method == "POST"));
    }

    private static async Task<Guid> CreateSingleAgentFlowAsync(ExternalAgentHarness harness)
    {
        var service = harness.Services.GetRequiredService<AgentflowAppService>();
        var definition = new AgentflowDefinition(
            [
                new AgentflowNode
                {
                    NodeId = "input",
                    Kind = AgentflowNodeKind.Input,
                    RoutingStrategy = AgentflowRoutingStrategy.FanOut,
                },
                new AgentflowNode
                {
                    NodeId = "a2a-node",
                    Kind = AgentflowNodeKind.Agent,
                    RelateId = harness.AgentId,
                    Name = "A2A",
                },
                new AgentflowNode { NodeId = "output", Kind = AgentflowNodeKind.Output },
            ],
            [
                new AgentflowEdge
                {
                    EdgeId = "input-a2a",
                    SourceNodeId = "input",
                    TargetNodeId = "a2a-node",
                },
                new AgentflowEdge
                {
                    EdgeId = "a2a-output",
                    SourceNodeId = "a2a-node",
                    TargetNodeId = "output",
                },
            ],
            []
        );
        var flow = await service.CreateAsync(
            "A2A reply recovery",
            null,
            definition,
            TestContext.Current.CancellationToken
        );
        await service.PublishAsync(flow.Id, 1, TestContext.Current.CancellationToken);
        return flow.Id;
    }

    private static async Task<Guid> CreateParallelAgentFlowAsync(ExternalAgentHarness harness)
    {
        var service = harness.Services.GetRequiredService<AgentflowAppService>();
        var definition = new AgentflowDefinition(
            [
                new AgentflowNode
                {
                    NodeId = "input",
                    Kind = AgentflowNodeKind.Input,
                    RoutingStrategy = AgentflowRoutingStrategy.FanOut,
                },
                new AgentflowNode
                {
                    NodeId = "first-a2a",
                    Kind = AgentflowNodeKind.Agent,
                    RelateId = harness.AgentId,
                },
                new AgentflowNode
                {
                    NodeId = "second-a2a",
                    Kind = AgentflowNodeKind.Agent,
                    RelateId = harness.AgentId,
                },
                new AgentflowNode { NodeId = "output", Kind = AgentflowNodeKind.Output },
            ],
            [
                new AgentflowEdge
                {
                    EdgeId = "input-first",
                    SourceNodeId = "input",
                    TargetNodeId = "first-a2a",
                },
                new AgentflowEdge
                {
                    EdgeId = "input-second",
                    SourceNodeId = "input",
                    TargetNodeId = "second-a2a",
                },
                new AgentflowEdge
                {
                    EdgeId = "first-output",
                    SourceNodeId = "first-a2a",
                    TargetNodeId = "output",
                    IsFanInBarrier = true,
                },
                new AgentflowEdge
                {
                    EdgeId = "second-output",
                    SourceNodeId = "second-a2a",
                    TargetNodeId = "output",
                    IsFanInBarrier = true,
                },
            ],
            []
        );
        var flow = await service.CreateAsync(
            "Parallel A2A replies",
            null,
            definition,
            TestContext.Current.CancellationToken
        );
        await service.PublishAsync(flow.Id, 1, TestContext.Current.CancellationToken);
        return flow.Id;
    }

    private static async Task RunNextSegmentAsync(ExternalAgentHarness harness, Guid turnId)
    {
        var leases = harness.Services.GetRequiredService<IDurableExecutionLeases>();
        var lease = await leases.TryClaimAsync(
            turnId,
            "agentflow-a2a-reply-test",
            LeaseDuration,
            TestContext.Current.CancellationToken
        );
        Assert.NotNull(lease);
        await harness
            .Services.GetRequiredService<DurableExecutionCoordinator>()
            .RunLeasedSegmentAsync(lease, TestContext.Current.CancellationToken);
    }

    private static Task SubmitReplyAsync(
        ExternalAgentHarness harness,
        Guid turnId,
        string interactionId,
        string reply
    ) =>
        harness
            .Services.GetRequiredService<DurableExecutionCoordinator>()
            .SubmitHumanResponseAsync(
                new(
                    turnId,
                    new UserInputResponse
                    {
                        InteractionId = interactionId,
                        Cancelled = false,
                        ResponseData = JsonSerializer.SerializeToElement(
                            new { input = TurnPersistenceTestKit.CreateInput(reply) }
                        ),
                    }
                ),
                UserId,
                TestContext.Current.CancellationToken
            );

    private static Task<List<DurableExecutionInstanceRecord>> ReadInstancesAsync(
        ExternalAgentHarness harness,
        Guid turnId
    ) =>
        harness.QueryAsync(db =>
            db.DurableExecutionInstances.AsNoTracking()
                .Where(instance => instance.TurnId == turnId)
                .OrderBy(instance => instance.NodePath)
                .ToListAsync(TestContext.Current.CancellationToken)
        );
}
