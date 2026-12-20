using System.Text.Json;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Messaging;
using Agw.Shared.Exceptions;
using Agw.Shared.Tooling;
using Agw.Shared.Utils;
using Agw.Tools.Impl.ToolBlocks.Mode;
using Agw.Tools.Impl.Tools.Basic;

namespace Agw.Agents.Execution.HumanInteraction.Application;

/// <summary>Shared permission and response rules, independent of SDK, transport and persistence.</summary>
internal static class InteractionRules
{
    /// <summary>
    /// 自动决定只作用于工具审批：FullAccess 或已有有效授权时批准；用户输入与 HumanGate 永远需要用户。自动批准不产生新的授权。
    /// Automatic decisions apply to tool approvals only: FullAccess or an effective grant approves; user input and HumanGate always need the user. Automatic approvals create no new grant.
    /// </summary>
    public static ToolApprovalDecision? AutomaticallyApprove(
        InteractionRequest request,
        AgwPermissionMode? mode,
        bool granted
    ) =>
        request is ToolApprovalInteraction && (mode == AgwPermissionMode.FullAccess || granted)
            ? new ToolApprovalDecision
            {
                InteractionId = request.InteractionId,
                Approved = true,
                Scope = ApprovalScope.Once,
            }
            : null;

    /// <summary>
    /// 构造 ResultOnly 下的拒绝答复，让 Agent 拿到结果后继续本轮。
    /// Builds the declining response used under ResultOnly so the Agent continues the turn with a result in hand.
    /// </summary>
    public static InteractionResponse Decline(InteractionRequest request) =>
        request switch
        {
            ToolApprovalInteraction => new ToolApprovalDecision
            {
                InteractionId = request.InteractionId,
                Approved = false,
                Scope = ApprovalScope.Once,
            },
            WorkflowGateInteraction => new WorkflowGateDecision
            {
                InteractionId = request.InteractionId,
                Approved = false,
            },
            _ => new UserInputResponse { InteractionId = request.InteractionId, Cancelled = true },
        };

    public static InteractionResponse ValidateAndNormalize(
        InteractionRequest request,
        InteractionResponse response,
        AgwPermissionMode? mode
    )
    {
        if (!string.Equals(request.InteractionId, response.InteractionId, StringComparison.Ordinal))
        {
            throw new AgwException(ErrorCodes.InvalidParam, "The response does not match this interaction.");
        }

        return (request, response) switch
        {
            (ToolApprovalInteraction, ToolApprovalDecision decision) when Enum.IsDefined(decision.Scope) =>
                decision with
                {
                    Scope = !decision.Approved
                        ? ApprovalScope.Once
                        : mode switch
                        {
                            AgwPermissionMode.FullAccess => ApprovalScope.AlwaysTool,
                            AgwPermissionMode.AlwaysAsk => ApprovalScope.Once,
                            AgwPermissionMode.AllowSameArguments => ApprovalScope.AlwaysArguments,
                            _ => decision.Scope,
                        },
                },
            (WorkflowGateInteraction, WorkflowGateDecision { Approved: false }) => response,
            (
                WorkflowGateInteraction { Source.ToolName: AgentflowRequestOrigin.PlanReviewPort },
                WorkflowGateDecision decision
            )
                when string.Equals(decision.ChoiceId, "revise", StringComparison.Ordinal)
                    && string.IsNullOrWhiteSpace(decision.ResponseText) => throw new AgwException(
                ErrorCodes.InvalidParam,
                "Plan review requires text when requesting a revision."
            ),
            (WorkflowGateInteraction gateRequest, WorkflowGateDecision decision)
                when gateRequest.Choices.Any(choice =>
                    string.Equals(choice.ChoiceId, decision.ChoiceId, StringComparison.Ordinal)
                ) => decision with
            {
                ResponseText = gateRequest.AllowResponseText ? decision.ResponseText : null,
            },
            (WorkflowGateInteraction, WorkflowGateDecision) => throw new AgwException(
                ErrorCodes.InvalidParam,
                "choiceId is not a choice of this request."
            ),
            (UserInputInteraction, UserInputResponse { Cancelled: true }) => response,
            (UserInputInteraction inputRequest, UserInputResponse { ResponseData: { } data } userInputResponse) =>
                ValidateUserInputResponse(inputRequest, data, userInputResponse),
            _ => throw new AgwException(
                ErrorCodes.InvalidParam,
                "The response kind or content does not match this interaction."
            ),
        };
    }

    public static void RequireInteractiveExecution(InteractionRequest request, HumanInteractionPolicy policy)
    {
        if (
            policy == HumanInteractionPolicy.Reject
            || policy == HumanInteractionPolicy.AllowAskUserQuestion
                && request
                    is not UserInputInteraction
                    {
                        Source.ToolName: ToolDefinitionNames.AskUserQuestion,
                        InputKind: "questions",
                    }
        )
        {
            throw new AgwException(
                ErrorCodes.AgentExecutionFailed,
                $"Human interaction for '{request.Source.ToolName ?? request.Source.NodeName ?? request.Source.NodeId}' is not supported during unattended execution."
            );
        }
    }

