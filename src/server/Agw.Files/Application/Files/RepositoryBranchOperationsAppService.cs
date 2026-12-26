using Agw.Files.Abstracts;

namespace Agw.Files.Application.Files;

public sealed class RepositoryBranchOperationsAppService
{
    private readonly RepositoryRootResolver _resolver;
    private readonly IRepositoryBranchOperations _operations;

    public RepositoryBranchOperationsAppService(RepositoryRootResolver resolver, IRepositoryBranchOperations operations)
    {
        _resolver = resolver;
        _operations = operations;
    }

    public async Task<RepositoryBranchList> FetchAsync(
        Guid projectId,
        string repository,
        string? proxyUrl,
        string? remoteBranch,
        CancellationToken ct
    ) =>
        await _operations.FetchAsync(
            await _resolver.ResolveAsync(projectId, ct),
            repository,
            proxyUrl,
            ct,
            remoteBranch
        );

    public async Task<RepositoryBranchList> PushAsync(
        Guid projectId,
        string repository,
        string branch,
        string? proxyUrl,
        string? forceWithLease,
        CancellationToken ct
    ) =>
        await _operations.PushAsync(
            await _resolver.ResolveAsync(projectId, ct),
            repository,
            branch,
            proxyUrl,
            ct,
            forceWithLease
        );

    public async Task<RepositoryBranchList> CreateBranchAsync(
        Guid projectId,
        string repository,
        string name,
        string startPoint,
        CancellationToken ct
    ) =>
        await _operations.CreateBranchAsync(
            await _resolver.ResolveAsync(projectId, ct),
            repository,
            name,
            startPoint,
            ct
        );

    public async Task<RepositoryBranchList> DeleteBranchAsync(
        Guid projectId,
        string repository,
        string name,
        IReadOnlyList<string>? expectedWorktreePaths,
        CancellationToken ct
    ) =>
        await _operations.DeleteBranchAsync(
            await _resolver.ResolveAsync(projectId, ct),
            repository,
            name,
            ct,
            expectedWorktreePaths
        );

    public async Task<RepositoryBranchUpdate> MergeAsync(
        Guid projectId,
        string repository,
        string target,
        string source,
        RepositoryFastForward fastForward,
        string? message,
        CancellationToken ct
    ) =>
        await _operations.MergeAsync(
            await _resolver.ResolveAsync(projectId, ct),
            repository,
            target,
            source,
            fastForward,
            message,
            ct
        );

    public async Task<RepositoryBranchUpdate> RebaseAsync(
        Guid projectId,
        string repository,
        string target,
        string upstream,
        CancellationToken ct
    ) => await _operations.RebaseAsync(await _resolver.ResolveAsync(projectId, ct), repository, target, upstream, ct);

    public async Task<RepositoryBranchUpdate> CherryPickAsync(
        Guid projectId,
        string repository,
        string target,
        IReadOnlyList<string> commits,
        CancellationToken ct
    ) =>
        await _operations.CherryPickAsync(await _resolver.ResolveAsync(projectId, ct), repository, target, commits, ct);
}
