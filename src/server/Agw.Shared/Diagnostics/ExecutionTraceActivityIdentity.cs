using System.Diagnostics;

namespace Agw.Shared.Diagnostics;

public sealed record ExecutionTraceActivityIdentity
{
    private const string PropertyName = "Agw.Execution.TraceIdentity";

    public required Guid ProjectId { get; init; }

    public required Guid ConversationId { get; init; }

    public required Guid TurnId { get; init; }

    public required int Generation { get; init; }

    public required string OwnerUserId { get; init; }

    public void AttachTo(Activity activity) => activity.SetCustomProperty(PropertyName, this);

    public static ExecutionTraceActivityIdentity? From(Activity? activity) =>
        activity?.GetCustomProperty(PropertyName) as ExecutionTraceActivityIdentity;
}
