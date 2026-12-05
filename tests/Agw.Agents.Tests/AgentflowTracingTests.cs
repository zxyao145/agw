using System.Diagnostics;
using System.Globalization;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Diagnostics;
using Agw.Shared.Exceptions;
using Agw.Testing;

namespace Agw.Agents.Tests;

/// <summary>
/// Agentflow Turn 的链路追踪：Segment span 共用 Turn 的 trace，Superstep span 与节点 span 的父子关系。
/// Agentflow turn tracing: segment spans share the turn's trace, and the parentage of superstep and node spans.
/// </summary>
public partial class AgentflowTurnExecutorTests
{
    [Fact]
    public async Task ExecuteDurableSegmentAsync_TwoSegments_ShareTraceAndRootParent()
    {
        await using var database = await RuntimeCheckpointDatabase.CreateAsync();
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.Agent, AgentflowNodeKind.HumanGate, AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            checkpointStore: database.Checkpoints
        );
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);
        var manifest = (await database.SeedAsync(fixture)) with { TraceParent = AgwTelemetry.FormatTraceParent(root) };
        var sink = new RecordingSegmentSink();
        var waiting = await fixture.Service.ExecuteDurableSegmentInScopeAsync(
            manifest,
            new(manifest.TurnId, 0, [], null),
            sink,
            TestContext.Current.CancellationToken
        );
        var request = Assert.Single(waiting.PendingInteractions);

        await fixture.Service.ExecuteDurableSegmentInScopeAsync(
            manifest,
            new(manifest.TurnId, 1, [CreateResponse(manifest, request, true)], waiting.Checkpoint),
            sink,
            TestContext.Current.CancellationToken
        );

        var segments = capture
            .Spans.Where(span => span.OperationName == "invoke_workflow")
            .OrderBy(span => span.GetTagItem(AgwTelemetry.Attributes.SegmentIndex))
            .ToArray();
        Assert.Equal(2, segments.Length);
        Assert.All(segments, segment => Assert.Equal(root.SpanId, segment.ParentSpanId));
        Assert.All(segments, segment => Assert.Equal($"invoke_workflow {fixture.Flow.Name}", segment.DisplayName));
        Assert.Equal([0, 1], segments.Select(segment => segment.GetTagItem(AgwTelemetry.Attributes.SegmentIndex)));
        Assert.Equal(
            ["waiting_for_human", "completed"],
            segments.Select(segment => segment.GetTagItem(AgwTelemetry.Attributes.SegmentOutcome))
        );
    }

    [Fact]
    public async Task ExecuteDurableSegmentAsync_HumanGateAnsweredOnResume_RecordsRequestedAndAnsweredEvents()
    {
        await using var database = await RuntimeCheckpointDatabase.CreateAsync();
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.Agent, AgentflowNodeKind.HumanGate, AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            checkpointStore: database.Checkpoints
        );
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);
        var manifest = (await database.SeedAsync(fixture)) with { TraceParent = AgwTelemetry.FormatTraceParent(root) };
        var sink = new RecordingSegmentSink();
        var waiting = await fixture.Service.ExecuteDurableSegmentInScopeAsync(
            manifest,
            new(manifest.TurnId, 0, [], null),
            sink,
            TestContext.Current.CancellationToken
        );
        var request = Assert.Single(waiting.PendingInteractions);

        await fixture.Service.ExecuteDurableSegmentInScopeAsync(
            manifest,
            new(manifest.TurnId, 1, [CreateResponse(manifest, request, true)], waiting.Checkpoint),
            sink,
            TestContext.Current.CancellationToken
        );

        var segments = capture
            .Spans.Where(span => span.OperationName == "invoke_workflow")
            .OrderBy(span => span.GetTagItem(AgwTelemetry.Attributes.SegmentIndex))
            .ToArray();
        var requested = Assert.Single(
            segments[0].Events,
            item => item.Name == AgwTelemetry.Events.HumanInteractionRequested
        );
        Assert.Equal([request.InteractionId], EventTag(requested, AgwTelemetry.Attributes.InteractionIds));
        Assert.Equal(["workflow-gate"], EventTag(requested, AgwTelemetry.Attributes.InteractionKinds));
        var answered = Assert.Single(
            segments[1].Events,
            item => item.Name == AgwTelemetry.Events.HumanInteractionAnswered
        );
        Assert.Equal([request.InteractionId], EventTag(answered, AgwTelemetry.Attributes.InteractionIds));
    }

    [Fact]
    public async Task ExecuteStreamingAsync_WorkflowError_SegmentOutcomeFailed()
    {
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            _ => new ScriptedAgent([], fail: true)
        );
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);

        await DrainAsync(
            fixture.Service.ExecuteStreamingAsync(fixture.Flow.Id, "input", TestContext.Current.CancellationToken)
        );

        var segment = Assert.Single(capture.Spans, span => span.OperationName == "invoke_workflow");
        Assert.Equal("failed", segment.GetTagItem(AgwTelemetry.Attributes.SegmentOutcome));
        Assert.Equal(ActivityStatusCode.Error, segment.Status);
        Assert.Equal(
            ErrorCodes.AgentExecutionFailed.Code.ToString(CultureInfo.InvariantCulture),
            segment.GetTagItem(AgwTelemetry.Attributes.ErrorType)
        );
    }

    [Fact]
    public async Task ExecuteStreamingAsync_InterruptedAtHumanGate_SegmentOutcomeCancelled()
    {
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.HumanGate, AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            _ => new ScriptedAgent(["done"])
        );
        fixture.Nodes[0].ConfigJson =
            """{"humanPrompt":"Approve","choices":[{"choiceId":"choice-1","label":"Approve"}]}""";
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);
        using var interrupt = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);

        await DrainAsync(
            fixture.Service.ExecuteStreamingAsync(
                fixture.Flow.Id,
                "input",
                interrupt.Token,
                interactionHandler: new InterruptingHandler(interrupt)
            )
        );

        var segment = Assert.Single(capture.Spans, span => span.OperationName == "invoke_workflow");
        Assert.Equal("cancelled", segment.GetTagItem(AgwTelemetry.Attributes.SegmentOutcome));
    }

    [Fact]
    public async Task ExecuteStreamingAsync_HumanGateApproved_GateSpanUnderSuperstep()
    {
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.HumanGate, AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            _ => new ScriptedAgent(["done"])
        );
        fixture.Nodes[0].ConfigJson =
            """{"humanPrompt":"Approve","choices":[{"choiceId":"choice-1","label":"Approve"}]}""";
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);

        await DrainAsync(
            fixture.Service.ExecuteStreamingAsync(
                fixture.Flow.Id,
                "input",
                TestContext.Current.CancellationToken,
                interactionHandler: new FixedApprovalHandler(true, "ok")
            )
        );

        var segment = Assert.Single(capture.Spans, span => span.OperationName == "invoke_workflow");
        var gate = Assert.Single(capture.Spans, span => span.OperationName == "agentflow.node node-0");
        var gateParent = ParentSuperstep(capture, gate);
        Assert.Equal(segment.SpanId, gateParent.ParentSpanId);
        Assert.Equal(segment.SpanId, ParentSuperstep(capture, NodeSpan(capture, "node-1")).ParentSpanId);
    }

    [Fact]
    public async Task RunAsync_TwoSerialNodes_NodeSpansUnderSuperstepSpans()
    {
        var fixture = CreateCharacterizationFixture([
            AgentflowNodeKind.Agent,
            AgentflowNodeKind.Agent,
            AgentflowNodeKind.Output,
        ]);
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);

        await DrainAsync(
            fixture.Service.ExecuteStreamingAsync(fixture.Flow.Id, "input", TestContext.Current.CancellationToken)
        );

        var segment = Assert.Single(capture.Spans, span => span.OperationName == "invoke_workflow");
        var first = NodeSpan(capture, "node-0");
        var second = NodeSpan(capture, "node-1");
        var firstSuperstep = ParentSuperstep(capture, first);
        var secondSuperstep = ParentSuperstep(capture, second);
        Assert.Equal(segment.SpanId, firstSuperstep.ParentSpanId);
        Assert.Equal(segment.SpanId, secondSuperstep.ParentSpanId);
        Assert.True(StepIndex(firstSuperstep) < StepIndex(secondSuperstep));
        var stepCount = fixture.Service.LastScope!.Outcome!.StepCount;
        Assert.All(
            capture.Spans.Where(span => span.OperationName == "superstep"),
            superstep => Assert.True(StepIndex(superstep) <= stepCount)
        );
        Assert.Equal($"superstep {StepIndex(firstSuperstep)}", firstSuperstep.DisplayName);
    }

    [Fact]
    public async Task RunAsync_ParallelNodes_ShareSuperstepSpan()
    {
        var fixture = CreateCharacterizationFixture([
            AgentflowNodeKind.Agent,
            AgentflowNodeKind.Agent,
            AgentflowNodeKind.Agent,
            AgentflowNodeKind.Output,
        ]);
        fixture.Edges.Remove(fixture.Edges.Queryable.Single(edge => edge.EdgeId == "edge-1"));
        await fixture.Edges.AddAsync(
            new AgentflowEdge
            {
                AgentflowId = fixture.Flow.Id,
                AgentflowRevision = AgentflowTurnTestHost.FirstRevision.RootRevision,
                EdgeId = "parallel-second",
                SourceNodeId = "node-0",
                TargetNodeId = "node-2",
            }
        );
        await fixture.Edges.AddAsync(
            new AgentflowEdge
            {
                AgentflowId = fixture.Flow.Id,
                AgentflowRevision = AgentflowTurnTestHost.FirstRevision.RootRevision,
                EdgeId = "parallel-first-output",
                SourceNodeId = "node-1",
                TargetNodeId = "node-3",
            }
        );
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);

        await DrainAsync(
            fixture.Service.ExecuteStreamingAsync(fixture.Flow.Id, "input", TestContext.Current.CancellationToken)
        );

        var superstep = ParentSuperstep(capture, NodeSpan(capture, "node-1"));
        Assert.Equal(superstep.SpanId, NodeSpan(capture, "node-2").ParentSpanId);
        Assert.Single(
            capture.Spans,
            span => span.OperationName == "superstep" && StepIndex(span) == StepIndex(superstep)
        );
    }

    private static Activity NodeSpan(SpanCapture capture, string nodeId) =>
        Assert.Single(
            capture.Spans,
            span =>
                span.OperationName == "invoke_agent"
                && span.GetTagItem(AgwTelemetry.Attributes.NodeId) as string == nodeId
        );

    private static Activity ParentSuperstep(SpanCapture capture, Activity node)
    {
        var parent = Assert.Single(capture.Spans, span => span.SpanId == node.ParentSpanId);
        Assert.Equal("superstep", parent.OperationName);
        return parent;
    }

    private static int StepIndex(Activity span) =>
        Assert.IsType<int>(span.GetTagItem(AgwTelemetry.Attributes.StepIndex));

    private static string[] EventTag(ActivityEvent item, string key) =>
        Assert.IsType<string[]>(item.Tags.Single(tag => tag.Key == key).Value);

    /// <summary>
    /// 收到请求时中断 Turn，然后等待到取消，与用户在人工审批处中断相同。
    /// Interrupts the turn when the request arrives and then waits until cancelled, as when the user interrupts at a human gate.
    /// </summary>
    private sealed class InterruptingHandler : IInteractionHandler
    {
        private readonly CancellationTokenSource _interrupt;

        public InterruptingHandler(CancellationTokenSource interrupt)
        {
            _interrupt = interrupt;
        }

        public async ValueTask<InteractionResolution> ResolveAsync(
            InteractionRequest request,
            CancellationToken cancellationToken
        )
        {
            await _interrupt.CancelAsync();
            await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
            return new InteractionResolution.Resolved(InteractionTestData.Decision(request, true));
        }
    }

    private static async Task DrainAsync<T>(IAsyncEnumerable<T> source)
    {
        await foreach (var _ in source) { }
    }
}
