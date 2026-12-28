using Agw.Projects.Contracts.History;
using Agw.Shared.Data.Entities.Projects;

namespace Agw.Projects.Application.History;

internal static class AsyncQuestionCardMapper
{
    public static AsyncQuestionCard ToContract(ProjectConversationTurnAsyncQuestionCard card) =>
        new(
            card.CardId,
            card.SourceTurnId,
            card.Questions.Select(question => new AsyncQuestion(question.Title, question.Options)).ToArray(),
            card.Status,
            card.Answers
        )
        {
            RequestId = card.RequestId,
            NextTurnId = card.NextTurnId,
            DeliveryId = card.DeliveryId,
        };

    public static ProjectConversationTurnAsyncQuestionCard ToEntity(AsyncQuestionCard card) =>
        new(
            card.CardId,
            card.SourceTurnId,
            card.Questions.Select(question => new ProjectConversationTurnAsyncQuestion(
                    question.Title,
                    question.Options
                ))
                .ToArray(),
            card.Status,
            card.Answers,
            card.RequestId,
            card.NextTurnId,
            card.DeliveryId
        );
}
