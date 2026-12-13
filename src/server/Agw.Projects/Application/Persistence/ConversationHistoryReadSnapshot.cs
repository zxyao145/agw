namespace Agw.Projects.Application.Persistence;

public sealed record ConversationHistoryCacheCursor
{
    public required Guid ConversationId { get; init; }
    public required int Generation { get; init; }
    public required long Revision { get; init; }
    public required long LastSequence { get; init; }
}

public sealed record ConversationHistoryReadRequest
{
    public required Guid ProjectId { get; init; }
    public required string ContextId { get; init; }
    public required string OwnerUserId { get; init; }
    public string? HistoryScope { get; init; }
    public ConversationHistoryCacheCursor? CacheCursor { get; init; }
    public bool IncludeLastSequence { get; init; }
}

public sealed record ConversationHistoryReadRow
{
    public required Guid Id { get; init; }
    public Guid? TurnId { get; init; }
    public required long? Sequence { get; init; }
    public required string Payload { get; init; }
    public required DateTimeOffset CreateTime { get; init; }
}

public sealed record ConversationHistoryReadSnapshot
{
    public required Guid ConversationId { get; init; }
    public required int Generation { get; init; }
    public required long Revision { get; init; }
    public required long LastSequence { get; init; }
    public required IReadOnlyList<ConversationHistoryReadRow> Rows { get; init; }
}
