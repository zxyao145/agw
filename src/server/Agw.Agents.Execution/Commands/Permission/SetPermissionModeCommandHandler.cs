using Agw.Agents.Execution.Commands.Abstracts;
using Agw.Agents.Execution.Inbound.Connections;

namespace Agw.Agents.Execution.Commands.Permission;

public sealed class SetPermissionModeCommandHandler : IExecutionCommandHandler<SetPermissionModeCommand>
{
    public Task HandleAsync(
        SetPermissionModeCommand command,
        ExecutionConnectionContext context,
        CancellationToken cancellationToken
    ) => context.SetPermissionModeAsync(command, cancellationToken);
}
