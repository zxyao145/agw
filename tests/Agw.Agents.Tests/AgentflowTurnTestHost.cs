using System.Runtime.CompilerServices;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Contracts.Messages;
using Agw.Agents.Execution.Agentflows.Context;
using Agw.Agents.Execution.Agentflows.Runtime;
using Agw.Agents.Execution.Agentflows.Turns;
using Agw.Agents.Execution.Agentflows.Workflows;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.HumanInteraction.InProcess;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Runtimes;
using Agw.Agents.Execution.Runtimes.Durable.Contracts;
using Agw.Agents.Execution.Turns;
using Agw.Shared.Runtime;
using Microsoft.Extensions.Logging.Abstractions;

namespace Agw.Agents.Tests;

/// <summary>
/// 用真实的 AgentflowRuntimeFactory 与 AgentflowTurnExecutor 执行 Agentflow Turn；作用域与决定来源按进程内协调器的方式建立，用户沿用当前身份。
/// Runs Agentflow turns with the real AgentflowRuntimeFactory and AgentflowTurnExecutor; the scope and decision source follow the in-process coordinator and the user comes from the current identity.
/// </summary>
internal sealed class AgentflowTurnTestHost
{
    internal static AgentflowRevisionSnapshot FirstRevision { get; } = new(1, []);

    public AgentflowTurnTestHost(AgentflowRuntimeFactory factory, AgentflowTurnExecutor executor)
    {
        Factory = factory;
        Executor = executor;
    }

    public AgentflowRuntimeFactory Factory { get; }

    public AgentflowTurnExecutor Executor { get; }

    /// <summary>
    /// 最近一次 Turn 的执行作用域，用于读取 TurnExecutor 报告的结局。
    /// The execution scope of the most recent turn, used to read the outcome reported by the TurnExecutor.
    /// </summary>
    public ExecutionScope? LastScope { get; private set; }

    /// <summary>
    /// 执行一个交互式 Turn；决定来源为空时交互请求报告为不可用。
    /// Runs one interactive turn; with no decision source, interaction requests are reported as unavailable.
    /// </summary>
    public async IAsyncEnumerable<AgwMessage> ExecuteStreamingAsync(
        Guid agentflowId,
        string input,
        [EnumeratorCancellation] CancellationToken cancellationToken = default,
        Guid? projectId = null,
        string? contextId = null,
        Guid? taskId = null,
        IInteractionHandler? interactionHandler = null,
        IReadOnlyDictionary<string, string>? environmentVariables = null,
        Guid? conversationId = null,
        AgentflowRevisionSnapshot? snapshot = null,
        bool resultOnly = false
    )
    {
        var task = CreateTask(projectId, contextId, taskId, conversationId);
        await using var runtime = AgentflowRuntimeFactory.CreateRuntime(
            agentflowId,
            task,
            new ExecutionSettings(
                task.ProjectId,
                task.ProjectConversationId,
                environmentVariables,
                resultOnly: resultOnly
            ),
            deferHumanInteractions: false
        );
        await foreach (
            var message in RunAsync(
                runtime,
                new TurnInput(AgentflowRuntimeFactory.CreateUserInput(input))
                {
                    AgentflowSnapshot = snapshot ?? FirstRevision,
                },
                interactionHandler,
                cancellationToken
            )
        )
        {
            yield return message;
        }
    }

    /// <summary>
    /// 按无人值守规则执行一个 Turn 并收集消息流：工具审批按权限自动决定，其余人工请求使执行失败。
    /// Runs one turn under the unattended rules and collects the message stream: tool approvals follow the permission mode and other human requests fail the execution.
    /// </summary>
    public async Task<IReadOnlyList<AgwMessage>> ExecuteAsync(
        Guid agentflowId,
        Guid taskId,
        string input,
        CancellationToken cancellationToken = default,
        Guid? projectId = null,
        string? contextId = null
    )
    {
        var task = CreateTask(projectId, contextId, taskId, conversationId: null);
        var parent = ExecutionScope.Current;
        var settings = new ExecutionSettings(
            task.ProjectId,
            task.ProjectConversationId,
            humanInteractionPolicy: HumanInteractionPolicy.Reject
        ).WithPermissionSnapshot(parent?.Context.PermissionMode, parent?.Context.PermissionVersion ?? 0);
        await using var runtime = AgentflowRuntimeFactory.CreateRuntime(
            agentflowId,
            task,
            settings,
            deferHumanInteractions: true
        );
        var messages = new List<AgwMessage>();
        await foreach (
            var message in RunAsync(
                runtime,
                new TurnInput(AgentflowRuntimeFactory.CreateUserInput(input)) { AgentflowSnapshot = FirstRevision },
                new UnattendedInteractionHandler(),
                cancellationToken
            )
        )
        {
            messages.Add(message);
        }
        return messages;
    }

