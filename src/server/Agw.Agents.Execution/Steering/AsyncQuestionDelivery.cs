using Agw.Agents.Execution.Turns;
using Agw.Auth.Contracts;
using Agw.Projects.Contracts.History;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Execution.Steering;

internal static class AsyncQuestionDelivery
{
    public static AgwUserInput CreateInput(AsyncQuestionCard card) =>
        new()
        {
            AsyncQuestion = card,
            Contents =
            [
                new AgwTextContent
                {
                    Content = string.Join(
                        "\n\n",
                        card.Questions.Select(
                            (question, index) => $"{index + 1}. {question.Title}\n{card.Answers![index]}"
                        )
                    ),
                },
            ],
        };

    public static Task PublishAsync(IServiceProvider services, Guid conversationId, AsyncQuestionCard card) =>
        services
            .GetRequiredService<ConversationBroadcastRegistry>()
            .PublishQuestionAsync(UserInfoUtil.RequiredUserId, conversationId, card);

    internal static AgwMessage CreateUpdate(Guid conversationId, AsyncQuestionCard card) =>
        new(
            Guid.CreateVersion7().ToString("D"),
            Constants.DefaultAgentAuthor,
            AiRole.System,
            [new AgwTextContent { Content = "" }],
            new AdditionalPropertiesDictionary
            {
                [AgwMessageClassifier.TypeKey] = AgwMessageTypes.AsyncQuestionUpdate,
                [AgwMessageClassifier.ConversationIdKey] = conversationId.ToString("D"),
                [AgwMessageClassifier.AsyncQuestionKey] = card,
            }
        );
}
