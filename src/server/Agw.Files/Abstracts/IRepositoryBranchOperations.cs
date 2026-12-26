using System.Text.Json.Serialization;

namespace Agw.Files.Abstracts;

/// <summary>Merge 操作的快进策略。The fast-forward policy for a merge.</summary>
public enum RepositoryFastForward
{
    [JsonStringEnumMemberName("allow")]
    Allow,

    [JsonStringEnumMemberName("never")]
    Never,

    [JsonStringEnumMemberName("only")]
    Only,
}

/// <summary>
/// 移动分支前后的提交与本次创建的提交。
/// Commits before and after moving a branch, plus commits created by the operation.
/// </summary>
public sealed record RepositoryBranchUpdate
{
    public required string Branch { get; init; }
    public required string Before { get; init; }
    public required string After { get; init; }
    public required string[] Created { get; init; }
}

/// <summary>在不检出目标分支的情况下创建或更新分支。Creates or updates branches without checking out the target.</summary>
public interface IRepositoryBranchOperations
{
    Task<RepositoryBranchList> CreateBranchAsync(
        string root,
        string repository,
        string name,
        string startPoint,
        CancellationToken ct
    );

    Task<RepositoryBranchList> DeleteBranchAsync(
        string root,
        string repository,
        string name,
        CancellationToken ct,
        IReadOnlyList<string>? expectedWorktreePaths = null
    );

    Task<RepositoryBranchList> FetchAsync(
        string root,
        string repository,
        string? proxyUrl,
        CancellationToken ct,
        string? remoteBranch = null
    );

    Task<RepositoryBranchList> PushAsync(
        string root,
        string repository,
        string branch,
        string? proxyUrl,
        CancellationToken ct,
        string? forceWithLease = null
    );

    Task<RepositoryBranchUpdate> MergeAsync(
        string root,
        string repository,
        string target,
        string source,
        RepositoryFastForward fastForward,
        string? message,
        CancellationToken ct
    );

    Task<RepositoryBranchUpdate> RebaseAsync(
        string root,
        string repository,
        string target,
        string upstream,
        CancellationToken ct
    );

    Task<RepositoryBranchUpdate> CherryPickAsync(
        string root,
        string repository,
        string target,
        IReadOnlyList<string> commits,
        CancellationToken ct
    );
}
