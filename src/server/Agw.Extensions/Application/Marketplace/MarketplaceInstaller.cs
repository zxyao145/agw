using Agw.Extensions.Application.Packages;
using Agw.Extensions.Application.Persistence;
using Agw.Extensions.Application.Runtime;
using Agw.Extensions.Contracts;
using Agw.Shared.Exceptions;

namespace Agw.Extensions.Application.Marketplace;

internal interface IMarketplaceFiles
{
    void RemoveRelease(string sha256, string releaseHash);
    void RemoveData(Guid extensionId);
}

internal sealed class MarketplaceInstaller
{
    private readonly MarketplaceStore _store;
    private readonly IMarketplaceFeed _feed;
    private readonly IExtensionPackageCatalog _catalog;
    private readonly IExtensionNodeReconciler _worker;
    private readonly IExtensionEnablementStore _enablement;
    private readonly IExtensionEventMaintenance _events;
    private readonly IExtensionDataCleanup _cleanup;
    private readonly IMarketplaceFiles _files;
    private readonly IExtensionGenerationCatalog _runtime;

    public MarketplaceInstaller(
        MarketplaceStore store,
        IMarketplaceFeed feed,
        IExtensionPackageCatalog catalog,
        IExtensionNodeReconciler worker,
        IExtensionEnablementStore enablement,
        IExtensionEventMaintenance events,
        IExtensionDataCleanup cleanup,
        IMarketplaceFiles files,
        IExtensionGenerationCatalog runtime
    )
    {
        _store = store;
        _feed = feed;
        _catalog = catalog;
        _worker = worker;
        _enablement = enablement;
        _events = events;
        _cleanup = cleanup;
        _files = files;
        _runtime = runtime;
    }

    public async Task ApplyAsync(
        MarketplaceRequest request,
        RegistrySnapshot snapshot,
        string sha256,
        string releaseHash,
        Func<CancellationToken, Task> ensureIdle,
        CancellationToken cancellationToken
    )
    {
        var id = request.ExtensionId;
        var entries = snapshot.Registry.Entries;
        var previous = entries.GetValueOrDefault(id);
        if (request.Action == "uninstall")
        {
            await UninstallAsync(snapshot, previous!, request.Purge, ensureIdle, cancellationToken);
            return;
        }

        if (request.Action == "switchSource")
        {
            entries[id] = previous! with { Source = snapshot.Registry.IndexUrl };
            await _store.SaveAsync(snapshot, cancellationToken);
            return;
        }

        var source = _store.Source(snapshot);
        var bytes = await _feed.DownloadAsync(source, id, request.Version, sha256, cancellationToken);
        var package = await _catalog.PrepareAsync(bytes, cancellationToken);
        if (
            package.ExtensionId != id
            || package.Manifest.Version != request.Version
            || package.ReleaseHash != releaseHash
            || package.SourcePackageHash != sha256
        )
            throw new AgwException(
                ErrorCodes.ExtensionPackageInvalid,
                "The downloaded package does not match its release metadata."
            );
        await _catalog.ValidateReplacementAsync(package, cancellationToken);
        var local = _catalog.GetEntries().SingleOrDefault(item => item.ExtensionId == id);
        var enabled = await _enablement.GetAsync(id, cancellationToken);
        var shouldEnable =
            request.Action == "install" || enabled.Enabled || previous is { State: "failed", EnableOnRetry: true };
        var next = new InstalledRelease(
            id,
            request.Version,
            sha256,
            releaseHash,
            snapshot.Registry.IndexUrl,
            "installed",
            request.Action == "adopt" || previous?.Adopted == true,
            shouldEnable
        );
        RegistrySnapshot? pending = null;
        async Task BeginAsync(CancellationToken ct)
        {
            entries[id] = next with
            {
                State = request.Action == "upgrade" ? "upgrading" : "installing",
                Previous = previous is null ? null : previous with { Previous = null },
            };
            pending = await _store.SaveAsync(snapshot, ct);
            if (shouldEnable && !enabled.Enabled)
                await _enablement.SetAsync(id, true, CancellationToken.None);
        }

        cancellationToken.ThrowIfCancellationRequested();
        try
        {
            await _worker.SwitchAsync(id, package, ensureIdle, BeginAsync, CancellationToken.None);
        }
        catch (Exception exception)
        {
            if (pending is not null)
            {
                var recovered =
                    previous is { State: "installed" }
                    && local?.ReleaseHash == previous.ReleaseHash
                    && (
                        (!enabled.Enabled && _worker.GetError(id) is null)
                        || _runtime
                            .GetSnapshots()
                            .Any(item =>
                                item.GenerationId.ExtensionId == id
                                && item.ReleaseHash == previous.ReleaseHash
                                && item.State == ExtensionGenerationState.Active
                            )
                    );
                if (request.Action == "adopt")
                    entries.Remove(id);
                else if (recovered || previous?.State == "retained")
                    entries[id] = previous!;
                else
                    entries[id] = next with
                    {
                        State = "failed",
                        Error = SafeError(exception),
                        Previous = previous is null ? null : previous with { Previous = null },
                    };
                if (!recovered && request.Action != "adopt")
                    await _enablement.SetAsync(id, false, CancellationToken.None);
                await _store.SaveAsync(pending, CancellationToken.None);
            }
            throw;
        }
        entries[id] = next;
        await _store.SaveAsync(pending!, CancellationToken.None);
        if (previous is not null && previous.State != "uninstalled" && previous.ReleaseHash != releaseHash)
            _files.RemoveRelease(previous.Sha256, previous.ReleaseHash);
        if (previous?.Previous is { State: not "uninstalled" } prior && prior.ReleaseHash != releaseHash)
            _files.RemoveRelease(prior.Sha256, prior.ReleaseHash);
    }

