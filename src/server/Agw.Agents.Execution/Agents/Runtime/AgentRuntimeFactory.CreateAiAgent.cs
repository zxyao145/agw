using Agw.Agents.Execution.Agents.Composition;
using Agw.Agents.Execution.Agents.Contracts;
using Agw.Agents.Execution.Agents.ExternalAgents;
using Agw.Agents.Execution.Context;
using Agw.Extensions.Contracts;
using Agw.Projects.Contracts.Runtime;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Projects;
using Microsoft.Agents.AI;

namespace Agw.Agents.Execution.Agents.Runtime;

public partial class AgentRuntimeFactory
{
    /// <summary>
    /// 创建指定 conversation 的 Agentflow node Agent，并选择是否延迟人机交互 Tool。
    /// Create the Agentflow node Agent for one conversation, optionally deferring human interaction Tools.
    /// </summary>
    public async Task<AgentflowNodeAgent?> CreateAgentflowNodeAgentAsync(
        Guid agentId,
        Guid? projectId,
        Guid conversationId,
        IReadOnlyDictionary<string, string>? environmentVariables,
        bool deferHumanInteractions,
        CancellationToken cancellationToken = default,
        AgwPermissionMode? permissionMode = null,
        IReadOnlyList<ExtensionExecutionPin>? extensionPins = null,
        ExtensionCapabilitySnapshot? acceptedExtensionCapabilities = null,
        IReadOnlyList<Guid>? extensionIds = null
    )
    {
        var agent = await _agentAppService.GetAgentForCurrentUserAsync(agentId);
        if (agent == null)
        {
            return null;
        }

        var aiAgent = await CreateAiAgentAsync(
            new CreateAiAgentRequest
            {
                Agent = agent,
                EnvironmentVariables = environmentVariables,
                ProjectId = projectId,
                ConversationId = conversationId,
                IsResume = false,
                // 节点不保存 provider session 绑定；SDK 报告的 id 只写入节点 span。
                // Nodes keep no provider session binding; the id the SDK reports only goes on the node span.
                OnExternalSessionStartedAsync = static (providerSessionId, _) =>
                {
                    ExecutionScope.Current?.Telemetry.SetProviderSession(providerSessionId);
                    return ValueTask.CompletedTask;
                },
                DefaultMode = "execute",
                DeferHumanInteractions = deferHumanInteractions,
                PermissionMode = permissionMode,
                ToolPolicy = _executionContext?.Current?.ToolPolicy ?? BackgroundToolPolicy.Default,
                ExtensionPins = extensionPins,
                ExtensionIds = extensionIds,
                AcceptedExtensionCapabilities = acceptedExtensionCapabilities,
            },
            cancellationToken
        );
        return aiAgent == null
            ? null
            : new AgentflowNodeAgent(aiAgent, EngineKinds.Resolve(agent.Type, agent.ExternalAgentKind))
            {
                SummaryModelProviderId =
                    agent.Type == AgentType.System && agent.EnableSummary ? ResolveSummaryModelProviderId(agent) : null,
                UseStructuredResult = !string.IsNullOrWhiteSpace(agent.ResponseSchema),
            };
    }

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
                extensionIds: request.ExtensionIds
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
