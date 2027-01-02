using System.Diagnostics;
using System.Text.Json;
using Agw.Agents.Execution.Diagnostics;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.HumanInteraction.InProcess;
using Agw.Agents.Execution.Runtimes.InProcess;
using Agw.Agents.Execution.Turns;
using Agw.Shared.Diagnostics;
using Agw.Shared.Exceptions;
using Agw.Testing;

namespace Agw.Agents.Tests;

public class InProcessInteractionSessionTests
{
    [Fact]
    public async Task ExtensionUsage_PendingApproval_BlocksOnlyTheSelectedExtensionUntilRelease()
    {
        var registry = new InProcessTurnRegistry();
        var extensionId = Guid.CreateVersion7();
        var turn = new TurnBroadcast(Guid.CreateVersion7(), "approver", TimeProvider.System);
        registry.Register(Guid.CreateVersion7(), Guid.CreateVersion7(), turn, [extensionId]);
        var session = new InProcessInteractionSession(turn);
        var request = InteractionTestData.Gate("approval");
        using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        var pending = session.ResolveAsync(request, cancellation.Token).AsTask();
        await using var active = new ActiveTurn(
            pending,
            cancellation,
            getPendingInteractionIds: session.GetPendingInteractionIds
        );
        try
        {
            registry.Find(turn.TurnId, turn.UserId)!.Bind(active);
            Assert.Empty(registry.ListNonterminalExecutions(Guid.CreateVersion7()));
            var usage = Assert.Single(registry.ListNonterminalExecutions(extensionId));
            Assert.Equal(turn.TurnId, usage.ExecutionId);
            Assert.Equal("WaitingForInteraction", usage.Status);
            Assert.True(await session.TrySubmitAsync(InteractionTestData.Decision(request, true), cancellation.Token));
            await pending;
            Assert.Equal("Running", Assert.Single(registry.ListNonterminalExecutions(extensionId)).Status);
        }
        finally
        {
            await cancellation.CancelAsync();
            registry.Release(turn.TurnId, turn.UserId);
        }
        Assert.Empty(registry.ListNonterminalExecutions(extensionId));
    }

    [Fact]
    public async Task ResolveAsync_ResponseDuringPublication_CompletesMatchingRequest()
    {
        var sink = new InteractionTestSink();
        var session = new InProcessInteractionSession(sink);
        sink.OnWrite = async (message, token) =>
            Assert.True(
                await session.TrySubmitAsync(
                    InteractionTestData.Decision(InteractionTestData.Read(message), true, "looks good"),
                    token
                )
            );
        var result = await session.ResolveAsync(
            InteractionTestData.Gate("gate"),
            TestContext.Current.CancellationToken
        );
        var decision = Assert.IsType<WorkflowGateDecision>(
            Assert.IsType<InteractionResolution.Resolved>(result).Response
        );
        Assert.True(decision.Approved);
        Assert.Equal("looks good", decision.ResponseText);
        Assert.False(await session.TrySubmitAsync(decision, TestContext.Current.CancellationToken));
    }

    [Fact]
    public async Task ResolveAsync_AnsweredWithTelemetry_RecordsRequestedAndAnsweredEvents()
    {
        using var root = SpanCapture.StartTestRoot();
        var telemetry = new ExecutionTelemetry(parent: null, Guid.CreateVersion7().ToString("D"));
        telemetry.BeginInvocation(root, captureMessageContent: true);
        var sink = new InteractionTestSink();
        var session = new InProcessInteractionSession(sink, new InteractionPermissionState(null), telemetry);
        sink.OnWrite = async (message, token) =>
            Assert.True(
                await session.TrySubmitAsync(
                    InteractionTestData.Decision(InteractionTestData.Read(message), true),
                    token
                )
            );
        var request = InteractionTestData.Gate("gate");

        await session.ResolveAsync(request, TestContext.Current.CancellationToken);

        Assert.Equal(
            [AgwTelemetry.Events.HumanInteractionRequested, AgwTelemetry.Events.HumanInteractionAnswered],
            root.Events.Select(item => item.Name)
        );
        Assert.All(
            root.Events,
            item => Assert.Equal([request.InteractionId], EventTag(item, AgwTelemetry.Attributes.InteractionIds))
        );
        Assert.Equal(["workflow-gate"], EventTag(root.Events.First(), AgwTelemetry.Attributes.InteractionKinds));
    }