    private static InteractionResponse ValidateUserInputResponse(
        UserInputInteraction request,
        JsonElement responseData,
        UserInputResponse response
    ) =>
        request.InputKind switch
        {
            "questions" => ValidateQuestionsResponse(request, responseData, response),
            ModeSetHumanInteractionProvider.InteractionKind
                when request.Source.ToolName == ModeSetHumanInteractionProvider.ModeSetToolName =>
                ModeSetHumanInteractionProvider.ValidateConfirmation(response),
            "reply" => ValidateReplyResponse(responseData, response),
            _ => response,
        };

    private static InteractionResponse ValidateQuestionsResponse(
        UserInputInteraction request,
        JsonElement responseData,
        UserInputResponse response
    )
    {
        var questionsPayload = DeserializeRequired<AskUserQuestionToolParams>(
            request.Payload,
            "The questions request is invalid."
        );
        var responsePayload = DeserializeRequired<QuestionsResponseData>(
            responseData,
            "The questions response is invalid."
        );
        var questions = questionsPayload.Questions;
        if (questions is null || questions.Count == 0)
            throw new AgwException(ErrorCodes.InvalidParam, "At least one question is required.");

        _ = AskUserQuestionTool.ValidateAnswers(questions, responsePayload.Answers, responsePayload.Annotations);

        using var payloadDocument = JsonDocument.Parse(request.Payload.GetRawText());
        if (
            payloadDocument.RootElement.ValueKind != JsonValueKind.Object
            || !payloadDocument.RootElement.TryGetProperty("questions", out var questionElements)
            || questionElements.ValueKind != JsonValueKind.Array
            || questionElements.GetArrayLength() != questions.Count
        )
            throw new AgwException(ErrorCodes.InvalidParam, "The questions request is invalid.");

        for (var index = 0; index < questions.Count; index++)
        {
            var questionElement = questionElements[index];
            var options = ReadQuestionOptions(questionElement);
            var allowOther = ReadAllowOther(questionElement);
            var answer = responsePayload.Answers![questions[index].Question];
            if (!allowOther && options.Count > 0 && !options.Contains(answer))
                throw new AgwException(ErrorCodes.InvalidParam, "An answer must match one of the available options.");
        }

        return response;
    }

    private static InteractionResponse ValidateReplyResponse(JsonElement responseData, UserInputResponse response)
    {
        var reply = DeserializeRequired<ReplyResponseData>(responseData, "The reply response is invalid.");
        if (reply.Input?.Contents is null)
            throw new AgwException(ErrorCodes.InvalidParam, "Reply input is required.");

        _ = AgwMessageUtil.CreateUserChatMessage(reply.Input);
        var hasImage = reply.Input.Contents.OfType<AgwDataContent>().Any(content => !content.Data.IsEmpty);
        if (string.IsNullOrWhiteSpace(AgwMessageUtil.ExtractInputText(reply.Input)) && !hasImage)
            throw new AgwException(ErrorCodes.InvalidParam, "Reply input must contain text, an image, or a URI.");
        return response;
    }

    private static HashSet<string> ReadQuestionOptions(JsonElement questionElement)
    {
        if (
            questionElement.ValueKind != JsonValueKind.Object
            || !questionElement.TryGetProperty("options", out var options)
            || options.ValueKind == JsonValueKind.Null
        )
            return new HashSet<string>(StringComparer.Ordinal);
        if (options.ValueKind != JsonValueKind.Array)
            throw new AgwException(ErrorCodes.InvalidParam, "Question options must be an array.");

        var labels = new HashSet<string>(StringComparer.Ordinal);
        foreach (var option in options.EnumerateArray())
        {
            if (
                option.ValueKind != JsonValueKind.Object
                || !option.TryGetProperty("label", out var label)
                || label.ValueKind != JsonValueKind.String
            )
                throw new AgwException(ErrorCodes.InvalidParam, "Each question option requires a label.");
            labels.Add(label.GetString()!);
        }
        return labels;
    }

    private static bool ReadAllowOther(JsonElement questionElement)
    {
        if (questionElement.ValueKind != JsonValueKind.Object)
            throw new AgwException(ErrorCodes.InvalidParam, "Each question must be an object.");
        if (!questionElement.TryGetProperty("allowOther", out var allowOther))
            return true;
        if (allowOther.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw new AgwException(ErrorCodes.InvalidParam, "allowOther must be a boolean.");
        return allowOther.GetBoolean();
    }

    private static T DeserializeRequired<T>(JsonElement value, string errorMessage)
        where T : class
    {
        if (value.ValueKind == JsonValueKind.Undefined)
            throw new AgwException(ErrorCodes.InvalidParam, errorMessage);
        try
        {
            return JsonUtil.Deserialize<T>(value.GetRawText())
                ?? throw new AgwException(ErrorCodes.InvalidParam, errorMessage);
        }
        catch (JsonException exception)
        {
            throw new AgwException(ErrorCodes.InvalidParam, errorMessage, exception);
        }
    }

    private sealed record QuestionsResponseData
    {
        public Dictionary<string, string>? Answers { get; init; }

        public Dictionary<string, AskUserQuestionAnnotation>? Annotations { get; init; }
    }

    private sealed record ReplyResponseData
    {
        public AgwUserInput? Input { get; init; }
    }
}
