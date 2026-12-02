using System.Collections.Concurrent;
using System.Diagnostics.Metrics;
using Agw.Agents.Execution.Diagnostics;

namespace Agw.Agents.Tests;

internal sealed class SteerMetricTestListener : IDisposable
{
    private readonly MeterListener _listener = new();

    public ConcurrentQueue<SteerMetricMeasurement<long>> Totals { get; } = new();

    public ConcurrentQueue<SteerMetricMeasurement<double>> PendingDurations { get; } = new();

    public SteerMetricTestListener()
    {
        _listener.InstrumentPublished = (instrument, listener) =>
        {
            if (instrument.Name is SteerMetrics.SteerTotalName or SteerMetrics.PendingDurationName)
                listener.EnableMeasurementEvents(instrument);
        };
        _listener.SetMeasurementEventCallback<long>(
            (instrument, value, tags, _) => Totals.Enqueue(new(instrument.Name, value, ReadTags(tags)))
        );
        _listener.SetMeasurementEventCallback<double>(
            (instrument, value, tags, _) => PendingDurations.Enqueue(new(instrument.Name, value, ReadTags(tags)))
        );
        _listener.Start();
    }

    public void Dispose() => _listener.Dispose();

    private static IReadOnlyDictionary<string, string?> ReadTags(ReadOnlySpan<KeyValuePair<string, object?>> tags) =>
        tags.ToArray().ToDictionary(tag => tag.Key, tag => tag.Value?.ToString(), StringComparer.Ordinal);
}

internal sealed record SteerMetricMeasurement<T>(string Name, T Value, IReadOnlyDictionary<string, string?> Tags);
