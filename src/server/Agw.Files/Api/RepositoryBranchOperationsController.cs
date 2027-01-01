using Agw.Files.Abstracts;
using Agw.Files.Api.Dtos;
using Agw.Files.Application.Files;
using Bens.Results;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace Agw.Files.Api;

[ApiController]
[Route("api/files/repositories")]
[ProducesResponseType(typeof(ApiResult), StatusCodes.Status400BadRequest)]
[ProducesResponseType(typeof(ApiResult), StatusCodes.Status404NotFound)]
[ProducesResponseType(typeof(ApiResult), StatusCodes.Status409Conflict)]
public sealed class RepositoryBranchOperationsController : ControllerBase
{
    private readonly RepositoryBranchOperationsAppService _service;

    public RepositoryBranchOperationsController(RepositoryBranchOperationsAppService service) => _service = service;

    [HttpPost("fetch")]
    [ProducesResponseType(typeof(ApiResult<RepositoryBranchList>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResult), StatusCodes.Status502BadGateway)]
    public async Task<IActionResult> FetchAsync([FromBody] FetchRepositoryRequest request, CancellationToken ct) =>
        ApiResult.Ok(
            await _service.FetchAsync(
                request.ProjectId,
                request.Repository,
                request.ProxyUrl,
                request.RemoteBranch,
                request.Remote,
                ct
            )
        );

    [HttpPost("push")]
    [ProducesResponseType(typeof(ApiResult<RepositoryBranchList>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResult), StatusCodes.Status502BadGateway)]
    public async Task<IActionResult> PushAsync([FromBody] PushBranchRequest request, CancellationToken ct) =>
        ApiResult.Ok(
            await _service.PushAsync(
                request.ProjectId,
                request.Repository,
                request.Branch,
                request.ProxyUrl,
                request.ForceWithLease,
                request.Remote,
                request.Destination,
                ct
            )
        );

    [HttpPost("edit-reference")]
    [ProducesResponseType(typeof(ApiResult), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResult), StatusCodes.Status502BadGateway)]
    public async Task<IActionResult> EditReferenceAsync([FromBody] EditReferenceRequest request, CancellationToken ct)
    {
        await _service.EditReferenceAsync(request.ProjectId, request.Repository, request.Edit, ct);
        return ApiResult.Ok();
    }

    [HttpPost("edit-history")]
    [ProducesResponseType(typeof(ApiResult<RepositoryBranchUpdate>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResult), StatusCodes.Status501NotImplemented)]
    public async Task<IActionResult> EditHistoryAsync([FromBody] EditHistoryRequest request, CancellationToken ct) =>
        ApiResult.Ok(await _service.EditHistoryAsync(request.ProjectId, request.Repository, request.Edit, ct));

    [HttpPost("create-branch")]
    [ProducesResponseType(typeof(ApiResult<RepositoryBranchList>), StatusCodes.Status200OK)]
    public async Task<IActionResult> CreateBranchAsync([FromBody] CreateBranchRequest request, CancellationToken ct) =>
        ApiResult.Ok(
            await _service.CreateBranchAsync(
                request.ProjectId,
                request.Repository,
                request.Name,
                request.StartPoint,
                ct
            )
        );

    [HttpPost("delete-branch")]
    [ProducesResponseType(typeof(ApiResult<RepositoryBranchList>), StatusCodes.Status200OK)]
    public async Task<IActionResult> DeleteBranchAsync([FromBody] DeleteBranchRequest request, CancellationToken ct) =>
        ApiResult.Ok(
            await _service.DeleteBranchAsync(
                request.ProjectId,
                request.Repository,
                request.Name,
                request.ExpectedWorktreePaths,
                ct
            )
        );

    [HttpPost("merge")]
    [ProducesResponseType(typeof(ApiResult<RepositoryBranchUpdate>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResult), StatusCodes.Status501NotImplemented)]
    public async Task<IActionResult> MergeAsync([FromBody] MergeBranchRequest request, CancellationToken ct) =>
        ApiResult.Ok(
            await _service.MergeAsync(
                request.ProjectId,
                request.Repository,
                request.Target,
                request.Source,
                request.FastForward,
                request.Message,
                ct
            )
        );

    [HttpPost("rebase")]
    [ProducesResponseType(typeof(ApiResult<RepositoryBranchUpdate>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResult), StatusCodes.Status501NotImplemented)]
    public async Task<IActionResult> RebaseAsync([FromBody] RebaseBranchRequest request, CancellationToken ct) =>
        ApiResult.Ok(
            await _service.RebaseAsync(request.ProjectId, request.Repository, request.Target, request.Upstream, ct)
        );

    [HttpPost("cherry-pick")]
    [ProducesResponseType(typeof(ApiResult<RepositoryBranchUpdate>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResult), StatusCodes.Status501NotImplemented)]
    public async Task<IActionResult> CherryPickAsync([FromBody] CherryPickRequest request, CancellationToken ct) =>
        ApiResult.Ok(
            await _service.CherryPickAsync(request.ProjectId, request.Repository, request.Target, request.Commits, ct)
        );
}
