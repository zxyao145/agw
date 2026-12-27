using System.Text.Json;
using System.Text.Json.Nodes;
using Agw.Extensions.Contracts;

namespace Agw.Extensions.Feishu;

public static class FeishuCards
{
    public static JsonElement BindCard(string confirmationUrl) =>
        ToElement(
            new JsonObject
            {
                ["schema"] = "2.0",
                ["config"] = new JsonObject { ["update_multi"] = true },
                ["header"] = new JsonObject
                {
                    ["title"] = new JsonObject
                    {
                        ["tag"] = "plain_text",
                        ["content"] = "Link your Feishu account to Agw",
                    },
                },
                ["body"] = new JsonObject
                {
                    ["direction"] = "vertical",
                    ["elements"] = new JsonArray
                    {
                        new JsonObject
                        {
                            ["tag"] = "markdown",
                            ["content"] = "Open this link while signed in to Agw to finish linking your account.",
                        },
                        new JsonObject
                        {
                            ["tag"] = "button",
                            ["text"] = new JsonObject { ["tag"] = "plain_text", ["content"] = "Confirm in Agw" },
                            ["type"] = "primary",
                            ["behaviors"] = new JsonArray
                            {
                                new JsonObject { ["type"] = "open_url", ["default_url"] = confirmationUrl },
                            },
                        },
                    },
                },
            }
        );

    public static JsonElement NotificationCard(NotificationMessage message, string? link, bool interactive)
    {
        var elements = new JsonArray
        {
            new JsonObject { ["tag"] = "markdown", ["content"] = message.Body },
        };
        if (
            interactive
            && message.Kind == ExtensionNotificationKind.Question
            && message.State == ExtensionNotificationState.Open
        )
        {
            for (int index = 0; index < message.Options.Count; index++)
            {
                elements.Add(AnswerButton(message, message.Options[index].Label, index));
            }
            if (message.AllowText)
            {
                var submit = AnswerButton(message, "Submit", null);
                submit["name"] = "submit";
                submit["form_action_type"] = "submit";
                elements.Add(
                    new JsonObject
                    {
                        ["tag"] = "form",
                        ["name"] = "answer",
                        ["elements"] = new JsonArray
                        {
                            new JsonObject
                            {
                                ["tag"] = "input",
                                ["name"] = "text",
                                ["required"] = true,
                                ["placeholder"] = new JsonObject
                                {
                                    ["tag"] = "plain_text",
                                    ["content"] = "Your answer",
                                },
                            },
                            submit,
                        },
                    }
                );
            }
        }
        if (!string.IsNullOrWhiteSpace(link))
        {
            elements.Add(
                new JsonObject
                {
                    ["tag"] = "button",
                    ["text"] = new JsonObject { ["tag"] = "plain_text", ["content"] = "Open Agw" },
                    ["type"] = "default",
                    ["behaviors"] = new JsonArray
                    {
                        new JsonObject { ["type"] = "open_url", ["default_url"] = link },
                    },
                }
            );
        }
        return ToElement(
            new JsonObject
            {
                ["schema"] = "2.0",
                ["config"] = new JsonObject { ["update_multi"] = true },
                ["header"] = new JsonObject
                {
                    ["title"] = new JsonObject { ["tag"] = "plain_text", ["content"] = message.Title },
                },
                ["body"] = new JsonObject { ["direction"] = "vertical", ["elements"] = elements },
            }
        );
    }

    private static JsonObject AnswerButton(NotificationMessage message, string label, int? option)
    {
        var value = new JsonObject
        {
            ["notificationId"] = message.NotificationId.ToString("D"),
            ["dispatchKey"] = message.DispatchKey,
        };
        if (option.HasValue)
            value["option"] = option.Value;
        return new JsonObject
        {
            ["tag"] = "button",
            ["text"] = new JsonObject { ["tag"] = "plain_text", ["content"] = label },
            ["type"] = message.Recommend == option ? "primary" : "default",
            ["behaviors"] = new JsonArray(new JsonObject { ["type"] = "callback", ["value"] = value }),
        };
    }

    public static JsonElement CallbackCard(string title, string message) =>
        ToElement(
            new JsonObject
            {
                ["schema"] = "2.0",
                ["config"] = new JsonObject { ["update_multi"] = true },
                ["header"] = new JsonObject
                {
                    ["title"] = new JsonObject { ["tag"] = "plain_text", ["content"] = title },
                },
                ["body"] = new JsonObject
                {
                    ["direction"] = "vertical",
                    ["elements"] = new JsonArray
                    {
                        new JsonObject { ["tag"] = "markdown", ["content"] = message },
                    },
                },
            }
        );

    public static JsonElement CallbackToast(string type, string content) =>
        ToElement(new JsonObject { ["type"] = type, ["content"] = content });

    private static JsonElement ToElement(JsonObject value)
    {
        using JsonDocument document = JsonDocument.Parse(value.ToJsonString());
        return document.RootElement.Clone();
    }
}
