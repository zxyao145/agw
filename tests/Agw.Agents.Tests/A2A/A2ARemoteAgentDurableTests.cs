using global::A2A;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Execution.Runtimes.Contracts;
using Agw.Agents.Execution.Runtimes.Durable;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Data.Entities.Projects;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using static Agw.Agents.Tests.A2A.A2ARemoteAgentStreamingTests;
using static Agw.Agents.Tests.A2A.A2ARemoteAgentTurnRecoveryTests;

namespace Agw.Agents.Tests.A2A;

public sealed class A2ARemoteAgentDurableTests
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    public static bool PostgresEnabled => DurableTestConnections.PostgresConnectionString is not null;

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires the isolated PostgreSQL test database.")]
    [Trait("Category", "Postgres")]
    public async Task RunAgentSegment_A2AAgent_CompletesInOneSegment()
    {
        using var user = ExternalAgentHarness.EnterUser();
        await using var server = await StartAsync(ScriptedAgentHandler.Echo());
        await using var harness = await ExternalAgentHarness.CreateAsync(
            server,
            postgres: DurableTestConnections.PostgresConnectionString
        );

        var turn = await harness.RunTurnAsync("distributed");

        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(turn)).Status);
        var execution = await harness.QueryAsync(db =>
            db.DurableExecutions.AsNoTracking()
                .SingleAsync(row => row.Id == turn, TestContext.Current.CancellationToken)
        );
        Assert.Equal(DurableExecutionStatus.Completed, execution.Status);
        Assert.Equal(0, execution.SegmentIndex);
        Assert.Contains(
            await harness.ReadDurableMessagesAsync(turn),
            message =>
                A2ARemoteAgentExecutionTests.IsResult(message)
                && A2ARemoteAgentExecutionTests.HasText(message, "distributed")
        );
        Assert.NotNull((await harness.ReadSessionAsync()).ContextId);
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires the isolated PostgreSQL test database.")]
    [Trait("Category", "Postgres")]
    public async Task RunAgentSegment_CancelledA2AReply_CompletesAndCancelsRemoteTask()
    {
        using var user = ExternalAgentHarness.EnterUser();
        await using var server = await StartAsync(A2ARemoteAgentTurnRecoveryTests.InputRequiredHandler());
        await using var harness = await ExternalAgentHarness.CreateAsync(
            server,
            postgres: DurableTestConnections.PostgresConnectionString
        );
        var turn = await harness.StartTurnAsync("ask");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(10));
        UserInputInteraction? interaction = null;
        while (interaction == null)
        {
            interaction = (await harness.ReadDurableMessagesAsync(turn))
                .Where(AgwMessageClassifier.IsInteractionRequest)
                .Select(InteractionTestData.Read)
                .OfType<UserInputInteraction>()
                .SingleOrDefault();
            if (interaction == null)
                await Task.Delay(TimeSpan.FromMilliseconds(25), timeout.Token);
        }
        var waiting = await harness.ReadSessionAsync();
        Assert.Equal(TaskState.InputRequired, waiting.TaskState);
        var coordinator = harness.Services.GetRequiredService<DurableExecutionCoordinator>();
        await coordinator.SubmitHumanResponseAsync(
            new(turn, new UserInputResponse { InteractionId = interaction.InteractionId, Cancelled = true }),
            ExternalAgentHarness.UserId,
            Ct
        );
        Assert.Equal(
            DurableExecutionStatus.Resuming,
            (await coordinator.GetStatusAsync(turn, ExternalAgentHarness.UserId, Ct)).Status
        );
        await RunNextSegmentAsync(harness, turn);

        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(turn)).Status);
        var canceled = await harness.ReadSessionAsync();
        Assert.Equal(TaskState.Canceled, canceled.TaskState);
        Assert.Null(canceled.ReplyRecord);
        Assert.Equal(waiting.TaskId, Assert.Single(server.CanceledTaskIds));
    }

    private static async Task RunNextSegmentAsync(ExternalAgentHarness harness, Guid turnId)
    {
        var lease = await harness
            .Services.GetRequiredService<IDurableExecutionLeases>()
            .TryClaimAsync(turnId, "a2a-reply-cancel-test", TimeSpan.FromSeconds(30), Ct);
        Assert.NotNull(lease);
        await harness.Services.GetRequiredService<DurableExecutionCoordinator>().RunLeasedSegmentAsync(lease, Ct);
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires the isolated PostgreSQL test database.")]
    [Trait("Category", "Postgres")]
    public async Task RunAgentSegment_CodexAgent_StillRejected()
    {
        using var user = ExternalAgentHarness.EnterUser();
        await using var server = await StartAsync(ScriptedAgentHandler.Echo());
        await using var harness = await ExternalAgentHarness.CreateAsync(
            server,
            postgres: DurableTestConnections.PostgresConnectionString
        );
        var agentId = Guid.CreateVersion7();
        await harness.QueryAsync(db =>
        {
            db.Agents.Add(
                new Agent
                {
                    Id = agentId,
                    Name = "codex",
                    Type = AgentType.External,
                    ExternalAgentKind = EngineKind.Codex,
                    Extra = "{}",
                }
            );
            return db.SaveChangesAsync(TestContext.Current.CancellationToken);
        });

        var turn = await harness.RunTurnAsync("distributed", agentId);

        Assert.Equal(ProjectConversationTurnStatus.Failed, (await harness.ReadTurnAsync(turn)).Status);
        Assert.Contains(
            (await harness.ReadDurableMessagesAsync(turn))
                .SelectMany(message => message.Contents)
                .OfType<AgwErrorContent>(),
            error =>
                error.Content.Contains(
                    "Distributed execution supports System Agents, A2A Agents and ACP Agents.",
                    StringComparison.Ordinal
                )
        );
    }
}
