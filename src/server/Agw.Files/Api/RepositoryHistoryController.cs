using Agw.Files.Abstracts;
using Agw.Files.Application.Files;
using Bens.Results;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.ModelBinding;

namespace Agw.Files.Api;

[ApiController]
[Route("api/files/repositories")]
[ProducesResponseType(typeof(ApiResult), StatusCodes.Status400BadRequest)]
[ProducesResponseType(typeof(ApiResult), StatusCodes.Status404NotFound)]
[ProducesResponseType(typeof(ApiResult), StatusCodes.Status409Conflict)]
public sealed class RepositoryHistoryController : ControllerBase
{
    private readonly RepositoryHistoryAppService _service;

    public RepositoryHistoryController(RepositoryHistoryAppService service) => _service = service;

    [HttpGet("branches")]
    [ProducesResponseType(typeof(ApiResult<RepositoryBranchList>), StatusCodes.Status200OK)]
    public async Task<IActionResult> BranchesAsync(
        [FromQuery, BindRequired] Guid projectId,
        [FromQuery, BindRequired] string repository,
        CancellationToken ct,
        [FromQuery] int skip = 0,
        [FromQuery] int limit = RepositoryBranchQuery.DefaultLimit,
        [FromQuery] bool remoteOnly = false,
        [FromQuery] string? query = null,
        [FromQuery] bool exact = false,
        [FromQuery] bool searchSubjects = false
    ) =>
        ApiResult.Ok(
            await _service.ListBranchesAsync(
                projectId,
                repository,
                new(skip, limit, remoteOnly, query, exact, searchSubjects),
                ct
            )
        );

    [HttpGet("log")]
    [ProducesResponseType(typeof(ApiResult<RepositoryLog>), StatusCodes.Status200OK)]
    public async Task<IActionResult> LogAsync(
        [FromQuery, BindRequired] Guid projectId,
        [FromQuery, BindRequired] string repository,
        [FromQuery(Name = "ref"), BindRequired] string reference,
        CancellationToken ct,
        [FromQuery] int skip = 0,
        [FromQuery] int limit = 200,
        [FromQuery] string? author = null,
        [FromQuery] string? message = null,
        [FromQuery] string? content = null,
        [FromQuery] string? path = null
    ) =>
        ApiResult.Ok(
            await _service.ReadLogAsync(
                projectId,
                repository,
                reference,
                skip,
                limit,
                new(author, message, content, path),
                ct
            )
        );

    [HttpGet("blame")]
    [ProducesResponseType(typeof(ApiResult<string>), StatusCodes.Status200OK)]
    public async Task<IActionResult> BlameAsync(
        [FromQuery, BindRequired] Guid projectId,
        [FromQuery, BindRequired] string repository,
        [FromQuery(Name = "ref"), BindRequired] string reference,
        [FromQuery, BindRequired] string path,
        CancellationToken ct
    ) => ApiResult.Ok(await _service.BlameAsync(projectId, repository, reference, path, ct));

    [HttpGet("references")]
    [ProducesResponseType(typeof(ApiResult<RepositoryReferences>), StatusCodes.Status200OK)]
    public async Task<IActionResult> ReferencesAsync(
        [FromQuery, BindRequired] Guid projectId,
        [FromQuery, BindRequired] string repository,
        CancellationToken ct
    ) => ApiResult.Ok(await _service.ReferencesAsync(projectId, repository, ct));

    [HttpGet("commit")]
    [ProducesResponseType(typeof(ApiResult<RepositoryCommitDetail>), StatusCodes.Status200OK)]
    public async Task<IActionResult> CommitAsync(
        [FromQuery, BindRequired] Guid projectId,
        [FromQuery, BindRequired] string repository,
        [FromQuery, BindRequired] string commit,
        CancellationToken ct
    ) => ApiResult.Ok(await _service.ReadCommitAsync(projectId, repository, commit, ct));

    [HttpGet("commit-diff")]
    [ProducesResponseType(typeof(ApiResult<RepositoryFileDiff>), StatusCodes.Status200OK)]
    public async Task<IActionResult> CommitDiffAsync(
        [FromQuery, BindRequired] Guid projectId,
        [FromQuery, BindRequired] string repository,
        [FromQuery, BindRequired] string commit,
        [FromQuery, BindRequired] string path,
        [FromQuery] string? oldPath,
        CancellationToken ct
    ) => ApiResult.Ok(await _service.ReadCommitDiffAsync(projectId, repository, commit, path, oldPath, ct));

    [HttpGet("compare")]
    [ProducesResponseType(typeof(ApiResult<RepositoryCompare>), StatusCodes.Status200OK)]
    public async Task<IActionResult> CompareAsync(
        [FromQuery, BindRequired] Guid projectId,
        [FromQuery, BindRequired] string repository,
        [FromQuery, BindRequired] string left,
        [FromQuery, BindRequired] string right,
        CancellationToken ct
    ) => ApiResult.Ok(await _service.CompareAsync(projectId, repository, left, right, ct));
}
