using System.Linq.Expressions;
using System.Text.RegularExpressions;
using Agw.Agents.Contracts.Execution;
using Agw.Auth.Contracts;
using Agw.Infrastructure.Data;
using Agw.Projects.Application.Persistence;
using Agw.Shared.Data.Entities.Projects;
using Microsoft.EntityFrameworkCore;

namespace Agw.Infrastructure.Projects;

public sealed class ExecutionTraceTurnStore : IExecutionTraceTurnStore
{
    private const string SampledTraceParentPattern = "^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f][13579bdf]$";
    private const string EmptyTraceId = "00000000000000000000000000000000";
    private const string EmptySpanId = "0000000000000000";
    private const int TraceParentLength = 55;
    private const int TraceIdOffset = 3;
    private const int SpanIdOffset = 36;
    private const int TraceIdLength = 32;
    private const int SpanIdLength = 16;

    private static readonly Expression<Func<ProjectConversationTurn, ExecutionTraceTurn>> SelectTurn =
        turn => new ExecutionTraceTurn(
            turn.Id,
            turn.TraceParent!,
            turn.ProjectConversation!.ProjectId,
            turn.ProjectConversationId,
            turn.RuntimeType,
            turn.TargetId,
            turn.Status,
            turn.StartedAt,
            turn.FinishedAt
        );

    private readonly AgwDbContext _dbContext;
    private readonly IUserInfoService _userInfoService;

    public ExecutionTraceTurnStore(AgwDbContext dbContext, IUserInfoService userInfoService)
    {
        _dbContext = dbContext;
        _userInfoService = userInfoService;
    }

    public async Task<(IReadOnlyList<ExecutionTraceTurn> Items, long Total)> ListAsync(
        ExecutionTraceListQuery query,
        CancellationToken cancellationToken
    )
    {
        var turns = OwnedTracedTurns();
        if (query.ProjectId is { } projectId)
            turns = turns.Where(turn => turn.ProjectConversation!.ProjectId == projectId);
        if (query.ConversationId is { } conversationId)
            turns = turns.Where(turn => turn.ProjectConversationId == conversationId);
        if (query.TargetType == "agent")
            turns = turns.Where(turn => turn.RuntimeType == AgentRuntimeType.Agent);
        if (query.TargetType == "agentflow")
            turns = turns.Where(turn => turn.RuntimeType == AgentRuntimeType.Agentflow);
        if (query.AgentflowId is { } agentflowId)
            turns = turns.Where(turn => turn.RuntimeType == AgentRuntimeType.Agentflow && turn.TargetId == agentflowId);

        var sqlite = _dbContext.Database.IsSqlite();
        turns = sqlite
            ? FilterSqliteStartTime(turns, query.FromUtc, query.ToUtc)
            : FilterPostgresStartTime(turns, query.FromUtc, query.ToUtc);

        var total = await turns.LongCountAsync(cancellationToken);
        var offset = (query.PageIndex - 1) * query.PageSize;
        if (offset >= total)
            return ([], total);
        var ordered = sqlite
            ? turns.OrderByDescending(turn => SqliteUtcTicks.FromTimestamp(turn.StartedAt))
            : turns.OrderByDescending(turn => turn.StartedAt);
        var page = await ordered
            .ThenByDescending(turn => turn.Id)
            .Skip(offset)
            .Take(query.PageSize)
            .Select(SelectTurn)
            .ToListAsync(cancellationToken);
        return (page, total);
    }

    public Task<ExecutionTraceTurn?> FindAsync(Guid turnId, CancellationToken cancellationToken) =>
        OwnedTracedTurns().Where(turn => turn.Id == turnId).Select(SelectTurn).SingleOrDefaultAsync(cancellationToken);

    private static IQueryable<ProjectConversationTurn> FilterSqliteStartTime(
        IQueryable<ProjectConversationTurn> turns,
        DateTimeOffset? fromUtc,
        DateTimeOffset? toUtc
    )
    {
        if (fromUtc is { UtcTicks: var fromTicks })
            turns = turns.Where(turn => SqliteUtcTicks.FromTimestamp(turn.StartedAt) >= fromTicks);
        if (toUtc is { UtcTicks: var toTicks })
            turns = turns.Where(turn => SqliteUtcTicks.FromTimestamp(turn.StartedAt) <= toTicks);
        return turns;
    }

    private static IQueryable<ProjectConversationTurn> FilterPostgresStartTime(
        IQueryable<ProjectConversationTurn> turns,
        DateTimeOffset? fromUtc,
        DateTimeOffset? toUtc
    )
    {
        // PostgreSQL 的时间精度为微秒。闭区间的下界向上取整，上界向下取整。
        // PostgreSQL stores microseconds. Round the inclusive lower bound up and the upper bound down.
        if (fromUtc?.ToUniversalTime() is { } from)
        {
            var remainder = from.UtcTicks % TimeSpan.TicksPerMicrosecond;
            if (remainder != 0 && from != DateTimeOffset.MaxValue)
            {
                var delta = TimeSpan.TicksPerMicrosecond - remainder;
                from =
                    from.UtcTicks > DateTimeOffset.MaxValue.UtcTicks - delta
                        ? DateTimeOffset.MaxValue
                        : from.AddTicks(delta);
            }
            turns = turns.Where(turn => turn.StartedAt >= from);
        }
        if (toUtc?.ToUniversalTime() is { } to && to != DateTimeOffset.MaxValue)
        {
            to = to.AddTicks(-(to.UtcTicks % TimeSpan.TicksPerMicrosecond));
            turns = turns.Where(turn => turn.StartedAt <= to);
        }
        return turns;
    }

    private IQueryable<ProjectConversationTurn> OwnedTracedTurns()
    {
        var owner = _userInfoService.RequiredUserId;
        return _dbContext
            .ProjectConversationTurns.AsNoTracking()
            .Where(turn =>
                turn.ProjectConversation!.CreateBy == owner
                && turn.ProjectConversation.Project!.CreateBy == owner
                && turn.TraceParent != null
                && turn.TraceParent.Length == TraceParentLength
                && Regex.IsMatch(turn.TraceParent, SampledTraceParentPattern)
                && turn.TraceParent.Substring(TraceIdOffset, TraceIdLength) != EmptyTraceId
                && turn.TraceParent.Substring(SpanIdOffset, SpanIdLength) != EmptySpanId
            );
    }
}
