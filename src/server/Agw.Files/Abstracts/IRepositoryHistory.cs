using System.Text.Json.Serialization;

namespace Agw.Files.Abstracts;

/// <summary>一个本地分支或远程跟踪分支。A local or remote-tracking branch.</summary>
public sealed record RepositoryBranch
{
    public required string Name { get; init; }
    public required string Head { get; init; }
    public required string Subject { get; init; }
    public required DateTimeOffset CommittedAt { get; init; }
    public string? Upstream { get; init; }
    public int? Ahead { get; init; }
    public int? Behind { get; init; }
    public bool UpstreamGone { get; init; }
    public string? Checkout { get; init; }
    public bool CheckedOutOutsideProject { get; init; }
    public string[] LinkedWorktreePaths { get; init; } = [];
}

/// <summary>每页先列出本地分支，再列出远程跟踪分支。Local branches precede remote-tracking branches across pages.</summary>
public sealed record RepositoryBranchList(
    string DefaultBranch,
    RepositoryBranch[] Local,
    RepositoryBranch[] Remote,
    bool HasMore
);

public sealed record RepositoryBranchQuery(
    int Skip = 0,
    int Limit = RepositoryBranchQuery.DefaultLimit,
    bool RemoteOnly = false,
    string? Query = null,
    bool Exact = false,
    bool SearchSubjects = false
)
{
    public const int DefaultLimit = 64;
}

/// <summary>提交上的一个分支或标签引用。A branch or tag reference on a commit.</summary>
[JsonConverter(typeof(JsonStringEnumConverter<RepositoryRefKind>))]
public enum RepositoryRefKind
{
    [JsonStringEnumMemberName("local")]
    Local,

    [JsonStringEnumMemberName("remote")]
    Remote,

    [JsonStringEnumMemberName("tag")]
    Tag,
}

/// <summary>一个分支或标签引用的名称与类型。The name and kind of a branch or tag reference.</summary>
public sealed record RepositoryRef(string Name, RepositoryRefKind Kind);

/// <summary>Git 提交字段与引用标记。Git commit fields and reference decorations.</summary>
public sealed record RepositoryCommit
{
    public required string Id { get; init; }
    public required string[] Parents { get; init; }
    public required string AuthorName { get; init; }
    public required string AuthorEmail { get; init; }
    public required DateTimeOffset AuthoredAt { get; init; }
    public required string CommitterName { get; init; }
    public required string CommitterEmail { get; init; }
    public required DateTimeOffset CommittedAt { get; init; }
    public required string Subject { get; init; }
    public required RepositoryRef[] Refs { get; init; }
}

/// <summary>固定 HEAD 的一页提交历史。One page of commit history pinned to a HEAD.</summary>
public sealed record RepositoryLog(string Head, RepositoryCommit[] Commits, bool HasMore);

public sealed record RepositoryLogFilter(string? Author, string? Message, string? Content, string? Path);

public sealed record RepositoryReferences(string[] Remotes, string[] Tags);

/// <summary>提交相对第一个父提交的一个文件改动。A file change against the commit's first parent.</summary>
[JsonConverter(typeof(JsonStringEnumConverter<RepositoryCommitFileStatus>))]
public enum RepositoryCommitFileStatus
{
    [JsonStringEnumMemberName("added")]
    Added,

    [JsonStringEnumMemberName("modified")]
    Modified,

    [JsonStringEnumMemberName("deleted")]
    Deleted,

    [JsonStringEnumMemberName("renamed")]
    Renamed,

    [JsonStringEnumMemberName("copied")]
    Copied,

    [JsonStringEnumMemberName("typeChanged")]
    TypeChanged,
}

/// <summary>提交中的文件路径、状态与行数统计。A commit file path, status, and line counts.</summary>
public sealed record RepositoryCommitFile
{
    public required string Path { get; init; }
    public string? OldPath { get; init; }
    public required RepositoryCommitFileStatus Status { get; init; }
    public int? Additions { get; init; }
    public int? Deletions { get; init; }
}

/// <summary>提交详情及相对第一个父提交的文件改动。Commit details and file changes against its first parent.</summary>
public sealed record RepositoryCommitDetail
{
    public required RepositoryCommit Commit { get; init; }
    public required string Message { get; init; }
    public string? Base { get; init; }
    public required RepositoryCommitFile[] Files { get; init; }
    public bool FilesTruncated { get; init; }
}

/// <summary>一个提交文件的 patch。The patch for one commit file.</summary>
public sealed record RepositoryFileDiff
{
    public string? Base { get; init; }
    public bool IsBinary { get; init; }
    public bool TooLarge { get; init; }
    public string? Patch { get; init; }
}

/// <summary>对比一侧相对共同历史的独有提交。Commits unique to one comparison side.</summary>
public sealed record RepositoryCompareCommit
{
    public required string Id { get; init; }
    public required string[] Parents { get; init; }
    public required string AuthorName { get; init; }
    public required string AuthorEmail { get; init; }
    public required DateTimeOffset AuthoredAt { get; init; }
    public required string CommitterName { get; init; }
    public required string CommitterEmail { get; init; }
    public required DateTimeOffset CommittedAt { get; init; }
    public required string Subject { get; init; }
    public required RepositoryRef[] Refs { get; init; }
    public bool Equivalent { get; init; }
}

/// <summary>分支对比的一侧。One side of a branch comparison.</summary>
public sealed record RepositoryCompareSide
{
    public required string Ref { get; init; }
    public required string Head { get; init; }
    public required int Count { get; init; }
    public required RepositoryCompareCommit[] Commits { get; init; }
    public bool Truncated { get; init; }
}

/// <summary>共同基准提交。The common base commit.</summary>
public sealed record RepositoryMergeBase(string Id, string Subject, DateTimeOffset CommittedAt);

/// <summary>两个引用之间的分支对比。A comparison between two references.</summary>
public sealed record RepositoryCompare(
    RepositoryCompareSide Left,
    RepositoryCompareSide Right,
    RepositoryMergeBase? MergeBase
);

/// <summary>读取仓库引用、提交历史及提交差异。Reads repository references, commit history, and commit diffs.</summary>
public interface IRepositoryHistory
{
    Task<RepositoryBranchList> ListBranchesAsync(
        string root,
        string repository,
        CancellationToken ct,
        RepositoryBranchQuery? query = null
    );

    Task<RepositoryLog> ReadLogAsync(
        string root,
        string repository,
        string reference,
        int skip,
        int limit,
        CancellationToken ct,
        RepositoryLogFilter? filter = null
    );

    Task<string> BlameAsync(string root, string repository, string reference, string path, CancellationToken ct);

    Task<RepositoryReferences> ReferencesAsync(string root, string repository, CancellationToken ct);

    Task<RepositoryCommitDetail> ReadCommitAsync(string root, string repository, string commit, CancellationToken ct);

    Task<RepositoryFileDiff> ReadCommitDiffAsync(
        string root,
        string repository,
        string commit,
        string path,
        string? oldPath,
        CancellationToken ct
    );

    Task<RepositoryCompare> CompareAsync(
        string root,
        string repository,
        string left,
        string right,
        CancellationToken ct
    );
}
