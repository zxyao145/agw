using System.Security.Cryptography;
using Agw.Extensions.Contracts;
using Agw.Settings.Contracts;
using Agw.Shared.Exceptions;
using Microsoft.AspNetCore.DataProtection;
using Nito.AsyncEx;

namespace Agw.Extensions.Application.Marketplace;

public sealed class MarketplaceOperations : IExtensionEventSuspensions
{
    public AsyncLock Gate { get; } = new();
    private Guid[] _suspended = [];
    public IReadOnlyList<Guid> SuspendedIds => Volatile.Read(ref _suspended);

    internal void UpdateSuspensions(MarketplaceRegistry registry)
    {
        var ids = registry
            .Entries.Values.Where(e =>
                e.State is "uninstalling" or "purging" or "retained" or "purgeFailed" or "failed" or "uninstalled"
                || (e.State is "installing" or "upgrading" && e.Previous?.State is "failed" or "retained")
            )
            .Select(e => e.Id)
            .ToArray();
        Volatile.Write(ref _suspended, ids);
    }
}

internal sealed record InstalledRelease(
    Guid Id,
    string Version,
    string Sha256,
    string ReleaseHash,
    string Source,
    string State,
    bool Adopted,
    bool EnableOnRetry = false,
    string? Error = null,
    InstalledRelease? Previous = null
);

internal sealed record MarketplaceRegistry
{
    public string IndexUrl { get; init; } = "https://agw-ai.dev/marketplace/v1/index.json";
    public string? ProtectedToken { get; init; }
    public Dictionary<Guid, InstalledRelease> Entries { get; init; } = [];
}

internal sealed record RegistrySnapshot(MarketplaceRegistry Registry, long Revision);

internal sealed class MarketplaceStore
{
    private const string Key = "extensions.marketplace";
    private readonly ISettingsStore _settings;
    private readonly IDataProtector _tokens;
    private readonly MarketplaceOperations _operations;

    public MarketplaceStore(
        ISettingsStore settings,
        IDataProtectionProvider protection,
        MarketplaceOperations operations
    )
    {
        _settings = settings;
        _operations = operations;
        _tokens = protection.CreateProtector("Agw.Extensions.Marketplace.Token.v1");
    }

    public async Task<RegistrySnapshot> ReadAsync(CancellationToken cancellationToken)
    {
        var snapshot = await _settings.GetGlobalAsync<MarketplaceRegistry>(Key, cancellationToken);
        return new RegistrySnapshot(snapshot?.Value ?? new MarketplaceRegistry(), snapshot?.Version ?? 0);
    }

    public MarketplaceSource Source(RegistrySnapshot snapshot)
    {
        var config = snapshot.Registry;
        try
        {
            return new MarketplaceSource(
                new Uri(config.IndexUrl),
                snapshot.Revision,
                config.ProtectedToken is null ? null : _tokens.Unprotect(config.ProtectedToken)
            );
        }
        catch (CryptographicException)
        {
            throw new AgwException(ErrorCodes.ExtensionUnavailable, "Replace the Marketplace access token.");
        }
    }

    public async Task<RegistrySnapshot> ConfigureAsync(
        MarketplaceSettingsRequest request,
        CancellationToken cancellationToken
    )
    {
        var current = await ReadAsync(cancellationToken);
        if (current.Revision != request.Version)
            throw new AgwException(ErrorCodes.ExtensionOperationConflict);
        if (
            !Uri.TryCreate(request.IndexUrl, UriKind.Absolute, out var url)
            || url.Scheme is not ("http" or "https")
            || string.IsNullOrWhiteSpace(url.Host)
            || url.UserInfo.Length != 0
            || url.Query.Length != 0
            || url.Fragment.Length != 0
            || (
                request.Token is not null
                && (
                    request.ClearToken
                    || url.Scheme != Uri.UriSchemeHttps
                    || request.Token.Length is 0 or > 8192
                    || request.Token.Any(c => c is < '!' or > '~')
                )
            )
        )
            throw new AgwException(
                ErrorCodes.InvalidParam,
                "Provide a Marketplace index URL without credentials, query or fragment. Bearer authentication requires HTTPS."
            );

        var token =
            request.ClearToken || url.AbsoluteUri != current.Registry.IndexUrl ? null : current.Registry.ProtectedToken;
        var registry = current.Registry with
        {
            IndexUrl = url.AbsoluteUri,
            ProtectedToken = request.Token is null ? token : _tokens.Protect(request.Token),
        };
        return await SaveAsync(new RegistrySnapshot(registry, current.Revision), cancellationToken);
    }

    public async Task<RegistrySnapshot> SaveAsync(RegistrySnapshot snapshot, CancellationToken cancellationToken)
    {
        var saved =
            snapshot.Revision == 0
                ? await _settings.TryCreateGlobalAsync(Key, snapshot.Registry, cancellationToken)
                : await _settings.TryUpdateGlobalAsync(Key, snapshot.Registry, snapshot.Revision, cancellationToken);
        if (!saved)
            throw new AgwException(
                ErrorCodes.ExtensionOperationConflict,
                "The installation or source changed. Refresh and confirm again."
            );
        _operations.UpdateSuspensions(snapshot.Registry);
        return snapshot with { Revision = snapshot.Revision + 1 };
    }
}
