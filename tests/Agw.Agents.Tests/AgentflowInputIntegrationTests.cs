using System.Collections.Concurrent;
using System.Text.Json;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Execution.Inbound.Connections;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Runtimes.Durable;
using Agw.Agents.Execution.Runtimes.Durable.Contracts;
using Agw.Agents.Execution.Turns;
using Agw.Agents.Tests.A2A;
using Agw.Projects.Contracts.Execution;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Data.Entities.Projects;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using static Agw.Agents.Tests.A2A.A2ARemoteAgentExecutionTests;
using static Agw.Agents.Tests.A2A.A2ARemoteAgentStreamingTests;

namespace Agw.Agents.Tests;

public sealed partial class AgentflowConsistencyAcceptanceTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    [Trait("Category", "Postgres")]
    public async Task CommitResultAsync_AnswerArrivesAfterWorkflowWaitCheck_ResumesInSameSegment(bool takeover)
    {
        var postgres = DurableTestConnections.PostgresConnectionString;
        Assert.SkipWhen(postgres is null, "Requires the isolated PostgreSQL test database.");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(40));
        var token = timeout.Token;
        using var user = ExternalAgentHarness.EnterUser();
        await using var endpoint = await StartAsync(A2ARemoteAgentTurnRecoveryTests.InputRequiredHandler());
        await using var harness = await ExternalAgentHarness.CreateAsync(endpoint, postgres: postgres);
        var flowId = await CreateFlowAsync(harness.Services, harness.AgentId, "node", token);
        var accepted = await harness
            .Services.GetRequiredService<TurnAcceptanceService>()
            .AcceptAsync(
                new TurnAcceptanceRequest(
                    ExternalAgentHarness.UserId,
                    null,
                    new ExecutionTarget(flowId, AgentRuntimeType.Agentflow),
                    harness.ConversationId,
                    TurnPersistenceTestKit.CreateInput("ask"),
                    TurnPersistenceTestKit.CreateSettings(harness.ProjectId, harness.ConversationId),
                    Stream: true
                ),
                token
            );
        var turnId = accepted.Request.TurnId;
        var coordinator = harness.Services.GetRequiredService<DurableExecutionCoordinator>();
        var leases = harness.Services.GetRequiredService<IDurableExecutionLeases>();
        var lease = Assert.IsType<DurableLease>(
            await leases.TryClaimAsync(turnId, "late-answer-worker", TimeSpan.FromSeconds(30), token)
        );
        var guard = leases.CreateGuard(lease, timeout);
        var initial = await guard.RunAsync(
            (services, cancellationToken) =>
                services.GetRequiredService<DurableExecutionStore>().GetAsync(turnId, cancellationToken),
            token
        );
        var boundary = await coordinator.ExecuteSegmentAsync(initial, lease, guard, token);
        Assert.Equal(DurableExecutionSegmentStatus.WaitingForHuman, boundary.Status);
        var request = Assert.IsType<UserInputInteraction>(Assert.Single(boundary.PendingInteractions));
        await coordinator.SubmitHumanResponseAsync(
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
            ExternalAgentHarness.UserId,
            token
        );

        var continuation = await coordinator.CommitResultAsync(
            initial,
            lease,
            guard,
            boundary,
            failureReported: true,
            token
        );

        Assert.NotNull(continuation);
        Assert.Equal(DurableExecutionStatus.Running, continuation.Status);
        Assert.Equal(initial.SegmentIndex, continuation.SegmentIndex);
        Assert.Equal(
            request.InteractionId,
            Assert.Single(continuation.CreateSegmentInput().ResolvedInteractions).Request.InteractionId
        );
        Assert.Null(await leases.TryClaimAsync(turnId, "another-worker", TimeSpan.FromSeconds(30), token));
        var continuationLease = lease;
        if (takeover)
        {
            Assert.True(await leases.RenewAsync(lease, TimeSpan.FromSeconds(1), token));
            while (!(await leases.GetClaimableAsync(10, token)).Contains(turnId))
                await Task.Delay(TimeSpan.FromMilliseconds(100), token);
            continuationLease = Assert.IsType<DurableLease>(
                await leases.TryClaimAsync(turnId, "another-worker", TimeSpan.FromSeconds(30), token)
            );
            Assert.Equal(lease.Epoch + 1, continuationLease.Epoch);
        }
        await coordinator.RunLeasedSegmentAsync(continuationLease, token);
        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(turnId)).Status);
        var sends = endpoint
            .Requests.Where(item => item.PathAndQuery.EndsWith("/message:stream", StringComparison.Ordinal))
            .ToArray();
        Assert.Equal(2, sends.Length);
        Assert.NotNull(A2ARemoteAgentTestClient.ReadInput(sends[1]).TaskId);
        Assert.Equal(
            initial.SegmentIndex,
            await harness.QueryAsync(db =>
                db.DurableExecutions.Where(row => row.Id == turnId).Select(row => row.SegmentIndex).SingleAsync(token)
            )
        );
    }

    [Fact]
    [Trait("Category", "Postgres")]
    public async Task ExecuteDurableSegmentAsync_CustomInput_UsesNodeIdentityAcrossEveryResume()
    {
        var postgres = DurableTestConnections.PostgresConnectionString;
        Assert.SkipWhen(postgres is null, "Requires the isolated PostgreSQL test database.");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(40));
        var token = timeout.Token;
        using var user = ExternalAgentHarness.EnterUser();
        await using var endpoint = await StartAsync(ScriptedAgentHandler.Echo());
        await using var harness = await ExternalAgentHarness.CreateAsync(endpoint, postgres: postgres);
        var requests = new ConcurrentQueue<JsonElement>();
        await using var model = await StartQuestionModelAsync(requests, token, sequential: true);
        var agentId = await CreateQuestionAgentAsync(harness, model.Urls.Single(), token);
        var flowId = await CreateFlowAsync(harness.Services, agentId, "node", token);
        var turnId = await harness.StartTurnAsync(
            "ask two questions in order",
            agentId: flowId,
            runtimeType: AgentRuntimeType.Agentflow
        );
        var coordinator = harness.Services.GetRequiredService<DurableExecutionCoordinator>();
        var leases = harness.Services.GetRequiredService<IDurableExecutionLeases>();

        var first = await ReadQuestionAsync("question-color");
        Assert.Equal("agent", first.Source.NodePath);
        Assert.NotNull(first.Source.ExecutionId);
        Assert.Single(requests);
        await AnswerAndResumeAsync(first, "Color?", "Blue");

        var second = await ReadQuestionAsync("question-shape");
        Assert.Equal("agent", second.Source.NodePath);
        Assert.Equal(first.Source.ExecutionId, second.Source.ExecutionId);
        Assert.NotEqual(first.InteractionId, second.InteractionId);
        Assert.Equal(2, requests.Count);
        await AnswerAndResumeAsync(second, "Shape?", "Square");

        var turn = await harness.ReadTurnAsync(turnId);
        var messages = await harness.ReadDurableMessagesAsync(turnId);
        Assert.Equal(ProjectConversationTurnStatus.Completed, turn.Status);
        Assert.Contains(messages, message => HasText(message, "Both answers received."));
        var final = Assert.Single(requests.Skip(2));
        var toolResults = final
            .GetProperty("messages")
            .EnumerateArray()
            .Where(message => message.GetProperty("role").GetString() == "tool")
            .ToArray();
        Assert.Equal(2, toolResults.Length);
        Assert.Contains(toolResults, message => message.GetRawText().Contains("Blue", StringComparison.Ordinal));
        Assert.Contains(toolResults, message => message.GetRawText().Contains("Square", StringComparison.Ordinal));

        async Task<UserInputInteraction> ReadQuestionAsync(string callId)
        {
            Assert.Equal(
                DurableExecutionStatus.WaitingForHuman,
                (await coordinator.GetStatusAsync(turnId, ExternalAgentHarness.UserId, token)).Status
            );
            var messages = await harness.ReadDurableMessagesAsync(turnId);
            return Assert.Single(
                messages
                    .Where(AgwMessageClassifier.IsInteractionRequest)
                    .Select(InteractionTestData.Read)
                    .OfType<UserInputInteraction>(),
                request => request.Source.CallId == callId
            );
        }

        async Task AnswerAndResumeAsync(UserInputInteraction request, string question, string answer)
        {
            var response = new UserInputResponse
            {
                InteractionId = request.InteractionId,
                Cancelled = false,
                ResponseData = JsonSerializer.SerializeToElement(
                    new { answers = new Dictionary<string, string> { [question] = answer } }
                ),
            };
            await coordinator.SubmitHumanResponseAsync(new(turnId, response), ExternalAgentHarness.UserId, token);
            var lease = await leases.TryClaimAsync(turnId, "question-resume", TimeSpan.FromSeconds(30), token);
            Assert.NotNull(lease);
            await coordinator.RunLeasedSegmentAsync(lease, token);
        }
    }
}
