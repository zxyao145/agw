using System.Diagnostics;
using Agw.Agents.Execution.Agents.Composition;
using Agw.Agents.Execution.Agents.Tools;
using Agw.Agents.Execution.Context;
using Agw.Shared.Diagnostics;
using Agw.Testing;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging.Abstractions;

namespace Agw.Agents.Tests;

/// <summary>
/// 后台 Agent 作为工具运行时的 span：invoke_agent {name} 是调用它的 execute_tool span 的子 span，它的 Step 从 1 开始。
/// Spans of a background Agent run as a tool: invoke_agent {name} is a child of the calling execute_tool span and its steps start at 1.
/// </summary>
public sealed class BackgroundAgentTracingTests
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task RunAsync_BackgroundAgentTool_InvokeAgentUnderExecuteTool(bool streaming)
    {
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);
        var helperHistory = fixture.CreateProvider();
        var helper = new BackgroundAgentScopeAgent(
            new RecordingModelClient((_, _) => [new TextContent("helper answer")]).AsAgwAgent(
                new ResolvedAgentDefinition
                {
                    Id = "helper",
                    Name = "helper",
                    ModelId = "test-model",
                    CaptureMessageContent = true,
                    ChatHistoryProvider = helperHistory,
                },
                AgwAgentTestHost.Capabilities(),
                NullLoggerFactory.Instance,
                fixture.Services
            ),
            Guid.CreateVersion7(),
            EngineKind.Maf
        );
        var helperSession = await fixture.CreateSessionAsync(helper);
        var askHelper = AIFunctionFactory.Create(
            async (CancellationToken cancellationToken) =>
                streaming
                    ? (
                        await helper
                            .RunStreamingAsync(
                                [new ChatMessage(ChatRole.User, "question")],
                                helperSession,
                                cancellationToken: cancellationToken
                            )
                            .ToAgentResponseAsync(cancellationToken)
                    ).Text
                    : (
                        await helper.RunAsync(
                            [new ChatMessage(ChatRole.User, "question")],
                            helperSession,
                            cancellationToken: cancellationToken
                        )
                    ).Text,
            "ask_helper"
        );
        var history = fixture.CreateProvider();
        var agent = HistoryTestFixture.Record(
            new RecordingModelClient(
                (index, _) => index == 0 ? [new FunctionCallContent("call-0", "ask_helper")] : [new TextContent("done")]
            ).AsAgwAgent(
                AgwAgentTestHost.Definition(history),
                AgwAgentTestHost.Capabilities(tools: [askHelper]),
                NullLoggerFactory.Instance,
                fixture.Services
            ),
            history
        );
        var session = await fixture.CreateSessionAsync(agent);

        await using (var turn = fixture.BeginTurn())
        {
            turn.Scope.Telemetry.BeginInvocation(root, captureMessageContent: true);
            await foreach (
                var _ in agent.RunStreamingAsync(
                    [new ChatMessage(ChatRole.User, "ask")],
                    session,
                    cancellationToken: Ct
                )
            ) { }
        }

        var tool = Assert.Single(capture.Spans, span => span.DisplayName == "execute_tool ask_helper");
        var background = Assert.Single(capture.Spans, span => span.DisplayName == "invoke_agent helper");
        Assert.Equal(tool.SpanId, background.ParentSpanId);
        Assert.Equal("invoke_agent", background.GetTagItem(AgwTelemetry.Attributes.OperationName));
        Assert.Contains("question", Tag(background, AgwTelemetry.Attributes.InputMessages));
        Assert.Contains("helper answer", Tag(background, AgwTelemetry.Attributes.OutputMessages));
        var step = Assert.Single(
            capture.Spans,
            span => span.ParentSpanId == background.SpanId && span.OperationName == "step"
        );
        Assert.Equal(1, step.GetTagItem(AgwTelemetry.Attributes.StepIndex));
        Assert.Single(
            capture.Spans,
            span => span.ParentSpanId == step.SpanId && span.Source.Name == AgwTelemetry.GenAISourceName
        );
    }

    private static string Tag(Activity span, string name) => Assert.IsType<string>(span.GetTagItem(name));
}
