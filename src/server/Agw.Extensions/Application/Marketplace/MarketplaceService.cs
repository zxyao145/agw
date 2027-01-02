using Agw.Agents.Contracts.Execution;
using Agw.Extensions.Application.Packages;
using Agw.Extensions.Application.Persistence;
using Agw.Extensions.Contracts;
using Agw.Shared;
using Agw.Shared.Contracts;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Options;
using Semver;

namespace Agw.Extensions.Application.Marketplace;

internal sealed class MarketplaceService : IMarketplaceService
{
    private readonly ICurrentUser _user;
    private readonly ExtensionOptions _options;
    private readonly MarketplaceStore _store;
    private readonly IMarketplaceFeed _feed;
    private readonly IExtensionPackageCatalog _catalog;
    private readonly IExtensionEnablementStore _enablement;
    private readonly IExtensionExecutionUsage _executions;
    private readonly IExtensionEventMaintenance _events;
    private readonly MarketplaceOperations _operations;
    private readonly MarketplaceInstaller _installer;
    private readonly IMemoryCache _confirmations;

    public MarketplaceService(
        ICurrentUser user,
        IOptions<ExtensionOptions> options,
        MarketplaceStore store,
        IMarketplaceFeed feed,
        IExtensionPackageCatalog catalog,
        IExtensionEnablementStore enablement,
        IExtensionExecutionUsage executions,
        IExtensionEventMaintenance events,
        MarketplaceOperations operations,
        MarketplaceInstaller installer,
        IMemoryCache confirmations
    )
    {
        _user = user;
        _options = options.Value;
        _store = store;
        _feed = feed;
        _catalog = catalog;
        _enablement = enablement;
        _executions = executions;
        _events = events;
        _operations = operations;
        _installer = installer;
        _confirmations = confirmations;
    }

    public async Task<MarketplaceSettings> GetSettingsAsync(CancellationToken cancellationToken)
    {
        RequireAdministrator();
        return Settings(await _store.ReadAsync(cancellationToken));
    }

    public async Task<MarketplaceSettings> UpdateSettingsAsync(
        MarketplaceSettingsRequest request,
        CancellationToken cancellationToken
    )
    {
        RequireAdministrator();
        using var gate = await _operations.Gate.LockAsync(cancellationToken);
        return Settings(await _store.ConfigureAsync(request, cancellationToken));
    }

    public async Task<MarketplaceEntry[]> SearchAsync(
        string? q,
        string? type,
        int? targets,
        CancellationToken cancellationToken
    )
    {
        RequireAdministrator();
        var source = _store.Source(await _store.ReadAsync(cancellationToken));
        var entries = await _feed.CatalogAsync(source, cancellationToken);
        return entries
            .Where(entry =>
                (
                    string.IsNullOrWhiteSpace(q)
                    || entry.DisplayName.Contains(q.Trim(), StringComparison.OrdinalIgnoreCase)
                    || entry.Slug.Contains(q.Trim(), StringComparison.OrdinalIgnoreCase)
                )
                && (type is null || entry.Types.Contains(type, StringComparer.OrdinalIgnoreCase))
                && (targets is null || entry.Targets == targets)
            )
            .ToArray();
    }

    public async Task<MarketplaceVersion[]> GetVersionsAsync(Guid extensionId, CancellationToken cancellationToken)
    {
        RequireAdministrator();
        return await _feed.VersionsAsync(
            _store.Source(await _store.ReadAsync(cancellationToken)),
            extensionId,
            cancellationToken
        );
    }

    public async Task<MarketplacePreview> PreviewAsync(MarketplaceRequest request, CancellationToken cancellationToken)
    {
        RequireAdministrator();
        var snapshot = await _store.ReadAsync(cancellationToken);
        var plan = await ResolveAsync(request, snapshot, cancellationToken);
        var blockers = await BlockersAsync(request, cancellationToken);
        if (request.Action is "switchSource" or "adopt")
        {
            var archive = await _feed.DownloadAsync(
                _store.Source(snapshot),
                plan.Id,
                plan.Version,
                plan.Sha256,
                cancellationToken
            );
            if (request.Action == "adopt")
                await _catalog.VerifyAdoptionAsync(plan.Id, archive, cancellationToken);
        }
        var key = Guid.NewGuid().ToString("N");
        if (blockers.Length == 0)
            _confirmations.Set((typeof(Approval), key), plan, TimeSpan.FromMinutes(5));
        return new MarketplacePreview(key, plan.Migration, blockers, plan.Sha256, plan.Source);
    }

    public async Task<MarketplaceSettings> ExecuteAsync(MarketplaceRequest request, CancellationToken cancellationToken)
    {
        RequireAdministrator();
        using var gate = await _operations.Gate.LockAsync(cancellationToken);
        var key = (typeof(Approval), request.Confirmation);
        if (!_confirmations.TryGetValue<Approval>(key, out var approved) || approved is null)
            throw Conflict("Preview this operation again before confirming.");
        _confirmations.Remove(key);
        var snapshot = await _store.ReadAsync(cancellationToken);
        var plan = await ResolveAsync(request, snapshot, cancellationToken);
        if (approved != plan || (plan.Migration && !request.ConfirmMigration) || (plan.Purge && !request.ConfirmPurge))
            throw Conflict("The operation changed or requires explicit confirmation.");

        async Task EnsureIdleAsync(CancellationToken ct)
        {
            var blockers = await BlockersAsync(request, ct);
            if (blockers.Length > 0)
                throw Conflict($"Finish the following work before retrying: {string.Join(", ", blockers)}");
        }

        await EnsureIdleAsync(cancellationToken);
        await _installer.ApplyAsync(
            request,
            snapshot,
            plan.Sha256,
            plan.ReleaseHash,
            EnsureIdleAsync,
            cancellationToken
        );
        return Settings(await _store.ReadAsync(CancellationToken.None));
    }

