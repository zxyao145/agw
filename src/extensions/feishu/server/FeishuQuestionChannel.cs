using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Agw.Agents.Contracts.Execution;
using Agw.Extensions.Contracts;
using Agw.Extensions.Sdk;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;

namespace Agw.Extensions.Feishu;

public sealed class FeishuQuestionChannel : IExtensionQuestionChannel
{
    private const string ModeChangeTitle = "Agw · Mode Change";
    private readonly FeishuDbContext _db;
    private readonly FeishuNodeBridge _bridge;
    private readonly FeishuRuntimeState _runtime;

    public FeishuQuestionChannel(FeishuDbContext db, FeishuNodeBridge bridge, FeishuRuntimeState runtime)
    {
        _db = db;
        _bridge = bridge;
        _runtime = runtime;
    }

    private IQueryable<FeishuDestination> Users => FeishuDestination.Query(_db).Where(target => target.IsUser);

    public async ValueTask<IReadOnlyList<QuestionChannelTarget>> ListTargetsAsync(CancellationToken cancellationToken)
    {
        var targets = await (
            from target in Users
            join app in _db.Apps.AsNoTracking() on target.AppId equals app.Id
            where app.Enabled && app.Mode == FeishuAppMode.App
            orderby app.Name, target.Name, target.ReceiveId
            select new
            {
                target.QuestionTargetId,
                AppName = app.Name,
                target.Name,
                target.ReceiveId,
            }
        ).ToListAsync(cancellationToken);
        return targets
            .Select(t => new QuestionChannelTarget(
                t.QuestionTargetId.ToString("D"),
                $"{t.AppName} / {t.Name} · {t.ReceiveId}"
            ))
            .ToArray();
    }

    private async Task<(FeishuApp App, string OpenId)> ResolveAsync(
        string targetId,
        CancellationToken cancellationToken
    )
    {
        if (!Guid.TryParse(targetId, out var id))
            throw new AgwException(ErrorCodes.InvalidParam);
        var recipient = await (
            from target in Users
            join app in _db.Apps.AsNoTracking() on target.AppId equals app.Id
            where target.QuestionTargetId == id && app.Enabled && app.Mode == FeishuAppMode.App
            select new { App = app, target.ReceiveId }
        ).SingleOrDefaultAsync(cancellationToken);
        if (recipient is null)
            throw new AgwException(ErrorCodes.ExtensionUnavailable);
        return (recipient.App, recipient.ReceiveId);
    }

    public async ValueTask<QuestionDeliveryResult> SendAsync(
        QuestionChannelRequest request,
        CancellationToken cancellationToken
    )
    {
        var (app, openId) = await ResolveAsync(request.TargetId, cancellationToken);
        var message = await _bridge.SendApplicationCardAsync(
            _runtime.ToNodeApplication(app),
            FeishuTargetKind.User,
            openId,
            CreateCard(request),
            request.DeliveryId.ToString("D"),
            cancellationToken
        );
        return new(message.MessageId);
    }

    public async ValueTask UpdateAsync(QuestionChannelUpdate update, CancellationToken cancellationToken)
    {
        var (app, _) = await ResolveAsync(update.TargetId, cancellationToken);
        await _bridge.UpdateApplicationCardAsync(
            _runtime.ToNodeApplication(app),
            update.ExternalMessageId,
            CreateUpdateCard(update),
            cancellationToken
        );
    }

    internal static JsonElement CreateUpdateCard(QuestionChannelUpdate update)
    {
        if (update.TargetMode is { } mode)
        {
            var decision = update.Cancelled ? "已取消切换" : "已确认切换";
            return FeishuCards.CallbackCard(ModeChangeTitle, $"{ModePrompt(mode)}\n\n{decision}");
        }
        if (update.Cancelled)
            return FeishuCards.CallbackCard("Agw", "Cancelled");

        var answers = update.Answers.Select(item =>
            $"**{EscapeMarkdown(item.Question)}**<br>{EscapeMarkdown(item.Answer)}"
        );
        return FeishuCards.CallbackCard("Agw · Answered", string.Join("\n\n", answers));
    }

