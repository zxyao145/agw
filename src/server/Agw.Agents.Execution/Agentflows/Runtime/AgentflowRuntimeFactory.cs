using System.Collections.Frozen;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Contracts;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Agents.Definitions.Domain.Topology;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Agents.Execution.Agentflows.Context;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Agentflows.Observability;
using Agw.Agents.Execution.Agentflows.Workflows;
using Agw.Agents.Execution.Agents.Composition;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Agents.Sessions;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.HumanInteraction.Infrastructure.Maf;
using Agw.Agents.Execution.Messaging;
using Agw.Agents.Execution.Runtimes;
using Agw.Agents.Execution.Summaries;
using Agw.Auth.Contracts;
using Agw.Extensions.Contracts;
using Agw.Projects.Contracts.Runtime;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Exceptions;
using Microsoft.Agents.AI;
using Microsoft.Agents.AI.Workflows;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Agentflows.Runtime;

/// <summary>
/// 构造 AgentflowRuntime，并按当前用户加载图、编译 Workflow、准备节点会话范围与入口消息。
/// Builds AgentflowRuntimes, and loads the graph for the current user, compiles the Workflow and prepares node session scopes and entry messages.
/// </summary>
public sealed class AgentflowRuntimeFactory
{
    private readonly IAgentflowDefinitionReader _definitions;
    private readonly IAgentRuntimeFactory _agentRuntimeFactory;
    private readonly IAgentTurnSummaryService _summaryService;
    private readonly IProviderSessionState _providerSessionState;
    private readonly IProjectDefaultResolver _projectDefaults;
    private readonly IProjectRuntimeFacade _projects;
    private readonly AgentSessionStateStore? _sessionStateStore;
    private readonly IConversationHistoryWriter? _conversationHistoryWriter;
    private readonly IConversationHandoffProvider? _conversationHandoffProvider;
    private readonly ExecutionPermissionService? _permissions;
    private readonly AgentflowWorkflowCompiler _workflowCompiler;
    private readonly IServiceScopeFactory? _services;

    public AgentflowRuntimeFactory(
        IAgentflowDefinitionReader definitions,
        IAgentRuntimeFactory agentRuntimeFactory,
        IAgentTurnSummaryService summaryService,
        IProviderSessionState providerSessionState,
        IProjectDefaultResolver projectDefaults,
        IProjectRuntimeFacade projects,
        ILogger<AgentflowWorkflowCompiler> workflowCompilerLogger,
        AgentSessionStateStore? sessionStateStore = null,
        IConversationHistoryWriter? conversationHistoryWriter = null,
        IConversationHandoffProvider? conversationHandoffProvider = null,
        ExecutionPermissionService? permissions = null,
        IServiceScopeFactory? services = null
    )
    {
        _definitions = definitions;
        _agentRuntimeFactory = agentRuntimeFactory;
        _summaryService = summaryService;
        _providerSessionState = providerSessionState;
        _projectDefaults = projectDefaults;
        _projects = projects;
        _workflowCompiler = new AgentflowWorkflowCompiler(workflowCompilerLogger);
        _sessionStateStore = sessionStateStore;
        _conversationHistoryWriter = conversationHistoryWriter;
        _conversationHandoffProvider = conversationHandoffProvider;
        _permissions = permissions;
        _services = services;
    }

    internal static AgentflowRuntime CreateRuntime(
        Guid agentflowId,
        AgentExecutionTask task,
        ExecutionSettings settings,
        bool deferHumanInteractions
    ) => new(agentflowId, task, settings, deferHumanInteractions);

