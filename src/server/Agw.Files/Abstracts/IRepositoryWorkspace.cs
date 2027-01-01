namespace Agw.Files.Abstracts;

/// <summary>
/// 项目根目录或其子目录中的主工作副本。A main checkout at the project root or in a subdirectory.
/// </summary>
public sealed record WorkspaceRepository
{
    public string Name { get; init; } = "";

    /// <summary>相对项目根目录的路径；空字符串表示项目根目录。Project-relative path; empty for the project root.</summary>
    public string Path { get; init; } = "";

    /// <summary>远程默认分支；没有 <c>origin/HEAD</c> 时为当前分支。The remote default branch, or the current branch without <c>origin/HEAD</c>.</summary>
    public string DefaultBranch { get; init; } = "";

    /// <summary>当前分支；分离 HEAD 时为空。The current branch; empty when HEAD is detached.</summary>
    public string Branch { get; init; } = "";
    public bool Dirty { get; init; }

    /// <summary>相对上游分支的领先、落后提交数；没有上游时为 null。Commits ahead of and behind the upstream; null without one.</summary>
    public int? Ahead { get; init; }
    public int? Behind { get; init; }

    /// <summary>读取失败的原因；非空时其他状态字段不可信。Why reading failed; other status fields are unreliable when set.</summary>
    public string? Error { get; init; }
}

/// <summary>
/// feature 中的一个 worktree。A worktree belonging to a feature.
/// </summary>
public sealed record FeatureRepository
{
    public string Name { get; init; } = "";

    /// <summary>相对项目根目录的 worktree 路径。The project-relative worktree path.</summary>
    public string Path { get; init; } = "";
    public string Branch { get; init; } = "";
    public bool Dirty { get; init; }

    /// <summary>相对主工作副本默认分支的领先、落后提交数。Commits ahead of and behind the root checkout's default branch.</summary>
    public int Ahead { get; init; }
    public int Behind { get; init; }
    public string? Error { get; init; }
}

public sealed record WorkspaceFeature(string Name, FeatureRepository[] Repositories);

public sealed record RepositoryWorkspaceState(WorkspaceRepository[] Repositories, WorkspaceFeature[] Features);

public sealed record RepositorySnapshot(
    RepositoryWorkspaceState State,
    string? Repository,
    string? Branch,
    RepositoryBranchList? Branches,
    RepositoryTree? Tree,
    RepositoryChange[] Changes
);

/// <summary>
/// 仓库引用中的一个目录项，路径相对仓库根目录。
/// A directory entry in a repository reference, with a path relative to the repository root.
/// </summary>
public sealed record RepositoryTreeEntry(string Name, string Path, bool IsDirectory);

/// <summary>
/// 引用中的一层目录。One directory level of a reference.
/// <see cref="Checkout"/> 是相对 Project 根目录的检出路径。<see cref="Checkout"/> is relative to the Project root.
/// 有检出路径时读取磁盘，否则读取提交。Entries come from the checkout when present, or from the commit otherwise.
/// 空字符串表示项目根目录。An empty string denotes the project root.
/// </summary>
public sealed record RepositoryTree(string? Checkout, RepositoryTreeEntry[] Entries);

public sealed record RepositoryChangeTarget(string Checkout, bool Exists, bool CanReset);

public sealed record RepositoryDiffLine(string Kind, string Text);

public sealed record RepositoryLineDiff(string Version, RepositoryDiffLine[] Lines);

public sealed record RepositoryFileLineDiff(string Repository, string Branch, string Path, RepositoryLineDiff Diff);

/// <summary>
/// 未提交的改动。An uncommitted change.
/// <see cref="Status"/> is modified, added, deleted, renamed, untracked or conflicted.
/// </summary>
public sealed record RepositoryChange(
    string Path,
    string Status,
    string? StagedStatus = null,
    string? UnstagedStatus = null
);

/// <summary>
/// 引用中文件的已提交内容；二进制或超过大小上限时 <see cref="Content"/> 为 null。A file's committed content at a reference;
/// <see cref="Content"/> is null for binary files or above the size limit.
/// </summary>
public sealed record RepositoryBlob(string? Content, long Size, bool IsBinary, bool TooLarge);

