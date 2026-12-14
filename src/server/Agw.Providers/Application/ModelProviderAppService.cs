using Agw.Providers.Application.Persistence;
using Agw.Providers.Contracts.Manager;
using Agw.Providers.Domain.Services;
using Agw.Shared.Contracts;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Entities.Providers;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;

namespace Agw.Providers.Application;

public class ModelProviderAppService : IModelProviderAppService
{
    private readonly IProvidersDbContext _dbContext;
    private readonly ProviderModelBindingDomainService _bindingDomainService;
    private readonly ICurrentUser _currentUser;
    private readonly IApplicationLock _applicationLock;

    public ModelProviderAppService(
        IProvidersDbContext dbContext,
        ProviderModelBindingDomainService bindingDomainService,
        ICurrentUser currentUser,
        IApplicationLock applicationLock
    )
    {
        _dbContext = dbContext;
        _bindingDomainService = bindingDomainService;
        _currentUser = currentUser;
        _applicationLock = applicationLock;
    }

    public async Task<IReadOnlyList<ModelProviderRelation>> ListAsync(Guid? modelId = null, Guid? providerId = null)
    {
        var ownerUserId = ResolveOwnerUserId();
        IReadOnlyList<ModelProviderRelation> modelProviders;
        if (!modelId.HasValue && !providerId.HasValue)
        {
            modelProviders = await _dbContext
                .ModelProviders.AsNoTracking()
                .Include(modelProvider => modelProvider.Model)
                .Include(modelProvider => modelProvider.Provider)
                .Where(relation => relation.CreateBy == ownerUserId)
                .ToListAsync();
        }
        else
        {
            modelProviders = await _dbContext
                .ModelProviders.AsNoTracking()
                .Include(modelProvider => modelProvider.Model)
                .Include(modelProvider => modelProvider.Provider)
                .Where(modelProvider =>
                    (!modelId.HasValue || modelProvider.ModelId == modelId.Value)
                    && (!providerId.HasValue || modelProvider.ProviderId == providerId.Value)
                    && modelProvider.CreateBy == ownerUserId
                )
                .ToListAsync();
        }

        return modelProviders.OrderByDescending(modelProvider => modelProvider.CreateTime).ToList();
    }

    public async Task<ModelProviderRelation?> GetAsync(Guid id)
    {
        var ownerUserId = ResolveOwnerUserId();
        return await _dbContext
            .ModelProviders.AsNoTracking()
            .Include(modelProvider => modelProvider.Model)
            .Include(modelProvider => modelProvider.Provider)
            .FirstOrDefaultAsync(modelProvider => modelProvider.Id == id && modelProvider.CreateBy == ownerUserId);
    }

    public async Task<Guid> ResolveModelProviderIdAsync(
        Guid providerId,
        string model,
        CancellationToken cancellationToken
    )
    {
        if (providerId == Guid.Empty || string.IsNullOrWhiteSpace(model))
            throw new AgwException(ErrorCodes.InvalidParam, "A provider and model are required.");

        var ownerUserId = ResolveOwnerUserId();
        var ids = await _dbContext
            .ModelProviders.Where(relation =>
                relation.CreateBy == ownerUserId && relation.ProviderId == providerId && relation.Model!.Name == model
            )
            .Select(relation => relation.Id)
            .Take(2)
            .ToListAsync(cancellationToken);

        return ids.Count switch
        {
            0 => throw new AgwException(ErrorCodes.ResourceNotFound, "The selected model provider is unavailable."),
            1 => ids[0],
            _ => throw new AgwException(ErrorCodes.InvalidParam, "Multiple bindings match the provider and model."),
        };
    }

    public async Task<ModelProviderRelation> CreateAsync(
        ModelProviderCreateRequest request,
        CancellationToken cancellationToken = default
    )
    {
        var ownerUserId = ResolveOwnerUserId();
        await using var mutationCancellation = await AgentDefinitionLock.AcquireScopeAsync(
            _applicationLock,
            ownerUserId,
            cancellationToken
        );
        cancellationToken = mutationCancellation.Token;
        await _bindingDomainService.EnsureBindableAsync(request.ProviderId, request.ModelId, cancellationToken);

        var entity = new ModelProviderRelation
        {
            Id = Guid.CreateVersion7(),
            ModelId = request.ModelId,
            ProviderId = request.ProviderId,
            InputPrice = request.InputPrice,
            OutputPrice = request.OutputPrice,
            CacheRead = request.CacheRead,
            CacheWrite = request.CacheWrite,
            RpsLimit = request.RpsLimit,
        };

        await _dbContext.ModelProviders.AddAsync(entity, cancellationToken);
        await _dbContext.SaveChangesAsync(cancellationToken);
        return entity;
    }

    public async Task<ModelProviderRelation?> UpdateAsync(Guid id, ModelProviderUpdateRequest request)
    {
        var ownerUserId = ResolveOwnerUserId();
        var existing = await _dbContext
            .ModelProviders.Include(entity => entity.Model)
            .Include(entity => entity.Provider)
            .FirstOrDefaultAsync(entity => entity.Id == id && entity.CreateBy == ownerUserId);
        if (existing == null)
        {
            return null;
        }

        existing.InputPrice = request.InputPrice;
        existing.OutputPrice = request.OutputPrice;
        existing.CacheRead = request.CacheRead;
        existing.CacheWrite = request.CacheWrite;
        existing.RpsLimit = request.RpsLimit;

        _dbContext.ModelProviders.Entry(existing).Property(relation => relation.InputPrice).IsModified = true;
        await _dbContext.SaveChangesAsync();
        return existing;
    }

    public async Task<bool> DeleteAsync(Guid id, CancellationToken cancellationToken = default)
    {
        var ownerUserId = ResolveOwnerUserId();
        await using var mutationCancellation = await AgentDefinitionLock.AcquireScopeAsync(
            _applicationLock,
            ownerUserId,
            cancellationToken
        );
        cancellationToken = mutationCancellation.Token;
        var existing = await _dbContext.ModelProviders.FirstOrDefaultAsync(
            relation => relation.Id == id && relation.CreateBy == ownerUserId,
            cancellationToken
        );
        if (existing == null)
        {
            return false;
        }

        await _bindingDomainService.EnsureUnbindableAsync([existing.Id], cancellationToken);
        _dbContext.ModelProviders.Remove(existing);
        await _dbContext.SaveChangesAsync(cancellationToken);
        return true;
    }

    private string ResolveOwnerUserId() => _currentUser.RequiredUserId;
}
