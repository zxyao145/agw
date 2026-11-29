using System.Diagnostics;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Diagnostics;

namespace Agw.Projects.Infrastructure;

/// <summary>
/// Turn 进入终态时创建 turn.finish span，父 span 是受理时保存的 Turn 根 span。
/// Creates the turn.finish span when a turn reaches its terminal state, parented to the root span saved at acceptance.
/// </summary>
internal static class ConversationTurnActivities
{
    private static readonly ActivitySource Source = new(AgwTelemetry.ExecutionSourceName);

    public static void RecordFinished(ProjectConversationTurn turn)
    {
        if (AgwTelemetry.ParseTraceParent(turn.TraceParent) is not { } parent)
            return;
        using var activity = Source.StartActivity(AgwTelemetry.TurnFinishSpanName, ActivityKind.Internal, parent);
        if (activity == null)
            return;
        activity.SetTag(AgwTelemetry.Attributes.TurnId, turn.Id.ToString());
        activity.SetTag(AgwTelemetry.Attributes.TurnStatus, turn.Status.ToString().ToLowerInvariant());
        activity.SetTag(AgwTelemetry.Attributes.TurnStepCount, turn.StepCount);
        if (turn.Status == ProjectConversationTurnStatus.Failed)
        {
            activity.SetStatus(ActivityStatusCode.Error);
            activity.SetTag(AgwTelemetry.Attributes.ErrorType, turn.ErrorCode);
        }
    }
}
