namespace Agw.Extensions.Contracts;

public interface IExtensionEventSuspensions
{
    IReadOnlyList<Guid> SuspendedIds { get; }
}

public interface IExtensionEventMaintenance
{
    Task<IReadOnlyList<ExtensionEventWork>> ListInFlightAsync(
        Guid extensionId,
        CancellationToken cancellationToken = default
    );

    Task StopAsync(Guid extensionId, bool purge, CancellationToken cancellationToken = default);
}

public sealed record ExtensionEventWork(Guid Id, string Status);
