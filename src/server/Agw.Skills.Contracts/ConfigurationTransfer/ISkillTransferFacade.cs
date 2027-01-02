using Agw.Shared.Contracts.ConfigurationTransfer;

namespace Agw.Skills.Contracts.ConfigurationTransfer;

public interface ISkillTransferFacade : ITransferModule
{
    Task<IReadOnlyList<TransferEntry>> ReadSelectedAsync(
        IReadOnlySet<Guid> skillIds,
        CancellationToken cancellationToken
    );
    Task<ITransferLockScope> AcquireAsync(IReadOnlyList<TransferWrite> writes, CancellationToken cancellationToken);
    Task FinishAsync(bool? committed, CancellationToken cancellationToken);
}
