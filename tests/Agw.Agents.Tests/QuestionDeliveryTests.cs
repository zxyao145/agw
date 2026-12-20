using System.Text.Json;
using Agw.Agents.Execution.HumanInteraction;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.HumanInteraction.Durable.Contracts;
using Agw.Agents.Execution.HumanInteraction.InProcess;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Runtimes.Durable.Contracts;
using Agw.Agents.Execution.Turns;
using Agw.Extensions.Contracts;
using Agw.Settings.Contracts;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Tests;

public sealed partial class DurableExecutionStoreTests
{
    [Fact]
    public async Task CheckOrRecordDeliveryAsync_ReceiptAfterCompletion_RecoversOnlyDisplayAnswers()
    {
        var token = TestContext.Current.CancellationToken;
        var id = await RegisterAsync();
        var input = InteractionTestData.Input("late") with
        {
            Payload = JsonSerializer.SerializeToElement(
                new
                {
                    questions = new[]
                    {
                        new { question = "Color?", secret = false },
                        new { question = "Key?", secret = true },
                    },
                }
            ),
        };
        await WaitForInteractionsAsync(id, [input]);
        var sending = new QuestionDelivery(Guid.CreateVersion7(), new(Guid.CreateVersion7(), "feishu", "account"));
        Assert.Equal(QuestionState.Pending, await Store.CheckOrRecordDeliveryAsync(id, UserId, "late", sending, token));
        var data = JsonSerializer.SerializeToElement(
            new { answers = new Dictionary<string, string> { ["Key?"] = "private", ["Color?"] = "Blue" } }
        );
        var answer = InteractionTestData.Decision(input, true, data: data);
        Assert.True(await _kit.Coordinator.SubmitHumanResponseAsync(new(id, answer), UserId, token));
        var lease = await ClaimAsync(id);
        var running = await Store.GetAsync(id, token);
        await ApplyAsync(
            lease,
            new()
            {
                TurnId = id,
                SegmentIndex = running.SegmentIndex,
                Status = DurableExecutionSegmentStatus.Completed,
            }
        );

        var receipt = sending with { ExternalMessageId = "om_late" };
        var state = await Store.CheckOrRecordDeliveryAsync(id, UserId, "late", receipt, token);
        Assert.Equal([new("Color?", "Blue"), new("Key?", "******")], state.Answers);
        var record = Assert.Single(
            await _kit.ReadEventsAsync(id),
            e => e.MessageType == AgwMessageTypes.InteractionResolved
        );
        Assert.DoesNotContain("private", record.PayloadJson);
        var replay = DurableExecutionEvents.ToEntry(record);
        Assert.DoesNotContain("Blue", JsonSerializer.Serialize(replay.Message));
    }

    [Fact]
    public async Task SubmitHumanResponseAsync_QuestionReceiptSurvivesReload_ResolvesOnlyOnce()
    {
        var token = TestContext.Current.CancellationToken;
        var id = await RegisterAsync();
        var input = InteractionTestData.Input("color");
        await WaitForInteractionsAsync(id, [input]);
        var delivery = new QuestionDelivery(
            Guid.CreateVersion7(),
            new(Guid.CreateVersion7(), "feishu", "account"),
            "om_1"
        );
        var sending = delivery with { ExternalMessageId = null };
        Assert.Equal(
            QuestionState.Pending,
            await Store.CheckOrRecordDeliveryAsync(id, UserId, "color", sending, token)
        );
        Assert.Equal(
            QuestionState.Pending,
            await Store.CheckOrRecordDeliveryAsync(id, UserId, "color", delivery, token)
        );
        var snapshot = await Store.GetAuthorizedAsync(id, UserId, token);
        Assert.Equal(delivery, Assert.Single(Assert.Single(snapshot.PendingInteractionDetails).Deliveries));
        var response = new QuestionChannelResponse(
            id,
            "color",
            delivery.DeliveryId,
            "feishu",
            "account",
            "om_1",
            false,
            [new([], "blue")]
        );
        Assert.True(delivery.Matches(delivery.Address.ExtensionId, response));
        Assert.False(sending.Matches(delivery.Address.ExtensionId, response));
        Assert.False(delivery.Matches(Guid.CreateVersion7(), response));
        Assert.False(delivery.Matches(delivery.Address.ExtensionId, response with { TargetId = "other" }));
        Assert.False(delivery.Matches(delivery.Address.ExtensionId, response with { ExternalMessageId = "om_2" }));
        var request = new SubmitDurableHumanResponseRequest(id, QuestionDelivery.Bind(input, response)!);
        Assert.True(await _kit.Coordinator.SubmitHumanResponseAsync(request, UserId, token));
        Assert.False(await _kit.Coordinator.SubmitHumanResponseAsync(request, UserId, token));
        var saved = await Store.GetAsync(id, token);
        Assert.Equal(DurableExecutionStatus.Resuming, saved.Status);
        Assert.Single(saved.Responses);
        var record = Assert.Single(
            await _kit.ReadEventsAsync(id),
            e => e.MessageType == AgwMessageTypes.InteractionResolved
        );
        Assert.DoesNotContain("blue", record.PayloadJson);
        var state = await Store.CheckOrRecordDeliveryAsync(id, UserId, "color", delivery, token);
        Assert.Equal(new ChannelQuestionResult("Color?", "blue"), Assert.Single(state.Answers));
    }
}

