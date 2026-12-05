using Agw.Shared.Data.Entities.Projects;

namespace Agw.Projects.Application.Persistence;

public interface IExecutionTraceTurnStore
{
    Task<(IReadOnlyList<ExecutionTraceTurn> Items, long Total)> ListAsync(
        ExecutionTraceListQuery query,
        CancellationToken cancellationToken
    );

    Task<ExecutionTraceTurn?> FindAsync(Guid turnId, CancellationToken cancellationToken);
}

public sealed record ExecutionTraceTurn(
    Guid TurnId,
    string TraceParent,
    Guid ProjectId,
    Guid ConversationId,
    AgentRuntimeType TargetType,
    Guid TargetId,
    ProjectConversationTurnStatus Status,
    DateTimeOffset StartedAt,
    DateTimeOffset? FinishedAt
);

public sealed class ExecutionTraceListQuery
{
    public Guid? ProjectId { get; init; }
    public Guid? ConversationId { get; init; }
    public string? TargetType { get; init; }
    public Guid? AgentflowId { get; init; }
    public DateTimeOffset? FromUtc { get; init; }
    public DateTimeOffset? ToUtc { get; init; }
    public int PageIndex { get; init; } = 1;
    public int PageSize { get; init; } = 20;
}