    private void RequireAdministrator()
    {
        if (_user.RequiredUserId != Constants.AdminUserId)
            throw new AgwException(ErrorCodes.AdministratorRequired);
        if (_options.HostRole != "Standalone")
            throw new AgwException(
                ErrorCodes.ExtensionNotFound,
                "Marketplace management requires a single Standalone Server."
            );
    }

    private MarketplaceSettings Settings(RegistrySnapshot snapshot)
    {
        var registry = snapshot.Registry;
        var available = _catalog.GetEntries().Select(entry => entry.ExtensionId).ToHashSet();
        return new MarketplaceSettings(
            registry.IndexUrl,
            snapshot.Revision,
            registry.ProtectedToken is not null,
            registry
                .Entries.Values.Where(e => e.State != "uninstalled")
                .Select(e =>
                    e.State == "installed" && !available.Contains(e.Id)
                        ? new MarketplaceInstallation(
                            e.Id,
                            e.Version,
                            e.Sha256,
                            e.Source,
                            "failed",
                            "The installed package could not be restored. Check its source and retry."
                        )
                        : new MarketplaceInstallation(e.Id, e.Version, e.Sha256, e.Source, e.State, e.Error)
                )
                .ToArray()
        );
    }

    private async Task<string[]> BlockersAsync(MarketplaceRequest request, CancellationToken ct)
    {
        if (request.Action is not ("upgrade" or "uninstall"))
            return [];
        var tasks = await _executions.ListNonterminalExecutionsAsync(request.ExtensionId, ct);
        var events = await _events.ListInFlightAsync(request.ExtensionId, ct);
        return tasks
            .Select(item => $"Execution {item.ExecutionId:D} ({item.Status})")
            .Concat(events.Select(item => $"Event {item.Id:D} ({item.Status})"))
            .ToArray();
    }

    private static AgwException Conflict(string message) => new(ErrorCodes.ExtensionOperationConflict, message);

    private sealed record Approval(
        string Action,
        Guid Id,
        string Version,
        bool Purge,
        bool Migration,
        string Sha256,
        string ReleaseHash,
        string Source,
        long Revision,
        long EnablementVersion,
        string? LocalRelease
    );

    private async Task<Approval> ResolveAsync(
        MarketplaceRequest request,
        RegistrySnapshot snapshot,
        CancellationToken ct
    )
    {
        var id = request.ExtensionId;
        if (
            id == Guid.Empty
            || !SemVersion.TryParse(request.Version, SemVersionStyles.Strict, out var target)
            || request.Purge && request.Action != "uninstall"
        )
            throw new AgwException(ErrorCodes.InvalidParam);
        var current = snapshot.Registry.Entries.GetValueOrDefault(id);
        var local = _catalog.GetEntries().SingleOrDefault(e => e.ExtensionId == id);
        var enabled = await _enablement.GetAsync(id, ct);
        var registry = snapshot.Registry;
        var sameSource = current?.Source == registry.IndexUrl;
        var retry =
            current is not null && (current.State == "failed" || (current.State == "installed" && local is null));
        if (request.Action == "uninstall")
        {
            if (
                current is null
                || current.Version != request.Version
                || current.State == "uninstalled"
                || (current.State is "purgeFailed" or "retained" && !request.Purge)
            )
                throw Conflict("Only Marketplace-managed installations can be removed.");
            return new Approval(
                request.Action,
                id,
                request.Version,
                request.Purge,
                false,
                current.Sha256,
                current.ReleaseHash,
                current.Source,
                snapshot.Revision,
                enabled.Version,
                local?.ReleaseHash
            );
        }

        var valid = request.Action switch
        {
            "install" => local is null
                && (current is null || current.State == "uninstalled" || (sameSource && current.State == "retained")),
            "adopt" => current is null && local?.Manifest.Version == request.Version,
            "upgrade" => current is not null
                && sameSource
                && current.State is "installed" or "failed"
                && (
                    target.ComparePrecedenceTo(SemVersion.Parse(current.Version, SemVersionStyles.Strict)) > 0
                    || (retry && request.Version == current.Version)
                ),
            "switchSource" => current is not null
                && !sameSource
                && current.Version == request.Version
                && current.State is "installed" or "retained" or "failed",
            _ => false,
        };
        if (!valid)
            throw Conflict(
                "Check the installed version and source. Adopt a manual package or confirm a source change first."
            );

        var source = _store.Source(snapshot);
        var versions = await _feed.VersionsAsync(source, id, ct);
        var version =
            versions.SingleOrDefault(item => item.Version == request.Version)
            ?? throw Conflict("The requested version is unavailable in this Marketplace.");
        if (
            current is not null
            && current.State != "uninstalled"
            && current.Version == request.Version
            && (current.Sha256 != version.Sha256 || current.ReleaseHash != version.ReleaseHash)
        )
            throw Conflict("The new source does not contain the exact installed archive.");
        if (request.Action == "adopt" && local?.ReleaseHash != version.ReleaseHash)
            throw Conflict("The manual manifest does not match this Marketplace version.");

        // 加载前无法排除迁移时，先取得确认。 / Confirm before loading when a migration cannot be ruled out.
        var migration =
            request.Action == "upgrade" || request.Action == "install" && current?.State is "retained" or "failed";
        return new Approval(
            request.Action,
            id,
            request.Version,
            request.Purge,
            migration,
            version.Sha256,
            version.ReleaseHash,
            registry.IndexUrl,
            snapshot.Revision,
            enabled.Version,
            local?.ReleaseHash
        );
    }
}
