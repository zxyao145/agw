using System.Globalization;
using System.Runtime.CompilerServices;
using Agw.Files.Abstracts;
using Agw.Shared.Exceptions;

namespace Agw.Files.Application.Files;

public sealed class RepositoryWorkspaceAppService
{
    private readonly RepositoryRootResolver _resolver;
    private readonly IRepositoryWorkspace _workspace;
    private readonly TimeProvider _time;

    public RepositoryWorkspaceAppService(
        RepositoryRootResolver resolver,
        IRepositoryWorkspace workspace,
        TimeProvider time
    )
    {
        _resolver = resolver;
        _workspace = workspace;
        _time = time;
    }

    public async Task<RepositoryWorkspaceState> ReadAsync(Guid projectId, CancellationToken ct) =>
        await _workspace.ReadAsync(await _resolver.ResolveAsync(projectId, ct), ct);

    public async Task<RepositorySnapshot> ReadSnapshotAsync(
        Guid projectId,
        string? repository,
        string? branch,
        CancellationToken ct
    ) => await _workspace.ReadSnapshotAsync(await _resolver.ResolveAsync(projectId, ct), repository, branch, ct);

    public async IAsyncEnumerable<string> WatchAsync(Guid projectId, [EnumeratorCancellation] CancellationToken ct)
    {
        var root = await _resolver.ResolveAsync(projectId, ct);
        await foreach (var change in _workspace.WatchAsync(root, _time, ct))
        {
            if (change != "ready" && await _resolver.ResolveAsync(projectId, ct) != root)
                yield break;
            yield return change;
        }
    }

    public Task<RepositoryWorkspaceState> CloneAsync(
        Guid projectId,
        string url,
        string? name,
        CancellationToken ct,
        string? proxyUrl = null,
        bool intoRoot = false
    ) => RunAsync(projectId, root => _workspace.CloneAsync(root, url, name, ct, proxyUrl, intoRoot), ct);

    /// <summary>
    /// <paramref name="feature"/> 非空时向已有 feature 添加仓库，否则以 <c>yyMMdd-name</c> 新建；<paramref name="date"/>
    /// 缺省为 UTC 日期。Adds repositories to <paramref name="feature"/> when set, otherwise creates <c>yyMMdd-name</c>;
    /// <paramref name="date"/> defaults to the UTC date.
    /// </summary>
    public Task<RepositoryWorkspaceState> CreateFeatureAsync(
        Guid projectId,
        string? name,
        string? feature,
        DateOnly? date,
        IReadOnlyList<string> repositories,
        CancellationToken ct
    )
    {
        var existing = !string.IsNullOrWhiteSpace(feature);
        if (!existing && string.IsNullOrWhiteSpace(name))
            throw new AgwException(ErrorCodes.InvalidParam, "A feature name is required.");
        var day = date ?? DateOnly.FromDateTime(_time.GetUtcNow().UtcDateTime);
        var branch = existing ? feature! : $"{day.ToString("yyMMdd", CultureInfo.InvariantCulture)}-{name!.Trim()}";
        return RunAsync(projectId, root => _workspace.CreateFeatureAsync(root, branch, repositories, existing, ct), ct);
    }

    public Task<RepositoryWorkspaceState> DeleteFeatureAsync(
        Guid projectId,
        string feature,
        bool discardChanges,
        CancellationToken ct
    ) => RunAsync(projectId, root => _workspace.DeleteFeatureAsync(root, feature, ct, discardChanges), ct);

    public Task<RepositoryWorkspaceState> RemoveWorktreeAsync(
        Guid projectId,
        string repository,
        string checkout,
        CancellationToken ct
    ) => RunAsync(projectId, root => _workspace.RemoveWorktreeAsync(root, repository, checkout, ct), ct);

    public Task<RepositoryWorkspaceState> SwitchBranchAsync(
        Guid projectId,
        string feature,
        string repository,
        string branch,
        bool createBranch,
        CancellationToken ct
    ) =>
        RunAsync(
            projectId,
            root => _workspace.SwitchBranchAsync(root, feature, repository, branch.Trim(), createBranch, ct),
            ct
        );

    public Task<RepositoryWorkspaceState> CheckoutAsync(
        Guid projectId,
        string repository,
        string name,
        bool remote,
        CancellationToken ct
    ) => RunAsync(projectId, root => _workspace.CheckoutAsync(root, repository, name, remote, ct), ct);

