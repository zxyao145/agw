using System.Text.Json;
using Agw.Extensions.Contracts;
using Agw.Shared.Utils;
using Agw.Tools.Impl.ToolBlocks.Mode;
using Agw.Tools.Impl.Tools.Basic;

namespace Agw.Agents.Execution.HumanInteraction;

internal sealed record QuestionDelivery(
    Guid DeliveryId,
    QuestionChannelAddress Address,
    string? ExternalMessageId = null
)
{
    internal bool Matches(Guid extensionId, QuestionChannelResponse response) =>
        ExternalMessageId != null
        && DeliveryId == response.DeliveryId
        && Address.ExtensionId == extensionId
        && Address.ChannelId == response.ChannelId
        && Address.TargetId == response.TargetId
        && ExternalMessageId == response.ExternalMessageId;

    internal static bool Supports(InteractionRequest request) =>
        request
            is UserInputInteraction
            {
                InputKind: "questions",
                Source.ToolName: "ask_user_question" or "AskUserQuestion" or "request_user_input"
            }
        || TargetMode(request) != null;

    internal static ChannelAgentMode? TargetMode(InteractionRequest request)
    {
        if (
            request
                is not UserInputInteraction
                {
                    InputKind: ModeSetHumanInteractionProvider.InteractionKind,
                    Source.ToolName: ModeSetHumanInteractionProvider.ModeSetToolName,
                    Payload.ValueKind: JsonValueKind.Object
                } input
            || !input.Payload.TryGetProperty("mode", out var mode)
            || mode.ValueKind != JsonValueKind.String
        )
            return null;

        return mode.GetString() switch
        {
            ModeToolBlock.PlanModeName => ChannelAgentMode.Plan,
            ModeToolBlock.ExecuteModeName => ChannelAgentMode.Execute,
            _ => null,
        };
    }

    internal static UserInputInteraction? ReadRequest(AgwMessage message)
    {
        if (
            !AgwMessageClassifier.IsInteractionRequest(message)
            || message.AdditionalProperties?.TryGetValue("interaction", out var value) != true
            || value is not JsonElement json
        )
            return null;
        return
            json.Deserialize<InteractionRequest>(WebJsonOptions.Default) is UserInputInteraction input
            && Supports(input)
            ? input
            : null;
    }

    internal static ChannelQuestion[] Questions(UserInputInteraction input) =>
        input.Payload.GetProperty("questions").Deserialize<ChannelQuestion[]>(WebJsonOptions.Default)!;

    internal static UserInputResponse? Bind(UserInputInteraction input, QuestionChannelResponse response)
    {
        if (!Supports(input) || input.InteractionId != response.InteractionId || response.Answers is null)
            return null;
        var result = new UserInputResponse { InteractionId = input.InteractionId, Cancelled = response.Cancelled };
        if (response.Cancelled)
            return !response.ConfirmMode && response.Answers.Count == 0 ? result : null;
        if (input.InputKind == ModeSetHumanInteractionProvider.InteractionKind)
            return response.ConfirmMode && response.Answers.Count == 0
                ? result with
                {
                    ResponseData = JsonSerializer.SerializeToElement(new { confirmed = true }),
                }
                : null;
        if (response.ConfirmMode)
            return null;
        var questions = Questions(input);
        if (questions.Length == 0 || questions.Length != response.Answers.Count)
            return null;
        var answers = new Dictionary<string, string>(StringComparer.Ordinal);
        var annotations = new Dictionary<string, AskUserQuestionAnnotation>(StringComparer.Ordinal);
        for (var i = 0; i < questions.Length; i++)
        {
            var question = questions[i];
            var options = question.Options ?? [];
            var answer = response.Answers[i];
            if (
                answer?.Options == null
                || answer.Options.Any(x => x < 0 || x >= options.Count)
                || answer.Options.Distinct().Count() != answer.Options.Length
            )
                return null;
            var values = answer.Options.Order().Select(index => options[index].Label).ToList();
            if (!string.IsNullOrWhiteSpace(answer.Text))
            {
                if (!question.AllowOther && options.Count != 0)
                    return null;
                values.Add(answer.Text.Trim());
            }
            if (
                values.Count == 0
                || (!question.MultiSelect && values.Count != 1)
                || !answers.TryAdd(question.Question, string.Join(", ", values))
            )
                return null;
            if (
                !question.MultiSelect
                && answer.Options.Length == 1
                && options[answer.Options[0]].Preview is { Length: > 0 } preview
            )
                annotations.Add(question.Question, new AskUserQuestionAnnotation { Preview = preview });
        }
        return result with
        {
            ResponseData = JsonSerializer.SerializeToElement(
                new { answers, annotations = annotations.Count == 0 ? null : annotations },
                WebJsonOptions.Default
            ),
        };
    }
}

internal sealed record QuestionState(bool IsCancelled, IReadOnlyList<ChannelQuestionResult> Answers)
{
    public static QuestionState Pending { get; } = new(false, []);
    public static QuestionState Cancelled { get; } = new(true, []);
    public ChannelAgentMode? TargetMode { get; init; }

    public static QuestionState Resolve(UserInputInteraction request, UserInputResponse response)
    {
        if (QuestionDelivery.TargetMode(request) is { } mode)
            return new(response.Cancelled, []) { TargetMode = mode };
        if (response.Cancelled)
            return Cancelled;

        var data = response.ResponseData!.Value.Deserialize<AnswerData>(WebJsonOptions.Default)!;
        var answers = QuestionDelivery
            .Questions(request)
            .Select(question => new ChannelQuestionResult(
                question.Question,
                question.Secret ? "******" : data.Answers[question.Question]
            ))
            .ToArray();
        return new(false, answers);
    }

    private sealed record AnswerData(IReadOnlyDictionary<string, string> Answers);
}
