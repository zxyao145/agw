using System.Diagnostics;
using Agw.Agents.Execution.Diagnostics;

namespace Agw.Agents.Execution.Agentflows.Observability;

/// <summary>
/// 一个 Agentflow Segment 的 Superstep span：顶层节点开始执行时打开当前序号的 span，Workflow 创建存档时结束它并进入下一个序号。
/// The superstep spans of one Agentflow segment: a top-level node starting opens the span of the current index, and the Workflow creating a checkpoint ends it and moves to the next index.
/// </summary>
/// <remarks>
/// MAF 在每个 Superstep 结束、下一个 Superstep 开始之前创建存档，这个调用与执行同步；事件流中的 SuperStepCompletedEvent 读取得晚，不能用来判断节点所在的 Superstep。
/// MAF creates a checkpoint after each superstep and before the next one, synchronously with execution; the SuperStepCompletedEvent in the event stream is read later and cannot place a node in its superstep.
/// </remarks>
internal sealed class AgentflowSuperstepTracker
{
    private readonly Activity _segment;
    private readonly object _gate = new();
    private Activity? _span;
    private int _current;

    public AgentflowSuperstepTracker(Activity segment, int firstIndex)
    {
        _segment = segment;
        _current = firstIndex;
    }

    public int Current
    {
        get
        {
            lock (_gate)
            {
                return _current;
            }
        }
    }

    /// <summary>
    /// 返回当前序号的 Superstep span，还没有时启动它；并行节点得到同一个 span。
    /// Returns the superstep span of the current index, starting it when missing; parallel nodes get the same span.
    /// </summary>
    public Activity? EnsureSpan()
    {
        lock (_gate)
        {
            return _span ??= ExecutionActivities.StartSuperstep(_segment, _current);
        }
    }

    /// <summary>
    /// Workflow 为当前 Superstep 创建了存档：结束当前 span，进入下一个序号。
    /// The Workflow checkpointed the current superstep: ends the current span and moves to the next index.
    /// </summary>
    public void OnCheckpointCreated()
    {
        lock (_gate)
        {
            _span?.Stop();
            _span = null;
            _current++;
        }
    }

    public void End()
    {
        lock (_gate)
        {
            _span?.Stop();
            _span = null;
        }
    }
}
