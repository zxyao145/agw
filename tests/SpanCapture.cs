using System.Collections.Concurrent;
using System.Diagnostics;

namespace Agw.Testing;

/// <summary>
/// 收集 Agw 的 span：监听 Agw.Execution、Agw.GenAI 与节点 span 的 ActivitySource，结束时按照过滤条件保存。
/// Collects Agw spans: listens to the Agw.Execution, Agw.GenAI and node sources and keeps stopped spans that match the filter.
/// </summary>
/// <remarks>
/// xUnit 并行运行的其他测试也会创建同名 ActivitySource 的 span，所以必须按 traceId 或 Turn 过滤。
/// Tests running in parallel create spans from the same sources, so a filter by trace or turn is required.
/// </remarks>
public sealed class SpanCapture : IDisposable
{
    private static readonly HashSet<string> SourceNames =
    [
        "Agw.Execution",
        "Agw.GenAI",
        "Agw.Agentflow.Execution.Persistence",
    ];

    private readonly Func<Activity, bool> _filter;
    private readonly ConcurrentQueue<Activity> _spans = new();
    private readonly ActivityListener _listener;

    public SpanCapture(Func<Activity, bool> filter)
    {
        _filter = filter;
        _listener = new ActivityListener
        {
            ShouldListenTo = source => SourceNames.Contains(source.Name),
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllDataAndRecorded,
            SampleUsingParentId = (ref ActivityCreationOptions<string> _) => ActivitySamplingResult.AllDataAndRecorded,
            ActivityStopped = activity =>
            {
                if (_filter(activity))
                    _spans.Enqueue(activity);
            },
        };
        ActivitySource.AddActivityListener(_listener);
    }

    public IReadOnlyList<Activity> Spans => _spans.ToArray();

    public static SpanCapture ForTrace(ActivityTraceId traceId) => new(activity => activity.TraceId == traceId);

    public static SpanCapture ForTurn(Guid turnId)
    {
        var id = turnId.ToString();
        return new SpanCapture(activity => activity.GetTagItem("agw.turn.id") as string == id);
    }

    /// <summary>
    /// 启动 W3C 格式、已采样的测试根 Activity 并设为 Activity.Current；释放时恢复。
    /// Starts a recorded W3C test root activity and makes it Activity.Current; disposing restores the previous one.
    /// </summary>
    public static Activity StartTestRoot()
    {
        var activity = new Activity("test-root").SetIdFormat(ActivityIdFormat.W3C);
        activity.ActivityTraceFlags = ActivityTraceFlags.Recorded;
        return activity.Start();
    }

    public void Dispose() => _listener.Dispose();
}
