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
    Task EditReferenceAsync(string root, string repository, RepositoryRefEdit edit, CancellationToken ct);

    Task<RepositoryBranchUpdate> EditHistoryAsync(
        string root,
        string repository,
        RepositoryHistoryEdit edit,
        CancellationToken ct
    );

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
        string? remoteBranch = null,
        string? remote = null
    );

    Task<RepositoryBranchList> PushAsync(
        string root,
        string repository,
        string branch,
        string? proxyUrl,
        CancellationToken ct,
        string? forceWithLease = null,
        string? remote = null,
        string? destination = null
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

public sealed record RepositoryRefEdit(
    string Action,
    string Name,
    string? Value = null,
    string? Remote = null,
    string? ProxyUrl = null
);

public sealed record RepositoryRebaseStep(string Commit, string Action, string? Message = null);

public sealed record RepositoryHistoryEdit(
    string Branch,
    string ExpectedHead,
    string Commit,
    string Action,
    string? Mode = null,
    RepositoryRebaseStep[]? Steps = null
);
