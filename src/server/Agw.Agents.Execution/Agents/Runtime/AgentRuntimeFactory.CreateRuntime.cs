using Agw.Agents.Execution.Agents.Contracts;
using Agw.Agents.Execution.Agents.ExternalAgents;
using Agw.Agents.Execution.Agents.Sessions;
using Agw.Agents.Execution.HumanInteraction.Infrastructure.Maf;
using Agw.Agents.Execution.Runtimes;
using Agw.Auth.Contracts;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Runtime;

namespace Agw.Agents.Execution.Agents.Runtime;

public partial class AgentRuntimeFactory
{
    public async Task<bool> IsRuntimeCurrentAsync(AgentRuntime runtime, CancellationToken cancellationToken = default)
    {
        if (runtime.IsDisposed || runtime.ConfigurationVersion == null || runtime.SessionStateScope == null)
        {
            return false;
        }

        var version = await _configuration.ReadAsync(
            runtime.SessionStateScope.AgentId,
            runtime._projectId,
            cancellationToken
        );
        if (version == null || version != runtime.ConfigurationVersion)
        {
            return false;
        }

        return runtime.ProviderSession is not { } providerSession
            || await _providerBindings.IsSessionCurrentAsync(providerSession, cancellationToken);
    }

    /// <summary>
    /// 根据任务、Agent 配置和归一化 context 创建可恢复的 Agent 运行时；System Agent 的输入工具都包装为原生审批边界。
    /// Creates a resumable Agent runtime from the task, the Agent configuration and the normalized context; every input tool of a System Agent is wrapped as a native approval boundary.
    /// </summary>
    public async Task<AgentRuntime?> CreateRuntimeAsync(
        Guid agentId,
        AgentExecutionTask task,
        ExecutionSettings settings,
        CancellationToken cancellationToken = default,
        AgentflowNodeSessionKey? nodeSessionKey = null
    )
    {
        var agent = await _agentAppService.GetAgentForCurrentUserAsync(agentId);
        if (agent == null)
        {
            return null;
        }

        var engineKind = EngineKinds.Resolve(agent);
        var configurationVersion = await _configuration.ReadAsync(agentId, task.ProjectId, cancellationToken);
        Guid projectId = task.ProjectId;
        var resolvedContextId = ContextIdUtil.ResolveContextId(task.ContextId);
        var conversationId =
            task.ProjectConversationId != Guid.Empty
                ? task.ProjectConversationId
                : await _sessionStateStore
                    .ResolveProjectConversationIdAsync(projectId, resolvedContextId, cancellationToken)
                    .ConfigureAwait(false)
                    ?? Guid.Empty;
        var sessionScope = new AgentSessionStateScope(
            conversationId,
            projectId,
            resolvedContextId,
            agent.Id,
            nodeSessionKey?.SessionKey
        );
        var providerSession = await _providerBindings.ReadStateAsync(
            agent,
            task,
            resolvedContextId,
            cancellationToken,
            sessionScope.AgentflowNodeId
        );
        var (providerSessionId, isResume) = ExternalProviderSessionBindings.ResolveExternalProviderSession(
            agent,
            _providerBindings.ResolveProviderSessionId(agent, providerSession),
            settings.Resume
        );

        var workspaceReady =
            !EngineKinds.RequiresWorkspace(engineKind) || await EnsureWorkspaceAsync(projectId, cancellationToken);
        if (!workspaceReady)
        {
            return null;
        }

        var asksUserQuestions = false;
        var aiAgent = await CreateAiAgentAsync(
            new CreateAiAgentRequest
            {
                Agent = agent,
                PermissionMode = settings.PermissionMode,
                ToolPolicy = settings.ToolPolicy,
                EnvironmentVariables = settings.EnvironmentVariables,
                ProviderSessionId = providerSessionId,
                ProjectId = projectId,
                ConversationId = conversationId,
                IsResume = isResume,
                DeferHumanInteractions = true,
                ReportQuestionCapability = supported => asksUserQuestions = supported,
                ExtensionPins = settings.ExtensionPins,
                ExtensionIds = settings.ExtensionIds,
                AcceptedExtensionCapabilities = settings.ExtensionCapabilityLease,
                OnExternalSessionStartedAsync = _providerBindings.CreateExternalSessionStartedCallback(
                    providerSession,
                    UserInfoUtil.RequiredUserId
                ),
                OnExternalTurnStartedAsync = _providerBindings.CreateExternalTurnStartedCallback(providerSession),
            },
            cancellationToken
        );
        if (aiAgent == null)
        {
            return null;
        }

        try
        {
            var agentSession = await _sessionStateStore
                .GetOrCreateAsync(agent, aiAgent, sessionScope, cancellationToken)
                .ConfigureAwait(false);
            var historyProjectId = ProjectDefaults.GetDefaultProjectIdentifier(projectId);
            if (nodeSessionKey == null)
                _providerSessionState.InitializeSessionState(agentSession, resolvedContextId, historyProjectId);
            else
                _providerSessionState.InitializeSessionState(
                    agentSession,
                    resolvedContextId,
                    historyProjectId,
                    nodeSessionKey.HistoryScope,
                    nodeSessionKey.NodeName
                );
            MafSessionApprovalState.Apply(agentSession, settings.PermissionMode);
            var summaryModelProviderId = ResolveSummaryModelProviderId(agent);
            return new AgentRuntime(
                logger: _logger,
                aiAgent,
                agentSession,
                projectId: projectId,
                contextId: resolvedContextId,
                sessionStateScope: sessionScope,
                agentType: agent.Type,
                enableSummary: agent.Type == AgentType.System && agent.EnableSummary,
                useStructuredResult: !string.IsNullOrWhiteSpace(agent.ResponseSchema),
                summaryModelProviderId: summaryModelProviderId,
                summaryService: _summaryService,
                conversationHistoryWriter: _conversationHistoryWriter,
                engineKind: engineKind
            )
            {
                ConfigurationVersion =
                    configurationVersion == await _configuration.ReadAsync(agentId, task.ProjectId, cancellationToken)
                        ? configurationVersion
                        : null,
                ProviderSession = providerSession,
                AsksUserQuestions = asksUserQuestions,
            };
        }
        catch
        {
            await DisposeAgentWithoutThrowingAsync(aiAgent).ConfigureAwait(false);
            throw;
        }
    }

    private async Task<bool> EnsureWorkspaceAsync(Guid projectId, CancellationToken cancellationToken)
    {
        var workspace = ExecutionContextSlot.GetWorkspaceSnapshot(projectId);
        var fs = workspace is null
            ? await _fileSystemResolver.ResolveAsync(projectId, cancellationToken)
            : await _fileSystemResolver.ResolveSnapshotAsync(projectId, workspace, null, cancellationToken);
        if (fs is null)
        {
            return false;
        }
        if (await fs.StatAsync("", cancellationToken) is null)
        {
            await fs.CreateDirectoryAsync("", cancellationToken);
        }
        return true;
    }

    /// <summary>
    /// 摘要模型未配置时，System Agent 使用自己的模型。
    /// A System Agent uses its own model when no summary model is configured.
    /// </summary>
    internal static Guid? ResolveSummaryModelProviderId(Agent agent) =>
        agent.SummaryModelProviderId ?? (agent.Type == AgentType.System ? agent.ModelProviderId : null);
}
