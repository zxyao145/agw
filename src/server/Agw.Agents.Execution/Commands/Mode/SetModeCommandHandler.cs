using Agw.Agents.Execution.Commands.Abstracts;
using Agw.Agents.Execution.Inbound.Connections;

namespace Agw.Agents.Execution.Commands.Mode;

public sealed class SetModeCommandHandler : IExecutionCommandHandler<SetModeCommand>
{
    public Task HandleAsync(
        SetModeCommand command,
        ExecutionConnectionContext context,
        CancellationToken cancellationToken
    ) => context.SetModeAsync(command, cancellationToken);
}
