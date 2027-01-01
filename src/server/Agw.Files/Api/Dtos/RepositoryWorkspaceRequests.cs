using System.ComponentModel.DataAnnotations;
using System.Text.Json.Serialization;
using Agw.Files.Abstracts;

namespace Agw.Files.Api.Dtos;

public sealed record CloneRepositoryRequest
{
    public Guid ProjectId { get; init; }
    public string Url { get; init; } = "";

    /// <summary>目录名；省略时从 URL 推导。Directory name; derived from the URL when omitted.</summary>
    public string? Name { get; init; }
    public string? ProxyUrl { get; init; }

    /// <summary>克隆到空的项目根目录。Clones into the empty project root.</summary>
    public bool? IntoRoot { get; init; }
}

public sealed record CreateFeatureRequest
{
    public Guid ProjectId { get; init; }

    /// <summary>新 feature 的名称，前面会加上 <c>yyMMdd-</c>。The new feature name, prefixed with <c>yyMMdd-</c>.</summary>
    public string? Name { get; init; }

    /// <summary>已有 feature 的完整名称；设置时向其添加仓库。An existing feature's full name; adds repositories to it when set.</summary>
    public string? Feature { get; init; }

    /// <summary>客户端当地日期；省略时使用 UTC 日期。The client's local date; defaults to the UTC date.</summary>
    public DateOnly? Date { get; init; }
    public string[] Repositories { get; init; } = [];
}

public sealed record DeleteFeatureRequest
{
    public Guid ProjectId { get; init; }
    public string Feature { get; init; } = "";

    /// <summary>丢弃 worktrees 中未提交的改动。Discards uncommitted changes in the worktrees.</summary>
    public bool DiscardChanges { get; init; }
}

public sealed record RemoveWorktreeRequest
{
    public required Guid ProjectId { get; init; }

    [Required]
    public required string Repository { get; init; }

    /// <summary>相对项目根目录的 worktree 路径。The project-relative worktree path.</summary>
    [Required]
    public required string Checkout { get; init; }
}

public sealed record SwitchWorktreeBranchRequest
{
    public Guid ProjectId { get; init; }
    public string Feature { get; init; } = "";
    public string Repository { get; init; } = "";
    public string Branch { get; init; } = "";
    public bool CreateBranch { get; init; }
}

public sealed record RootRepositoryRequest
{
    public Guid ProjectId { get; init; }
    public string Repository { get; init; } = "";
}

public sealed record SetChangesStagedRequest
{
    public required Guid ProjectId { get; init; }

    [Required]
    public required string Repository { get; init; }

    [Required]
    public required string Branch { get; init; }

    /// <summary>省略时操作整个分组。Omit to act on the entire group.</summary>
    public string? Path { get; init; }

    public required bool Staged { get; init; }

    public bool? Directory { get; init; }
}

public sealed record StageLinesRequest(
    Guid ProjectId,
    string Repository,
    string Branch,
    string Path,
    string Version,
    int[] Lines,
    bool? Unstage = null
);

public sealed record DiscardChangeRequest(Guid ProjectId, string Repository, string Branch, string Path, string Status);

public sealed record ResetChangeRequest
{
    public required Guid ProjectId { get; init; }

    [Required]
    public required string Repository { get; init; }

    [Required]
    public required string Branch { get; init; }

    [Required]
    public required string Path { get; init; }
}

public sealed record CommitChangesRequest : IValidatableObject
{
    public required Guid ProjectId { get; init; }

    [Required]
    public required string Repository { get; init; }

    [Required]
    public required string Branch { get; init; }

    [Required(AllowEmptyStrings = true)]
    public required string Message { get; init; }

    public bool? Amend { get; init; }

    public bool? NoVerify { get; init; }

    public IEnumerable<ValidationResult> Validate(ValidationContext validationContext)
    {
        if (Amend != true && string.IsNullOrWhiteSpace(Message))
            yield return new ValidationResult("Enter a valid commit message.", [nameof(Message)]);
    }
}

public sealed record GenerateCommitMessageRequest
{
    public required Guid ProjectId { get; init; }

    [Required]
    public required string Repository { get; init; }

    [Required]
    public required string Branch { get; init; }

    public required Guid ModelProviderId { get; init; }

    public string? Instructions { get; init; }
}

public sealed record CheckoutBranchRequest
{
    public required Guid ProjectId { get; init; }

    [Required]
    public required string Repository { get; init; }

    [Required]
    public required string Name { get; init; }

    public bool Remote { get; init; }
}

public sealed record FetchRepositoryRequest
{
    public required Guid ProjectId { get; init; }

    [Required]
    public required string Repository { get; init; }
    public string? ProxyUrl { get; init; }
    public string? RemoteBranch { get; init; }
    public string? Remote { get; init; }
}

public sealed record PushBranchRequest
{
    public required Guid ProjectId { get; init; }

    [Required]
    public required string Repository { get; init; }

    [Required]
    public required string Branch { get; init; }
    public string? ProxyUrl { get; init; }
    public string? ForceWithLease { get; init; }
    public string? Remote { get; init; }
    public string? Destination { get; init; }
}

public sealed record EditReferenceRequest(Guid ProjectId, string Repository, RepositoryRefEdit Edit);

public sealed record EditHistoryRequest(Guid ProjectId, string Repository, RepositoryHistoryEdit Edit);

public sealed record CreateBranchRequest
{
    public required Guid ProjectId { get; init; }

    [Required]
    public required string Repository { get; init; }

    [Required]
    public required string Name { get; init; }

    [Required]
    public required string StartPoint { get; init; }
}

public sealed record DeleteBranchRequest
{
    public required Guid ProjectId { get; init; }

    [Required]
    public required string Repository { get; init; }

    [Required]
    public required string Name { get; init; }

    public string[]? ExpectedWorktreePaths { get; init; }
}

public sealed record MergeBranchRequest
{
    public required Guid ProjectId { get; init; }

    [Required]
    public required string Repository { get; init; }

    [Required]
    public required string Target { get; init; }

    [Required]
    public required string Source { get; init; }

    [JsonConverter(typeof(RepositoryFastForwardJsonConverter))]
    public required RepositoryFastForward FastForward { get; init; }
    public string? Message { get; init; }
}

public sealed record RebaseBranchRequest
{
    public required Guid ProjectId { get; init; }

    [Required]
    public required string Repository { get; init; }

    [Required]
    public required string Target { get; init; }

    [Required]
    public required string Upstream { get; init; }
}

public sealed record CherryPickRequest
{
    public required Guid ProjectId { get; init; }

    [Required]
    public required string Repository { get; init; }

    [Required]
    public required string Target { get; init; }

    [Required]
    public required string[] Commits { get; init; }
}

internal sealed class RepositoryFastForwardJsonConverter : JsonStringEnumConverter<RepositoryFastForward>
{
    public RepositoryFastForwardJsonConverter()
        : base(allowIntegerValues: false) { }
}
