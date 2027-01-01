using Agw.Files.Abstracts;
using Agw.Files.Api.Dtos;
using Agw.Files.Application.Files;
using Bens.Results;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.ModelBinding;
using Microsoft.Extensions.Hosting;

namespace Agw.Files.Api;

[ApiController]
[Route("api/files/repositories")]
[ProducesResponseType(typeof(ApiResult), StatusCodes.Status400BadRequest)]
[ProducesResponseType(typeof(ApiResult), StatusCodes.Status404NotFound)]
[ProducesResponseType(typeof(ApiResult), StatusCodes.Status409Conflict)]
public sealed class RepositoryWorkspaceController : ControllerBase
{
    private readonly RepositoryWorkspaceAppService _service;

    public RepositoryWorkspaceController(RepositoryWorkspaceAppService service) => _service = service;

    [HttpGet]
    [ProducesResponseType(typeof(ApiResult<RepositoryWorkspaceState>), StatusCodes.Status200OK)]
    public async Task<IActionResult> ReadAsync([FromQuery, BindRequired] Guid projectId, CancellationToken ct) =>
        ApiResult.Ok(await _service.ReadAsync(projectId, ct));

    [HttpGet("snapshot")]
    [ProducesResponseType(typeof(ApiResult<RepositorySnapshot>), StatusCodes.Status200OK)]
    public async Task<IActionResult> SnapshotAsync(
        [FromQuery, BindRequired] Guid projectId,
        [FromQuery] string? repository,
        [FromQuery] string? branch,
        CancellationToken ct
    ) => ApiResult.Ok(await _service.ReadSnapshotAsync(projectId, repository, branch, ct));

    [HttpGet("watch")]
    [Produces("text/event-stream")]
    [ProducesResponseType(typeof(string), StatusCodes.Status200OK)]
    public Task WatchAsync(
        [FromQuery, BindRequired] Guid projectId,
        [FromServices] IHostApplicationLifetime lifetime
    ) =>
        WorkspaceWatchStream.WriteAsync(
            Response,
            lifetime.ApplicationStopping,
            ct => _service.WatchAsync(projectId, ct),
            static change => change
        );

    [HttpGet("tree")]
    [ProducesResponseType(typeof(ApiResult<RepositoryTree>), StatusCodes.Status200OK)]
    public async Task<IActionResult> TreeAsync(
        [FromQuery, BindRequired] Guid projectId,
        [FromQuery, BindRequired] string repository,
        [FromQuery(Name = "ref"), BindRequired] string reference,
        [FromQuery] string? path,
        CancellationToken ct
    ) => ApiResult.Ok(await _service.ListTreeAsync(projectId, repository, reference, path, ct));

    [HttpGet("changes")]
    [ProducesResponseType(typeof(ApiResult<RepositoryChange[]>), StatusCodes.Status200OK)]
    public async Task<IActionResult> ChangesAsync(
        [FromQuery, BindRequired] Guid projectId,
        [FromQuery, BindRequired] string repository,
        [FromQuery, BindRequired] string branch,
        CancellationToken ct
    ) => ApiResult.Ok(await _service.ListChangesAsync(projectId, repository, branch, ct));

    [HttpPost("set-changes-staged")]
    [ProducesResponseType(typeof(ApiResult<RepositoryChange[]>), StatusCodes.Status200OK)]
    public async Task<IActionResult> SetChangesStagedAsync(
        [FromBody] SetChangesStagedRequest request,
        CancellationToken ct
    ) =>
        ApiResult.Ok(
            await _service.SetChangesStagedAsync(
                request.ProjectId,
                request.Repository,
                request.Branch,
                request.Path,
                request.Staged,
                request.Directory == true,
                ct
            )
        );