    /// <summary>
    /// 为一个 Turn 读取当前用户可见的 Agentflow 与项目，并创建节点会话范围；Workflow 由调用方在历史作用域内编译。
    /// Reads the Agentflow and project visible to the current user for one turn and creates the node session scope; the caller compiles the Workflow inside its history scope.
    /// </summary>
    internal async Task<AgentflowTurnResources> PrepareTurnAsync(
        AgentflowRuntime runtime,
        ExecutionScope scope,
        AgentflowRevisionSnapshot? snapshot,
        CancellationToken cancellationToken
    )
    {
        var pinnedSnapshot = snapshot ?? throw new AgwException(ErrorCodes.DurableExecutionConflict);
        var agentflow =
            await GetVisibleAgentflowAsync(runtime.AgentflowId, cancellationToken).ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.ResourceNotFound, "The Agentflow was not found.");
        var projectId =
            await ResolveProjectIdAsync(runtime.Task.ProjectId, cancellationToken).ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.ResourceNotFound, "The default project was not found.");
        if (await _projects.GetForCurrentUserAsync(projectId, cancellationToken).ConfigureAwait(false) == null)
        {
            throw new AgwException(ErrorCodes.ResourceNotFound, "The project was not found.");
        }

        var contextId = ContextIdUtil.ResolveContextId(runtime.Task.ContextId);
        var sessionScope = await CreateSessionScopeAsync(
                projectId,
                contextId,
                runtime.Task.TaskId,
                runtime.Task.ProjectConversationId,
                cancellationToken,
                new MafPermissionState(scope.Permissions),
                runtime.AgentflowId,
                runtime
                    .Settings.NodePermissionModes.Select(entry => new AgentflowNodePermissionMode(
                        entry.AgentflowId,
                        entry.NodePath,
                        entry.AgentId,
                        entry.PermissionMode
                    ))
                    .ToArray()
            )
            .ConfigureAwait(false);
        sessionScope.FlowRuntime = runtime;
        return new AgentflowTurnResources(
            agentflow,
            sessionScope,
            new AgentflowExecutionTraceContext(runtime.Task.TaskId)
        )
        {
            Snapshot = pinnedSnapshot,
        };
    }

    internal static AgwUserInput CreateUserInput(string input) =>
        new() { Author = Constants.DefaultInputAuthor, Contents = [new AgwTextContent { Content = input }] };

    internal async Task<AgentflowAgentSessionScope> CreateSessionScopeAsync(
        Guid projectId,
        string contextId,
        Guid? taskId,
        Guid? conversationId,
        CancellationToken cancellationToken,
        MafPermissionState permissionState,
        Guid? rootAgentflowId = null,
        IReadOnlyList<AgentflowNodePermissionMode>? nodePermissionModes = null
    )
    {
        var resolvedConversationId =
            conversationId.HasValue && conversationId.Value != Guid.Empty
                ? conversationId.Value
                : await ResolveProjectConversationIdAsync(projectId, contextId, cancellationToken)
                    .ConfigureAwait(false);
        return new AgentflowAgentSessionScope(
            _providerSessionState,
            projectId,
            contextId.Trim(),
            taskId,
            _sessionStateStore,
            _conversationHistoryWriter,
            resolvedConversationId,
            permissionState,
            rootAgentflowId,
            nodePermissionModes
        );
    }

    internal async Task<List<ChatMessage>> CreateWorkflowInputMessagesAsync(
        Guid agentflowId,
        Guid conversationId,
        AgwUserInput input,
        CancellationToken cancellationToken
    )
    {
        var handoff =
            _conversationHandoffProvider == null
                ? ConversationHandoff.Empty
                : await _conversationHandoffProvider
                    .CreateAsync(conversationId, AgentRuntimeType.Agentflow, agentflowId, cancellationToken)
                    .ConfigureAwait(false);
        return AgwMessageUtil.CreateExecutionInputMessages(input, AgentRuntimeType.Agentflow, agentflowId, handoff);
    }

    public async Task<AgentflowWorkflowLease?> CreateAiWorkflow(
        Guid agentflowId,
        int agentflowRevision,
        AgentflowRevisionSnapshot snapshot,
        CancellationToken cancellationToken = default
    )
    {
        var agentflow = await GetVisibleAgentflowAsync(agentflowId, cancellationToken);
        if (agentflow == null)
        {
            return null;
        }

        return await CreateAiWorkflow(agentflow, agentflowRevision, snapshot, cancellationToken);
    }

    internal async Task<AgentflowWorkflowLease?> CreateAiWorkflow(
        Agentflow agentflow,
        int agentflowRevision,
        AgentflowRevisionSnapshot snapshot,
        CancellationToken cancellationToken,
        AgentflowAgentSessionScope? sessionScope = null,
        AgentflowExecutionTraceContext? executionTraceContext = null,
        IReadOnlyDictionary<string, string>? environmentVariables = null,
        bool deferHumanInteractions = false,
        IReadOnlySet<Guid>? ancestors = null,
        IReadOnlyList<ExtensionExecutionPin>? extensionPins = null,
        ExtensionCapabilitySnapshot? acceptedExtensionCapabilities = null,
        IReadOnlyList<Guid>? extensionIds = null,
        string? workflowPath = null,
        string? topLevelNodeId = null
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (_permissions != null && ancestors is null)
            await _permissions.ValidateAgentflowAsync(
                sessionScope?.RootAgentflowId ?? agentflow.Id,
                snapshot,
                sessionScope?.PermissionState.Current,
                sessionScope?.NodePermissionModes ?? [],
                cancellationToken
            );
        if (ancestors?.Contains(agentflow.Id) == true)
        {
            throw new AgwException(ErrorCodes.InvalidParam, $"Nested Agentflow cycle at '{agentflow.Id}'.");
        }
        var path = new HashSet<Guid>(ancestors ?? Enumerable.Empty<Guid>()) { agentflow.Id };
        var agentflowNodes = await _definitions.ListNodesAsync(agentflow.Id, agentflowRevision, cancellationToken);
        var agentflowEdges = await _definitions.ListEdgesAsync(agentflow.Id, agentflowRevision, cancellationToken);
        var agentflowMembers = await _definitions.ListBlockMembersAsync(
            agentflow.Id,
            agentflowRevision,
            cancellationToken
        );
        if (agentflowNodes.Count == 0)
        {
            return null;
        }

        var orderedNodes = AgentflowTopology.OrderNodesByEdges(agentflowNodes, agentflowEdges);
        var nodeIdToAgent = new Dictionary<string, AIAgent>(StringComparer.Ordinal);
        var flowRequests = new Dictionary<string, AgentflowFlowRequestNode>(StringComparer.Ordinal);
        var resources = new AgentResourceLease();

        AgentExecutionNodeAgent CreateExecutionNodeAgent(
            Guid agentId,
            string nodeId,
            string? name,
            string? instructions,
            string owningNodeId
        )
        {
            var session = sessionScope ?? throw new AgwException(ErrorCodes.ExecutionContextMissing);
            var flow = session.FlowRuntime ?? throw new AgwException(ErrorCodes.ExecutionContextMissing);
            var services = _services ?? throw new AgwException(ErrorCodes.ExecutionContextMissing);
            var executions =
                ExecutionScope.Current?.Executions ?? throw new AgwException(ErrorCodes.ExecutionContextMissing);
            var nodePath = AgentflowNodePathRules.Append(workflowPath, nodeId);
            var execution = new AgentExecutionNodeAgent(
                services,
                flow,
                session,
                agentId,
                nodeId,
                name,
                instructions,
                nodePath,
                topLevelNodeId ?? owningNodeId,
                agentflow.Id,
                owningNodeId,
                agentflowRevision
            );
            executions.RegisterNode(nodePath, execution);
            return execution;
        }

        foreach (var node in orderedNodes)
        {
            var flowRequest = node.Kind switch
            {
                AgentflowNodeKind.HumanGate => new AgentflowFlowRequestNode(
                    node.NodeId,
                    node.NodeId,
                    node.Name,
                    node.Kind,
                    AgentflowDefinitionJson.ReadOptions<HumanGateOptions>(node)
                ),
                AgentflowNodeKind.CheckpointMarker => new AgentflowFlowRequestNode(
                    node.NodeId,
                    AgentflowWorkflowCompiler.GetCheckpointRequestPortId(node.NodeId),
                    AgentflowWorkflowCompiler.ResolveCheckpointName(node),
                    node.Kind
                ),
                AgentflowNodeKind.MagenticBlock => new AgentflowFlowRequestNode(
                    node.NodeId,
                    AgentflowRequestOrigin.PlanReviewPort,
                    node.Name,
                    node.Kind
                ),
                _ => null,
            };
            if (flowRequest != null)
                flowRequests.Add(AgentflowNodePathRules.EncodeSegment(node.NodeId), flowRequest);
        }

        try
        {
            foreach (var node in orderedNodes)
            {
                AIAgent? aiAgent;
                if (node.Kind == AgentflowNodeKind.Agent && node.RelateId.HasValue)
                {
                    nodeIdToAgent[node.NodeId] = CreateExecutionNodeAgent(
                        node.RelateId.Value,
                        node.NodeId,
                        node.Name,
                        node.Instructions,
                        node.NodeId
                    );
                    continue;
                }
                else if (node.Kind == AgentflowNodeKind.WorkflowAsAgent && node.RelateId.HasValue)
                {
                    var relatedAgentflow = await GetVisibleAgentflowAsync(node.RelateId.Value, cancellationToken)
                        .ConfigureAwait(false);
                    if (relatedAgentflow == null)
                    {
                        await DisposeWorkflowResourcesWithoutThrowingAsync(resources).ConfigureAwait(false);
                        return null;
                    }

                    var targetRevision = snapshot.GetTargetRevision(
                        agentflow.Id,
                        agentflowRevision,
                        node.NodeId,
                        blockMemberId: null
                    );
                    var flowNode = await CreateAiWorkflow(
                        relatedAgentflow,
                        targetRevision,
                        snapshot,
                        cancellationToken,
                        sessionScope,
                        executionTraceContext,
                        environmentVariables,
                        deferHumanInteractions,
                        path,
                        extensionPins,
                        acceptedExtensionCapabilities,
                        extensionIds,
                        AgentflowNodePathRules.Append(workflowPath, node.NodeId),
                        topLevelNodeId ?? node.NodeId
                    );
                    if (flowNode == null)
                    {
                        await DisposeWorkflowResourcesWithoutThrowingAsync(resources).ConfigureAwait(false);
                        return null;
                    }

                    resources.Add(flowNode);
                    AddNestedRequests(flowRequests, node.NodeId, node.NodeId, flowNode.Metadata);
                    // 2026-10-13: 由当前枚举推进嵌套 Workflow 的 SuperStep，按顺序处理暂停和恢复。
                    // Advance nested SuperSteps through the current enumeration to order pause and resume.
                    aiAgent = flowNode.Workflow.AsAIAgent(executionEnvironment: InProcessExecution.Lockstep);
                }
                else
                {
                    continue;
                }

                if (aiAgent == null)
                {
                    await DisposeWorkflowResourcesWithoutThrowingAsync(resources).ConfigureAwait(false);
                    return null;
                }

                nodeIdToAgent[node.NodeId] = aiAgent;
            }

            foreach (var member in agentflowMembers)
            {
                AIAgent? memberAgent;
                if (member.Kind == AgentflowNodeKind.Agent)
                {
                    var memberKey = AgentflowBlockMemberKey.Create(member.NodeId, member.MemberId);
                    memberAgent = CreateExecutionNodeAgent(
                        member.RelateId,
                        memberKey,
                        member.Name,
                        member.Instructions,
                        member.NodeId
                    );
                }
                else if (member.Kind == AgentflowNodeKind.WorkflowAsAgent)
                {
                    var relatedAgentflow = await GetVisibleAgentflowAsync(member.RelateId, cancellationToken)
                        .ConfigureAwait(false);
                    if (relatedAgentflow is null)
                    {
                        await DisposeWorkflowResourcesWithoutThrowingAsync(resources).ConfigureAwait(false);
                        return null;
                    }

                    var targetRevision = snapshot.GetTargetRevision(
                        agentflow.Id,
                        agentflowRevision,
                        member.NodeId,
                        member.MemberId
                    );
                    var flowNode = await CreateAiWorkflow(
                            relatedAgentflow,
                            targetRevision,
                            snapshot,
                            cancellationToken,
                            sessionScope,
                            executionTraceContext,
                            environmentVariables,
                            deferHumanInteractions,
                            path,
                            extensionPins,
                            acceptedExtensionCapabilities,
                            extensionIds,
                            AgentflowNodePathRules.Append(
                                workflowPath,
                                AgentflowBlockMemberKey.Create(member.NodeId, member.MemberId)
                            ),
                            topLevelNodeId ?? member.NodeId
                        )
                        .ConfigureAwait(false);
                    if (flowNode is null)
                    {
                        await DisposeWorkflowResourcesWithoutThrowingAsync(resources).ConfigureAwait(false);
                        return null;
                    }

                    resources.Add(flowNode);
                    AddNestedRequests(
                        flowRequests,
                        member.NodeId,
                        AgentflowBlockMemberKey.Create(member.NodeId, member.MemberId),
                        flowNode.Metadata
                    );
                    memberAgent = flowNode.Workflow.AsAIAgent(executionEnvironment: InProcessExecution.Lockstep);
                }
                else
                {
                    continue;
                }

                if (memberAgent is null)
                {
                    await DisposeWorkflowResourcesWithoutThrowingAsync(resources).ConfigureAwait(false);
                    return null;
                }

                nodeIdToAgent[AgentflowBlockMemberKey.Create(member.NodeId, member.MemberId)] = memberAgent;
            }

            if (nodeIdToAgent.Count == 0 && orderedNodes.All(node => node.Kind != AgentflowNodeKind.PublishEvents))
            {
                await DisposeWorkflowResourcesWithoutThrowingAsync(resources).ConfigureAwait(false);
                return null;
            }

            var magenticManagerAgents = new Dictionary<string, AIAgent>(StringComparer.Ordinal);
            foreach (var blockNode in orderedNodes.Where(node => node.Kind == AgentflowNodeKind.MagenticBlock))
            {
                var options = AgentflowDefinitionJson.ReadOptions<MagenticBlockOptions>(blockNode);
                if (options.ManagerModelProviderId is not { } modelProviderId || modelProviderId == Guid.Empty)
                {
                    throw new AgwException(
                        ErrorCodes.InvalidParam,
                        $"{blockNode.Name ?? blockNode.NodeId} needs a manager model."
                    );
                }

                var manager =
                    await _agentRuntimeFactory
                        .CreateMagenticManagerAgentAsync(
                            modelProviderId,
                            options.ManagerInstructions,
                            cancellationToken
                        )
                        .ConfigureAwait(false)
                    ?? throw new AgwException(ErrorCodes.ResourceNotFound, "Magentic manager model is unavailable.");
                resources.Add(new AgentflowAgentLifetime(manager));
                magenticManagerAgents.Add(blockNode.NodeId, manager);
            }

            var summaryContext =
                sessionScope != null
                    ? new AgentflowSummaryContext(_summaryService, sessionScope.ProjectId, sessionScope.ContextId)
                    : null;
            var compilation = _workflowCompiler.Compile(
                agentflow,
                agentflowRevision,
                orderedNodes,
                agentflowEdges,
                agentflowMembers,
                nodeIdToAgent,
                sessionScope,
                executionTraceContext,
                summaryContext,
                magenticManagerAgents,
                workflowPath,
                _services
            );
            if (compilation == null)
            {
                await DisposeWorkflowResourcesWithoutThrowingAsync(resources).ConfigureAwait(false);
                return null;
            }

            var metadata = new AgentflowWorkflowMetadata(
                agentflowNodes
                    .Where(node => node.Kind == AgentflowNodeKind.HumanGate)
                    .ToFrozenDictionary(
                        node => node.NodeId,
                        node => new AgentflowHumanGateNode(
                            node.NodeId,
                            node.Name,
                            AgentflowDefinitionJson.ReadOptions<HumanGateOptions>(node)
                        )
                        {
                            NodePath = AgentflowNodePathRules.Append(null, node.NodeId),
                        },
                        StringComparer.Ordinal
                    ),
                agentflowNodes
                    .Where(node => node.Kind == AgentflowNodeKind.CheckpointMarker)
                    .ToFrozenDictionary(
                        node => AgentflowWorkflowCompiler.GetCheckpointRequestPortId(node.NodeId),
                        node => new CheckpointRequestNode(
                            node.NodeId,
                            AgentflowWorkflowCompiler.ResolveCheckpointName(node)
                        ),
                        StringComparer.Ordinal
                    ),
                compilation.NodeIdsByExecutorId
            )
            {
                FlowRequestNodes = flowRequests.ToFrozenDictionary(StringComparer.Ordinal),
                HasSummaryOutput =
                    sessionScope != null
                    && agentflowNodes.Any(node =>
                        node.Kind == AgentflowNodeKind.Output
                        && node.SummaryModelProviderId.HasValue
                        && AgentflowDefinitionJson.ReadOptions<OutputOptions>(node).EnableSummary
                    ),
            };
            return new AgentflowWorkflowLease(compilation.Workflow, resources, metadata);
        }
        catch
        {
            await DisposeWorkflowResourcesWithoutThrowingAsync(resources).ConfigureAwait(false);
            throw;
        }
    }

    private static void AddNestedRequests(
        Dictionary<string, AgentflowFlowRequestNode> requests,
        string topLevelNodeId,
        string pathSegment,
        AgentflowWorkflowMetadata metadata
    )
    {
        var prefix = AgentflowNodePathRules.EncodeSegment(pathSegment);
        foreach (var (path, request) in metadata.FlowRequestNodes)
            requests.Add($"{prefix}/{path}", request with { NodeId = topLevelNodeId });
    }

    internal async Task<Agentflow?> GetVisibleAgentflowAsync(
        Guid agentflowId,
        CancellationToken cancellationToken = default
    )
    {
        return await _definitions
            .FindVisibleAsync(agentflowId, UserInfoUtil.RequiredUserId, cancellationToken)
            .ConfigureAwait(false);
    }

    private static async ValueTask DisposeWorkflowResourcesWithoutThrowingAsync(IAsyncDisposable resources)
    {
        try
        {
            await resources.DisposeAsync().ConfigureAwait(false);
        }
        catch { }
    }

    private async Task<Guid> ResolveProjectConversationIdAsync(
        Guid projectId,
        string contextId,
        CancellationToken cancellationToken
    )
    {
        if (_sessionStateStore == null)
        {
            return Guid.Empty;
        }

        return await _sessionStateStore
                .ResolveProjectConversationIdAsync(projectId, contextId, cancellationToken)
                .ConfigureAwait(false)
            ?? Guid.Empty;
    }

    private async Task<Guid?> ResolveProjectIdAsync(Guid projectId, CancellationToken cancellationToken)
    {
        if (
            projectId != Guid.Empty
            && projectId != ProjectDefaults.DefaultBuiltInId
            && projectId != ProjectDefaults.A2AId
        )
        {
            return projectId;
        }

        return projectId == ProjectDefaults.A2AId
            ? await _projectDefaults.ResolveA2AProjectIdAsync(cancellationToken).ConfigureAwait(false)
            : await _projectDefaults.ResolveDefaultProjectIdAsync(cancellationToken).ConfigureAwait(false);
    }
}

/// <summary>
/// 一个 Agentflow Turn 使用的定义、节点会话范围与节点执行追踪数据。
/// The definition, node session scope and node execution trace data of one Agentflow turn.
/// </summary>
internal sealed record AgentflowTurnResources(
    Agentflow Agentflow,
    AgentflowAgentSessionScope SessionScope,
    AgentflowExecutionTraceContext TraceContext
)
{
    public required AgentflowRevisionSnapshot Snapshot { get; init; }
}
