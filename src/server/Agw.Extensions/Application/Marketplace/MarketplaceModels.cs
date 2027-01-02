namespace Agw.Extensions.Application.Marketplace;

public sealed record MarketplaceSettings(
    string IndexUrl,
    long Version,
    bool HasToken,
    MarketplaceInstallation[] Installations
);

public sealed record MarketplaceInstallation(
    Guid Id,
    string Version,
    string Sha256,
    string Source,
    string State,
    string? Error
);

public sealed record MarketplaceSettingsRequest(
    string IndexUrl,
    long Version,
    string? Token = null,
    bool ClearToken = false
);

public sealed record MarketplaceEntry(
    Guid Id,
    string Slug,
    string DisplayName,
    string Description,
    string Author,
    string Version,
    int Targets,
    string[] Types
);

public sealed record MarketplaceVersion(string Version, string Sha256, string ReleaseHash, long Size);

public sealed record MarketplaceRequest(
    string Action,
    Guid ExtensionId,
    string Version,
    bool Purge = false,
    string? Confirmation = null,
    bool ConfirmMigration = false,
    bool ConfirmPurge = false
);

public sealed record MarketplacePreview(
    string Confirmation,
    bool RequiresMigrationConfirmation,
    string[] Blockers,
    string Sha256,
    string Source
);

public interface IMarketplaceService
{
    Task<MarketplaceSettings> GetSettingsAsync(CancellationToken cancellationToken);
    Task<MarketplaceSettings> UpdateSettingsAsync(
        MarketplaceSettingsRequest request,
        CancellationToken cancellationToken
    );
    Task<MarketplaceEntry[]> SearchAsync(string? q, string? type, int? targets, CancellationToken cancellationToken);
    Task<MarketplaceVersion[]> GetVersionsAsync(Guid extensionId, CancellationToken cancellationToken);
    Task<MarketplacePreview> PreviewAsync(MarketplaceRequest request, CancellationToken cancellationToken);
    Task<MarketplaceSettings> ExecuteAsync(MarketplaceRequest request, CancellationToken cancellationToken);
}
