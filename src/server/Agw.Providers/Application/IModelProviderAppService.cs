using Agw.Providers.Contracts.Manager;
using Agw.Shared.Data.Entities.Providers;

namespace Agw.Providers.Application;

public interface IModelProviderAppService
{
    Task<IReadOnlyList<ModelProviderRelation>> ListAsync(Guid? modelId = null, Guid? providerId = null);

    Task<ModelProviderRelation?> GetAsync(Guid id);

    Task<Guid> ResolveModelProviderIdAsync(Guid providerId, string model, CancellationToken cancellationToken);

    Task<ModelProviderRelation> CreateAsync(
        ModelProviderCreateRequest request,
        CancellationToken cancellationToken = default
    );

    Task<ModelProviderRelation?> UpdateAsync(Guid id, ModelProviderUpdateRequest request);

    Task<bool> DeleteAsync(Guid id, CancellationToken cancellationToken = default);
}
