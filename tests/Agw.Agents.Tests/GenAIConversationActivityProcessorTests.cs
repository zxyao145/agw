using System.Diagnostics;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.Diagnostics;
using Agw.Shared.Diagnostics;
using Agw.Testing;

namespace Agw.Agents.Tests;

public sealed class GenAIConversationActivityProcessorTests
{
    private static readonly ActivitySource GenAISource = new(AgwTelemetry.GenAISourceName);

    [Fact]
    public void OnStart_GenAISpanInExecutionScope_SetsConversationId()
    {
        var processor = new GenAIConversationActivityProcessor(new AgentExecutionContextAccessor());
        var scope = ExecutionTestScopes.Scope();
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);
        using var pushed = scope.Push();
        using var activity = GenAISource.StartActivity("chat test-model");

        processor.OnStart(activity!);

        Assert.Equal(
            scope.Context.ProjectConversationId.ToString(),
            activity!.GetTagItem(AgwTelemetry.Attributes.ConversationId)
        );
    }

    [Fact]
    public void OnStart_OtherSource_LeavesSpanUnchanged()
    {
        var processor = new GenAIConversationActivityProcessor(new AgentExecutionContextAccessor());
        var scope = ExecutionTestScopes.Scope();
        using var pushed = scope.Push();
        using var activity = new Activity("other").Start();

        processor.OnStart(activity);

        Assert.Null(activity.GetTagItem(AgwTelemetry.Attributes.ConversationId));
    }

    [Fact]
    public void OnStart_ConversationIdPresent_KeepsValue()
    {
        var processor = new GenAIConversationActivityProcessor(new AgentExecutionContextAccessor());
        var scope = ExecutionTestScopes.Scope();
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);
        using var pushed = scope.Push();
        using var activity = GenAISource.StartActivity("chat test-model");
        activity!.SetTag(AgwTelemetry.Attributes.ConversationId, "conv-1");

        processor.OnStart(activity);

        Assert.Equal("conv-1", activity.GetTagItem(AgwTelemetry.Attributes.ConversationId));
    }
}
