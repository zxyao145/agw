using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Contracts;
using Agw.Projects.Contracts.Runtime;
using Agw.Shared.Contracts.Pagination;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;

namespace Agw.Agents.Definitions.Agents;

public class AgentflowTraceAppService
{
    private const int MaxPageSize = 100;

    private readonly IAgentsDbContext _dbContext;
    private readonly IProjectOwnershipFacade? _projectOwnership;

    public AgentflowTraceAppService(IAgentsDbContext dbContext, IProjectOwnershipFacade? projectOwnership = null)
    {
        _dbContext = dbContext;
        _projectOwnership = projectOwnership;
    }

    public async Task<PagedResult<AgentflowTraceDto>> ListAsync(
        AgentflowTraceQuery query,
        CancellationToken cancellationToken
    )
    {
        ValidateQuery(query);

        var queryable = _dbContext.Traces.AsNoTracking().Where(trace => trace.LegacyContextId != null);
        var ownedProjectIds =
            _projectOwnership == null
                ? null
                : await _projectOwnership.ListOwnedProjectIdsAsync(cancellationToken).ConfigureAwait(false);
        if (ownedProjectIds != null)
        {
            queryable = queryable.Where(trace => ownedProjectIds.Contains(trace.ProjectId));
        }

        if (query.ProjectId.HasValue)
        {
            queryable = queryable.Where(trace => trace.ProjectId == query.ProjectId.Value);
        }

        if (!string.IsNullOrEmpty(query.ContextId))
        {
            queryable = queryable.Where(trace => trace.LegacyContextId == query.ContextId);
        }

        if (query.AgentflowId.HasValue)
        {
            queryable = queryable.Where(trace => trace.AgentflowId == query.AgentflowId.Value);
        }

        var filteredQueryable = queryable;

        if (query.FromUtc.HasValue)
        {
            filteredQueryable = filteredQueryable.Where(trace => trace.StartTimeUtc >= query.FromUtc.Value);
        }

        if (query.ToUtc.HasValue)
        {
            filteredQueryable = filteredQueryable.Where(trace => trace.StartTimeUtc <= query.ToUtc.Value);
        }

        try
        {
            var total = await filteredQueryable.CountAsync(cancellationToken);
            var traces = await filteredQueryable
                .OrderByDescending(trace => trace.StartTimeUtc)
                .Skip((query.PageIndex - 1) * query.PageSize)
                .Take(query.PageSize)
                .ToListAsync(cancellationToken);

            return CreatePagedResult(query, traces, total);
        }
        catch (Exception exception) when (IsDateTimeOffsetQueryTranslationException(exception))
        {
            var traces = await queryable.ToListAsync(cancellationToken);
            IEnumerable<ExecutionTrace> filtered = traces;

            if (query.FromUtc.HasValue)
            {
                filtered = filtered.Where(trace => trace.StartTimeUtc >= query.FromUtc.Value);
            }

            if (query.ToUtc.HasValue)
            {
                filtered = filtered.Where(trace => trace.StartTimeUtc <= query.ToUtc.Value);
            }

            var ordered = filtered.OrderByDescending(trace => trace.StartTimeUtc).ToList();
            var page = ordered.Skip((query.PageIndex - 1) * query.PageSize).Take(query.PageSize).ToList();

            return CreatePagedResult(query, page, ordered.Count);
        }
    }

    private static PagedResult<AgentflowTraceDto> CreatePagedResult(
        AgentflowTraceQuery query,
        IReadOnlyList<ExecutionTrace> traces,
        int total
    )
    {
        return new PagedResult<AgentflowTraceDto>
        {
            Items = traces
                .Select(trace => new AgentflowTraceDto
                {
                    Id = trace.Id,
                    StartTimeUtc = trace.StartTimeUtc,
                    ProjectId = trace.ProjectId,
                    ContextId = trace.LegacyContextId!,
                    TaskId = trace.Extra.LegacyTaskId!.Value,
                    AgentflowId = trace.AgentflowId!.Value,
                    NodeId = trace.NodeId!,
                    NodeName = trace.NodeName,
                    NodeKind = trace.NodeKind!.Value,
                    AgentId = trace.AgentId,
                    AgentName = trace.AgentName,
                    Input = trace.Input!,
                    DurationMilliseconds = trace.DurationMilliseconds!.Value,
                    Status = trace.Status!.Value,
                    Error = trace.Error,
                    Extra = new AgentflowTraceExtra { AgentflowRevision = trace.Extra.AgentflowRevision },
                })
                .ToList(),
            Total = total,
            PageIndex = query.PageIndex,
            PageSize = query.PageSize,
        };
    }

    private static bool IsDateTimeOffsetQueryTranslationException(Exception exception)
    {
        return exception is NotSupportedException
                && exception.Message.Contains(
                    "SQLite does not support expressions of type 'DateTimeOffset'",
                    StringComparison.Ordinal
                )
            || exception is InvalidOperationException
                && exception.Message.Contains("StartTimeUtc", StringComparison.Ordinal)
                && exception.Message.Contains("could not be translated", StringComparison.Ordinal);
    }

    private static void ValidateQuery(AgentflowTraceQuery query)
    {
        if (query.PageIndex < 1)
        {
            throw new AgwException(
                ErrorCodes.InvalidPageSize,
                $"Invalid pageIndex: {query.PageIndex}. Must be at least 1."
            );
        }

        if (query.PageSize < 1 || query.PageSize > MaxPageSize)
        {
            throw new AgwException(
                ErrorCodes.InvalidPageSize,
                $"Invalid pageSize: {query.PageSize}. Must be between 1 and {MaxPageSize}."
            );
        }

        if (query.FromUtc.HasValue && query.ToUtc.HasValue && query.FromUtc.Value > query.ToUtc.Value)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "fromUtc must be earlier than or equal to toUtc.");
        }
    }
}
