using System.Globalization;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Execution.Turns;

public sealed record ConversationSubscriptionRequest(ConversationResume? Resume);

public sealed record ConversationResume(Guid TurnId, string? Cursor)
{
    internal static long ParseCursor(string? cursor) =>
        cursor is null ? 0
        : long.TryParse(cursor, NumberStyles.None, CultureInfo.InvariantCulture, out var sequence) ? sequence
        : throw new AgwException(ErrorCodes.InvalidParam, "The execution cursor is invalid.");
}

public sealed record ConversationSubscription(
    Guid? ActiveTurnId,
    long ThroughSequence,
    IReadOnlyList<string> PendingInteractionIds
);
