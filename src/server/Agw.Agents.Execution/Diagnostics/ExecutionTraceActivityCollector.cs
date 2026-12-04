using System.Diagnostics;
using System.Diagnostics.Metrics;
using System.Text.Json;
using System.Threading.Channels;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Execution.Context;
using Agw.Shared.Diagnostics;
using Agw.Shared.Utils;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Diagnostics;

internal sealed class ExecutionTraceActivityCollector : BackgroundService
{
    private const int QueueCapacity = 8192;
    private const int BatchSize = 128;
    private const int MaxWriteAttempts = 3;
    private static readonly TimeSpan RetryDelay = TimeSpan.FromMilliseconds(100);

    private readonly IServiceScopeFactory _scopeFactory;
    private readonly TimeProvider _timeProvider;
    private readonly ILogger<ExecutionTraceActivityCollector> _logger;
    private readonly ActivityListener _listener;
    private readonly Counter<long> _writeFailures;
    private readonly Counter<long> _droppedSpans;
    private readonly Channel<ExecutionTraceWrite> _queue = Channel.CreateBounded<ExecutionTraceWrite>(
        new BoundedChannelOptions(QueueCapacity) { SingleReader = true, FullMode = BoundedChannelFullMode.Wait }
    );

    public ExecutionTraceActivityCollector(
        IServiceScopeFactory scopeFactory,
        IMeterFactory meterFactory,
        TimeProvider timeProvider,
        ILogger<ExecutionTraceActivityCollector> logger
    )
    {
        _scopeFactory = scopeFactory;
        _timeProvider = timeProvider;
        _logger = logger;
        var meter = meterFactory.Create("Agw.Execution.Traces");
        _writeFailures = meter.CreateCounter<long>("agw.execution.traces.write_failures", "{span}");
        _droppedSpans = meter.CreateCounter<long>("agw.execution.traces.dropped", "{span}");
        _listener = new ActivityListener
        {
            ShouldListenTo = source =>
                source.Name
                    is AgwTelemetry.ExecutionSourceName
                        or AgwTelemetry.GenAISourceName
                        or AgwTelemetry.AgentflowExecutionSourceName,
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllDataAndRecorded,
            SampleUsingParentId = (ref ActivityCreationOptions<string> _) => ActivitySamplingResult.AllDataAndRecorded,
            ActivityStarted = OnActivityStarted,
            ActivityStopped = OnActivityStopped,
        };
    }

    public override Task StartAsync(CancellationToken cancellationToken)
    {
        ActivitySource.AddActivityListener(_listener);
        return base.StartAsync(cancellationToken);
    }

