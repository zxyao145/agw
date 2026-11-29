using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Agw.Shared.Diagnostics;
using Agw.Testing;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Tests;

/// <summary>
/// External Agent 的 Step 与工具 span：按照输出流中的工具调用与工具结果创建。
/// External Agent step and tool spans, created from the tool calls and results in the output stream.
/// </summary>
public sealed class ExternalAgentTracingTests
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    [Fact]
    public async Task RunStreamingAsync_ExternalToolCallAndResult_CreatesExecuteToolSpanUnderStep()
    {
        var spans = await RunExternalAsync(
            Text("look"),
            new AgentResponseUpdate(
                ChatRole.Assistant,
                [new FunctionCallContent("call-1", "Bash", new Dictionary<string, object?> { ["command"] = "ls" })]
            ),
            new AgentResponseUpdate(ChatRole.Tool, [new FunctionResultContent("call-1", "ok")]),
            Text("done")
        );

        var steps = StepSpans(spans);
        Assert.Equal(["step 1", "step 2"], steps.Select(step => step.DisplayName));
        Assert.Contains("list files", Tag(steps[0], AgwTelemetry.Attributes.InputMessages));
        var firstOutput = Tag(steps[0], AgwTelemetry.Attributes.OutputMessages);
        Assert.Contains("look", firstOutput);
        Assert.Contains("tool_call", firstOutput);
        Assert.Null(steps[1].GetTagItem(AgwTelemetry.Attributes.InputMessages));
        Assert.Contains("done", Tag(steps[1], AgwTelemetry.Attributes.OutputMessages));
        var tool = Assert.Single(spans, span => span.OperationName == "execute_tool");
        Assert.Equal("execute_tool Bash", tool.DisplayName);
        Assert.Equal(steps[0].SpanId, tool.ParentSpanId);
        Assert.Equal("call-1", tool.GetTagItem(AgwTelemetry.Attributes.ToolCallId));
        Assert.Contains("ls", Tag(tool, AgwTelemetry.Attributes.ToolCallArguments));
        Assert.Contains("ok", Tag(tool, AgwTelemetry.Attributes.ToolCallResult));
    }

    [Fact]
    public async Task RunStreamingAsync_ExternalToolCallWithoutResult_EndsToolSpanAsNoResult()
    {
        var spans = await RunExternalAsync(
            Text("look"),
            new AgentResponseUpdate(ChatRole.Assistant, [new FunctionCallContent("call-1", "Bash")])
        );

        var tool = Assert.Single(spans, span => span.OperationName == "execute_tool");
        Assert.Equal("no_result", tool.GetTagItem(AgwTelemetry.Attributes.ToolOutcome));
        Assert.Null(tool.GetTagItem(AgwTelemetry.Attributes.ToolCallResult));
    }

    private static async Task<IReadOnlyList<Activity>> RunExternalAsync(params AgentResponseUpdate[] updates)
    {
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        var history = fixture.CreateProvider(EngineKind.Codex);
        var agent = HistoryTestFixture.Record(new ScriptedEngineAgent(updates), history);
        var session = await fixture.CreateSessionAsync(agent);
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);
        await using (var turn = fixture.BeginTurn())
        {
            turn.Scope.Telemetry.BeginInvocation(root, captureMessageContent: true);
            await foreach (
                var _ in agent.RunStreamingAsync(
                    [new ChatMessage(ChatRole.User, "list files")],
                    session,
                    cancellationToken: Ct
                )
            ) { }
        }
        return capture.Spans;
    }

    private static AgentResponseUpdate Text(string text) =>
        new(ChatRole.Assistant, text) { MessageId = Guid.CreateVersion7().ToString("D") };

    private static string Tag(Activity span, string name) => Assert.IsType<string>(span.GetTagItem(name));

    private static Activity[] StepSpans(IEnumerable<Activity> spans) =>
        spans.Where(span => span.OperationName == "step").OrderBy(span => span.StartTimeUtc).ToArray();

    private sealed class ScriptedEngineAgent(IReadOnlyList<AgentResponseUpdate> updates) : AIAgent
    {
        protected override ValueTask<AgentSession> CreateSessionCoreAsync(CancellationToken cancellationToken) =>
            ValueTask.FromResult<AgentSession>(new ScriptedSession());

        protected override ValueTask<JsonElement> SerializeSessionCoreAsync(
            AgentSession session,
            JsonSerializerOptions? jsonSerializerOptions = null,
            CancellationToken cancellationToken = default
        ) => ValueTask.FromResult(JsonSerializer.SerializeToElement(new { }));

        protected override ValueTask<AgentSession> DeserializeSessionCoreAsync(
            JsonElement serializedState,
            JsonSerializerOptions? jsonSerializerOptions = null,
            CancellationToken cancellationToken = default
        ) => ValueTask.FromResult<AgentSession>(new ScriptedSession());

        protected override Task<AgentResponse> RunCoreAsync(
            IEnumerable<ChatMessage> messages,
            AgentSession? session = null,
            AgentRunOptions? options = null,
            CancellationToken cancellationToken = default
        ) => throw new NotSupportedException();

        protected override async IAsyncEnumerable<AgentResponseUpdate> RunCoreStreamingAsync(
            IEnumerable<ChatMessage> messages,
            AgentSession? session = null,
            AgentRunOptions? options = null,
            [EnumeratorCancellation] CancellationToken cancellationToken = default
        )
        {
            foreach (var update in updates)
            {
                await Task.Yield();
                yield return update;
            }
        }

        private sealed class ScriptedSession : AgentSession;
    }
}
