using System.Text.Json;
using Agw.Projects.Contracts.History;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Utils;
using Microsoft.Extensions.AI;

namespace Agw.Projects.Application.History;

internal static class AsyncQuestionMessageHydrator
{
    public static IReadOnlyDictionary<(Guid TurnId, string CardId), AsyncQuestionCard> ForTurns(
        IEnumerable<ProjectConversationTurn> turns
    ) =>
        turns
            .SelectMany(turn => turn.Extra.AsyncQuestions ?? [])
            .ToDictionary(card => (card.SourceTurnId, card.CardId), AsyncQuestionCardMapper.ToContract);

    public static AgwMessage Hydrate(
        AgwMessage message,
        IReadOnlyDictionary<(Guid TurnId, string CardId), AsyncQuestionCard> cards
    )
    {
        if (AgwMessageClassifier.GetMessageType(message) != AgwMessageTypes.AsyncQuestion)
            return message;
        var properties = message.AdditionalProperties!;
        var original = properties.GetValueOrDefault(AgwMessageClassifier.AsyncQuestionKey) switch
        {
            AsyncQuestionCard value => value,
            JsonElement element => element.Deserialize<AsyncQuestionCard>(WebJsonOptions.Default),
            _ => null,
        };
        if (original == null || !cards.TryGetValue((original.SourceTurnId, original.CardId), out var card))
            return message;

        return message with
        {
            AdditionalProperties = new AdditionalPropertiesDictionary(properties)
            {
                [AgwMessageClassifier.AsyncQuestionKey] = card,
            },
        };
    }
}
