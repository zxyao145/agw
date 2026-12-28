using System.ComponentModel.DataAnnotations;
using System.Text.Json.Serialization;
using Agw.Shared.Contracts.Conversations;
using Agw.Shared.Data.Entities.Projects;
using Microsoft.AspNetCore.Mvc;

namespace Agw.Projects.Contracts;

public record TaskCreateRequest(
    string Input,
    string? Title = null,
    string? ContextId = null,
    string Kind = ConversationKinds.Native,
    Guid? RelateId = null
);

public record ProjectConversationTitleUpdateRequest(string Title);

public sealed record ProjectConversationFavoriteRequest(Guid ProjectId, Guid ConversationId, bool IsFavorite);

public sealed record ProjectConversationListQuery
{
    [FromQuery(Name = "pageIndex")]
    [Range(1, int.MaxValue)]
    public int PageIndex { get; init; } = 1;

    [FromQuery(Name = "pageSize")]
    public int PageSize { get; init; } = 20;

    [FromQuery(Name = "contextId")]
    public string? ContextId { get; init; }

    [FromQuery(Name = "favoritesOnly")]
    public bool FavoritesOnly { get; init; }
}

[JsonConverter(typeof(JsonStringEnumConverter<ProjectConversationMessageDirection>))]
public enum ProjectConversationMessageDirection
{
    [JsonStringEnumMemberName("newer")]
    Newer,

    [JsonStringEnumMemberName("older")]
    Older,
}

public sealed record ProjectConversationMessagesQuery
{
    [FromQuery(Name = "direction")]
    public ProjectConversationMessageDirection Direction { get; init; } = ProjectConversationMessageDirection.Newer;

    [FromQuery(Name = "cursor")]
    public string? Cursor { get; init; }

    [FromQuery(Name = "pageSize")]
    [Range(1, 100)]
    public int PageSize { get; init; } = 50;
}

public record ProjectConversationSummaryResponse(
    string ProjectId,
    Guid ConversationId,
    string ContextId,
    string Kind,
    Guid? RelateId,
    string Title,
    TaskExecutionStatus? LatestStatus,
    int ExecutionCount,
    int MessageCount,
    DateTimeOffset CreateTime,
    DateTimeOffset? UpdateTime,
    string? ErrorMessage,
    string ExtensionId,
    bool OpenToExtensions,
    bool IsFavorite
);

public record ProjectConversationResponse(
    string ProjectId,
    Guid ConversationId,
    string ContextId,
    string Kind,
    Guid? RelateId,
    string Title,
    TaskExecutionStatus? LatestStatus,
    int ExecutionCount,
    int MessageCount,
    DateTimeOffset CreateTime,
    DateTimeOffset? UpdateTime,
    string? ErrorMessage,
    string ExtensionId,
    bool OpenToExtensions,
    bool IsFavorite,
    ProjectConversationUsage Usage,
    ProjectConversationResumeStateResponse? ResumeState
);

public sealed record ProjectConversationUsage
{
    public long InputTokenCount { get; init; }

    public long OutputTokenCount { get; init; }

    public long TotalTokenCount { get; init; }

    public long CachedInputTokenCount { get; init; }

    public long ReasoningTokenCount { get; init; }

    /// <summary>
    /// 没有计入上面计数的未结算 Turn：运行中、已受理，以及已结束但用量尚未结算的 Turn。
    /// The unsettled turns left out of the counts above: running and accepted turns, and finished turns whose usage has not settled yet.
    /// </summary>
    public IReadOnlyList<Guid> UnsettledTurnIds { get; init; } = [];
}

public sealed record ProjectConversationResumeStateResponse(string? TargetType, string? TargetId, string? AgentMode);

public sealed record ProjectConversationMessagePageResponse(
    IReadOnlyList<AgwMessage> Items,
    string? NextCursor,
    bool HasMore,
    IReadOnlyList<ProjectConversationMessageTurnResponse> Turns
);

public sealed record ProjectConversationMessageTurnResponse
{
    public required Guid TurnId { get; init; }
    public required string Status { get; init; }
    public AgwMessage? Input { get; init; }
    public required IReadOnlyList<AgwMessage> Results { get; init; }
    public required bool HasProcessMessages { get; init; }
}
