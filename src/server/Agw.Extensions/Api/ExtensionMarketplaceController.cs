using Agw.Extensions.Application.Marketplace;
using Agw.Shared.Results;
using Bens.Results;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Agw.Extensions.Api;

[ApiController]
[Authorize]
[Route("api/extensions/marketplace")]
public sealed class ExtensionMarketplaceController : ControllerBase
{
    private readonly IMarketplaceService _marketplace;

    public ExtensionMarketplaceController(IMarketplaceService marketplace)
    {
        _marketplace = marketplace;
    }

    [HttpGet("settings")]
    [ProducesApiResult(typeof(MarketplaceSettings))]
    public async Task<IActionResult> GetSettings(CancellationToken cancellationToken) =>
        ApiResult.Ok(await _marketplace.GetSettingsAsync(cancellationToken));

    [HttpPost("settings")]
    [ProducesApiResult(typeof(MarketplaceSettings))]
    public async Task<IActionResult> UpdateSettings(
        MarketplaceSettingsRequest request,
        CancellationToken cancellationToken
    ) => ApiResult.Ok(await _marketplace.UpdateSettingsAsync(request, cancellationToken));

    [HttpGet("catalog")]
    [ProducesApiResult(typeof(MarketplaceEntry[]))]
    public async Task<IActionResult> Catalog(
        [FromQuery] string? q,
        [FromQuery] string? type,
        [FromQuery] int? targets,
        CancellationToken cancellationToken
    ) => ApiResult.Ok(await _marketplace.SearchAsync(q, type, targets, cancellationToken));

    [HttpGet("versions")]
    [ProducesApiResult(typeof(MarketplaceVersion[]))]
    public async Task<IActionResult> Versions([FromQuery] Guid extensionId, CancellationToken cancellationToken) =>
        ApiResult.Ok(await _marketplace.GetVersionsAsync(extensionId, cancellationToken));

    [HttpPost("preview")]
    [ProducesApiResult(typeof(MarketplacePreview))]
    public async Task<IActionResult> Preview(MarketplaceRequest request, CancellationToken cancellationToken) =>
        ApiResult.Ok(await _marketplace.PreviewAsync(request, cancellationToken));

    [HttpPost("execute")]
    [ProducesApiResult(typeof(MarketplaceSettings))]
    public async Task<IActionResult> Execute(MarketplaceRequest request, CancellationToken cancellationToken) =>
        ApiResult.Ok(await _marketplace.ExecuteAsync(request, cancellationToken));
}