    internal static JsonElement CreateCard(QuestionChannelRequest request)
    {
        if (request.TargetMode is { } mode)
            return Card(
                ModeChangeTitle,
                new JsonObject { ["tag"] = "markdown", ["content"] = ModePrompt(mode) },
                new JsonObject
                {
                    ["tag"] = "column_set",
                    ["flex_mode"] = "none",
                    ["columns"] = new JsonArray(ModeButtonColumn(request, false), ModeButtonColumn(request, true)),
                }
            );

        var elements = new JsonArray();
        for (var i = 0; i < request.Questions.Count; i++)
        {
            var question = request.Questions[i];
            elements.Add(
                Text(
                    string.IsNullOrEmpty(question.Header)
                        ? question.Question
                        : $"{question.Header}\n{question.Question}"
                )
            );
            if (question.Options is { Count: > 0 } options)
            {
                var choices = new JsonArray();
                for (var j = 0; j < options.Count; j++)
                {
                    var option = options[j];
                    var label = $"{j + 1}. {option.Label}";
                    choices.Add(
                        new JsonObject { ["text"] = Plain(label), ["value"] = j.ToString(CultureInfo.InvariantCulture) }
                    );
                    var content = $"**{EscapeMarkdown(label)}**";
                    if (!string.IsNullOrEmpty(option.Description))
                        content += $"<br>{EscapeMarkdown(option.Description)}";
                    if (!string.IsNullOrEmpty(option.Preview))
                        content += $"<br>{EscapeMarkdown(option.Preview)}";
                    elements.Add(new JsonObject { ["tag"] = "markdown", ["content"] = content });
                }
                elements.Add(
                    new JsonObject
                    {
                        ["tag"] = question.MultiSelect ? "multi_select_static" : "select_static",
                        ["name"] = $"choice_{i}",
                        ["options"] = choices,
                        ["required"] = !question.AllowOther,
                        ["placeholder"] = Plain(question.MultiSelect ? "Select one or more" : "Select one"),
                    }
                );
            }
            if (question.AllowOther || question.Options is not { Count: > 0 })
                elements.Add(
                    new JsonObject
                    {
                        ["tag"] = "input",
                        ["name"] = $"text_{i}",
                        ["placeholder"] = Plain(question.Options is { Count: > 0 } ? "Other" : "Your answer"),
                        ["required"] = question.Options is not { Count: > 0 },
                    }
                );
        }
        elements.Add(Button(request, false));
        var form = new JsonObject
        {
            ["tag"] = "form",
            ["name"] = "questions",
            ["elements"] = elements,
        };
        return Card("Agw · Questions", form, Button(request, true));
    }

    private static string ModePrompt(ChannelAgentMode mode) => $"是否切换到 **{mode}** 模式？";

    private static JsonObject ModeButtonColumn(QuestionChannelRequest request, bool cancel) =>
        new()
        {
            ["tag"] = "column",
            ["width"] = "weighted",
            ["weight"] = 1,
            ["elements"] = new JsonArray(Button(request, cancel)),
        };

    private static JsonElement Card(string title, params JsonNode[] elements) =>
        JsonSerializer.SerializeToElement(
            new JsonObject
            {
                ["schema"] = "2.0",
                ["config"] = new JsonObject { ["update_multi"] = true },
                ["header"] = new JsonObject { ["title"] = Plain(title) },
                ["body"] = new JsonObject { ["elements"] = new JsonArray(elements) },
            }
        );

    private static string EscapeMarkdown(string text) =>
        Regex.Replace(text, @"[\\`*_\[\]<>~&|]", @"\$&").ReplaceLineEndings("<br>");

    private static JsonObject Plain(string content) => new() { ["tag"] = "plain_text", ["content"] = content };

    private static JsonObject Text(string content) => new() { ["tag"] = "div", ["text"] = Plain(content) };

    private static JsonObject Button(QuestionChannelRequest request, bool cancel)
    {
        var value = new JsonObject
        {
            ["deliveryId"] = request.DeliveryId.ToString("D"),
            ["turnId"] = request.TurnId.ToString("D"),
            ["interactionId"] = request.InteractionId,
            ["targetId"] = request.TargetId,
            ["cancel"] = cancel,
        };
        var label = request.TargetMode != null ? (cancel ? "取消" : "确认切换") : (cancel ? "Cancel" : "Submit");
        var button = new JsonObject
        {
            ["tag"] = "button",
            ["text"] = Plain(label),
            ["type"] = cancel ? "default" : "primary",
            ["behaviors"] = new JsonArray(new JsonObject { ["type"] = "callback", ["value"] = value }),
        };
        if (request.TargetMode != null)
        {
            button["width"] = "fill";
            if (!cancel)
                value["confirmMode"] = true;
        }
        else if (!cancel)
        {
            value["count"] = request.Questions.Count;
            button["name"] = "submit";
            button["form_action_type"] = "submit";
        }
        return button;
    }

    internal static bool IsQuestion(JsonElement payload) =>
        payload.ValueKind == JsonValueKind.Object
        && payload.TryGetProperty("action", out var action)
        && action.ValueKind == JsonValueKind.Object
        && action.TryGetProperty("value", out var value)
        && value.ValueKind == JsonValueKind.Object
        && value.TryGetProperty("deliveryId", out _);

