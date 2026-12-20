namespace Agw.Agents.Contracts.Execution;

// 使用选项序号，由服务端根据原问题生成答案。The host resolves option indices against the original questions.
public sealed record ChannelQuestionAnswer(int[] Options, string? Text);

public sealed record QuestionChannelResponse(
    Guid TurnId,
    string InteractionId,
    Guid DeliveryId,
    string ChannelId,
    string TargetId,
    string ExternalMessageId,
    bool Cancelled,
    IReadOnlyList<ChannelQuestionAnswer> Answers
)
{
    public bool ConfirmMode { get; init; }
}

public enum QuestionResponseStatus
{
    Accepted,
    AlreadyHandled,
    Invalid,
    Unavailable,
}

public interface IQuestionResponseFacade
{
    Task<QuestionResponseStatus> SubmitAsync(QuestionChannelResponse response, CancellationToken cancellationToken);
}
