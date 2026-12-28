using System.Text.Json;
using Agw.Shared.Data.Abstractions;
using Agw.Shared.Data.Entities.Projects;
using Microsoft.EntityFrameworkCore;

namespace Agw.Projects.Application.Persistence;

public interface IProjectsDbContext : IModuleDbContext
{
    bool SupportsDateTimeOffsetComparison => false;

    IQueryable<ProjectConversation> OrderConversationsByActivity(IQueryable<ProjectConversation> conversations);

    IQueryable<ProjectConversation> OrderFavoriteConversations(IQueryable<ProjectConversation> conversations);

    Task<int> SetConversationFavoriteAsync(
        Guid projectId,
        Guid conversationId,
        DateTimeOffset? favoritedAt,
        CancellationToken cancellationToken
    );

    IQueryable<ConversationListAggregate> ConversationListAggregates(Guid[] conversationIds);

    Task<ConversationDetailHistory?> ReadConversationDetailHistoryAsync(
        Guid conversationId,
        CancellationToken cancellationToken
    );

    Task<int> SaveConversationChangesAsync(
        Guid conversationId,
        int expectedGeneration,
        CancellationToken cancellationToken = default
    );

    Task<int> SaveConversationChangesAsync(
        Guid conversationId,
        int expectedGeneration,
        bool historyChanged,
        CancellationToken cancellationToken = default
    );

    Task<ConversationHistoryReadSnapshot?> ReadConversationHistoryAsync(
        ConversationHistoryReadRequest request,
        CancellationToken cancellationToken = default
    );

    Task<int> DeleteConversationTaskHistoryAsync(
        Guid conversationId,
        Guid taskId,
        int expectedGeneration,
        CancellationToken cancellationToken = default
    );

    DbSet<Project> Projects { get; }

    DbSet<ProjectSkillRelation> ProjectSkillRelations { get; }

    DbSet<ProjectMcpServerRelation> ProjectMcpToolServers { get; }

    DbSet<ProjectConnectionRelation> ProjectConnectionRelations { get; }

    DbSet<ProjectConversation> ProjectConversations { get; }

    DbSet<ProjectConversationChatHistory> ProjectConversationChatHistories { get; }

    DbSet<ProjectConversationTurn> ProjectConversationTurns { get; }

    DbSet<ProjectConversationBinding> ProjectConversationBindings { get; }

    DbSet<AgentUsage> AgentUsages { get; }
}

public sealed record ConversationListAggregate(
    Guid ConversationId,
    int ExecutionCount,
    int MessageCount,
    TaskExecutionStatus Status,
    string? ErrorMessage
);

public sealed record ConversationDetailHistory(
    ConversationListAggregate Summary,
    IAsyncEnumerable<Dictionary<string, JsonElement>?> ResumeMetadata
);