    private async Task UninstallAsync(
        RegistrySnapshot snapshot,
        InstalledRelease current,
        bool purge,
        Func<CancellationToken, Task> ensureIdle,
        CancellationToken cancellationToken
    )
    {
        var id = current.Id;
        var entries = snapshot.Registry.Entries;
        RegistrySnapshot? pending = null;
        async Task BeginAsync(CancellationToken ct)
        {
            entries[id] = current with { State = purge ? "purging" : "uninstalling" };
            pending = await _store.SaveAsync(snapshot, ct);
        }
        cancellationToken.ThrowIfCancellationRequested();
        try
        {
            await _worker.SwitchAsync(id, null, ensureIdle, BeginAsync, CancellationToken.None);
        }
        catch
        {
            if (pending is not null)
            {
                entries[id] = current;
                await _store.SaveAsync(pending, CancellationToken.None);
            }
            throw;
        }
        try
        {
            await _enablement.SetAsync(id, false, CancellationToken.None);
            await _events.StopAsync(id, purge, CancellationToken.None);
            if (purge)
            {
                await _cleanup.DeleteAsync(id, CancellationToken.None);
                _files.RemoveData(id);
            }
            _files.RemoveRelease(current.Sha256, current.ReleaseHash);
            if (current.Previous is { State: not "uninstalled" } old)
                _files.RemoveRelease(old.Sha256, old.ReleaseHash);
            if (!purge)
                entries[id] = current with { State = "retained", Error = null, Previous = null };
            else if (current.Adopted)
                entries[id] = new InstalledRelease(id, "", "", "", "", "uninstalled", true);
            else
                entries.Remove(id);
        }
        catch (Exception exception)
        {
            entries[id] = current with { State = purge ? "purgeFailed" : "failed", Error = SafeError(exception) };
            await _store.SaveAsync(pending!, CancellationToken.None);
            throw;
        }
        await _store.SaveAsync(pending!, CancellationToken.None);
    }

    private static string SafeError(Exception exception) =>
        exception is AgwException agw
            ? agw.Message
            : "The extension operation failed. Review the Server logs before retrying.";
}
