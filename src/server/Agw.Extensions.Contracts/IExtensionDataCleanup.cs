namespace Agw.Extensions.Contracts;

public interface IExtensionDataCleanup
{
    Task DeleteAsync(Guid extensionId, CancellationToken cancellationToken = default);
}
