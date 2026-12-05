using System.Diagnostics;
using System.Diagnostics.Metrics;
using System.Text.Json;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.Steering;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Exceptions;
using Agw.Shared.Runtime;

namespace Agw.Agents.Execution.Diagnostics;

internal static class SteerMetrics
{
    public const string SteerTotalName = "agw_steer_total";
    public const string PendingDurationName = "agw_steer_pending_duration";

    private static readonly Meter Meter = new("Agw.Execution");
    private static readonly Counter<long> SteerTotal = Meter.CreateCounter<long>(SteerTotalName, "{steer}");
    private static readonly Histogram<double> PendingDuration = Meter.CreateHistogram<double>(PendingDurationName, "s");

    public static void RecordInProcessTerminal(ExecutionScope scope, SteerEntry entry, SteerTerminalOutcome outcome)
    {
        ArgumentNullException.ThrowIfNull(scope);
        ArgumentNullException.ThrowIfNull(entry);
        if (entry.InProcessEnqueuedTimestamp is not { } enqueuedTimestamp)
            return;

        RecordTerminal(
            scope.Context.EngineKind,
            scope.Context.RuntimeType,
            outcome,
            Stopwatch.GetElapsedTime(enqueuedTimestamp)
        );
    }

    public static void RecordTerminal(
        EngineKind? engineKind,
        AgentRuntimeType runtimeType,
        SteerTerminalOutcome outcome,
        TimeSpan pendingDuration
    )
    {
        var tags = new TagList
        {
            { "engine", engineKind is { } engine ? EngineName(engine) : "unknown" },
            { "outcome", Name(outcome) },
            { "runtime_type", Name(runtimeType) },
        };
        SteerTotal.Add(1, tags);
        PendingDuration.Record(Math.Max(0, pendingDuration.TotalSeconds), tags);
    }

    public static void RecordDurableTerminal(SteerEntry entry, SteerTerminalOutcome outcome)
    {
        ArgumentNullException.ThrowIfNull(entry);
        var pendingDuration =
            entry.DurablePendingDuration
            ?? throw new AgwException(ErrorCodes.DurableExecutionConflict, "A terminal Steer has no pending duration.");

        // Distributed Steer is currently supported only for MAF.
        // Distributed Steer 目前只支持 MAF。
        RecordTerminal(
            EngineKind.Maf,
            entry.ExecutionId.HasValue ? AgentRuntimeType.Agentflow : AgentRuntimeType.Agent,
            outcome,
            pendingDuration
        );
    }

    private static string Name<T>(T value)
        where T : Enum => JsonNamingPolicy.SnakeCaseLower.ConvertName(value.ToString());

    private static string EngineName(EngineKind engineKind) => engineKind == EngineKind.A2A ? "a2a" : Name(engineKind);
}

internal enum SteerTerminalOutcome
{
    Delivered,
    Returned,
}
