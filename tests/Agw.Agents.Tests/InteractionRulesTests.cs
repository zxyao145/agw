using System.Text.Json;
using Agw.Agents.Contracts.Messages;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Shared.Exceptions;
using Agw.Shared.Tooling;
using Agw.Shared.Utils;

namespace Agw.Agents.Tests;

public class InteractionRulesTests
{
    [Fact]
    public void ValidateAndNormalize_GateChoiceNotInRequest_ThrowsInvalidParam()
    {
        var request = InteractionTestData.Gate(
            "gate",
            choices:
            [
                new WorkflowGateChoice("choice-1", "Approve"),
                new WorkflowGateChoice("choice-2", "Request changes"),
            ]
        );

        var error = Assert.Throws<AgwException>(() =>
            InteractionRules.ValidateAndNormalize(
                request,
                new WorkflowGateDecision
                {
                    InteractionId = "gate",
                    Approved = true,
                    ChoiceId = "choice-3",
                },
                null
            )
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
    }

    [Fact]
    public void ValidateAndNormalize_ResponseTextNotAllowed_DropsResponseText()
    {
        var request = InteractionTestData.Gate(
            "gate",
            choices: [new WorkflowGateChoice("choice-1", "Approve")],
            allowResponseText: false
        );

        var result = Assert.IsType<WorkflowGateDecision>(
            InteractionRules.ValidateAndNormalize(
                request,
                new WorkflowGateDecision
                {
                    InteractionId = "gate",
                    Approved = true,
                    ChoiceId = "choice-1",
                    ResponseText = "free text",
                },
                null
            )
        );

        Assert.Null(result.ResponseText);
    }

    [Theory]
    [InlineData(AgwPermissionMode.AlwaysAsk, ApprovalScope.Once)]
    [InlineData(AgwPermissionMode.AllowSameArguments, ApprovalScope.AlwaysArguments)]
    [InlineData(AgwPermissionMode.FullAccess, ApprovalScope.AlwaysTool)]
    public void ValidateAndNormalize_ApprovedTool_EnforcesMode(AgwPermissionMode mode, ApprovalScope scope)
    {
        var request = InteractionTestData.Tool("tool");
        var result = Assert.IsType<ToolApprovalDecision>(
            InteractionRules.ValidateAndNormalize(
                request,
                new ToolApprovalDecision
                {
                    InteractionId = "tool",
                    Approved = true,
                    Scope = ApprovalScope.AlwaysTool,
                },
                mode
            )
        );
        Assert.Equal(scope, result.Scope);
    }

    [Theory]
    [InlineData("tool", AgwPermissionMode.AlwaysAsk, false)]
    [InlineData("tool", AgwPermissionMode.AllowSameArguments, false)]
    [InlineData("tool", AgwPermissionMode.FullAccess, true)]
    [InlineData("granted-tool", AgwPermissionMode.AlwaysAsk, true)]
    [InlineData("granted-tool", AgwPermissionMode.AllowSameArguments, true)]
    [InlineData("granted-tool", AgwPermissionMode.FullAccess, true)]
    [InlineData("input", AgwPermissionMode.AlwaysAsk, false)]
    [InlineData("input", AgwPermissionMode.AllowSameArguments, false)]
    [InlineData("input", AgwPermissionMode.FullAccess, false)]
    [InlineData("gate", AgwPermissionMode.AlwaysAsk, false)]
    [InlineData("gate", AgwPermissionMode.AllowSameArguments, false)]
    [InlineData("gate", AgwPermissionMode.FullAccess, false)]
    public void AutomaticallyApprove_RequestKindAndMode_ApprovesOnlyFullAccessOrGrantedTools(
        string kind,
        AgwPermissionMode mode,
        bool expected
    )
    {
        InteractionRequest request = kind switch
        {
            "tool" or "granted-tool" => InteractionTestData.Tool(kind),
            "input" => InteractionTestData.Input(kind),
            _ => InteractionTestData.Gate(kind),
        };

        // 输入与 HumanGate 即使带有授权也需要用户。
        // Input and HumanGate need the user even with a grant.
        var decision = InteractionRules.AutomaticallyApprove(request, mode, granted: kind != "tool");

        Assert.Equal(expected, decision != null);
        if (decision != null)
        {
            Assert.True(decision.Approved);
            Assert.Equal(ApprovalScope.Once, decision.Scope);
            Assert.Equal(request.InteractionId, decision.InteractionId);
        }
    }

    [Fact]
    public async Task UnattendedHandler_EveryRequestKind_FailsExecution()
    {
        var handler = new UnattendedInteractionHandler();

        foreach (
            var request in new InteractionRequest[]
            {
                InteractionTestData.Tool("tool"),
                InteractionTestData.Gate("gate"),
                InteractionTestData.Input("input"),
            }
        )
        {
            var error = await Assert.ThrowsAsync<AgwException>(async () =>
                await handler.ResolveAsync(request, TestContext.Current.CancellationToken)
            );
            Assert.Equal(ErrorCodes.AgentExecutionFailed.Code, error.Code);
        }
    }

    [Fact]
    public async Task ResolveAsync_AskUserQuestionPolicy_PendsBuiltInQuestion()
    {
        var handler = new PendingInteractionHandler(
            HumanInteractionPolicy.AllowAskUserQuestion,
            new InteractionRequestRegistry()
        );
        var request = InteractionTestData.Input("question");

        var resolution = await handler.ResolveAsync(request, TestContext.Current.CancellationToken);

        Assert.Same(request, Assert.IsType<InteractionResolution.Pending>(resolution).Request);
    }

    [Fact]
    public async Task ResolveAsync_AskUserQuestionPolicy_RejectsOtherInteractions()
    {
        var handler = new PendingInteractionHandler(
            HumanInteractionPolicy.AllowAskUserQuestion,
            new InteractionRequestRegistry()
        );
        var input = InteractionTestData.Input("input");
        InteractionRequest[] requests =
        [
            InteractionTestData.Tool("approval", ToolDefinitionNames.AskUserQuestion),
            InteractionTestData.Gate("gate"),
            input with
            {
                InputKind = "reply",
            },
            input with
            {
                Source = input.Source with { ToolName = "request_user_input" },
            },
        ];

        foreach (var request in requests)
        {
            var error = await Assert.ThrowsAsync<AgwException>(async () =>
                await handler.ResolveAsync(request, TestContext.Current.CancellationToken)
            );
            Assert.Equal(ErrorCodes.AgentExecutionFailed.Code, error.Code);
        }
    }

    [Fact]
    public void ValidateAndNormalize_UnknownScope_RejectsResponse()
    {
        Assert.Throws<AgwException>(() =>
            InteractionRules.ValidateAndNormalize(
                InteractionTestData.Tool("tool"),
                new ToolApprovalDecision
                {
                    InteractionId = "tool",
                    Approved = true,
                    Scope = (ApprovalScope)999,
                },
                null
            )
        );
    }

    [Fact]
    public void InteractionRules_QuestionsAnswerNotInOptions_RejectedAndPendingKept()
    {
        var request = QuestionsRequest(
            "questions",
            new
            {
                questions = new[]
                {
                    new
                    {
                        question = "Color?",
                        options = new[] { new { label = "Red" }, new { label = "Blue" } },
                        allowOther = false,
                    },
                },
            }
        );

        var exception = Assert.Throws<AgwException>(() =>
            InteractionRules.ValidateAndNormalize(
                request,
                QuestionsResponse("questions", new Dictionary<string, string> { ["Color?"] = "Green" }),
                null
            )
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, exception.Code);
    }

    [Fact]
    public void InteractionRules_QuestionsWithoutOptions_RequiresText()
    {
        var request = QuestionsRequest(
            "questions",
            new { questions = new[] { new { question = "Details?", options = Array.Empty<object>() } } }
        );

        var empty = Assert.Throws<AgwException>(() =>
            InteractionRules.ValidateAndNormalize(
                request,
                QuestionsResponse("questions", new Dictionary<string, string> { ["Details?"] = " " }),
                null
            )
        );
        var accepted = InteractionRules.ValidateAndNormalize(
            request,
            QuestionsResponse("questions", new Dictionary<string, string> { ["Details?"] = "Use the local option" }),
            null
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, empty.Code);
        Assert.IsType<UserInputResponse>(accepted);
    }

    [Fact]
    public void InteractionRules_ReplyWithImage_Accepted()
    {
        var request = ReplyRequest("reply");
        var response = new UserInputResponse
        {
            InteractionId = "reply",
            Cancelled = false,
            ResponseData = JsonElementFromObject(
                new
                {
                    input = new AgwUserInput { Contents = [new AgwDataContent(new byte[] { 1, 2, 3 }, "image/png")] },
                }
            ),
        };

        var accepted = InteractionRules.ValidateAndNormalize(request, response, null);

        Assert.Same(response, accepted);
    }

    [Fact]
    public void InteractionRules_EmptyReply_Rejected()
    {
        var request = ReplyRequest("reply");
        var response = ReplyResponse("reply", new AgwUserInput { Contents = [new AgwTextContent { Content = " " }] });

        var exception = Assert.Throws<AgwException>(() =>
            InteractionRules.ValidateAndNormalize(request, response, null)
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, exception.Code);
    }

    [Theory]
    [InlineData(6, 1)]
    [InlineData(1, 5 * 1024 * 1024 + 1)]
    public void InteractionRules_ReplyImageOverLimit_Rejected(int imageCount, int bytesPerImage)
    {
        var request = ReplyRequest("reply");
        var response = ReplyResponse(
            "reply",
            new AgwUserInput
            {
                Contents = Enumerable
                    .Range(0, imageCount)
                    .Select(_ => (AgwContent)new AgwDataContent(new byte[bytesPerImage], "image/png"))
                    .ToList(),
            }
        );

        var exception = Assert.Throws<AgwException>(() =>
            InteractionRules.ValidateAndNormalize(request, response, null)
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, exception.Code);
    }

    [Fact]
    public void InteractionRules_PlanReviewReviseWithoutText_Rejected()
    {
        var request = InteractionTestData.Gate(
            "review",
            choices: [new WorkflowGateChoice("approve", "Approve"), new WorkflowGateChoice("revise", "Request changes")]
        ) with
        {
            Source = new InteractionSource { ToolName = "RequestPlanReview" },
        };

        var exception = Assert.Throws<AgwException>(() =>
            InteractionRules.ValidateAndNormalize(
                request,
                new WorkflowGateDecision
                {
                    InteractionId = "review",
                    Approved = true,
                    ChoiceId = "revise",
                },
                null
            )
        );
        var approved = InteractionRules.ValidateAndNormalize(
            request,
            new WorkflowGateDecision
            {
                InteractionId = "review",
                Approved = true,
                ChoiceId = "approve",
            },
            null
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, exception.Code);
        Assert.IsType<WorkflowGateDecision>(approved);
    }

    private static UserInputInteraction QuestionsRequest(string interactionId, object payload) =>
        new()
        {
            InteractionId = interactionId,
            Prompt = "Answer the questions.",
            Source = new InteractionSource { ToolName = "ask_user_question" },
            InputKind = "questions",
            Payload = JsonElementFromObject(payload),
        };

    private static UserInputResponse QuestionsResponse(string interactionId, Dictionary<string, string> answers) =>
        new()
        {
            InteractionId = interactionId,
            Cancelled = false,
            ResponseData = JsonElementFromObject(new { answers }),
        };

    private static UserInputInteraction ReplyRequest(string interactionId) =>
        new()
        {
            InteractionId = interactionId,
            Prompt = "Reply to the agent.",
            Source = new InteractionSource { ToolName = "agw_user_reply" },
            InputKind = "reply",
            Payload = JsonElementFromObject(new { message = "Waiting" }),
        };

    private static UserInputResponse ReplyResponse(string interactionId, AgwUserInput input) =>
        new()
        {
            InteractionId = interactionId,
            Cancelled = false,
            ResponseData = JsonElementFromObject(new { input }),
        };

    private static JsonElement JsonElementFromObject(object value)
    {
        using var document = JsonDocument.Parse(JsonUtil.Serialize(value));
        return document.RootElement.Clone();
    }
}