    [Fact]
    public async Task InProcessInteractionSession_AnswerUsesSourceExecutionPermissionState()
    {
        var firstExecutionId = Guid.CreateVersion7();
        var secondExecutionId = Guid.CreateVersion7();
        var session = new InProcessInteractionSession(new InteractionTestSink());
        session.RegisterPermissionState(firstExecutionId, new InteractionPermissionState(AgwPermissionMode.AlwaysAsk));
        session.RegisterPermissionState(
            secondExecutionId,
            new InteractionPermissionState(AgwPermissionMode.AllowSameArguments)
        );
        var firstRequest = InteractionTestData.Tool("first") with
        {
            Source = InteractionTestData.Tool("first").Source with { ExecutionId = firstExecutionId },
        };
        var secondRequest = InteractionTestData.Tool("second") with
        {
            Source = InteractionTestData.Tool("second").Source with { ExecutionId = secondExecutionId },
        };
        var firstTask = session.ResolveAsync(firstRequest, TestContext.Current.CancellationToken).AsTask();
        var secondTask = session.ResolveAsync(secondRequest, TestContext.Current.CancellationToken).AsTask();

        Assert.True(
            await session.TrySubmitAsync(
                new ToolApprovalDecision
                {
                    InteractionId = firstRequest.InteractionId,
                    Approved = true,
                    Scope = ApprovalScope.AlwaysTool,
                },
                TestContext.Current.CancellationToken
            )
        );
        Assert.True(
            await session.TrySubmitAsync(
                new ToolApprovalDecision
                {
                    InteractionId = secondRequest.InteractionId,
                    Approved = true,
                    Scope = ApprovalScope.AlwaysTool,
                },
                TestContext.Current.CancellationToken
            )
        );

        var first = Assert.IsType<ToolApprovalDecision>(
            Assert.IsType<InteractionResolution.Resolved>(await firstTask).Response
        );
        var second = Assert.IsType<ToolApprovalDecision>(
            Assert.IsType<InteractionResolution.Resolved>(await secondTask).Response
        );
        Assert.Equal(ApprovalScope.Once, first.Scope);
        Assert.Equal(ApprovalScope.AlwaysArguments, second.Scope);
    }

    [Fact]
    public async Task ResolveAsync_OtherRequestIsPending_PublishesOnlyThisExecutionInteractionId()
    {
        var executionId = Guid.CreateVersion7();
        var statusChanges = new List<(bool Waiting, IReadOnlyList<string> InteractionIds)>();
        var waitStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var session = new InProcessInteractionSession(new InteractionTestSink());
        session.RegisterPermissionState(
            executionId,
            new InteractionPermissionState(AgwPermissionMode.AlwaysAsk),
            (waiting, interactions, _) =>
            {
                statusChanges.Add((waiting, interactions));
                if (waiting)
                    waitStarted.TrySetResult();
                return ValueTask.CompletedTask;
            }
        );
        var request = InteractionTestData.Tool("direct") with
        {
            Source = InteractionTestData.Tool("direct").Source with { ExecutionId = executionId },
        };
        var other = InteractionTestData.Tool("other");
        var otherPending = session.ResolveAsync(other, TestContext.Current.CancellationToken).AsTask();
        var pending = session.ResolveAsync(request, TestContext.Current.CancellationToken).AsTask();
        await waitStarted.Task.WaitAsync(TestContext.Current.CancellationToken);

        Assert.True(
            await session.TrySubmitAsync(
                new ToolApprovalDecision { InteractionId = request.InteractionId, Approved = true },
                TestContext.Current.CancellationToken
            )
        );
        await pending;
        Assert.False(otherPending.IsCompleted);
        Assert.True(
            await session.TrySubmitAsync(
                new ToolApprovalDecision { InteractionId = other.InteractionId, Approved = true },
                TestContext.Current.CancellationToken
            )
        );
        await otherPending;

        Assert.Collection(
            statusChanges,
            change =>
            {
                Assert.True(change.Waiting);
                Assert.Equal([request.InteractionId], change.InteractionIds);
            },
            change =>
            {
                Assert.False(change.Waiting);
                Assert.Equal([request.InteractionId], change.InteractionIds);
            }
        );
    }

