using Agw.Agents.Execution.Commands.Abstracts;
using Agw.Agents.Execution.Inbound.Connections;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Execution.Commands.Mode;

public sealed class SetModeCommandHandler : IExecutionCommandHandler<SetModeCommand>
{
    public Task HandleAsync(
        SetModeCommand command,
        ExecutionConnectionContext context,
        CancellationToken cancellationToken
    )
    {
        if (command.AgentId == Guid.Empty)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "SetModeCommand.agentId is required.");
        }

        var mode = command.Mode.Trim().ToLowerInvariant();
        if (mode is not ("plan" or "execute"))
        {
            throw new AgwException(ErrorCodes.InvalidParam, "SetModeCommand.mode must be either 'plan' or 'execute'.");
        }

        var hasAgentflowId = command.AgentflowId.HasValue;
        var hasNodePath = command.NodePath is not null;
        var hasAgentflowRevision = command.AgentflowRevision.HasValue;
        var hasAnyNodeField = hasAgentflowId || hasNodePath || hasAgentflowRevision;
        if (hasAnyNodeField && (!hasAgentflowId || !hasNodePath))
        {
            throw new AgwException(ErrorCodes.InvalidParam);
        }
        if (
            (hasAgentflowId && command.AgentflowId == Guid.Empty)
            || (hasNodePath && string.IsNullOrWhiteSpace(command.NodePath))
            || command.AgentflowRevision is <= 0
        )
        {
            throw new AgwException(ErrorCodes.InvalidParam);
        }

        command.Mode = mode;
        return context.SetModeAsync(command, cancellationToken);
    }
}
