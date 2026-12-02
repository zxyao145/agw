using Agw.Agents.Execution.Agents.Composition;
using Agw.Agents.Execution.Agents.Contracts;
using Agw.Agents.Execution.Agents.ExternalAgents;
using Agw.Extensions.Contracts;
using Agw.Projects.Contracts.Runtime;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Projects;
using Microsoft.Agents.AI;

namespace Agw.Agents.Execution.Agents.Runtime;

public partial class AgentRuntimeFactory
{
    private async Task<AIAgent?> CreateAiAgentAsync(
        CreateAiAgentRequest request,
        CancellationToken cancellationToken = default
    )
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(request.Agent);
        var projectId = await ResolveProjectIdAsync(request.ProjectId, cancellationToken).ConfigureAwait(false);
        if (!projectId.HasValue)
        {
            return null;
        }

        var projectSnapshot = await _projectRuntimeFacade.GetForCurrentUserAsync(projectId.Value, cancellationToken);
        if (projectSnapshot == null)
        {
            return null;
        }
        var project = MapProject(projectSnapshot);
        AgentRuntimeFactoryUtil.ApplyWorkspaceSnapshot(project);
        var environmentVariables = AgentRuntimeFactoryUtil.MergeEnvironmentVariables(
            request.Agent.EnvironmentVariables,
            project.EnvironmentVariables,
            request.EnvironmentVariables
        );

        if (request.Agent.Type == AgentType.External)
        {
            return await CreateExternalAgentAsync(request, project, environmentVariables, cancellationToken)
                .ConfigureAwait(false);
        }

        return await CreateDefinitionAgentAsync(
                request.Agent,
                project,
                request.ConversationId,
                environmentVariables,
                request.DefaultMode,
                cancellationToken,
                deferHumanInteractions: request.DeferHumanInteractions,
                toolPolicy: request.ToolPolicy,
                extensionPins: request.ExtensionPins,
                acceptedExtensionCapabilities: request.AcceptedExtensionCapabilities,
                extensionIds: request.ExtensionIds,
                reportQuestionCapability: request.ReportQuestionCapability
            )
            .ConfigureAwait(false);
    }

    private static Project MapProject(ProjectRuntimeSnapshot project)
    {
        var mapped = new Project
        {
            Id = project.Id,
            Name = project.Name,
            Workspace = project.Workspace,
            AdditionalDirectories =
                project
                    .AdditionalDirectories?.Select(directory => new ProjectDirectory
                    {
                        Id = directory.Id,
                        Path = directory.Path,
                    })
                    .ToList()
                ?? [],
            Tools = project.Tools.ToList(),
            EnvironmentVariables = project.EnvironmentVariables.ToDictionary(),
        };
        mapped.ProjectSkillRelations = project
            .SkillIds.Select(skillId => new ProjectSkillRelation { ProjectId = mapped.Id, SkillId = skillId })
            .ToList();
        mapped.ProjectMcpToolServers = project
            .McpServerIds.Select(serverId => new ProjectMcpServerRelation
            {
                ProjectId = mapped.Id,
                McpToolServerId = serverId,
            })
            .ToList();
        mapped.ProjectConnectionRelations = project
            .ConnectionIds.Select(connectionId => new ProjectConnectionRelation
            {
                ProjectId = mapped.Id,
                ConnectionId = connectionId,
            })
            .ToList();
        return mapped;
    }
}
