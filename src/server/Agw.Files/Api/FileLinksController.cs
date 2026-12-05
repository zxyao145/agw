using Agw.Files.Api.Dtos;
using Agw.Files.Application.Files;
using Agw.Shared.Results;
using Bens.Results;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.ModelBinding;

namespace Agw.Files.Api;

[ApiController]
[Route("api/files")]
public sealed class FileLinksController : ControllerBase
{
    private readonly FileLinkAppService _fileLinkAppService;

    public FileLinksController(FileLinkAppService fileLinkAppService)
    {
        _fileLinkAppService = fileLinkAppService;
    }

    [HttpGet("resolve-link")]
    [ProducesApiResult(typeof(FileLinkLocationResponse))]
    [ProducesApiResult(StatusCodes.Status400BadRequest)]
    [ProducesApiResult(StatusCodes.Status403Forbidden)]
    [ProducesApiResult(StatusCodes.Status404NotFound)]
    public async Task<IActionResult> ResolveLinkAsync(
        [FromQuery, BindRequired] Guid projectId,
        [FromQuery, BindRequired] string? path,
        [FromQuery] bool absolute = false
    )
    {
        var (directoryId, relativePath) = await _fileLinkAppService
            .ResolveAsync(projectId, path, absolute, RequestCancellationToken)
            .ConfigureAwait(false);
        return ApiResult.Ok(new FileLinkLocationResponse { DirectoryId = directoryId, Path = relativePath });
    }

    private CancellationToken RequestCancellationToken =>
        ControllerContext.HttpContext?.RequestAborted ?? CancellationToken.None;
}
