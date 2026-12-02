using Agw.Agents.Contracts.Execution;
using Agw.Agents.Execution.Diagnostics;
using Agw.Agents.Execution.Steering;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Runtime;

namespace Agw.Agents.Tests;

public sealed class SteerMetricsTests
{
    [Fact]
    public async Task RecordTerminal_InProcessAgentflowSteer_RecordsEngineOutcomeRuntimeAndLatency()
    {
        var sink = new InteractionTestSink();
        var context = ExecutionTestScopes.Context(runtimeType: AgentRuntimeType.Agentflow);
        var parent = ExecutionTestScopes.Scope(context, sink);
        var node = new AgentflowNodeExecution(context.TurnTargetId, "a2a-node", "A2A", 0, "provider-scope")
        {
            ExecutionId = Guid.CreateVersion7(),
            NodePath = "a2a-node",
        };
        var scope = parent.CreateNodeScope(node, Guid.CreateVersion7(), EngineKind.A2A);
        var inbox = new SteerInbox(maxPending: 2);
        scope.BindSteers(inbox);
        using var listener = new SteerMetricTestListener();

        var deliveredId = Guid.CreateVersion7();
        Assert.Equal(
            SteerOfferResult.Accepted,
            inbox.Offer(deliveredId, TurnPersistenceTestKit.CreateInput("delivered"))
        );
        await SteerDelivery.DeliverAsync(scope, inbox.TakePending(), TestContext.Current.CancellationToken);

        static bool HasLabels(IReadOnlyDictionary<string, string?> tags, string outcome) =>
            tags["engine"] == "a2a" && tags["outcome"] == outcome && tags["runtime_type"] == "agentflow";

        var deliveredTotal = Assert.Single(listener.Totals);
        Assert.Equal(SteerMetrics.SteerTotalName, deliveredTotal.Name);
        Assert.Equal("a2a", deliveredTotal.Tags["engine"]);
        Assert.Equal("delivered", deliveredTotal.Tags["outcome"]);
        Assert.Equal("agentflow", deliveredTotal.Tags["runtime_type"]);
        Assert.Contains(
            listener.PendingDurations,
            measurement =>
                measurement.Name == SteerMetrics.PendingDurationName
                && HasLabels(measurement.Tags, "delivered")
                && measurement.Value >= 0
        );

        var returnedId = Guid.CreateVersion7();
        Assert.Equal(
            SteerOfferResult.Accepted,
            inbox.Offer(returnedId, TurnPersistenceTestKit.CreateInput("returned"))
        );
        await SteerDelivery.ReturnAsync(scope, inbox.Close(), Agw.Agents.Contracts.Messages.AgwTurnStatus.Completed);

        Assert.Contains(
            listener.Totals,
            measurement => measurement.Name == SteerMetrics.SteerTotalName && HasLabels(measurement.Tags, "returned")
        );
        Assert.Contains(
            listener.PendingDurations,
            measurement =>
                measurement.Name == SteerMetrics.PendingDurationName
                && HasLabels(measurement.Tags, "returned")
                && measurement.Value >= 0
        );
    }
}
