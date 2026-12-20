using System.Text.Json;
using Agw.Extensions.Contracts;
using Xunit;

namespace Agw.Extensions.Feishu.Tests;

public sealed class FeishuQuestionChannelTests
{
    [Theory]
    [InlineData(ChannelAgentMode.Execute, false, "确认切换", "已确认切换")]
    [InlineData(ChannelAgentMode.Plan, true, "取消", "已取消切换")]
    public void CreateCard_ModeChange_ButtonReturnsDecisionAndUpdateShowsTarget(
        ChannelAgentMode mode,
        bool cancel,
        string label,
        string result
    )
    {
        var request = new QuestionChannelRequest(
            Guid.CreateVersion7(),
            "mode",
            Guid.CreateVersion7(),
            Guid.CreateVersion7().ToString("D"),
            []
        )
        {
            TargetMode = mode,
        };
        var card = FeishuQuestionChannel.CreateCard(request);
        Assert.Equal(
            "Agw · Mode Change",
            card.GetProperty("header").GetProperty("title").GetProperty("content").GetString()
        );
        var body = card.GetProperty("body").GetProperty("elements");
        Assert.Equal($"是否切换到 **{mode}** 模式？", body[0].GetProperty("content").GetString());
        var columns = body[1].GetProperty("columns");
        Assert.Equal(2, columns.GetArrayLength());
        var button = columns[cancel ? 1 : 0].GetProperty("elements")[0];
        Assert.Equal(label, button.GetProperty("text").GetProperty("content").GetString());
        Assert.False(button.TryGetProperty("form_action_type", out _));
        var value = button.GetProperty("behaviors")[0].GetProperty("value");
        var callback = JsonSerializer.SerializeToElement(
            new { context = new { open_message_id = "om_mode" }, action = new { value } }
        );
        var response = FeishuQuestionChannel.ReadResponse(callback)!;
        Assert.Equal(request.DeliveryId, response.DeliveryId);
        Assert.Equal(cancel, response.Cancelled);
        Assert.Equal(!cancel, response.ConfirmMode);
        Assert.Empty(response.Answers);

        var update = new QuestionChannelUpdate(request.TargetId, request.DeliveryId, "om_mode", cancel)
        {
            TargetMode = mode,
        };
        var updated = FeishuQuestionChannel.CreateUpdateCard(update);
        var message = Assert.Single(updated.GetProperty("body").GetProperty("elements").EnumerateArray());
        Assert.Equal($"是否切换到 **{mode}** 模式？\n\n{result}", message.GetProperty("content").GetString());
    }

    [Fact]
    public void CreateUpdateCard_Answered_ShowsEachQuestionAndAnswerWithoutControls()
    {
        var update = new QuestionChannelUpdate("target", Guid.CreateVersion7(), "om_1", false)
        {
            Answers = [new("Color?", "Red, Blue"), new("Notes?", "Use *this*\n<at id=all></at>")],
        };
        var card = FeishuQuestionChannel.CreateUpdateCard(update);
        var content = Assert.Single(card.GetProperty("body").GetProperty("elements").EnumerateArray());
        Assert.Equal("markdown", content.GetProperty("tag").GetString());
        Assert.Equal(
            "**Color?**<br>Red, Blue\n\n**Notes?**<br>Use \\*this\\*<br>\\<at id=all\\>\\</at\\>",
            content.GetProperty("content").GetString()
        );
    }

    [Fact]
    public void CreateUpdateCard_Cancelled_ShowsCancelledStatus()
    {
        var update = new QuestionChannelUpdate("target", Guid.CreateVersion7(), "om_1", true);
        var card = FeishuQuestionChannel.CreateUpdateCard(update);
        var content = Assert.Single(card.GetProperty("body").GetProperty("elements").EnumerateArray());
        Assert.Equal("Cancelled", content.GetProperty("content").GetString());
    }

    [Fact]
    public void CreateCard_NumberedOptions_BoldsLabelsAndPreservesChoiceValues()
    {
        var request = new QuestionChannelRequest(
            Guid.CreateVersion7(),
            "interaction",
            Guid.CreateVersion7(),
            "target",
            [
                new(
                    "Proxy?",
                    [new("可选记住 (Recommended)", "Description", "Preview"), new("始终记住"), new("仅本次运行")]
                ),
                new("Choose", [new("A_*"), new("B")], MultiSelect: true),
            ]
        );
        var fields = FeishuQuestionChannel
            .CreateCard(request)
            .GetProperty("body")
            .GetProperty("elements")[0]
            .GetProperty("elements")
            .EnumerateArray()
            .ToArray();
        var labels = fields.Where(field => field.GetProperty("tag").GetString() == "markdown");
        Assert.Equal(
            [
                "**1. 可选记住 (Recommended)**<br>Description<br>Preview",
                "**2. 始终记住**",
                "**3. 仅本次运行**",
                @"**1. A\_\***",
                "**2. B**",
            ],
            labels.Select(label => label.GetProperty("content").GetString())
        );
        var single = Assert.Single(fields, field => field.GetProperty("tag").GetString() == "select_static");
        var choices = single.GetProperty("options").EnumerateArray().ToArray();
        Assert.Equal(
            ["1. 可选记住 (Recommended)", "2. 始终记住", "3. 仅本次运行"],
            choices.Select(choice => choice.GetProperty("text").GetProperty("content").GetString())
        );
        Assert.Equal(["0", "1", "2"], choices.Select(choice => choice.GetProperty("value").GetString()));
        var multi = Assert.Single(fields, field => field.GetProperty("tag").GetString() == "multi_select_static");
        Assert.Equal("1. A_*", multi.GetProperty("options")[0].GetProperty("text").GetProperty("content").GetString());
    }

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