public sealed class QuestionDeliveryTests
{
    private static UserInputInteraction ModeChange(string mode) =>
        new()
        {
            InteractionId = "mode",
            Source = new InteractionSource { ToolName = "mode_set" },
            InputKind = "mode-change",
            Prompt = "Switch mode?",
            Payload = JsonSerializer.SerializeToElement(new { mode }),
        };

    [Theory]
    [InlineData("execute", ChannelAgentMode.Execute, true)]
    [InlineData("plan", ChannelAgentMode.Plan, false)]
    public void Bind_ModeChange_RequiresExplicitChoiceAndPreservesOriginalTarget(
        string mode,
        ChannelAgentMode target,
        bool confirm
    )
    {
        var input = QuestionDelivery.ReadRequest(InteractionMessageMapper.Create(ModeChange(mode), "message"))!;
        var response = new QuestionChannelResponse(
            Guid.CreateVersion7(),
            input.InteractionId,
            Guid.CreateVersion7(),
            "feishu",
            "account",
            "om_mode",
            !confirm,
            []
        )
        {
            ConfirmMode = confirm,
        };
        var bound = QuestionDelivery.Bind(input, response)!;
        Assert.Equal(!confirm, bound.Cancelled);
        if (confirm)
            Assert.True(bound.ResponseData!.Value.GetProperty("confirmed").GetBoolean());
        else
            Assert.Null(bound.ResponseData);
        Assert.Equal(bound, InteractionRules.ValidateAndNormalize(input, bound, null));
        var state = QuestionState.Resolve(input, bound);
        Assert.NotEqual(QuestionState.Pending, state);
        Assert.Equal(target, state.TargetMode);
        Assert.Equal(!confirm, state.IsCancelled);
        Assert.Null(QuestionDelivery.Bind(input, response with { ConfirmMode = !confirm }));
        Assert.Null(QuestionDelivery.Bind(input, response with { Answers = [new([0], null)] }));
        Assert.False(QuestionDelivery.Supports(ModeChange("unknown")));
        Assert.Throws<AgwException>(() =>
            InteractionRules.ValidateAndNormalize(
                input,
                bound with
                {
                    Cancelled = false,
                    ResponseData = JsonSerializer.SerializeToElement(new { confirmed = false }),
                },
                null
            )
        );
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task DispatchAsync_UnavailableExtension_TriesThreeTimesWhilePending(bool modeChange)
    {
        var token = TestContext.Current.CancellationToken;
        using var owner = TurnPersistenceTestKit.EnterUser();
        await using var kit = await TurnPersistenceTestKit.CreateAsync(configure: services =>
            services.AddSingleton<QuestionDispatcher>()
        );
        var settings = kit.ResolveScoped<ISettingsStore>();
        var address = new QuestionChannelAddress(Guid.CreateVersion7(), "removed", "binding");
        Assert.True(
            await settings.TryCreateCurrentUserAsync(
                "tools.ask_user_question.channels",
                new QuestionChannelSelection([address]),
                token
            )
        );
        var dispatcher = kit.Services.GetRequiredService<QuestionDispatcher>();
        var turnId = Guid.CreateVersion7();
        var broadcast = kit.Broadcasts.GetOrCreate(turnId, TurnPersistenceTestKit.UserId);
        var session = new InProcessInteractionSession(broadcast);
        var input = modeChange ? ModeChange("execute") : InteractionTestData.Input("waiting");
        var pending = session.ResolveAsync(input, token).AsTask();
        var checks = new List<QuestionDelivery>();
        await dispatcher.DispatchAsync(
            turnId,
            TurnPersistenceTestKit.UserId,
            input,
            (receipt, _) =>
            {
                checks.Add(receipt);
                return Task.FromResult(
                    session.GetPendingInteractionIds().Contains(input.InteractionId)
                        ? QuestionState.Pending
                        : QuestionState.Cancelled
                );
            }
        );
        Assert.Equal(3, checks.Count);
        Assert.All(checks, delivery => Assert.Null(delivery.ExternalMessageId));
        Assert.Equal(address, Assert.Single(checks.Distinct()).Address);
        Assert.False(pending.IsCompleted);
        var data = modeChange ? JsonSerializer.SerializeToElement(new { confirmed = true }) : ColorAnswer();
        Assert.True(await session.TrySubmitAsync(InteractionTestData.Decision(input, true, data: data), token));
        await pending;
    }

    [Fact]
    public async Task ResolveAsync_ParallelQuestions_PublishesEachResolutionOnce()
    {
        var token = TestContext.Current.CancellationToken;
        using var owner = TurnPersistenceTestKit.EnterUser();
        await using var kit = await TurnPersistenceTestKit.CreateAsync(configure: services =>
            services.AddSingleton<QuestionDispatcher>()
        );
        var turnId = Guid.CreateVersion7();
        var broadcast = kit.Broadcasts.GetOrCreate(turnId, TurnPersistenceTestKit.UserId);
        kit.InProcessTurns.Register(Guid.CreateVersion7(), Guid.CreateVersion7(), broadcast);
        var tracker = kit.InProcessTurns.Find(turnId, TurnPersistenceTestKit.UserId)!.Questions!;
        var session = new InProcessInteractionSession(broadcast);
        var first = InteractionTestData.Input("first");
        var second = InteractionTestData.Input("second");
        var tasks = new[] { session.ResolveAsync(first, token).AsTask(), session.ResolveAsync(second, token).AsTask() };
        var answer = (UserInputResponse)InteractionTestData.Decision(first, true, data: ColorAnswer());
        Assert.True(await session.TrySubmitAsync(answer, token));
        await tracker.ResolveAsync(answer);
        await tracker.ResolveAsync(answer);
        Assert.Equal(["second"], session.GetPendingInteractionIds());
        Assert.Single(
            broadcast.ReadAll(),
            entry => AgwMessageClassifier.GetMessageType(entry.Message) == AgwMessageTypes.InteractionResolved
        );
        var cancel = new UserInputResponse { InteractionId = second.InteractionId, Cancelled = true };
        Assert.True(await session.TrySubmitAsync(cancel, token));
        await tracker.ResolveAsync(cancel);
        await Task.WhenAll(tasks);
        Assert.Equal("cancelled", broadcast.ReadAll()[^1].Message.AdditionalProperties!["status"]);
        kit.InProcessTurns.Release(turnId, TurnPersistenceTestKit.UserId);
    }

    private static JsonElement ColorAnswer() =>
        JsonSerializer.SerializeToElement(new { answers = new Dictionary<string, string> { ["Color?"] = "Blue" } });

    [Theory]
    [InlineData("ask_user_question")]
    [InlineData("AskUserQuestion")]
    [InlineData("request_user_input")]
    public void Bind_CompleteForm_PreservesOrderAndAnnotations(string toolName)
    {
        var request = InteractionTestData.Input("form") with
        {
            Source = new InteractionSource { ToolName = toolName },
            Payload = JsonSerializer.SerializeToElement(
                new
                {
                    questions = new object[]
                    {
                        new
                        {
                            question = "Color?",
                            multiSelect = true,
                            options = new[] { new { label = "Red" }, new { label = "Blue" } },
                        },
                        new
                        {
                            question = "Plan?",
                            allowOther = false,
                            options = new[] { new { label = "Go", preview = "Preview" } },
                        },
                        new
                        {
                            question = "Text?",
                            secret = true,
                            options = Array.Empty<object>(),
                        },
                    },
                }
            ),
        };
        var input = QuestionDelivery.ReadRequest(InteractionMessageMapper.Create(request, "message"))!;
        var form = new QuestionChannelResponse(
            Guid.CreateVersion7(),
            input.InteractionId,
            Guid.CreateVersion7(),
            "feishu",
            "account",
            "om_1",
            false,
            [new([1, 0], "Custom"), new([0], null), new([], "private")]
        );
        var result = QuestionDelivery.Bind(input, form)!;
        Assert.Equal(result, InteractionRules.ValidateAndNormalize(request, result, null));
        var data = result.ResponseData!.Value;
        Assert.Equal("Red, Blue, Custom", data.GetProperty("answers").GetProperty("Color?").GetString());
        Assert.Equal(
            "Preview",
            data.GetProperty("annotations").GetProperty("Plan?").GetProperty("preview").GetString()
        );
        var resolved = InteractionMessageMapper.Resolved(form.TurnId, result);
        Assert.DoesNotContain("private", JsonSerializer.Serialize(resolved));
        var state = QuestionState.Resolve(input, result);
        Assert.Equal([new("Color?", "Red, Blue, Custom"), new("Plan?", "Go"), new("Text?", "******")], state.Answers);
        Assert.DoesNotContain("private", JsonSerializer.Serialize(state));
        Assert.Equal(QuestionState.Cancelled, QuestionState.Resolve(input, result with { Cancelled = true }));
        Assert.Null(QuestionDelivery.Bind(input, form with { Answers = [new([], null)] }));
        Assert.Null(
            QuestionDelivery.Bind(input, form with { Answers = [new([0], null), new([], "other"), new([], "x")] })
        );
        Assert.Null(
            QuestionDelivery.Bind(input, form with { Answers = [new([2], null), new([0], null), new([], "x")] })
        );
        Assert.True(QuestionDelivery.Bind(input, form with { Cancelled = true, Answers = [] })!.Cancelled);
        Assert.False(QuestionDelivery.Supports(request with { InputKind = "mode-change" }));
        Assert.False(QuestionDelivery.Supports(InteractionTestData.Tool("tool")));
        Assert.False(QuestionDelivery.Supports(InteractionTestData.Gate("gate")));
    }
}
