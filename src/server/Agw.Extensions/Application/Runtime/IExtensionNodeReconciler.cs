using Agw.Extensions.Application.Packages;

namespace Agw.Extensions.Application.Runtime;

public sealed record ExtensionRuntimeError(int Code, string Message);

public interface IExtensionNodeReconciler
{
    void RequestReconciliation(Guid extensionId);

    ExtensionRuntimeError? GetError(Guid extensionId);

    Task SwitchAsync(
        Guid extensionId,
        ExtensionLocalPackage? replacement,
        Func<CancellationToken, Task> ensureNoBlockingTasks,
        Func<CancellationToken, Task> onDrained,
        CancellationToken cancellationToken
    );
}
