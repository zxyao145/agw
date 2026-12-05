using Agw.Agents.Execution.Commands.Abstracts;
using Agw.Agents.Execution.Inbound.Connections;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Execution.Commands.Permission;

public sealed class SetPermissionModeCommandHandler : IExecutionCommandHandler<SetPermissionModeCommand>
{
    public Task HandleAsync(
        SetPermissionModeCommand command,
        ExecutionConnectionContext context,
        CancellationToken cancellationToken
    )
    {
        var hasAgentflowId = command.AgentflowId.HasValue;
        var hasNodePath = command.NodePath is not null;
        var hasAgentId = command.AgentId.HasValue;
        var hasAnyNodeField = hasAgentflowId || hasNodePath || hasAgentId;
        var hasAllNodeFields = hasAgentflowId && hasNodePath && hasAgentId;
        if (hasAnyNodeField != hasAllNodeFields)
        {
            throw new AgwException(
                ErrorCodes.InvalidParam,
                "AgentflowId, NodePath and AgentId must be provided together."
            );
        }

        if (
            hasAllNodeFields
                ? command.AgentflowId == Guid.Empty
                    || string.IsNullOrWhiteSpace(command.NodePath)
                    || command.AgentId == Guid.Empty
                : !command.PermissionMode.HasValue
        )
        {
            throw new AgwException(ErrorCodes.InvalidParam);
        }
        if (command.PermissionMode.HasValue && !Enum.IsDefined(command.PermissionMode.Value))
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Unknown permission mode.");
        }

        return context.SetPermissionModeAsync(command, cancellationToken);
    }
}
