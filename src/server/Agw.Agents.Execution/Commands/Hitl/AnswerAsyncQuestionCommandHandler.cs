using Agw.Agents.Execution.Commands.Abstracts;
using Agw.Agents.Execution.Inbound.Connections;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Execution.Commands.Hitl;

public sealed class AnswerAsyncQuestionCommandHandler : IExecutionCommandHandler<AnswerAsyncQuestionCommand>
{
    private readonly IServiceScopeFactory _scopes;

    public AnswerAsyncQuestionCommandHandler(IServiceScopeFactory scopes)
    {
        _scopes = scopes;
    }

    public Task HandleAsync(
        AnswerAsyncQuestionCommand command,
        ExecutionConnectionContext context,
        CancellationToken cancellationToken
    )
    {
        if (
            command.ConversationId == Guid.Empty
            || command.SourceTurnId == Guid.Empty
            || string.IsNullOrWhiteSpace(command.CardId)
            || command.RequestId == Guid.Empty
            || (command.Cancelled ? command.Answers is { Count: > 0 } : command.Answers is not { Count: > 0 })
        )
            throw new AgwException(ErrorCodes.InvalidParam);

        return context.AnswerAsyncQuestionAsync(command, _scopes, cancellationToken);
    }
}