    public override async Task StopAsync(CancellationToken cancellationToken)
    {
        _listener.Dispose();
        _queue.Writer.TryComplete();
        try
        {
            if (ExecuteTask is { } execution)
                await execution.WaitAsync(cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException exception) when (cancellationToken.IsCancellationRequested)
        {
            _logger.LogWarning(exception, "Execution trace collector reached the shutdown deadline");
        }
        finally
        {
            await base.StopAsync(cancellationToken).ConfigureAwait(false);
        }
    }

    public override void Dispose()
    {
        _listener.Dispose();
        _queue.Writer.TryComplete();
        base.Dispose();
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var batch = new List<ExecutionTraceWrite>(BatchSize);
        while (await _queue.Reader.WaitToReadAsync(stoppingToken).ConfigureAwait(false))
        {
            while (batch.Count < BatchSize && _queue.Reader.TryRead(out var span))
                batch.Add(span);
            await WriteBatchAsync(batch, stoppingToken).ConfigureAwait(false);
            batch.Clear();
        }
    }

    private async Task WriteBatchAsync(IReadOnlyList<ExecutionTraceWrite> batch, CancellationToken cancellationToken)
    {
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                await using var scope = _scopeFactory.CreateAsyncScope();
                await scope
                    .ServiceProvider.GetRequiredService<IExecutionTraceWriter>()
                    .WriteAsync(batch, cancellationToken)
                    .ConfigureAwait(false);
                return;
            }
            catch (Exception exception) when (!cancellationToken.IsCancellationRequested)
            {
                if (_logger.IsEnabled(LogLevel.Error))
                {
                    _logger.LogError(
                        exception,
                        "Attempt {Attempt} to persist {SpanCount} execution spans for turns {TurnIds} failed",
                        attempt,
                        batch.Count,
                        batch.Select(span => span.Identity.TurnId).Distinct().ToArray()
                    );
                }
                if (attempt == MaxWriteAttempts)
                {
                    _writeFailures.Add(batch.Count);
                    return;
                }
                await Task.Delay(RetryDelay, _timeProvider, cancellationToken).ConfigureAwait(false);
            }
        }
    }

    private static void OnActivityStarted(Activity activity)
    {
        if (activity.OperationName is AgwTelemetry.TurnSpanName or AgwTelemetry.TurnFinishSpanName)
            return;

        var parent = activity.Parent;
        var identity = ExecutionTraceActivityIdentity.From(parent);
        for (var scope = ExecutionScope.Current; identity == null && scope != null; scope = scope.Parent)
        {
            var invocation = scope.Telemetry.InvocationSpan;
            if (invocation?.TraceId == activity.TraceId)
                identity = ExecutionTraceActivityIdentity.From(invocation);
        }
        if (identity == null)
            return;

        identity.AttachTo(activity);
        if (
            activity.Source.Name == AgwTelemetry.GenAISourceName
            && activity.GetTagItem(AgwTelemetry.Attributes.ConversationId) == null
        )
            activity.SetTag(AgwTelemetry.Attributes.ConversationId, identity.ConversationId.ToString());
    }

    private void OnActivityStopped(Activity activity)
    {
        if (ExecutionTraceActivityIdentity.From(activity) is not { } identity)
            return;

        ExecutionTraceWrite span;
        try
        {
            span = CaptureSpan(activity, identity);
        }
        catch (Exception exception) when (exception is ArgumentException or JsonException or NotSupportedException)
        {
            RecordDroppedSpan(identity, activity, "InvalidSpanPayload", exception);
            return;
        }

        if (!_queue.Writer.TryWrite(span))
            RecordDroppedSpan(identity, activity, "QueueFullOrClosed");
    }

    private static ExecutionTraceWrite CaptureSpan(Activity activity, ExecutionTraceActivityIdentity identity)
    {
        var start = new DateTimeOffset(activity.StartTimeUtc);
        return new ExecutionTraceWrite
        {
            Identity = identity,
            TraceId = activity.TraceId.ToHexString(),
            SpanId = activity.SpanId.ToHexString(),
            ParentSpanId = activity.ParentSpanId == default ? null : activity.ParentSpanId.ToHexString(),
            Name = activity.DisplayName,
            Source = activity.Source.Name,
            StartTimeUtc = start,
            EndTimeUtc = start + activity.Duration,
            StatusCode = (int)activity.Status,
            PayloadJson = JsonSerializer.Serialize(
                new
                {
                    Attributes = CollectAttributes(activity.TagObjects),
                    Events = activity.Events.Select(item => new
                    {
                        item.Name,
                        Attributes = CollectAttributes(item.Tags),
                    }),
                    activity.StatusDescription,
                },
                WebJsonOptions.Default
            ),
        };
    }

    private static Dictionary<string, object?> CollectAttributes(IEnumerable<KeyValuePair<string, object?>> tags)
    {
        var attributes = new Dictionary<string, object?>(StringComparer.Ordinal);
        foreach (var (key, value) in tags)
        {
            attributes.TryAdd(key, value);
        }

        return attributes;
    }

    private void RecordDroppedSpan(
        ExecutionTraceActivityIdentity identity,
        Activity activity,
        string reason,
        Exception? exception = null
    )
    {
        _droppedSpans.Add(1);
        _logger.LogWarning(
            exception,
            "Dropped execution span {ExecutionTraceId}/{ExecutionSpanId} for turn {TurnId}: {Reason}",
            activity.TraceId.ToHexString(),
            activity.SpanId.ToHexString(),
            identity.TurnId,
            reason
        );
    }
}