    internal static async Task<FeishuCallbackAcknowledgement> RespondAsync(
        FeishuDbContext db,
        FeishuApp app,
        IExtensionContext owner,
        JsonElement payload,
        CancellationToken token
    )
    {
        if (
            ReadString(payload, "app_id") is not { } appId
            || appId != app.AppId
            || !payload.TryGetProperty("operator", out var actor)
            || ReadString(actor, "open_id") is not { } openId
        )
            return Acknowledge(QuestionResponseStatus.Unavailable);
        var response = ReadResponse(payload);
        if (response is null)
            return Acknowledge(QuestionResponseStatus.Invalid);
        var id = Guid.Parse(response.TargetId);
        if (
            !app.Enabled
            || app.Mode != FeishuAppMode.App
            || app.CreateBy != owner.CurrentUser.RequiredUserId
            || !await FeishuDestination
                .Query(db)
                .AnyAsync(
                    target =>
                        target.AppId == app.Id
                        && target.IsUser
                        && target.QuestionTargetId == id
                        && target.ReceiveId == openId,
                    token
                )
        )
            return Acknowledge(QuestionResponseStatus.Unavailable);
        var result = await owner.HostCapabilities.GetRequired<IQuestionResponseFacade>().SubmitAsync(response, token);
        return Acknowledge(result);
    }

    private static string? ReadString(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object
        && element.TryGetProperty(name, out var field)
        && field.ValueKind == JsonValueKind.String
        && !string.IsNullOrWhiteSpace(field.GetString())
            ? field.GetString()
            : null;

    internal static QuestionChannelResponse? ReadResponse(JsonElement payload)
    {
        if (
            !IsQuestion(payload)
            || !payload.TryGetProperty("context", out var context)
            || ReadString(context, "open_message_id") is not { } messageId
        )
            return null;
        var action = payload.GetProperty("action");
        var value = action.GetProperty("value");
        if (
            !Guid.TryParse(ReadString(value, "targetId"), out var targetId)
            || !Guid.TryParse(ReadString(value, "turnId"), out var turnId)
            || !Guid.TryParse(ReadString(value, "deliveryId"), out var deliveryId)
            || ReadString(value, "interactionId") is not { } interactionId
            || !value.TryGetProperty("cancel", out var cancel)
            || cancel.ValueKind is not (JsonValueKind.True or JsonValueKind.False)
        )
            return null;
        var confirmMode = value.TryGetProperty("confirmMode", out var confirmation);
        if (confirmMode && (confirmation.ValueKind != JsonValueKind.True || cancel.GetBoolean()))
            return null;
        List<ChannelQuestionAnswer> answers = [];
        if (!cancel.GetBoolean() && !confirmMode)
        {
            if (
                !value.TryGetProperty("count", out var count)
                || count.ValueKind != JsonValueKind.Number
                || !count.TryGetInt32(out var total)
                || !action.TryGetProperty("form_value", out var form)
                || ReadAnswers(form, total) is not { } submitted
            )
                return null;
            answers = submitted;
        }
        return new QuestionChannelResponse(
            turnId,
            interactionId,
            deliveryId,
            FeishuChannel.Id,
            targetId.ToString("D"),
            messageId,
            cancel.GetBoolean(),
            answers
        )
        {
            ConfirmMode = confirmMode,
        };
    }

    internal static List<ChannelQuestionAnswer>? ReadAnswers(JsonElement form, int count)
    {
        if (form.ValueKind != JsonValueKind.Object || count < 1 || count > form.EnumerateObject().Count())
            return null;
        var answers = new List<ChannelQuestionAnswer>();
        for (var i = 0; i < count; i++)
        {
            var selected = new List<int>();
            if (form.TryGetProperty($"choice_{i}", out var choice) && choice.ValueKind != JsonValueKind.Null)
            {
                IEnumerable<JsonElement> values =
                    choice.ValueKind == JsonValueKind.Array ? choice.EnumerateArray() : [choice];
                foreach (var item in values)
                {
                    if (item.ValueKind == JsonValueKind.String && item.GetString() == "")
                        continue;
                    if (
                        item.ValueKind != JsonValueKind.String
                        || !int.TryParse(
                            item.GetString(),
                            NumberStyles.None,
                            CultureInfo.InvariantCulture,
                            out var index
                        )
                    )
                        return null;
                    selected.Add(index);
                }
            }
            if (
                form.TryGetProperty($"text_{i}", out var input)
                && input.ValueKind is not (JsonValueKind.Null or JsonValueKind.String)
            )
                return null;
            var text = input.ValueKind == JsonValueKind.String ? input.GetString() : null;
            answers.Add(new(selected.ToArray(), text));
        }
        return answers;
    }

    private static FeishuCallbackAcknowledgement Acknowledge(QuestionResponseStatus status)
    {
        var text = status switch
        {
            QuestionResponseStatus.Accepted => "Submitted",
            QuestionResponseStatus.AlreadyHandled => "This question has already been handled.",
            QuestionResponseStatus.Invalid => "Check the answers and submit again.",
            _ => "This question is unavailable.",
        };
        var success = status == QuestionResponseStatus.Accepted;
        return new FeishuCallbackAcknowledgement
        {
            State = success ? FeishuCallbackState.Completed : FeishuCallbackState.Rejected,
            Message = text,
            Toast = FeishuCards.CallbackToast(success ? "success" : "error", text),
        };
    }
}
