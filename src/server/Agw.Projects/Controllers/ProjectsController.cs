using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Agw.Shared.Results;
using Bens.Results;
using Microsoft.AspNetCore.Mvc;

namespace Agw.Projects.Controllers;

[ApiController]
[Route("api/projects")]
public class ProjectsController : ControllerBase
{
    private readonly IProjectAppService _projectAppService;

    public ProjectsController(IProjectAppService projectAppService)
    {
        _projectAppService = projectAppService;
    }

    [HttpGet]
    [ProducesApiResult(typeof(ProjectResponse[]))]
    public async Task<IActionResult> ListAsync()
    {
        var projects = await _projectAppService.ListForCurrentUserAsync();
        return ApiResult.Ok(projects.Select(ProjectResponse.FromDomain).ToArray());
    }

    [HttpGet("{id:guid}")]
    [ProducesApiResult(typeof(ProjectResponse))]
    public async Task<IActionResult> GetAsync(Guid id)
    {
        var project = await _projectAppService.GetForCurrentUserAsync(id);
        return project == null
            ? ErrorCodes.ResourceNotFound.ToApiResult()
            : ApiResult.Ok(ProjectResponse.FromDomain(project));
    }

    [HttpPost]
    [ProducesApiResult(typeof(ProjectResponse))]
    public async Task<IActionResult> CreateAsync([FromBody] ProjectCreateRequest request)
    {
        var project = new Project
        {
            Name = request.Name,
            Description = request.Description,
            Workspace = request.Workspace,
            AdditionalDirectories = request.AdditionalDirectories ?? [],
            ExtraSetting = request.ExtraSetting,
            Tools = request.Tools ?? [],
            EnvironmentVariables = request.EnvironmentVariables ?? new Dictionary<string, string>(),
        };

        var created = await _projectAppService.CreateAsync(
            project,
            request.McpToolServerIds,
            request.SkillIds,
            request.ConnectionIds
        );
        if (created == null)
        {
            return ApiResult.BadRequest("Failed to create project.", ErrorCodes.InvalidParam.Code);
        }

        return ApiResult.Ok(ProjectResponse.FromDomain(created));
    }

    [HttpPut("{id:guid}")]
    [ProducesApiResult(typeof(ProjectResponse))]
    public async Task<IActionResult> UpdateAsync(Guid id, [FromBody] ProjectUpdateRequest request)
    {
        var updated = await _projectAppService.UpdateAsync(
            id,
            project =>
            {
                project.Name = request.Name;
                project.Description = request.Description;
                project.Workspace = request.Workspace;
                if (request.AdditionalDirectories != null)
                {
                    project.AdditionalDirectories = request.AdditionalDirectories;
                }
                project.ExtraSetting = request.ExtraSetting;
                if (request.Tools != null)
                {
                    project.Tools = request.Tools;
                }
                if (request.EnvironmentVariables != null)
                {
                    project.EnvironmentVariables = request.EnvironmentVariables;
                }
            },
            request.McpToolServerIds,
            request.SkillIds,
            request.ConnectionIds
        );

        return updated == null
            ? ErrorCodes.ResourceNotFound.ToApiResult()
            : ApiResult.Ok(ProjectResponse.FromDomain(updated));
    }

    [HttpPut("icon")]
    [ProducesApiResult]
    public async Task<IActionResult> UpdateIconAsync(
        [FromBody] ProjectIconUpdateRequest request,
        CancellationToken cancellationToken
    )
    {
        var updated = await _projectAppService.UpdateIconAsync(request.ProjectId, request.Icon, cancellationToken);
        return updated ? ApiResult.Ok() : ErrorCodes.ResourceNotFound.ToApiResult();
    }

    [HttpDelete("{id:guid}")]
    [ProducesApiResult]
    public async Task<IActionResult> DeleteAsync(Guid id)
    {
        var deleted = await _projectAppService.DeleteAsync(id);
        return deleted ? ApiResult.Ok() : ErrorCodes.ResourceNotFound.ToApiResult();
    }
}
