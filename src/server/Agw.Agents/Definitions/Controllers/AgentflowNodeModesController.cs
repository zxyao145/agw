using Agw.Agents.Definitions.Agents;
using Agw.Shared.Results;
using Bens.Results;
using Microsoft.AspNetCore.Mvc;

namespace Agw.Agents.Definitions.Controllers;

[ApiController]
[Route("api/agents/agentflow-node-modes")]
public sealed class AgentflowNodeModesController : ControllerBase
{
    private readonly AgentflowNodeModeService _nodeModes;

    public AgentflowNodeModesController(AgentflowNodeModeService nodeModes)
    {
        _nodeModes = nodeModes;
    }

    [HttpGet]
    [ProducesApiResult(typeof(IReadOnlyList<AgentflowNodeModeDto>))]
    public async Task<IActionResult> ListPendingAsync(
        [FromQuery] Guid conversationId,
        [FromQuery] Guid agentflowId,
        CancellationToken cancellationToken
    ) => ApiResult.Ok(await _nodeModes.ListPendingAsync(conversationId, agentflowId, cancellationToken));
}
