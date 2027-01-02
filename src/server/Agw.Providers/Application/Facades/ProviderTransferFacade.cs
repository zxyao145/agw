using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Agw.Agents.Contracts.Catalog;
using Agw.Providers.Application.Persistence;
using Agw.Providers.Contracts;
using Agw.Providers.Contracts.ConfigurationTransfer;
using Agw.Providers.Domain.Behaviors;
using Agw.Providers.Domain.Services;
using Agw.Shared.Contracts;
using Agw.Shared.Contracts.ConfigurationTransfer;
using Agw.Shared.Data.Entities.Providers;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;

namespace Agw.Providers.Application.Facades;

public sealed class ProviderTransferFacade : IProviderTransferFacade
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        PropertyNameCaseInsensitive = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        Converters = { new JsonStringEnumConverter(allowIntegerValues: false) },
    };

    private readonly IProvidersDbContext _dbContext;
    private readonly ICurrentUser _currentUser;
    private readonly ProviderModelBindingDomainService _bindings;
    private readonly IAgentProviderCompatibilityFacade _compatibility;

    public ProviderTransferFacade(
        IProvidersDbContext dbContext,
        ICurrentUser currentUser,
        ProviderModelBindingDomainService bindings,
        IAgentProviderCompatibilityFacade compatibility
    )
    {
        _dbContext = dbContext;
        _currentUser = currentUser;
        _bindings = bindings;
        _compatibility = compatibility;
    }

    public async Task<IReadOnlyList<TransferEntry>> ReadAsync(bool includeFiles, CancellationToken cancellationToken)
    {
        var owner = _currentUser.RequiredUserId;
        var providers = await _dbContext
            .Providers.AsNoTracking()
            .Include(p => p.AuthConfigs)
            .Where(p => p.CreateBy == owner)
            .ToListAsync(cancellationToken);
        var models = await _dbContext
            .Models.AsNoTracking()
            .Where(m => m.CreateBy == owner)
            .ToListAsync(cancellationToken);
        var relations = await _dbContext
            .ModelProviders.AsNoTracking()
            .Where(r => r.CreateBy == owner)
            .ToListAsync(cancellationToken);
        var entries = new List<TransferEntry>();
        foreach (var provider in providers)
        {
            var auth = new JsonArray();
            foreach (var config in provider.AuthConfigs.OrderBy(c => c.Id))
            {
                auth.Add(
                    new JsonObject
                    {
                        ["authType"] = config.AuthType.ToString(),
                        ["enable"] = config.Enable,
                        ["apiKey"] = TransferSecret.Wrap(config.ApiKey),
                    }
                );
            }
            entries.Add(
                new TransferEntry(
                    "Provider",
                    provider.Id,
                    new JsonObject
                    {
                        ["name"] = provider.Name,
                        ["description"] = provider.Description,
                        ["providerType"] = provider.ProviderType.ToString(),
                        ["endpoint"] = provider.Endpoint,
                        ["authConfigs"] = auth,
                    }
                )
            );
        }
        foreach (var model in models)
        {
            entries.Add(
                new TransferEntry(
                    "Model",
                    model.Id,
                    new JsonObject
                    {
                        ["name"] = model.Name,
                        ["description"] = model.Description,
                        ["maxContextWindowTokens"] = model.MaxContextWindowTokens,
                        ["maxOutputTokens"] = model.MaxOutputTokens,
                    }
                )
            );
        }
        foreach (var relation in relations)
        {
            entries.Add(
                new TransferEntry(
                    "ModelProvider",
                    relation.Id,
                    new JsonObject
                    {
                        ["modelRef"] = relation.ModelId.ToString(),
                        ["providerRef"] = relation.ProviderId.ToString(),
                        ["inputPrice"] = relation.InputPrice,
                        ["outputPrice"] = relation.OutputPrice,
                        ["cacheRead"] = relation.CacheRead,
                        ["cacheWrite"] = relation.CacheWrite,
                        ["rpsLimit"] = relation.RpsLimit,
                    }
                )
            );
        }
        return entries;
    }

    public async Task ValidateAsync(IReadOnlyList<TransferWrite> writes, CancellationToken cancellationToken)
    {
        var owner = _currentUser.RequiredUserId;
        var providers = await _dbContext
            .Providers.AsNoTracking()
            .Include(p => p.AuthConfigs)
            .Include(p => p.Models)
            .Where(p => p.CreateBy == owner)
            .ToDictionaryAsync(p => p.Id, cancellationToken);
        var models = await _dbContext
            .Models.AsNoTracking()
            .Where(m => m.CreateBy == owner)
            .ToDictionaryAsync(m => m.Id, cancellationToken);
        var relations = await _dbContext
            .ModelProviders.AsNoTracking()
            .Where(r => r.CreateBy == owner)
            .ToDictionaryAsync(r => r.Id, cancellationToken);
        if (
            writes.Select(w => (w.Kind, w.Id)).Distinct().Count() != writes.Count
            || writes.Any(w => w.Id == Guid.Empty)
        )
            throw new AgwException(ErrorCodes.InvalidParam);

        var providerNames = providers.Values.ToDictionary(p => p.Id, p => (p.Name, p.ProviderType));
        var modelNames = models.Values.ToDictionary(m => m.Id, m => m.Name);
        var relationPairs = relations.Values.ToDictionary(r => r.Id, r => (r.ModelId, r.ProviderId));
        foreach (var write in writes)
        {
            switch (write.Kind)
            {
                case "Provider":
                {
                    var input = Parse<ProviderData>(write.Data);
                    if (
                        string.IsNullOrWhiteSpace(input.Name)
                        || input.Name.Length > 64
                        || string.IsNullOrWhiteSpace(input.Endpoint)
                        || input.Endpoint.Length > 500
                        || input.Description?.Length > 1000
                        || input.AuthConfigs?.Any(c =>
                            c == null || !Enum.IsDefined(c.AuthType) || c.ApiKey?.Length > 2000
                        ) == true
                        || !Enum.IsDefined(input.ProviderType)
                    )
                        throw new AgwException(ErrorCodes.InvalidParam);
                    if (write.Overwrite != providers.TryGetValue(write.Id, out var provider))
                        throw new AgwException(ErrorCodes.ResourceNotFound);
                    if (provider != null)
                    {
                        await _compatibility.EnsureCompatibleAsync(
                            provider.Models.Select(r => r.Id).ToArray(),
                            input.ProviderType,
                            cancellationToken
                        );
                        ValidateSecretScope(provider, input);
                    }
                    providerNames[write.Id] = (input.Name, input.ProviderType);
                    break;
                }
                case "Model":
                {
                    var input = Parse<ModelData>(write.Data);
                    if (
                        string.IsNullOrWhiteSpace(input.Name)
                        || input.Name.Length > 200
                        || input.Description?.Length > 1000
                        || write.Overwrite != models.ContainsKey(write.Id)
                    )
                        throw new AgwException(ErrorCodes.InvalidParam);
                    new AgwAiModelBehavior(new AgwAiModel()).Define(
                        input.Name,
                        input.Description,
                        input.MaxContextWindowTokens,
                        input.MaxOutputTokens
                    );
                    modelNames[write.Id] = input.Name;
                    break;
                }
                case "ModelProvider":
                {
                    var input = Parse<ModelProviderData>(write.Data);
                    if (
                        input.ModelRef == Guid.Empty
                        || input.ProviderRef == Guid.Empty
                        || write.Overwrite != relations.TryGetValue(write.Id, out var relation)
                        || (
                            relation != null
                            && (relation.ModelId != input.ModelRef || relation.ProviderId != input.ProviderRef)
                        )
                    )
                        throw new AgwException(ErrorCodes.InvalidParam);
                    relationPairs[write.Id] = (input.ModelRef, input.ProviderRef);
                    break;
                }
                default:
                    throw new AgwException(ErrorCodes.InvalidParam);
            }
        }
        var newPairs = writes
            .Where(w => w.Kind == "ModelProvider" && !w.Overwrite)
            .Select(w => relationPairs[w.Id])
            .ToArray();
        if (
            providerNames.Values.Distinct().Count() != providerNames.Count
            || modelNames.Values.Distinct(StringComparer.Ordinal).Count() != modelNames.Count
            || newPairs.Distinct().Count() != newPairs.Length
            || newPairs.Any(pair =>
                relations.Values.Any(r => r.ModelId == pair.ModelId && r.ProviderId == pair.ProviderId)
            )
            || writes
                .Where(w => w.Kind == "ModelProvider")
                .Select(w => relationPairs[w.Id])
                .Any(pair => !modelNames.ContainsKey(pair.ModelId) || !providerNames.ContainsKey(pair.ProviderId))
        )
            throw new AgwException(ErrorCodes.InvalidParam);
    }

    public async Task ApplyAsync(IReadOnlyList<TransferWrite> writes, CancellationToken cancellationToken)
    {
        await ValidateAsync(writes, cancellationToken);
        var owner = _currentUser.RequiredUserId;
        foreach (var write in writes.Where(w => w.Kind == "Provider"))
        {
            var input = Parse<ProviderData>(write.Data);
            var provider = write.Overwrite
                ? await _dbContext
                    .Providers.Include(p => p.AuthConfigs)
                    .SingleAsync(p => p.Id == write.Id && p.CreateBy == owner, cancellationToken)
                : new Provider { Id = write.Id };
            var sameScope = provider.ProviderType == input.ProviderType && provider.Endpoint == input.Endpoint;
            if (input.AuthConfigs != null)
            {
                var old = provider.AuthConfigs.OrderBy(c => c.Id).ToArray();
                var proposed = input
                    .AuthConfigs.Select(
                        (config, index) =>
                        {
                            var prior =
                                index < old.Length && old[index].AuthType == config.AuthType ? old[index] : null;
                            return new ProviderAuthConfig
                            {
                                Id = prior?.Id ?? Guid.Empty,
                                AuthType = config.AuthType,
                                Enable = config.Enable,
                                ApiKey = string.IsNullOrWhiteSpace(config.ApiKey)
                                    ? (sameScope ? prior?.ApiKey : null)
                                    : config.ApiKey,
                                EnvName = sameScope ? prior?.EnvName : null,
                            };
                        }
                    )
                    .ToArray();
                new ProviderBehavior(provider).ApplyAuthConfigs(proposed);
            }
            provider.Name = input.Name;
            provider.Description = input.Description;
            provider.ProviderType = input.ProviderType;
            provider.Endpoint = input.Endpoint;
            if (!write.Overwrite)
                _dbContext.Providers.Add(provider);
        }
        foreach (var write in writes.Where(w => w.Kind == "Model"))
        {
            var input = Parse<ModelData>(write.Data);
            var model = write.Overwrite
                ? await _dbContext.Models.SingleAsync(m => m.Id == write.Id && m.CreateBy == owner, cancellationToken)
                : new AgwAiModel { Id = write.Id };
            new AgwAiModelBehavior(model).Define(
                input.Name,
                input.Description,
                input.MaxContextWindowTokens,
                input.MaxOutputTokens
            );
            if (!write.Overwrite)
                _dbContext.Models.Add(model);
        }
        await _dbContext.SaveChangesAsync(cancellationToken);

        foreach (var write in writes.Where(w => w.Kind == "ModelProvider"))
        {
            var input = Parse<ModelProviderData>(write.Data);
            await _bindings.EnsureBindableAsync(input.ProviderRef, input.ModelRef, cancellationToken);
            var relation = write.Overwrite
                ? await _dbContext.ModelProviders.SingleAsync(
                    r => r.Id == write.Id && r.CreateBy == owner,
                    cancellationToken
                )
                : new ModelProviderRelation
                {
                    Id = write.Id,
                    ModelId = input.ModelRef,
                    ProviderId = input.ProviderRef,
                };
            relation.InputPrice = input.InputPrice;
            relation.OutputPrice = input.OutputPrice;
            relation.CacheRead = input.CacheRead;
            relation.CacheWrite = input.CacheWrite;
            relation.RpsLimit = input.RpsLimit;
            if (!write.Overwrite)
                _dbContext.ModelProviders.Add(relation);
        }
        await _dbContext.SaveChangesAsync(cancellationToken);
    }

    private static void ValidateSecretScope(Provider provider, ProviderData input)
    {
        if (provider.ProviderType == input.ProviderType && provider.Endpoint == input.Endpoint)
            return;
        var previous = provider.AuthConfigs.OrderBy(c => c.Id).ToArray();
        for (var i = 0; i < previous.Length; i++)
        {
            if (
                !string.IsNullOrEmpty(previous[i].ApiKey)
                && (
                    input.AuthConfigs == null
                    || i >= input.AuthConfigs.Count
                    || string.IsNullOrWhiteSpace(input.AuthConfigs[i].ApiKey)
                )
            )
                throw new AgwException(
                    ErrorCodes.InvalidParam,
                    "Provide credentials for the changed provider endpoint or type."
                );
        }
    }

    private static T Parse<T>(JsonObject data)
    {
        try
        {
            return data.Deserialize<T>(JsonOptions) ?? throw new AgwException(ErrorCodes.InvalidParam);
        }
        catch (JsonException)
        {
            throw new AgwException(ErrorCodes.InvalidParam);
        }
    }

    private sealed class ProviderData
    {
        public required string Name { get; init; }
        public string? Description { get; init; }
        public required ProviderType ProviderType { get; init; }
        public required string Endpoint { get; init; }
        public List<AuthData>? AuthConfigs { get; init; }
    }

    private sealed class AuthData
    {
        public required ProviderAuthType AuthType { get; init; }
        public bool Enable { get; init; } = true;
        public string? ApiKey { get; init; }
    }

    private sealed class ModelData
    {
        public required string Name { get; init; }
        public string? Description { get; init; }
        public required int MaxContextWindowTokens { get; init; }
        public required int MaxOutputTokens { get; init; }
    }

    private sealed class ModelProviderData
    {
        public required Guid ModelRef { get; init; }
        public required Guid ProviderRef { get; init; }
        public decimal InputPrice { get; init; }
        public decimal OutputPrice { get; init; }
        public decimal CacheRead { get; init; }
        public decimal CacheWrite { get; init; }
        public int RpsLimit { get; init; }
    }
}
