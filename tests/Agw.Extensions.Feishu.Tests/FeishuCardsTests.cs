using System.Text.Json;
using Agw.Extensions.Contracts;
using Agw.Extensions.Feishu;
using Xunit;

namespace Agw.Extensions.Feishu.Tests;

public sealed class FeishuCardsTests
{
    [Fact]
    public void NotificationCard_WithTitleAndBody_DisplaysTitleOnlyInHeader()
    {
        var message = new NotificationMessage
        {
            NotificationId = Guid.CreateVersion7(),
            DispatchKey = "feishu-test-notice",
            ChannelKey = "feishu",
            IdempotencyKey = "feishu-test-notice",
            ContentVersion = 1,
            Kind = ExtensionNotificationKind.Notice,
            State = ExtensionNotificationState.Open,
            Title = "Agw test message",
            Body = "This message confirms the Feishu destination is configured.\n\n- **Status**: ready",
        };

        JsonElement card = FeishuCards.NotificationCard(message, link: null, interactive: true);

        Assert.Equal(message.Title, card.GetProperty("header").GetProperty("title").GetProperty("content").GetString());
        JsonElement body = Assert.Single(card.GetProperty("body").GetProperty("elements").EnumerateArray());
        Assert.Equal("markdown", body.GetProperty("tag").GetString());
        Assert.Equal(message.Body, body.GetProperty("content").GetString());
    }

    [Fact]
    public void BindCard_CardJsonVersionTwo_SupportsOpeningConfirmationLink()
    {
        const string confirmationUrl = "http://127.0.0.1:30816/api/ext/feishu/bind/confirm?code=binding-code";

        JsonElement card = FeishuCards.BindCard(confirmationUrl);

        Assert.Equal("2.0", card.GetProperty("schema").GetString());
        Assert.True(card.GetProperty("config").GetProperty("update_multi").GetBoolean());
        JsonElement behavior = card.GetProperty("body").GetProperty("elements")[1].GetProperty("behaviors")[0];
        Assert.Equal("open_url", behavior.GetProperty("type").GetString());
        Assert.Equal(confirmationUrl, behavior.GetProperty("default_url").GetString());
    }
}
