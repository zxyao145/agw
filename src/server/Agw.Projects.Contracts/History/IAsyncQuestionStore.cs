using System.Text.Json.Serialization;

namespace Agw.Projects.Contracts.History;

public sealed record AsyncQuestion(string Title, IReadOnlyList<string>? Options);

public sealed record AsyncQuestionCard(
    string CardId,
    Guid SourceTurnId,
    IReadOnlyList<AsyncQuestion> Questions,
    string Status = "pending",
    IReadOnlyList<string>? Answers = null
)
{
    [JsonIgnore]
    public Guid? RequestId { get; init; }

    [JsonIgnore]
    public Guid? NextTurnId { get; init; }

    [JsonIgnore]
    public Guid? DeliveryId { get; init; }
}

public interface IAsyncQuestionStore
{
    Task<AsyncQuestionCard> RegisterAsync(Guid conversationId, AsyncQuestionCard card, CancellationToken token);

    Task<(AsyncQuestionCard Card, bool Accepted)> SubmitAsync(
        Guid conversationId,
        Guid sourceTurnId,
        string cardId,
        Guid requestId,
        IReadOnlyList<string>? answers,
        bool cancelled,
        CancellationToken token
    );

    Task<AsyncQuestionCard> ReleaseAsync(
        Guid conversationId,
        Guid sourceTurnId,
        string cardId,
        Guid requestId,
        CancellationToken token
    );

    Task<AsyncQuestionCard> MarkAnsweredAsync(
        Guid conversationId,
        Guid sourceTurnId,
        string cardId,
        Guid requestId,
        Guid? nextTurnId,
        CancellationToken token
    );
}
