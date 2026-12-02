namespace Agw.Agents.Execution.Agents.Contracts;

internal interface IUserReplyAwaitingSession
{
    bool AwaitingUserReply { get; }

    string? QuestionMessage { get; }

    string? QuestionMessageId { get; }

    DateTimeOffset? QuestionTime { get; }

    UserReplyRecord? ReplyRecord { get; set; }
}

internal sealed record UserReplyRecord
{
    public required Guid ExecutionId { get; init; }
    public required string CallId { get; init; }
    public string? StatusMessageId { get; init; }
    public DateTimeOffset? StatusTime { get; init; }
    public string? ReplyMessageId { get; init; }
}
