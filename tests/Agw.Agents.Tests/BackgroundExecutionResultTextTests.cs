using Agw.Agents.Execution.Inbound.Facades;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Tests;

public sealed class BackgroundExecutionResultTextTests
{
    [Fact]
    public void ReadResultText_SeparateDeltasOfFinalAssistantBlock_ReturnsEntireBlock()
    {
        const string opening = "```taskpilot-review\n{\"approved\":true,";
        const string closing = "\"summary\":\"No findings.\",\"findings\":[]}\n```";
        AgwMessage[] messages =
        [
            AssistantText("earlier-message", "Earlier output."),
            AssistantText("review-message", opening),
            AssistantText("review-message", closing),
        ];

        Assert.Equal(opening + closing, BackgroundExecutionHost.ReadResultText(messages));
    }

    [Fact]
    public void ReadResultText_FinalResultMessage_ReturnsPublishedResult()
    {
        var result = AssistantText("same-message", "Published result.") with
        {
            AdditionalProperties = new AdditionalPropertiesDictionary
            {
                [AgwMessageClassifier.TypeKey] = AgwMessageClassifier.ResultType,
            },
        };
        AgwMessage[] messages = [AssistantText("same-message", "Earlier output."), result];

        Assert.Equal("Published result.", BackgroundExecutionHost.ReadResultText(messages));
    }

    private static AgwMessage AssistantText(string messageId, string text) =>
        new(messageId, "reviewer", AiRole.Assistant, [new AgwTextContent { Content = text }]);
}
