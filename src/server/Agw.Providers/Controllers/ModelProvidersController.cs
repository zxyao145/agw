using Agw.Agents.Contracts.Execution;
using Agw.Providers.Application;
using Agw.Providers.Contracts.Manager;
using Agw.Shared.Data.Entities.Providers;
using Agw.Shared.Exceptions;
using Agw.Shared.Results;
using Bens.Results;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.AI;

namespace Agw.Providers.Controllers;

[ApiController]
[Route("api/model-providers")]
public class ModelProvidersController : ControllerBase
{
    private readonly IModelProviderAppService _service;

    public ModelProvidersController(IModelProviderAppService service)
    {
        _service = service;
    }

    [HttpGet]
    [ProducesApiResult(typeof(object[]))]
    public async Task<IActionResult> ListAsync([FromQuery] Guid? modelId = null, [FromQuery] Guid? providerId = null)
    {
        var entities = await _service.ListAsync(modelId, providerId);
        var result = entities
            .Select(mp => new
            {
                mp.Id,
                mp.ModelId,
                mp.ProviderId,
                ModelName = mp.Model?.Name ?? string.Empty,
                ProviderName = mp.Provider?.Name ?? string.Empty,
                ProviderType = mp.Provider?.ProviderType,
                mp.InputPrice,
                mp.OutputPrice,
                mp.CacheRead,
                mp.CacheWrite,
                mp.RpsLimit,
                mp.CreateTime,
                mp.CreateBy,
                mp.UpdateTime,
                mp.UpdateBy,
            })
            .ToList();
        return ApiResult.Ok(result);
    }

    [HttpGet("{id:guid}")]
    [ProducesApiResult(typeof(ModelProviderRelation))]
    public async Task<IActionResult> GetAsync(Guid id)
    {
        var entity = await _service.GetAsync(id);
        return entity == null ? ErrorCodes.ResourceNotFound.ToApiResult() : ApiResult.Ok(entity);
    }

    [HttpPost]
    [ProducesApiResult(typeof(ModelProviderRelation))]
    public async Task<IActionResult> CreateAsync(
        [FromBody] ModelProviderCreateRequest request,
        CancellationToken cancellationToken = default
    )
    {
        var created = await _service.CreateAsync(request, cancellationToken);
        return ApiResult.Ok(created);
    }

    [HttpPost("responses")]
    [ProducesApiResult(typeof(ModelResponse))]
    public async Task<IActionResult> CreateResponseAsync(
        [FromBody] ModelResponseRequest request,
        [FromServices] IModelResponseGenerator generator,
        CancellationToken cancellationToken
    )
    {
        var messages = request.ToChatMessages();
        var id = await _service.ResolveModelProviderIdAsync(request.ProviderId, request.Model, cancellationToken);
        var options = new ChatOptions { MaxOutputTokens = request.MaxOutputTokens };
        var response = await generator.GenerateAsync(id, messages, options, cancellationToken);
        return ApiResult.Ok(ModelResponse.FromChatResponse(response));
    }

    [HttpPut("{id:guid}")]
    [ProducesApiResult(typeof(ModelProviderRelation))]
    public async Task<IActionResult> UpdateAsync(Guid id, [FromBody] ModelProviderUpdateRequest request)
    {
        var updated = await _service.UpdateAsync(id, request);

        return updated == null ? ErrorCodes.ResourceNotFound.ToApiResult() : ApiResult.Ok(updated);
    }

    [HttpDelete("{id:guid}")]
    [ProducesApiResult]
    public async Task<IActionResult> DeleteAsync(Guid id, CancellationToken cancellationToken = default)
    {
        var deleted = await _service.DeleteAsync(id, cancellationToken);
        return deleted ? ApiResult.Ok() : ErrorCodes.ResourceNotFound.ToApiResult();
    }
}