    [Fact]
    public async Task InProcessInteractionSession_InvalidQuestionAnswer_PendingRequestCanBeAnsweredAgain()
    {
        var sink = new InteractionTestSink();
        var session = new InProcessInteractionSession(sink);
        var published = new TaskCompletionSource<UserInputInteraction>(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        sink.OnWrite = (message, _) =>
        {
            published.TrySetResult(Assert.IsType<UserInputInteraction>(InteractionTestData.Read(message)));
            return ValueTask.CompletedTask;
        };
        var request = new UserInputRequest(
            "questions",
            "Choose a color.",
            JsonSerializer.SerializeToElement(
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
            )
        )
        {
            Source = new InteractionSource
            {
                NodeId = "node",
                ToolName = "ask_user_question",
                CallId = "call",
            },
        };
        var pending = session.RequestAsync(request, TestContext.Current.CancellationToken).AsTask();
        var interaction = await published.Task.WaitAsync(TestContext.Current.CancellationToken);

        await Assert.ThrowsAsync<AgwException>(async () =>
            await session.TrySubmitAsync(
                new UserInputResponse
                {
                    InteractionId = interaction.InteractionId,
                    Cancelled = false,
                    ResponseData = JsonSerializer.SerializeToElement(
                        new { answers = new Dictionary<string, string> { ["Color?"] = "Green" } }
                    ),
                },
                TestContext.Current.CancellationToken
            )
        );
        Assert.Equal([interaction.InteractionId], session.GetPendingInteractionIds());

        Assert.True(
            await session.TrySubmitAsync(
                new UserInputResponse
                {
                    InteractionId = interaction.InteractionId,
                    Cancelled = false,
                    ResponseData = JsonSerializer.SerializeToElement(
                        new { answers = new Dictionary<string, string> { ["Color?"] = "Red" } }
                    ),
                },
                TestContext.Current.CancellationToken
            )
        );
        await pending;
        Assert.Empty(session.GetPendingInteractionIds());
    }

    [Fact]
    public async Task ResolveAsync_PublicationFails_RemovesPendingRequest()
    {
        var failure = new IOException("send failed");
        var sink = new InteractionTestSink { OnWrite = (_, _) => ValueTask.FromException(failure) };
        var session = new InProcessInteractionSession(sink);
        var request = InteractionTestData.Gate("gate");
        Assert.Same(
            failure,
            await Assert.ThrowsAsync<IOException>(async () =>
                await session.ResolveAsync(request, TestContext.Current.CancellationToken)
            )
        );
        Assert.Empty(session.GetPendingInteractionIds());
        Assert.False(
            await session.TrySubmitAsync(
                InteractionTestData.Decision(request, true),
                TestContext.Current.CancellationToken
            )
        );
    }

    [Fact]
    public async Task ResolveAsync_CancelledRequest_LeavesOtherWaitersAvailable()
    {
        var session = new InProcessInteractionSession(new InteractionTestSink());
        using var cancellation = new CancellationTokenSource();
        var first = session.ResolveAsync(InteractionTestData.Gate("first"), cancellation.Token).AsTask();
        var second = session
            .ResolveAsync(InteractionTestData.Gate("second"), TestContext.Current.CancellationToken)
            .AsTask();
        await cancellation.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => first);
        Assert.Equal(["second"], session.GetPendingInteractionIds());
        Assert.True(
            await session.TrySubmitAsync(
                InteractionTestData.Decision(InteractionTestData.Gate("second"), false),
                TestContext.Current.CancellationToken
            )
        );
        await second;
        Assert.Empty(session.GetPendingInteractionIds());
    }

    [Fact]
    public async Task TrySubmitAsync_WrongResponseKind_DoesNotConsumeRequest()
    {
        var session = new InProcessInteractionSession(new InteractionTestSink());
        var request = InteractionTestData.Gate("gate");
        var pending = session.ResolveAsync(request, TestContext.Current.CancellationToken).AsTask();
        await Assert.ThrowsAsync<AgwException>(async () =>
            await session.TrySubmitAsync(
                new ToolApprovalDecision { InteractionId = "gate", Approved = true },
                TestContext.Current.CancellationToken
            )
        );
        Assert.False(pending.IsCompleted);
        await session.TrySubmitAsync(
            InteractionTestData.Decision(request, true),
            TestContext.Current.CancellationToken
        );
        await pending;
    }