    [HttpGet("change-target")]
    [ProducesResponseType(typeof(ApiResult<RepositoryChangeTarget>), StatusCodes.Status200OK)]
    public async Task<IActionResult> GetChangeTargetAsync(
        [FromQuery, BindRequired] Guid projectId,
        [FromQuery, BindRequired] string repository,
        [FromQuery, BindRequired] string branch,
        [FromQuery, BindRequired] string path,
        [FromQuery] bool directory,
        CancellationToken ct
    ) => ApiResult.Ok(await _service.GetChangeTargetAsync(projectId, repository, branch, path, directory, ct));

    [HttpGet("line-diff")]
    [ProducesResponseType(typeof(ApiResult<RepositoryLineDiff>), StatusCodes.Status200OK)]
    public async Task<IActionResult> LineDiffAsync(
        [FromQuery] Guid projectId,
        [FromQuery] string repository,
        [FromQuery] string branch,
        [FromQuery] string path,
        CancellationToken ct,
        [FromQuery] bool unstage = false
    ) => ApiResult.Ok(await _service.LineDiffAsync(projectId, repository, branch, path, unstage, ct));

    [HttpGet("file-line-diff")]
    [ProducesResponseType(typeof(ApiResult<RepositoryFileLineDiff>), StatusCodes.Status200OK)]
    public async Task<IActionResult> FileLineDiffAsync(
        [FromQuery, BindRequired] Guid projectId,
        [FromQuery, BindRequired] string path,
        CancellationToken ct,
        [FromQuery] bool unstage = false
    ) => ApiResult.Ok(await _service.FileLineDiffAsync(projectId, path, unstage, ct));

    [HttpPost("stage-lines")]
    [ProducesResponseType(typeof(ApiResult), StatusCodes.Status200OK)]
    public async Task<IActionResult> StageLinesAsync([FromBody] StageLinesRequest request, CancellationToken ct)
    {
        await _service.StageLinesAsync(
            request.ProjectId,
            request.Repository,
            request.Branch,
            request.Path,
            request.Version,
            request.Lines,
            request.Unstage == true,
            ct
        );
        return ApiResult.Ok();
    }

    [HttpPost("discard-change")]
    [ProducesResponseType(typeof(ApiResult), StatusCodes.Status200OK)]
    public async Task<IActionResult> DiscardChangeAsync([FromBody] DiscardChangeRequest request, CancellationToken ct)
    {
        await _service.DiscardChangeAsync(
            request.ProjectId,
            request.Repository,
            request.Branch,
            request.Path,
            request.Status,
            ct
        );
        return ApiResult.Ok();
    }

    [HttpPost("reset-change")]
    [ProducesResponseType(typeof(ApiResult<RepositoryChange[]>), StatusCodes.Status200OK)]
    public async Task<IActionResult> ResetChangeAsync([FromBody] ResetChangeRequest request, CancellationToken ct) =>
        ApiResult.Ok(
            await _service.ResetChangeAsync(request.ProjectId, request.Repository, request.Branch, request.Path, ct)
        );

    [HttpPost("commit-changes")]
    [HttpPost("commit-changes-with-options")]
    [ProducesResponseType(typeof(ApiResult), StatusCodes.Status200OK)]
    public async Task<IActionResult> CommitChangesAsync([FromBody] CommitChangesRequest request, CancellationToken ct)
    {
        await _service.CommitChangesAsync(
            request.ProjectId,
            request.Repository,
            request.Branch,
            request.Message,
            request.Amend == true,
            request.NoVerify == true,
            ct
        );
        return ApiResult.Ok();
    }

    [HttpPost("generate-commit-message")]
    [ProducesResponseType(typeof(ApiResult<string>), StatusCodes.Status200OK)]
    public async Task<IActionResult> GenerateCommitMessageAsync(
        [FromBody] GenerateCommitMessageRequest request,
        [FromServices] IRepositoryCommitMessageGenerator generator,
        CancellationToken ct
    )
    {
        var diff = await _service.ReadStagedDiffAsync(request.ProjectId, request.Repository, request.Branch, ct);
        return ApiResult.Ok(await generator.GenerateAsync(request.ModelProviderId, diff, request.Instructions, ct));
    }