/// <summary>
/// 按目录约定管理仓库 worktree；状态全部从磁盘和 Git 推导。Manages repository worktrees by directory convention;
/// all state is derived from the disk and Git.
/// </summary>
public interface IRepositoryWorkspace
{
    Task<RepositoryWorkspaceState> ReadAsync(string root, CancellationToken ct);

    Task<RepositorySnapshot> ReadSnapshotAsync(string root, string? repository, string? branch, CancellationToken ct);

    IAsyncEnumerable<string> WatchAsync(string root, TimeProvider time, CancellationToken ct);

    /// <summary><paramref name="name"/> 为空时从 URL 推导。Derives the name from the URL when <paramref name="name"/> is empty.</summary>
    Task CloneAsync(
        string root,
        string url,
        string? name,
        CancellationToken ct,
        string? proxyUrl = null,
        bool intoRoot = false
    );

    /// <summary>
    /// 从各仓库的默认分支创建名为 <paramref name="feature"/> 的分支和 worktree。Creates a <paramref name="feature"/>
    /// branch and worktree from each repository's default branch.
    /// </summary>
    Task CreateFeatureAsync(
        string root,
        string feature,
        IReadOnlyList<string> repositories,
        bool addToExisting,
        CancellationToken ct
    );

    /// <summary>
    /// 删除 feature 的 worktrees 及其 Git 登记信息，保留分支。<paramref name="discardChanges"/> 为 true 时丢弃未提交的改动。
    /// Removes the feature's worktrees and Git registrations, preserving branches. Uncommitted changes are discarded when
    /// <paramref name="discardChanges"/> is true.
    /// </summary>
    Task DeleteFeatureAsync(string root, string feature, CancellationToken ct, bool discardChanges = false);

    Task RemoveWorktreeAsync(string root, string repository, string checkout, CancellationToken ct);

    Task SwitchBranchAsync(
        string root,
        string feature,
        string repository,
        string branch,
        bool createBranch,
        CancellationToken ct
    );

    Task CheckoutAsync(string root, string repository, string name, bool remote, CancellationToken ct);

    Task RestoreDefaultBranchAsync(string root, string repository, CancellationToken ct);

    /// <summary>
    /// 列出本地分支、远程跟踪分支或提交 <paramref name="reference"/> 中 <paramref name="path"/> 的直接子项（空路径为根目录）。
    /// Lists the direct children of <paramref name="path"/> (empty for the root) at the local or remote-tracking
    /// branch or commit <paramref name="reference"/>.
    /// </summary>
    Task<RepositoryTree> ListTreeAsync(
        string root,
        string repository,
        string reference,
        string path,
        CancellationToken ct
    );

    /// <summary>
    /// 检出 <paramref name="reference"/> 的目录中的未提交改动。
    /// Uncommitted changes in the checkout of <paramref name="reference"/>.
    /// </summary>
    Task<RepositoryChange[]> ListChangesAsync(string root, string repository, string reference, CancellationToken ct);

    Task<RepositoryChange[]> SetChangesStagedAsync(
        string root,
        string repository,
        string branch,
        string? path,
        bool staged,
        bool directory,
        CancellationToken ct
    );

    Task<RepositoryLineDiff> LineDiffAsync(
        string root,
        string repository,
        string branch,
        string path,
        CancellationToken ct,
        bool unstage = false
    );

    Task<RepositoryFileLineDiff> FileLineDiffAsync(string root, string path, bool unstage, CancellationToken ct);

    Task StageLinesAsync(
        string root,
        string repository,
        string branch,
        string path,
        string version,
        int[] lines,
        CancellationToken ct,
        bool unstage = false
    );

    Task DiscardChangeAsync(
        string root,
        string repository,
        string branch,
        string path,
        string status,
        CancellationToken ct
    );

    Task<RepositoryChangeTarget> GetChangeTargetAsync(
        string root,
        string repository,
        string branch,
        string path,
        bool directory,
        CancellationToken ct
    );

    Task<RepositoryChange[]> ResetChangeAsync(
        string root,
        string repository,
        string branch,
        string path,
        CancellationToken ct
    );

    Task CommitChangesAsync(
        string root,
        string repository,
        string branch,
        string message,
        bool amend,
        bool noVerify,
        CancellationToken ct
    );

    Task<string> ReadStagedDiffAsync(string root, string repository, string branch, CancellationToken ct);

    Task<RepositoryBlob> ReadBlobAsync(
        string root,
        string repository,
        string reference,
        string path,
        CancellationToken ct
    );
}
