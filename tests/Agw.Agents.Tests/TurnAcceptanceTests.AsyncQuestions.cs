using Agw.Agents.Execution.Agents.ExternalAgents.Codex;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.HumanInteraction.InProcess;
using Agw.Agents.Execution.Inbound.Connections;
using Agw.Agents.Execution.Steering;
using Agw.Agents.Execution.Summaries;
using Agw.Agents.Execution.Turns;
using Agw.Projects.Application.History;
using Agw.Projects.Contracts.History;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using OpenAI.CodexSdk.AppServer.Protocol;

namespace Agw.Agents.Tests;

public sealed partial class TurnAcceptanceTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task AcceptAsync_AsyncQuestionAfterCompletion_LinksExactlyOneTurnAndPreservesInput(bool wasQueued)
    {
        var token = TestContext.Current.CancellationToken;
        var task = await _kit.SeedConversationAsync();
        var conversationId = task.ProjectConversationId;
        var agent = await SeedAgentAsync();
        var acceptance = _kit.CreateAcceptance(_kit.CreateProjectTasks(), _kit.CreateProjectRuntime());
        var settings = TurnPersistenceTestKit.CreateSettings(task.ProjectId, conversationId);
        var target = new ExecutionTarget(agent, AgentRuntimeType.Agent);
        var start = new TurnAcceptanceRequest(
            UserId,
            null,
            target,
            conversationId,
            TurnPersistenceTestKit.CreateInput("Plan"),
            settings,
            Stream: true
        )
        {
            Task = task,
        };
        var source = (await acceptance.AcceptAsync(start, token)).Request.TurnId;
        var card = new AsyncQuestionCard(
            "call_1",
            source,
            [new("Where?", ["Both", "Only favorites"]), new("Store?", null)]
        );
        var record = new TurnRecord(_kit.Services.GetRequiredService<IServiceScopeFactory>(), source, null, null);
        await record.RegisterQuestionAsync(conversationId, card, token);
        if (!wasQueued)
            await record.FinishAsync(ConversationTurnStatus.Completed, 1, null, token);
        var (submitted, accepted) = await _kit.ResolveScoped<IAsyncQuestionStore>()
            .SubmitAsync(conversationId, source, card.CardId, Guid.CreateVersion7(), ["Both", "Server"], false, token);
        Assert.True(accepted);
        var input = AsyncQuestionDelivery.CreateInput(submitted);
        if (wasQueued)
        {
            var context = ExecutionTestScopes.Context(
                task.ProjectId,
                userId: UserId,
                conversationId: conversationId
            ) with
            {
                TurnId = source,
            };
            var broadcast = new TurnBroadcast(source, UserId, _kit.Clock);
            var scope = ExecutionScope.Create(
                context,
                task.TaskId,
                broadcast,
                new InMemoryPendingInteractionSet(context.PermissionMode),
                turn: record
            );
            var inbox = new SteerInbox(1);
            scope.BindSteers(inbox);
            Assert.Equal(SteerOfferResult.Accepted, inbox.Offer(submitted.DeliveryId!.Value, input));
            await SteerDelivery.ReturnAsync(scope, inbox.Close(), AgwTurnStatus.Completed);
            input = Assert.Single(record.ReturnedAnswers!);
            await record.FinishAsync(ConversationTurnStatus.Completed, 1, null, token);
        }
        _kit.InProcessTurns.Release(source, UserId);
        var next = start with { TurnId = submitted.DeliveryId, Input = input };

        var invalid = next with
        {
            Input = AsyncQuestionDelivery.CreateInput(submitted with { RequestId = Guid.CreateVersion7() }),
        };
        await Assert.ThrowsAsync<AgwException>(() => acceptance.AcceptAsync(invalid, token));
        Assert.Equal(1, await _kit.CountTurnsAsync(conversationId));
        Assert.True((await acceptance.AcceptAsync(next, token)).Created);
        Assert.False((await acceptance.AcceptAsync(next, token)).Created);
        Assert.Equal(2, await _kit.CountTurnsAsync(conversationId));
        var restored = await _kit.ResolveScoped<IConversationTurnStore>().GetAsync(source, token);
        var answer = Assert.Single(restored!.AsyncQuestions!);
        Assert.Equal("answered", answer.Status);
        Assert.Equal(next.TurnId, answer.NextTurnId);
        Assert.Equal(["Both", "Server"], answer.Answers);
        var row = Assert.Single(await _kit.ReadHistoryAsync(conversationId), r => r.TurnId == next.TurnId);
        Assert.Equal("1. Where?\nBoth\n\n2. Store?\nServer", row.GetText());
        Assert.Equal(card.CardId, row.ToChatMessage()!.AdditionalProperties!["asyncQuestionId"]!.ToString());
    }

    [Fact]
    public void Steer_AsyncQuestion_PreservesModelTextAndCardLink()
    {
        var card = new AsyncQuestionCard("call_2", Guid.CreateVersion7(), [new("Where?", null)], "sending", ["Both"]);
        var entry = new SteerEntry(Guid.CreateVersion7(), AsyncQuestionDelivery.CreateInput(card));
        var input = Assert.Single(CodexSteerTarget.ToCodexInput(entry));
        Assert.Equal("1. Where?\nBoth", Assert.IsType<TextUserInput>(input).Text);
        var message = SteerDelivery.CreateModelMessage(entry);
        Assert.Equal(card.CardId, message.AdditionalProperties!["asyncQuestionId"]);
        var ordinary = SteerDelivery.CreateModelMessage(
            new SteerEntry(Guid.CreateVersion7(), TurnPersistenceTestKit.CreateInput(message.Text))
        );
        Assert.False(ordinary.AdditionalProperties!.ContainsKey("asyncQuestionId"));
    }

    [Fact]
    public void FindLastAssistantMessage_AsyncQuestionAtEnd_DoesNotRepeatItAsResult()
    {
        var question = new ChatMessage(ChatRole.Assistant, "Where?")
        {
            AdditionalProperties = new() { ["type"] = "async-question" },
        };
        Assert.Null(AgentTurnResultText.FindLastAssistantMessage([new(ChatRole.Assistant, "Working"), question]));
    }
}
