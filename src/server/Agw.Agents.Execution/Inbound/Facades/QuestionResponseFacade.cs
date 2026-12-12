using Agw.Agents.Execution.HumanInteraction;
using Agw.Agents.Execution.HumanInteraction.Durable.Contracts;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Runtimes.Durable;
using Agw.Agents.Execution.Runtimes.InProcess;
using Agw.Auth.Contracts;
using Agw.Extensions.Contracts;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Execution.Inbound.Facades;

internal sealed class QuestionResponseFacade : IQuestionResponseFacade
{
    private readonly IExtensionCallerAccessor _caller;
    private readonly InProcessTurnRegistry _turns;
    private readonly DurableExecutionCoordinator? _durable;
    private readonly DurableExecutionStore? _store;

    public QuestionResponseFacade(
        IExtensionCallerAccessor caller,
        InProcessTurnRegistry turns,
        DurableExecutionCoordinator? durable = null,
        DurableExecutionStore? store = null
    )
    {
        _caller = caller;
        _turns = turns;
        _durable = durable;
        _store = store;
    }

    public async Task<QuestionResponseStatus> SubmitAsync(
        QuestionChannelResponse response,
        CancellationToken cancellationToken
    )
    {
        var caller = _caller.Current;
        var userId = UserInfoUtil.RequiredUserId;
        if (caller == null || caller.UserId != userId || string.IsNullOrWhiteSpace(response.InteractionId))
            return QuestionResponseStatus.Unavailable;
        try
        {
            bool accepted;
            if (_durable == null)
            {
                var target = _turns.Find(response.TurnId, userId);
                if (target?.Questions == null || target.ActiveTurn is not { } turn)
                    return QuestionResponseStatus.AlreadyHandled;
                var status = target.Questions.Validate(caller.ExtensionId, response, out var input);
                if (input == null)
                    return status;
                accepted = await turn.TrySubmitHumanResponseAsync(input, cancellationToken);
            }
            else
            {
                var snapshot = await _store!.FindAuthorizedAsync(response.TurnId, userId, cancellationToken);
                var pending = snapshot?.PendingInteractionDetails.SingleOrDefault(item =>
                    item.Request.InteractionId == response.InteractionId
                );
                if (pending?.Request is not UserInputInteraction request)
                    return QuestionResponseStatus.AlreadyHandled;
                if (!pending.Deliveries.Any(d => d.Matches(caller.ExtensionId, response)))
                    return QuestionResponseStatus.Unavailable;
                var input = QuestionDelivery.Bind(request, response);
                if (input == null)
                    return QuestionResponseStatus.Invalid;
                accepted = await _durable.SubmitHumanResponseAsync(
                    new SubmitDurableHumanResponseRequest(response.TurnId, input),
                    userId,
                    cancellationToken
                );
            }
            return accepted ? QuestionResponseStatus.Accepted : QuestionResponseStatus.AlreadyHandled;
        }
        catch (AgwException exception) when (exception.Code == ErrorCodes.InvalidParam.Code)
        {
            return QuestionResponseStatus.Invalid;
        }
        catch (AgwException exception)
            when (exception.Code == ErrorCodes.HumanInteractionNotFound.Code
                || exception.Code == ErrorCodes.DurableExecutionConflict.Code
                || exception.Code == ErrorCodes.ConversationSessionConflict.Code
            )
        {
            return QuestionResponseStatus.AlreadyHandled;
        }
    }
}