    public Task<RepositoryWorkspaceState> RestoreDefaultBranchAsync(
        Guid projectId,
        string repository,
        CancellationToken ct
    ) => RunAsync(projectId, root => _workspace.RestoreDefaultBranchAsync(root, repository, ct), ct);

    public async Task<RepositoryTree> ListTreeAsync(
        Guid projectId,
        string repository,
        string reference,
        string? path,
        CancellationToken ct
    ) =>
        await _workspace.ListTreeAsync(
            await _resolver.ResolveAsync(projectId, ct),
            repository,
            reference,
            path ?? "",
            ct
        );

    public async Task<RepositoryChange[]> ListChangesAsync(
        Guid projectId,
        string repository,
        string branch,
        CancellationToken ct
    ) => await _workspace.ListChangesAsync(await _resolver.ResolveAsync(projectId, ct), repository, branch, ct);

    public async Task<RepositoryChange[]> SetChangesStagedAsync(
        Guid projectId,
        string repository,
        string branch,
        string? path,
        bool staged,
        bool directory,
        CancellationToken ct
    ) =>
        await _workspace.SetChangesStagedAsync(
            await _resolver.ResolveAsync(projectId, ct),
            repository,
            branch,
            path,
            staged,
            directory,
            ct
        );

    public async Task<RepositoryLineDiff> LineDiffAsync(
        Guid projectId,
        string repository,
        string branch,
        string path,
        bool unstage,
        CancellationToken ct
    ) =>
        await _workspace.LineDiffAsync(
            await _resolver.ResolveAsync(projectId, ct),
            repository,
            branch,
            path,
            ct,
            unstage
        );

    public async Task<RepositoryFileLineDiff> FileLineDiffAsync(
        Guid projectId,
        string path,
        bool unstage,
        CancellationToken ct
    ) => await _workspace.FileLineDiffAsync(await _resolver.ResolveAsync(projectId, ct), path, unstage, ct);

    public async Task StageLinesAsync(
        Guid projectId,
        string repository,
        string branch,
        string path,
        string version,
        int[] lines,
        bool unstage,
        CancellationToken ct
    ) =>
        await _workspace.StageLinesAsync(
            await _resolver.ResolveAsync(projectId, ct),
            repository,
            branch,
            path,
            version,
            lines,
            ct,
            unstage
        );

    public async Task DiscardChangeAsync(
        Guid projectId,
        string repository,
        string branch,
        string path,
        string status,
        CancellationToken ct
    ) =>
        await _workspace.DiscardChangeAsync(
            await _resolver.ResolveAsync(projectId, ct),
            repository,
            branch,
            path,
            status,
            ct
        );

    public async Task<RepositoryChangeTarget> GetChangeTargetAsync(
        Guid projectId,
        string repository,
        string branch,
        string path,
        bool directory,
        CancellationToken ct
    ) =>
        await _workspace.GetChangeTargetAsync(
            await _resolver.ResolveAsync(projectId, ct),
            repository,
            branch,
            path,
            directory,
            ct
        );

    public async Task<RepositoryChange[]> ResetChangeAsync(
        Guid projectId,
        string repository,
        string branch,
        string path,
        CancellationToken ct
    ) => await _workspace.ResetChangeAsync(await _resolver.ResolveAsync(projectId, ct), repository, branch, path, ct);

    public async Task CommitChangesAsync(
        Guid projectId,
        string repository,
        string branch,
        string message,
        bool amend,
        bool noVerify,
        CancellationToken ct
    ) =>
        await _workspace.CommitChangesAsync(
            await _resolver.ResolveAsync(projectId, ct),
            repository,
            branch,
            message,
            amend,
            noVerify,
            ct
        );

    public async Task<string> ReadStagedDiffAsync(
        Guid projectId,
        string repository,
        string branch,
        CancellationToken ct
    ) => await _workspace.ReadStagedDiffAsync(await _resolver.ResolveAsync(projectId, ct), repository, branch, ct);

    public async Task<RepositoryBlob> ReadBlobAsync(
        Guid projectId,
        string repository,
        string reference,
        string path,
        CancellationToken ct
    ) => await _workspace.ReadBlobAsync(await _resolver.ResolveAsync(projectId, ct), repository, reference, path, ct);

    private async Task<RepositoryWorkspaceState> RunAsync(
        Guid projectId,
        Func<string, Task> operation,
        CancellationToken ct
    )
    {
        var root = await _resolver.ResolveAsync(projectId, ct);
        await operation(root);
        return await _workspace.ReadAsync(root, ct);
    }
}
