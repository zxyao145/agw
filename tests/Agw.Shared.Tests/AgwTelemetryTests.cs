using System.Diagnostics;
using Agw.Shared.Diagnostics;
using Agw.Shared.Exceptions;

namespace Agw.Shared.Tests;

public sealed class AgwTelemetryTests
{
    [Fact]
    public void FormatTraceParent_RecordedActivity_ReturnsW3CTraceParent()
    {
        using var activity = StartRecordedActivity();

        var traceParent = AgwTelemetry.FormatTraceParent(activity);

        Assert.Equal($"00-{activity.TraceId}-{activity.SpanId}-01", traceParent);
    }

    [Fact]
    public void FormatTraceParent_NullActivity_ReturnsNull()
    {
        Assert.Null(AgwTelemetry.FormatTraceParent(null));
    }

    [Fact]
    public void ParseTraceParent_FormattedValue_ReturnsRemoteContext()
    {
        using var activity = StartRecordedActivity();

        var context = AgwTelemetry.ParseTraceParent(AgwTelemetry.FormatTraceParent(activity));

        Assert.NotNull(context);
        Assert.Equal(activity.TraceId, context.Value.TraceId);
        Assert.Equal(activity.SpanId, context.Value.SpanId);
        Assert.Equal(ActivityTraceFlags.Recorded, context.Value.TraceFlags);
        Assert.True(context.Value.IsRemote);
    }

    [Fact]
    public void ParseTraceParent_Null_ReturnsNull()
    {
        Assert.Null(AgwTelemetry.ParseTraceParent(null));
    }

    [Fact]
    public void ParseTraceParent_InvalidValue_ThrowsAgentExecutionFailed()
    {
        var exception = Assert.Throws<AgwException>(() => AgwTelemetry.ParseTraceParent("not-a-traceparent"));

        Assert.Equal(ErrorCodes.AgentExecutionFailed.Code, exception.Code);
    }

    private static Activity StartRecordedActivity()
    {
        var activity = new Activity("test").SetIdFormat(ActivityIdFormat.W3C);
        activity.ActivityTraceFlags = ActivityTraceFlags.Recorded;
        return activity.Start();
    }
}
