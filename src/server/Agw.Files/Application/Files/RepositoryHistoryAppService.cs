using Agw.Files.Abstracts;

namespace Agw.Files.Application.Files;

public sealed class RepositoryHistoryAppService
{
    private readonly RepositoryRootResolver _resolver;
    private readonly IRepositoryHistory _history;

    public RepositoryHistoryAppService(RepositoryRootResolver resolver, IRepositoryHistory history)
    {
        _resolver = resolver;
        _history = history;
    }

    public async Task<RepositoryBranchList> ListBranchesAsync(
        Guid projectId,
        string repository,
        RepositoryBranchQuery query,
        CancellationToken ct
    ) => await _history.ListBranchesAsync(await _resolver.ResolveAsync(projectId, ct), repository, ct, query);

    public async Task<RepositoryLog> ReadLogAsync(
        Guid projectId,
        string repository,
        string reference,
        int skip,
        int limit,
        CancellationToken ct
    ) =>
        await _history.ReadLogAsync(
            await _resolver.ResolveAsync(projectId, ct),
            repository,
            reference,
            skip,
            limit,
            ct
        );

    public async Task<RepositoryCommitDetail> ReadCommitAsync(
        Guid projectId,
        string repository,
        string commit,
        CancellationToken ct
    ) => await _history.ReadCommitAsync(await _resolver.ResolveAsync(projectId, ct), repository, commit, ct);

    public async Task<RepositoryFileDiff> ReadCommitDiffAsync(
        Guid projectId,
        string repository,
        string commit,
        string path,
        string? oldPath,
        CancellationToken ct
    ) =>
        await _history.ReadCommitDiffAsync(
            await _resolver.ResolveAsync(projectId, ct),
            repository,
            commit,
            path,
            oldPath,
            ct
        );

    public async Task<RepositoryCompare> CompareAsync(
        Guid projectId,
        string repository,
        string left,
        string right,
        CancellationToken ct
    ) => await _history.CompareAsync(await _resolver.ResolveAsync(projectId, ct), repository, left, right, ct);
}
