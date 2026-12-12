using System.Text.Json;
using Agw.Extensions.Contracts;
using Xunit;

namespace Agw.Extensions.Feishu.Tests;

public sealed class FeishuQuestionChannelTests
{
    [Fact]
    public void CreateCard_SeveralQuestions_OneFormAndSeparateCancel()
    {
        var request = new QuestionChannelRequest(
            Guid.CreateVersion7(),
            "interaction",
            Guid.CreateVersion7(),
            Guid.CreateVersion7().ToString("D"),
            [
                new("Select", [new("A", "Description", "Preview")], AllowOther: false),
                new("Choose", [new("B"), new("C")], MultiSelect: true),
                new("Write"),
            ]
        );
        var card = FeishuQuestionChannel.CreateCard(request);
        var body = card.GetProperty("body").GetProperty("elements");
        Assert.Equal("form", body[0].GetProperty("tag").GetString());
        var fields = body[0].GetProperty("elements").EnumerateArray().ToArray();
        Assert.Contains("Preview", card.GetRawText());
        Assert.Single(fields, item => item.GetProperty("tag").GetString() == "select_static");
        Assert.Single(fields, item => item.GetProperty("tag").GetString() == "multi_select_static");
        Assert.Equal(2, fields.Count(item => item.GetProperty("tag").GetString() == "input"));
        Assert.Equal("submit", fields[^1].GetProperty("form_action_type").GetString());
        var data = fields[^1].GetProperty("behaviors")[0].GetProperty("value");
        Assert.Equal(request.DeliveryId, data.GetProperty("deliveryId").GetGuid());
        Assert.True(body[1].GetProperty("behaviors")[0].GetProperty("value").GetProperty("cancel").GetBoolean());
        var submitted = JsonSerializer.SerializeToElement(
            new
            {
                choice_0 = "0",
                choice_1 = new[] { "1", "0" },
                text_1 = "Other",
                text_2 = "Answer",
            }
        );
        var answers = FeishuQuestionChannel.ReadAnswers(submitted, 3)!;
        Assert.Equal([0], answers[0].Options);
        Assert.Equal([1, 0], answers[1].Options);
        Assert.Equal("Other", answers[1].Text);
        Assert.Equal("Answer", answers[2].Text);
        Assert.Null(FeishuQuestionChannel.ReadAnswers(JsonSerializer.SerializeToElement(new { choice_0 = "bad" }), 1));
        Assert.Null(FeishuQuestionChannel.ReadAnswers(JsonSerializer.SerializeToElement(new { text_0 = 42 }), 1));
        var callback = JsonSerializer.SerializeToElement(
            new { context = new { open_message_id = "om_card" }, action = new { value = data, form_value = submitted } }
        );
        var response = FeishuQuestionChannel.ReadResponse(callback)!;
        Assert.Equal(request.DeliveryId, response.DeliveryId);
        Assert.Equal(request.InteractionId, response.InteractionId);
        Assert.Equal(request.TurnId, response.TurnId);
        Assert.Equal(request.TargetId, response.TargetId);
        Assert.Equal("om_card", response.ExternalMessageId);
        Assert.False(response.Cancelled);
        Assert.Equal("Answer", response.Answers[2].Text);
        Assert.Null(FeishuQuestionChannel.ReadResponse(callback.GetProperty("action")));
        var cancelled = FeishuQuestionChannel.ReadResponse(
            JsonSerializer.SerializeToElement(
                new
                {
                    context = new { open_message_id = "om_card" },
                    action = new { value = body[1].GetProperty("behaviors")[0].GetProperty("value") },
                }
            )
        );
        Assert.True(cancelled!.Cancelled);
        Assert.Empty(cancelled.Answers);
    }
}
