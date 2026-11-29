using System.ComponentModel.DataAnnotations;
using Agw.Projects.Application.ExecutionTraces;
using Agw.Projects.Application.Persistence;
using Agw.Shared.Contracts.Pagination;
using Agw.Shared.Results;
using Bens.Results;
using Microsoft.AspNetCore.Mvc;

namespace Agw.Projects.Controllers;

[ApiController]
[Route("api/execution-traces")]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
public sealed class ExecutionTracesController : ControllerBase
{
    private readonly ExecutionTraceQueryService _traces;

    public ExecutionTracesController(ExecutionTraceQueryService traces)
    {
        _traces = traces;
    }

    [HttpGet]
    [ProducesApiResult(typeof(PagedResult<ExecutionTraceSummary>))]
    public async Task<IActionResult> ListAsync(
        [FromQuery] Guid? projectId,
        [FromQuery] Guid? conversationId,
        [FromQuery] string? targetType,
        [FromQuery] Guid? agentflowId,
        [FromQuery] DateTimeOffset? fromUtc,
        [FromQuery] DateTimeOffset? toUtc,
        [FromQuery] int pageIndex = 1,
        [FromQuery] int pageSize = 20,
        CancellationToken cancellationToken = default
    )
    {
        var query = new ExecutionTraceListQuery
        {
            ProjectId = projectId,
            ConversationId = conversationId,
            TargetType = targetType,
            AgentflowId = agentflowId,
            FromUtc = fromUtc,
            ToUtc = toUtc,
            PageIndex = pageIndex,
            PageSize = pageSize,
        };
        return ApiResult.Ok(await _traces.ListAsync(query, cancellationToken));
    }

    [HttpGet("detail")]
    [ProducesApiResult(typeof(ExecutionTraceDetail))]
    public async Task<IActionResult> GetDetailAsync([FromQuery] Guid turnId, CancellationToken cancellationToken) =>
        ApiResult.Ok(await _traces.GetDetailAsync(turnId, cancellationToken));

    [HttpGet("node")]
    [ProducesApiResult(typeof(ExecutionTraceNodeDetail))]
    public async Task<IActionResult> GetNodeAsync(
        [FromQuery] Guid turnId,
        [FromQuery, Required, StringLength(160)] string detailKey,
        CancellationToken cancellationToken
    ) => ApiResult.Ok(await _traces.GetNodeAsync(turnId, detailKey, cancellationToken));
}
