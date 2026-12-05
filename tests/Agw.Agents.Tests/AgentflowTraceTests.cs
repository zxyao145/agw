using System.Collections.Concurrent;
using System.Diagnostics;
using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Diagnostics;
using Microsoft.Extensions.Logging.Abstractions;

namespace Agw.Agents.Tests;

[CollectionDefinition(Name, DisableParallelization = true)]
public sealed class AgentflowExecutionTraceTestCollection
{
    public const string Name = "Agentflow execution trace";
}

internal sealed class AgentflowActivityCapture : IDisposable
{
    private readonly ConcurrentQueue<Activity> _activities = new();
    private readonly ActivityListener _listener;

    public AgentflowActivityCapture()
    {
        _listener = new ActivityListener
        {
            ShouldListenTo = source => source.Name == AgwTelemetry.AgentflowExecutionSourceName,
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllDataAndRecorded,
            SampleUsingParentId = (ref ActivityCreationOptions<string> _) => ActivitySamplingResult.AllDataAndRecorded,
            ActivityStopped = _activities.Enqueue,
        };
        ActivitySource.AddActivityListener(_listener);
    }

    public IReadOnlyList<Activity> ForAgentflow(Guid agentflowId) =>
        _activities
            .Where(activity =>
                activity.GetTagItem(AgwTelemetry.Attributes.AgentflowId) is string id && id == agentflowId.ToString()
            )
            .ToArray();

    public void Dispose() => _listener.Dispose();
}

public partial class AgentflowTurnExecutorTests
{
    [Fact]
    public async Task ExecuteStreamingAsync_AgentNode_EmitsActivityWithCapturedInput()
    {
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            _ => new ScriptedAgent(["answer"])
        );
        using var activities = new AgentflowActivityCapture();

        await CollectAsync(
            fixture.Service.ExecuteStreamingAsync(
                fixture.Flow.Id,
                "workflow input",
                TestContext.Current.CancellationToken
            )
        );

        var activity = Assert.Single(activities.ForAgentflow(fixture.Flow.Id));
        Assert.Equal(AgwTelemetry.AgentflowExecutionSourceName, activity.Source.Name);
        Assert.Equal("invoke_agent", activity.OperationName);
        Assert.Equal(ActivityKind.Internal, activity.Kind);
        Assert.Equal("node-0", activity.GetTagItem(AgwTelemetry.Attributes.NodeId));
        Assert.Equal("Agent", activity.GetTagItem(AgwTelemetry.Attributes.NodeKind));
        Assert.Equal("succeeded", activity.GetTagItem(AgwTelemetry.Attributes.NodeStatus));
        Assert.Equal(ActivityStatusCode.Ok, activity.Status);
        Assert.Contains(
            "workflow input",
            Assert.IsType<string>(activity.GetTagItem(AgwTelemetry.Attributes.InputMessages)),
            StringComparison.Ordinal
        );
        Assert.Contains(
            "answer",
            Assert.IsType<string>(activity.GetTagItem(AgwTelemetry.Attributes.OutputMessages)),
            StringComparison.Ordinal
        );
    }

    [Fact]
    public async Task ExecuteStreamingAsync_CaptureMessageContentDisabled_EmitsNoMessageAttributes()
    {
        var agentflow = new Agentflow
        {
            Id = Guid.CreateVersion7(),
            Name = "no-message-capture",
            CreateBy = "tester",
        };
        var agentId = Guid.CreateVersion7();
        var nodes = new[]
        {
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "agent",
                Kind = AgentflowNodeKind.Agent,
                RelateId = agentId,
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "output",
                Kind = AgentflowNodeKind.Output,
            },
        };
        var edges = new[]
        {
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "agent-output",
                SourceNodeId = "agent",
                TargetNodeId = "output",
            },
        };
        var service = CreateTestHost(
            NullLogger<AgentflowCheckpointSupport>.Instance,
            new TestRepository<Agentflow>([agentflow], item => item.Id),
            new TestRepository<AgentflowNode>(nodes, item => (item.AgentflowId, item.NodeId)),
            new TestRepository<AgentflowEdge>(edges, item => (item.AgentflowId, item.EdgeId)),
            new StubAgentRuntimeFactory(agentId),
            new StubProviderSessionState(),
            new RecordingSummaryService(),
            captureMessageContent: false
        );
        using var activities = new AgentflowActivityCapture();

        await CollectAsync(
            service.ExecuteStreamingAsync(agentflow.Id, "sensitive input", TestContext.Current.CancellationToken)
        );

        var activity = Assert.Single(activities.ForAgentflow(agentflow.Id));
        Assert.Null(activity.GetTagItem(AgwTelemetry.Attributes.InputMessages));
        Assert.Null(activity.GetTagItem(AgwTelemetry.Attributes.OutputMessages));
    }

    [Fact]
    public async Task ExecuteStreamingAsync_HumanGateRejected_EmitsRejectedActivityWithoutAgentOutput()
    {
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.HumanGate, AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            _ => new ScriptedAgent(["must not run"])
        );
        using var activities = new AgentflowActivityCapture();

        var messages = await CollectAsync(
            fixture.Service.ExecuteStreamingAsync(
                fixture.Flow.Id,
                "review input",
                TestContext.Current.CancellationToken,
                interactionHandler: new RejectedApprovalHandler()
            )
        );

        var activity = Assert.Single(activities.ForAgentflow(fixture.Flow.Id));
        Assert.Equal("node-0", activity.GetTagItem(AgwTelemetry.Attributes.NodeId));
        Assert.Equal("rejected", activity.GetTagItem(AgwTelemetry.Attributes.NodeStatus));
        Assert.Equal(ActivityStatusCode.Ok, activity.Status);
        Assert.DoesNotContain(
            messages,
            message => message.Contents.OfType<AgwTextContent>().Any(content => content.Content == "must not run")
        );
    }

    private sealed class RejectedApprovalHandler : IInteractionHandler
    {
        public ValueTask<InteractionResolution> ResolveAsync(
            InteractionRequest request,
            CancellationToken cancellationToken
        ) =>
            ValueTask.FromResult<InteractionResolution>(
                new InteractionResolution.Resolved(InteractionTestData.Decision(request, approved: false))
            );
    }
}
