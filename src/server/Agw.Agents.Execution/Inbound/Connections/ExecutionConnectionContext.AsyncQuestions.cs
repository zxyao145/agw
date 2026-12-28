using Agw.Agents.Execution.Commands.Exec;
using Agw.Agents.Execution.Commands.Hitl;
using Agw.Agents.Execution.Steering;
using Agw.Auth.Contracts;
using Agw.Projects.Contracts.History;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Execution.Inbound.Connections;

public sealed partial class ExecutionConnectionContext
{
    internal async Task AnswerAsyncQuestionAsync(
        AnswerAsyncQuestionCommand command,
        IServiceScopeFactory scopes,
        CancellationToken token
    )
    {
        using var userScope = UserInfoUtil.Push(CreateUserPrincipal());
        var conversationId = command.ConversationId;
        if (
            Settings?.ConversationId != conversationId
            || _inProcess == null
            || Settings.HumanInteractionPolicy != HumanInteractionPolicy.Allow
            || Settings.ResultOnly
        )
            throw new AgwException(ErrorCodes.InvalidParam);
        await EnsureWritableAsync(Settings.ExtensionId, token);
        await EnsureConversationJoinedAsync(conversationId, token);
        var source = await _acceptance.FindTurnAsync(command.SourceTurnId, token);
        if (source?.ConversationId != conversationId || source.TargetType != ConversationTurnTargetType.Agent)
            throw new AgwException(ErrorCodes.ResourceNotFound);

        await using var scope = scopes.CreateAsyncScope();
        var services = scope.ServiceProvider;
        var store = services.GetRequiredService<IAsyncQuestionStore>();
        var (card, accepted) = await store.SubmitAsync(
            conversationId,
            source.TurnId,
            command.CardId,
            command.RequestId,
            command.Answers,
            command.Cancelled,
            token
        );
        if (!accepted || command.Cancelled)
        {
            await AsyncQuestionDelivery.PublishAsync(services, conversationId, card);
            return;
        }

        // 受理后即使提交端断线也继续发送。After acceptance, delivery outlives the submitting connection.
        var input = AsyncQuestionDelivery.CreateInput(card);
        var target = FindInProcessTurn(source.TurnId);
        var inbox = target?.ActiveTurn?.Steers;
        if (inbox != null)
        {
            var offer = inbox.Offer(card.DeliveryId!.Value, input);
            if (offer is SteerOfferResult.Accepted or SteerOfferResult.Duplicate)
            {
                await AsyncQuestionDelivery.PublishAsync(services, conversationId, card);
                return;
            }
            if (offer == SteerOfferResult.LimitExceeded)
            {
                await ReleaseAsync();
                throw new AgwException(ErrorCodes.SteerLimitExceeded);
            }
        }

        // 关闭队列和写入轮次终态之间有一段时间。The inbox closes before the terminal turn state is written.
        if (target != null)
            await target.Released;
        var finished = await _acceptance.FindTurnAsync(source.TurnId, CancellationToken.None);
        if (finished?.Status != ConversationTurnStatus.Completed)
        {
            await ReleaseAsync();
            throw new AgwException(ErrorCodes.SteerNoActiveTurn);
        }
        try
        {
            await StartTurnAsync(
                new ExecCommand(AgentRuntimeType.Agent, input)
                {
                    ConversationId = conversationId,
                    AgentId = source.TargetId,
                    TurnId = card.DeliveryId,
                },
                CancellationToken.None
            );
        }
        catch (AgwException exception) when (exception.Code == ErrorCodes.ExecutionBusy.Code)
        {
            await ReleaseAsync();
            throw;
        }
        await AsyncQuestionDelivery.PublishAsync(services, conversationId, card with { Status = "answered" });

        async Task ReleaseAsync()
        {
            var pending = await store.ReleaseAsync(
                conversationId,
                source.TurnId,
                card.CardId,
                command.RequestId,
                CancellationToken.None
            );
            await AsyncQuestionDelivery.PublishAsync(services, conversationId, pending);
        }
    }
}