    [HttpGet("blob")]
    [ProducesResponseType(typeof(ApiResult<RepositoryBlob>), StatusCodes.Status200OK)]
    public async Task<IActionResult> BlobAsync(
        [FromQuery, BindRequired] Guid projectId,
        [FromQuery, BindRequired] string repository,
        [FromQuery(Name = "ref"), BindRequired] string reference,
        [FromQuery, BindRequired] string path,
        CancellationToken ct
    ) => ApiResult.Ok(await _service.ReadBlobAsync(projectId, repository, reference, path, ct));

    [HttpPost("clone")]
    [ProducesResponseType(typeof(ApiResult<RepositoryWorkspaceState>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResult), StatusCodes.Status502BadGateway)]
    public async Task<IActionResult> CloneAsync([FromBody] CloneRepositoryRequest request, CancellationToken ct) =>
        ApiResult.Ok(
            await _service.CloneAsync(
                request.ProjectId,
                request.Url,
                request.Name,
                ct,
                request.ProxyUrl,
                request.IntoRoot == true
            )
        );

    [HttpPost("feature")]
    [ProducesResponseType(typeof(ApiResult<RepositoryWorkspaceState>), StatusCodes.Status200OK)]
    public async Task<IActionResult> CreateFeatureAsync(
        [FromBody] CreateFeatureRequest request,
        CancellationToken ct
    ) =>
        ApiResult.Ok(
            await _service.CreateFeatureAsync(
                request.ProjectId,
                request.Name,
                request.Feature,
                request.Date,
                request.Repositories,
                ct
            )
        );

    [HttpPost("delete-feature")]
    [ProducesResponseType(typeof(ApiResult<RepositoryWorkspaceState>), StatusCodes.Status200OK)]
    public async Task<IActionResult> DeleteFeatureAsync(
        [FromBody] DeleteFeatureRequest request,
        CancellationToken ct
    ) =>
        ApiResult.Ok(await _service.DeleteFeatureAsync(request.ProjectId, request.Feature, request.DiscardChanges, ct));

    [HttpPost("remove-worktree")]
    [ProducesResponseType(typeof(ApiResult<RepositoryWorkspaceState>), StatusCodes.Status200OK)]
    public async Task<IActionResult> RemoveWorktreeAsync(
        [FromBody] RemoveWorktreeRequest request,
        CancellationToken ct
    ) => ApiResult.Ok(await _service.RemoveWorktreeAsync(request.ProjectId, request.Repository, request.Checkout, ct));

    [HttpPost("switch")]
    [ProducesResponseType(typeof(ApiResult<RepositoryWorkspaceState>), StatusCodes.Status200OK)]
    public async Task<IActionResult> SwitchAsync(
        [FromBody] SwitchWorktreeBranchRequest request,
        CancellationToken ct
    ) =>
        ApiResult.Ok(
            await _service.SwitchBranchAsync(
                request.ProjectId,
                request.Feature,
                request.Repository,
                request.Branch,
                request.CreateBranch,
                ct
            )
        );

    [HttpPost("restore")]
    [ProducesResponseType(typeof(ApiResult<RepositoryWorkspaceState>), StatusCodes.Status200OK)]
    public async Task<IActionResult> RestoreAsync([FromBody] RootRepositoryRequest request, CancellationToken ct) =>
        ApiResult.Ok(await _service.RestoreDefaultBranchAsync(request.ProjectId, request.Repository, ct));

    [HttpPost("checkout")]
    [ProducesResponseType(typeof(ApiResult<RepositoryWorkspaceState>), StatusCodes.Status200OK)]
    public async Task<IActionResult> CheckoutAsync([FromBody] CheckoutBranchRequest request, CancellationToken ct) =>
        ApiResult.Ok(
            await _service.CheckoutAsync(request.ProjectId, request.Repository, request.Name, request.Remote, ct)
        );
}