    public async IAsyncEnumerable<AgwMessage> RunAsync(
        AgentflowRuntime runtime,
        TurnInput input,
        IInteractionHandler? interactionHandler,
        [EnumeratorCancellation] CancellationToken cancellationToken,
        Guid? turnId = null
    )
    {
        var scope = CreateExecutionScope(runtime, turnId);
        if (interactionHandler != null && scope.Output is InteractionTestSink sink)
        {
            sink.OnWrite = async (message, token) =>
            {
                if (
                    message.AdditionalProperties?.GetValueOrDefault("type") is not string type
                    || type != AgwMessageTypes.InteractionRequest
                )
                    return;

                var request = InteractionTestData.Read(message);
                var resolution = await interactionHandler.ResolveAsync(request, token).ConfigureAwait(false);
                if (resolution is InteractionResolution.Resolved resolved)
                {
                    var result = await scope
                        .Interactions.TryResolveAsync(resolved.Response, token)
                        .ConfigureAwait(false);
                    if (result == null)
                        throw new InvalidOperationException(
                            $"The interaction '{request.InteractionId}' was not pending."
                        );
                }
            };
        }
        scope.BindInteractions(
            interactionHandler,
            interactionHandler as IHumanInteractionChannel,
            interactionHandler?.Requests
        );
        LastScope = scope;
        await foreach (var message in scope.RunStreaming(Executor.RunAsync(scope, runtime, input, cancellationToken)))
        {
            yield return message;
        }
    }

    public Task<DurableExecutionSegmentResult> ExecuteDurableSegmentInScopeAsync(
        DurableExecutionManifest manifest,
        DurableExecutionSegmentInput input,
        IExecutionMessageSink sink,
        CancellationToken cancellationToken
    ) => Executor.ExecuteDurableSegmentInScopeAsync(manifest, input, sink, cancellationToken);

    public Task<AgentflowWorkflowLease?> CreateAiWorkflow(
        Guid agentflowId,
        AgentflowRevisionSnapshot snapshot,
        CancellationToken cancellationToken = default
    ) => CreateAiWorkflowAsync(agentflowId, snapshot, cancellationToken);

    private async Task<AgentflowWorkflowLease?> CreateAiWorkflowAsync(
        Guid agentflowId,
        AgentflowRevisionSnapshot snapshot,
        CancellationToken cancellationToken
    )
    {
        var task = CreateTask(null, null, null, null);
        await using var runtime = AgentflowRuntimeFactory.CreateRuntime(
            agentflowId,
            task,
            new ExecutionSettings(task.ProjectId, task.ProjectConversationId),
            deferHumanInteractions: false
        );
        var scope = CreateExecutionScope(runtime);
        using var pushed = scope.Push();
        var resources = await Factory
            .PrepareTurnAsync(runtime, scope, snapshot, cancellationToken)
            .ConfigureAwait(false);
        return await Factory
            .CreateAiWorkflow(
                resources.Agentflow,
                snapshot.RootRevision,
                snapshot,
                cancellationToken,
                resources.SessionScope,
                resources.TraceContext,
                runtime.Settings.EnvironmentVariables,
                runtime.DeferHumanInteractions,
                extensionPins: runtime.Settings.ExtensionPins,
                acceptedExtensionCapabilities: runtime.Settings.ExtensionCapabilityLease,
                extensionIds: runtime.Settings.ExtensionIds
            )
            .ConfigureAwait(false);
    }

    private static ExecutionScope CreateExecutionScope(AgentflowRuntime runtime, Guid? turnId = null)
    {
        var parent = ExecutionScope.Current;
        var context = new AgentExecutionContext
        {
            UserId = UserInfoUtil.RequiredUserId,
            ProjectId = runtime.Task.ProjectId,
            ProjectConversationId = runtime.Task.ProjectConversationId,
            ContextId = runtime.Task.ContextId,
            Generation = runtime.Task.Generation,
            WorkspaceSnapshot = new ProjectWorkspaceSnapshot(Directory.GetCurrentDirectory(), [], "fingerprint"),
            TurnId = turnId ?? Guid.CreateVersion7(),
            TurnTargetId = runtime.AgentflowId,
            RuntimeType = AgentRuntimeType.Agentflow,
            PermissionMode = parent?.Context.PermissionMode,
            PermissionVersion = parent?.Context.PermissionVersion ?? 0,
            Provider = ExecutionProvider.InProcess,
        };
        var output = new InteractionTestSink();
        var interactions = new InMemoryPendingInteractionSet(context.PermissionMode, requestOutput: output);
        var scope = ExecutionScope.Create(context, runtime.Task.TaskId, output, interactions);
        scope.Executions = new AgentExecutionRegistry(NullLogger<AgentExecutionRegistry>.Instance)
        {
            MaxPending = SteerExecutionOptions.DefaultMaxPendingPerTurn,
        };
        return scope;
    }

    private static AgentExecutionTask CreateTask(
        Guid? projectId,
        string? contextId,
        Guid? taskId,
        Guid? conversationId
    ) =>
        new()
        {
            TaskId = taskId ?? Guid.CreateVersion7(),
            ProjectId = projectId ?? Guid.Empty,
            ProjectConversationId = conversationId ?? Guid.Empty,
            ContextId = ContextIdUtil.ResolveContextId(contextId),
            Generation = ExecutionScope.Current?.Generation ?? 0,
        };
}
