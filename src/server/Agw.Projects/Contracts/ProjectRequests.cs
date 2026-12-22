using System.Text.Json.Serialization;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Tooling;

namespace Agw.Projects.Contracts;

public record ProjectCreateRequest(
    string Name,
    string? Description,
    string? Workspace,
    string? ExtraSetting,
    List<ToolValueObject>? Tools = null,
    List<Guid>? McpToolServerIds = null,
    List<Guid>? SkillIds = null,
    List<Guid>? ConnectionIds = null,
    Dictionary<string, string>? EnvironmentVariables = null,
    List<ProjectDirectory>? AdditionalDirectories = null
);

public sealed record ProjectIconUpdateRequest(Guid ProjectId, [property: JsonRequired] string? Icon);

public record ProjectUpdateRequest(
    string Name,
    string? Description,
    string? Workspace,
    string? ExtraSetting,
    List<ToolValueObject>? Tools = null,
    List<Guid>? McpToolServerIds = null,
    List<Guid>? SkillIds = null,
    List<Guid>? ConnectionIds = null,
    Dictionary<string, string>? EnvironmentVariables = null,
    List<ProjectDirectory>? AdditionalDirectories = null
);

public sealed record ProjectMcpToolServerRelationResponse(Guid ProjectId, Guid McpToolServerId)
{
    public static ProjectMcpToolServerRelationResponse FromDomain(ProjectMcpServerRelation relation) =>
        new(relation.ProjectId, relation.McpToolServerId);
}

public sealed record ProjectSkillRelationResponse(Guid ProjectId, Guid SkillId)
{
    public static ProjectSkillRelationResponse FromDomain(ProjectSkillRelation relation) =>
        new(relation.ProjectId, relation.SkillId);
}

public sealed record ProjectConnectionRelationResponse(Guid ProjectId, Guid ConnectionId)
{
    public static ProjectConnectionRelationResponse FromDomain(ProjectConnectionRelation relation) =>
        new(relation.ProjectId, relation.ConnectionId);
}

public sealed record ProjectResponse(
    Guid Id,
    string Name,
    ProjectType Type,
    string? Description,
    string? Workspace,
    string? ExtraSetting,
    IReadOnlyList<ToolValueObject> Tools,
    IReadOnlyDictionary<string, string> EnvironmentVariables,
    IReadOnlyList<ProjectMcpToolServerRelationResponse> ProjectMcpToolServers,
    IReadOnlyList<ProjectSkillRelationResponse> ProjectSkillRelations,
    IReadOnlyList<ProjectConnectionRelationResponse> ProjectConnectionRelations,
    DateTimeOffset CreateTime,
    string? CreateBy,
    DateTimeOffset? UpdateTime,
    string? UpdateBy,
    IReadOnlyList<ProjectDirectory>? AdditionalDirectories = null,
    string? Icon = null
)
{
    public static ProjectResponse FromDomain(Project project) =>
        new(
            project.Id,
            project.Name,
            project.Type,
            project.Description,
            project.Workspace,
            project.ExtraSetting,
            project.Tools,
            project.EnvironmentVariables ?? new Dictionary<string, string>(),
            [.. project.ProjectMcpToolServers.Select(ProjectMcpToolServerRelationResponse.FromDomain)],
            [.. project.ProjectSkillRelations.Select(ProjectSkillRelationResponse.FromDomain)],
            [.. project.ProjectConnectionRelations.Select(ProjectConnectionRelationResponse.FromDomain)],
            project.CreateTime,
            project.CreateBy,
            project.UpdateTime,
            project.UpdateBy,
            project.AdditionalDirectories,
            project.Icon
        );
}
