using Agw.Extensions.Application;
using Agw.Extensions.Contracts;
using Agw.Shared.Results;
using Bens.Results;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Agw.Extensions.Api;

[ApiController]
[Authorize]
[Route("api/tools/question-channels")]
public sealed class QuestionChannelsController : ControllerBase
{
    private readonly QuestionChannelService _channels;

    public QuestionChannelsController(QuestionChannelService channels)
    {
        _channels = channels;
    }

    [HttpGet]
    [ProducesApiResult(typeof(QuestionChannelSettings))]
    public async Task<IActionResult> Get(CancellationToken cancellationToken) =>
        ApiResult.Ok(await _channels.GetAsync(cancellationToken));

    [HttpPut]
    [ProducesApiResult]
    public async Task<IActionResult> Update(QuestionChannelUpdateRequest request, CancellationToken cancellationToken)
    {
        await _channels.SaveAsync(request, cancellationToken);
        return ApiResult.Ok();
    }
}
