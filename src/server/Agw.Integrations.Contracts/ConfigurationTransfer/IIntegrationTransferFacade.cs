using Agw.Shared.Contracts.ConfigurationTransfer;

namespace Agw.Integrations.Contracts.ConfigurationTransfer;

public interface IIntegrationTransferFacade : ITransferModule
{
    Task<ITransferLockScope> AcquireAsync(IReadOnlyList<TransferWrite> writes, CancellationToken cancellationToken);
}
