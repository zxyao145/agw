using System.Diagnostics;
using Agw.Agents.Execution.Agents.Tools;
using Agw.Agents.Execution.HumanInteraction.Infrastructure.Maf;
using Agw.Shared.Diagnostics;
using Agw.Testing;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging.Abstractions;

namespace Agw.Agents.Tests;

/// <summary>
/// System Agent 的 Step span：chat span 与工具 span 是 Step span 的子 span，Step span 是调用 span 的子 span。
/// System Agent step spans: chat and tool spans are children of the step span, which is a child of the invocation span.
/// </summary>
public sealed class AgwAgentTracingTests
{
    private static readonly string[] ContentAttributes =
    [
        AgwTelemetry.Attributes.InputMessages,
        AgwTelemetry.Attributes.OutputMessages,
        "gen_ai.system_instructions",
        AgwTelemetry.Attributes.ToolCallArguments,
        AgwTelemetry.Attributes.ToolCallResult,
    ];

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    [Fact]
    public async Task AsAgwAgent_ModelCallsTool_StepSpansContainChatAndToolSpans()
    {
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);

        await RunLookupTurnAsync(fixture, root, captureMessageContent: true);

        var steps = StepSpans(capture);
        Assert.Equal(["step 1", "step 2"], steps.Select(step => step.DisplayName));
        Assert.All(steps, step => Assert.Equal(root.SpanId, step.ParentSpanId));
        Assert.Equal([1, 2], steps.Select(step => step.GetTagItem(AgwTelemetry.Attributes.StepIndex)));
        var chats = capture.Spans.Where(span => span.Source.Name == AgwTelemetry.GenAISourceName).ToArray();
        Assert.Equal(2, chats.Length);
        Assert.Equal(
            [steps[0].SpanId, steps[1].SpanId],
            chats.OrderBy(chat => chat.StartTimeUtc).Select(chat => chat.ParentSpanId)
        );
        var tool = Assert.Single(capture.Spans, span => span.OperationName == "execute_tool");
        Assert.Equal("execute_tool lookup", tool.DisplayName);
        Assert.Equal(steps[0].SpanId, tool.ParentSpanId);
        Assert.Equal("lookup", tool.GetTagItem(AgwTelemetry.Attributes.ToolName));
        Assert.Equal("call-0", tool.GetTagItem(AgwTelemetry.Attributes.ToolCallId));
        Assert.Equal("function", tool.GetTagItem(AgwTelemetry.Attributes.ToolType));
        Assert.Contains("found", Assert.IsType<string>(tool.GetTagItem(AgwTelemetry.Attributes.ToolCallResult)));
        Assert.All(capture.Spans, span => Assert.Equal(root.TraceId, span.TraceId));
    }

    [Fact]
    public async Task AsAgwAgent_ModelCallsTool_CreatesNoOrchestrateToolsSpan()
    {
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);

        await RunLookupTurnAsync(fixture, root, captureMessageContent: true);

        // FunctionInvokingChatClient 使用 Agw.GenAI ActivitySource 创建 span，SpanCapture 监听它。
        // FunctionInvokingChatClient would create its spans on the Agw.GenAI source, which SpanCapture listens to.
        Assert.DoesNotContain(capture.Spans, span => span.OperationName == "orchestrate_tools");
        Assert.Single(capture.Spans, span => span.DisplayName.StartsWith("execute_tool", StringComparison.Ordinal));
    }

    [Fact]
    public async Task AsAgwAgent_CaptureMessageContentFalse_SpansHaveNoContentAttributes()
    {
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);

        await RunLookupTurnAsync(fixture, root, captureMessageContent: false);

        Assert.NotEmpty(capture.Spans);
        Assert.All(
            capture.Spans,
            span => Assert.All(ContentAttributes, attribute => Assert.Null(span.GetTagItem(attribute)))
        );
    }

    [Fact]
    public async Task AsAgwAgent_ApprovedToolAfterWait_ToolSpanUnderResumedStep()
    {
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);
        var model = LookupModel();
        var lookup = new ApprovalRequiredAIFunction(AIFunctionFactory.Create(() => "found", "lookup"));
        var (agent, session) = await CreateAgentAsync(fixture, model, lookup, captureMessageContent: true);
        await using var turn = fixture.BeginTurn();
        turn.Scope.Telemetry.BeginInvocation(root, captureMessageContent: true);
        var updates = new List<AgentResponseUpdate>();
        await foreach (
            var update in agent.RunStreamingAsync(
                [new ChatMessage(ChatRole.User, "find")],
                session,
                cancellationToken: Ct
            )
        )
            updates.Add(update);
        var approvalRequest = Assert.Single(
            updates.SelectMany(update => update.Contents).OfType<ToolApprovalRequestContent>()
        );

        var approval = new ChatMessage(
            ChatRole.User,
            [
                MafApprovalAdapter.CreateResponse(
                    approvalRequest,
                    new ToolApprovalDecision
                    {
                        InteractionId = "approval",
                        Approved = true,
                        Scope = ApprovalScope.Once,
                    }
                ),
            ]
        );
        await foreach (var _ in agent.RunStreamingAsync([approval], session, cancellationToken: Ct)) { }

        var tool = Assert.Single(capture.Spans, span => span.OperationName == "execute_tool");
        var parent = Assert.Single(capture.Spans, span => span.SpanId == tool.ParentSpanId);
        Assert.Equal("step 1", parent.DisplayName);
        Assert.Equal(true, parent.GetTagItem(AgwTelemetry.Attributes.StepResumed));
        Assert.Equal(2, StepSpans(capture).Count(step => step.DisplayName == "step 1"));
    }

    [Fact]
    public async Task AsAgwAgent_NoInvocationSpan_RunsWithoutStepSpans()
    {
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        var model = LookupModel();
        var (agent, session) = await CreateAgentAsync(fixture, model, Lookup(), captureMessageContent: true);
        await using var turn = fixture.BeginTurn();

        var updates = new List<AgentResponseUpdate>();
        await foreach (
            var update in agent.RunStreamingAsync(
                [new ChatMessage(ChatRole.User, "find")],
                session,
                cancellationToken: Ct
            )
        )
            updates.Add(update);

        Assert.Equal("done", updates.ToAgentResponse().Text);
        Assert.Equal(2, turn.Scope.StepIndex);
        Assert.Null(turn.Scope.Telemetry.EnsureStep(turn.Scope.StepIndex));
    }

    [Fact]
    public async Task AsAgwAgent_RunCancelledDuringTool_EndsStepAndToolSpans()
    {
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var wait = AIFunctionFactory.Create(
            async (CancellationToken cancellationToken) =>
            {
                started.TrySetResult();
                await Task.Delay(Timeout.Infinite, cancellationToken);
                return "never";
            },
            "lookup"
        );
        var (agent, session) = await CreateAgentAsync(fixture, LookupModel(), wait, captureMessageContent: true);
        await using var turn = fixture.BeginTurn();
        turn.Scope.Telemetry.BeginInvocation(root, captureMessageContent: true);
        using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(Ct);

        var running = Task.Run(
            async () =>
            {
                await foreach (
                    var _ in agent.RunStreamingAsync(
                        [new ChatMessage(ChatRole.User, "find")],
                        session,
                        cancellationToken: cancellation.Token
                    )
                ) { }
            },
            Ct
        );
        await started.Task.WaitAsync(Ct);
        await cancellation.CancelAsync();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => running);
        Assert.Single(StepSpans(capture), step => step.DisplayName == "step 1");
        Assert.Single(capture.Spans, span => span.OperationName == "execute_tool");
    }

    private static async Task RunLookupTurnAsync(HistoryTestFixture fixture, Activity root, bool captureMessageContent)
    {
        var (agent, session) = await CreateAgentAsync(fixture, LookupModel(), Lookup(), captureMessageContent);
        await using var turn = fixture.BeginTurn();
        turn.Scope.Telemetry.BeginInvocation(root, captureMessageContent);
        await foreach (
            var _ in agent.RunStreamingAsync([new ChatMessage(ChatRole.User, "find")], session, cancellationToken: Ct)
        ) { }
    }

    private static async Task<(AIAgent Agent, AgentSession Session)> CreateAgentAsync(
        HistoryTestFixture fixture,
        RecordingModelClient model,
        AIFunction tool,
        bool captureMessageContent
    )
    {
        var history = fixture.CreateProvider();
        var agent = HistoryTestFixture.Record(
            model.AsAgwAgent(
                AgwAgentTestHost.Definition(history, captureMessageContent: captureMessageContent),
                AgwAgentTestHost.Capabilities(tools: [tool]),
                NullLoggerFactory.Instance,
                fixture.Services
            ),
            history
        );
        return (agent, await fixture.CreateSessionAsync(agent));
    }

    private static RecordingModelClient LookupModel() =>
        new((index, _) => index == 0 ? [new FunctionCallContent("call-0", "lookup")] : [new TextContent("done")]);

    private static AIFunction Lookup() => AIFunctionFactory.Create(() => "found", "lookup", "Looks up a record.");

    private static Activity[] StepSpans(SpanCapture capture) =>
        capture.Spans.Where(span => span.OperationName == "step").OrderBy(span => span.StartTimeUtc).ToArray();
}
