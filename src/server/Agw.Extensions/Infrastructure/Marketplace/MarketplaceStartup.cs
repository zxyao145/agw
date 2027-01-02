using System.Security.Cryptography;
using Agw.Extensions.Application.Marketplace;
using Agw.Extensions.Application.Packages;
using Agw.Extensions.Application.Persistence;
using Agw.Extensions.Infrastructure.Packages;
using Agw.Shared.Exceptions;
using Agw.Shared.Runtime;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Agw.Extensions.Infrastructure.Marketplace;

internal sealed class MarketplaceStartup : IManagedExtensionPackageProvider
{
    private readonly IServiceScopeFactory _scopes;
    private readonly IServerInitializationState _initialization;
    private readonly ExtensionPackageCache _cache;
    private readonly IMarketplaceFeed _feed;
    private readonly ExtensionOptions _options;
    private readonly ILogger<MarketplaceStartup> _logger;

    public MarketplaceStartup(
        IServiceScopeFactory scopes,
        IServerInitializationState initialization,
        ExtensionPackageCache cache,
        IMarketplaceFeed feed,
        IOptions<ExtensionOptions> options,
        ILogger<MarketplaceStartup> logger
    )
    {
        _scopes = scopes;
        _initialization = initialization;
        _cache = cache;
        _feed = feed;
        _options = options.Value;
        _logger = logger;
    }

    public async Task<ManagedExtensionStartup> GetStartupAsync(CancellationToken cancellationToken)
    {
        var suppressed = new HashSet<Guid>();
        var packages = new List<ManagedExtensionArchive>();
        if (_options.HostRole != "Standalone" || !_initialization.IsInitialized)
            return new ManagedExtensionStartup(packages, suppressed);
        await using var scope = _scopes.CreateAsyncScope();
        var store = scope.ServiceProvider.GetRequiredService<MarketplaceStore>();
        var snapshot = await store.ReadAsync(cancellationToken);
        scope.ServiceProvider.GetRequiredService<MarketplaceOperations>().UpdateSuspensions(snapshot.Registry);
        var entries = snapshot.Registry.Entries;
        var changed = false;
        foreach (var entry in entries.Values.ToArray())
        {
            if (entry.Adopted)
                suppressed.Add(entry.Id);
            if (entry.State is "installing" or "upgrading" or "uninstalling" or "purging")
            {
                // 中断后由管理员重试，避免自动重复迁移或删除。 / Never replay an interrupted migration or purge.
                await scope
                    .ServiceProvider.GetRequiredService<IExtensionEnablementStore>()
                    .SetAsync(entry.Id, false, cancellationToken);
                entries[entry.Id] = entry with
                {
                    State = entry.State == "purging" ? "purgeFailed" : "failed",
                    Error = "The operation was interrupted. Review the installation and retry.",
                };
                changed = true;
                continue;
            }
            if (entry.State != "installed")
                continue;
            suppressed.Add(entry.Id);
            try
            {
                var path = _cache.GetSourceArchivePath(entry.Sha256);
                if (!await HasValidSourceAsync(path, entry.Sha256, cancellationToken))
                {
                    if (snapshot.Registry.IndexUrl != entry.Source)
                        throw new AgwException(
                            ErrorCodes.ExtensionUnavailable,
                            "Select the original Marketplace to restore this package."
                        );
                    var bytes = await _feed.DownloadAsync(
                        store.Source(snapshot),
                        entry.Id,
                        entry.Version,
                        entry.Sha256,
                        cancellationToken
                    );
                    await _cache.CacheSourceArchiveAsync(entry.Sha256, bytes, cancellationToken);
                }
                packages.Add(new ManagedExtensionArchive(entry.Id, path, entry.Sha256, entry.Version));
            }
            catch (Exception exception)
                when (exception is AgwException or IOException or UnauthorizedAccessException or CryptographicException)
            {
                _logger.LogError(exception, "Could not restore Marketplace package {ExtensionId}", entry.Id);
            }
        }
        if (changed)
            await store.SaveAsync(snapshot, cancellationToken);
        return new ManagedExtensionStartup(packages, suppressed);
    }

    private async Task<bool> HasValidSourceAsync(string path, string expected, CancellationToken cancellationToken)
    {
        var file = new FileInfo(path);
        if (file.LinkTarget is not null)
            throw new AgwException(ErrorCodes.ExtensionPackageCorrupted);
        if (!file.Exists || file.Length > _options.MaximumPackageBytes)
            return false;
        await using var stream = file.OpenRead();
        return Convert.ToHexStringLower(await SHA256.HashDataAsync(stream, cancellationToken)) == expected;
    }
}
