using System.ComponentModel.DataAnnotations;

namespace Agw.Providers.Contracts.Manager;

public record ModelProviderCreateRequest(
    Guid ModelId,
    Guid ProviderId,
    decimal InputPrice,
    decimal OutputPrice,
    decimal CacheRead,
    decimal CacheWrite,
    int RpsLimit
);

public record ModelProviderUpdateRequest(
    decimal InputPrice,
    decimal OutputPrice,
    decimal CacheRead,
    decimal CacheWrite,
    int RpsLimit
);

public sealed class ModelTextGenerationRequest
{
    public required Guid ModelProviderId { get; init; }

    [Required]
    public required string UserPrompt { get; init; }

    public string? Instructions { get; init; }
}