    [Fact]
    public async Task ActiveTurn_TrySubmitHumanResponseAsync_ForwardsTypedDecision()
    {
        using var cancellation = new CancellationTokenSource();
        var decision = InteractionTestData.Decision(InteractionTestData.Gate("gate"), true);
        InteractionResponse? forwarded = null;
        var turn = new ActiveTurn(
            Task.CompletedTask,
            cancellation,
            submitHumanResponseAsync: (response, _) =>
            {
                forwarded = response;
                return ValueTask.FromResult(true);
            }
        );
        Assert.True(await turn.TrySubmitHumanResponseAsync(decision, TestContext.Current.CancellationToken));
        Assert.Same(decision, forwarded);
    }

    [Fact]
    public async Task ResolveAsync_InteractionDisallowed_DeclinesToolApprovalWithoutPublishing()
    {
        var sink = new InteractionTestSink();
        var session = new InProcessInteractionSession(sink, allowInteraction: false);

        var result = await session.ResolveAsync(
            InteractionTestData.Tool("tool"),
            TestContext.Current.CancellationToken
        );

        var decision = Assert.IsType<ToolApprovalDecision>(
            Assert.IsType<InteractionResolution.Resolved>(result).Response
        );
        Assert.False(decision.Approved);
        Assert.Equal(ApprovalScope.Once, decision.Scope);
        Assert.Empty(sink.Messages);
        Assert.Empty(session.GetPendingInteractionIds());
    }

    [Fact]
    public async Task ResolveAsync_InteractionDisallowed_CancelsUserInputAndGate()
    {
        var sink = new InteractionTestSink();
        var session = new InProcessInteractionSession(sink, allowInteraction: false);

        var input = await session.ResolveAsync(
            InteractionTestData.Input("input"),
            TestContext.Current.CancellationToken
        );
        var gate = await session.ResolveAsync(InteractionTestData.Gate("gate"), TestContext.Current.CancellationToken);

        Assert.True(
            Assert.IsType<UserInputResponse>(Assert.IsType<InteractionResolution.Resolved>(input).Response).Cancelled
        );
        Assert.False(
            Assert.IsType<WorkflowGateDecision>(Assert.IsType<InteractionResolution.Resolved>(gate).Response).Approved
        );
        Assert.Empty(sink.Messages);
    }

    [Fact]
    public async Task ResolveAsync_InteractionDisallowedWithFullAccess_DeclinesTool()
    {
        // 自动决定在 Agent 管线内完成；到达即时通道的工具审批都需要用户。
        // Automatic decisions happen in the Agent pipeline; every tool approval reaching the live channel needs the user.
        var sink = new InteractionTestSink();
        var session = new InProcessInteractionSession(sink, AgwPermissionMode.FullAccess, allowInteraction: false);

        var result = await session.ResolveAsync(
            InteractionTestData.Tool("tool"),
            TestContext.Current.CancellationToken
        );

        Assert.False(
            Assert.IsType<ToolApprovalDecision>(Assert.IsType<InteractionResolution.Resolved>(result).Response).Approved
        );
        Assert.Empty(sink.Messages);
    }

    [Fact]
    public async Task RequestAsync_InteractionDisallowed_ReturnsCancelledResponse()
    {
        var sink = new InteractionTestSink();
        var session = new InProcessInteractionSession(sink, allowInteraction: false);
        var request = InteractionTestData.Input("input");

        var response = await session.RequestAsync(
            new UserInputRequest(request.InputKind, request.Prompt, request.Payload) { Source = request.Source },
            TestContext.Current.CancellationToken
        );

        Assert.True(response.Cancelled);
        Assert.Empty(sink.Messages);
    }

    private static string[] EventTag(ActivityEvent item, string key) =>
        Assert.IsType<string[]>(item.Tags.Single(tag => tag.Key == key).Value);
}
