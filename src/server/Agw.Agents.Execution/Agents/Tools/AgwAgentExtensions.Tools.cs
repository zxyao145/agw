using Agw.Agents.Execution.Agents.Composition;
using Agw.Agents.Execution.Agents.Context.Conversation;
using Agw.Agents.Execution.Agents.Context.PlanMode;
using Agw.Agents.Execution.Agents.History;
using Agw.Agents.Execution.Agents.Middleware.History;
using Agw.Agents.Execution.Agents.Middleware.ModelInput;
using Agw.Agents.Execution.Agents.Middleware.Telemetry;
using Agw.Agents.Execution.Agents.Middleware.ToolFeedback;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.HumanInteraction;
using Agw.Agents.Execution.HumanInteraction.Infrastructure.Maf;
using Agw.Agents.Execution.Steering;
using Agw.Shared.Diagnostics;
using Agw.Tools.HumanInteraction;
using Agw.Tools.Impl.ToolBlocks.Todo;
using Microsoft.Agents.AI;
using Microsoft.Agents.AI.Compaction;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Agents.Tools;

public static class AgwAgentExtensions
{
    /// <summary>将 ChatClient 与准备好的 Tool、Provider 等能力组合为可运行的 Agw Agent。</summary>
    /// <remarks>
    /// 先创建 Agent 配置，再配置 ChatClient Pipeline 和 Agent Pipeline。
    /// ChatClient Pipeline 处理 Model 请求和 Tool 调用；Agent Pipeline 处理自动继续执行、状态通知及审批。
    /// Tool 是否需要审批已在创建时声明；这里使用 MAF（Agent SDK）处理审批和批准后的继续执行。
    /// 此方法不发送 Model 请求。创建的 ChatClient 由 capabilities 负责释放。
    /// </remarks>
    public static AIAgent AsAgwAgent(
        this IChatClient chatClient,
        ResolvedAgentDefinition definition,
        AgentCapabilityComposition capabilities,
        ILoggerFactory loggerFactory,
        IServiceProvider services
    )
    {
        ArgumentNullException.ThrowIfNull(chatClient);
        ArgumentNullException.ThrowIfNull(definition);
        ArgumentNullException.ThrowIfNull(capabilities);
        ArgumentNullException.ThrowIfNull(loggerFactory);
        ArgumentNullException.ThrowIfNull(services);

        // 查找管理 Plan / Execute 状态的 Provider；GetService 也能找到被其他 Provider 包装的实例。
        var modeProvider = capabilities
            .ContextProviders.Select(static provider => provider.GetService<AgentModeProvider>())
            .FirstOrDefault(static provider => provider != null);
        var agentOptions = CreateAgentOptions(definition, capabilities, modeProvider, loggerFactory);

        // 启用 Compaction（缩短发送给 Model 的历史内容）时，用 tracker 记录本次 Run 已加入的 Context，避免重复添加。
        var functionLoopContextTracker =
            definition.CompactionProvider == null ? null : new FunctionLoopContextTracker();
        var configuredChatClient = BuildChatClient(
            chatClient,
            definition,
            capabilities,
            functionLoopContextTracker,
            loggerFactory,
            services
        );
        capabilities.AddResource(configuredChatClient);
        var innerAgent = configuredChatClient.AsAIAgent(agentOptions, loggerFactory, services);

        // 配置 Agent Pipeline，并让整个 Run 共用 tracker；下一次 Run 使用独立的记录。
        var agent = BuildAgentPipeline(innerAgent, definition, capabilities, modeProvider, loggerFactory, services);
        return functionLoopContextTracker == null
            ? agent
            : new FunctionLoopContextScopeAgent(agent, functionLoopContextTracker);
    }

    /// <summary>
    /// 创建 ChatClientAgentOptions，并将 Plan 检查安排在 Tool Provider 之后。
    /// 运行时先由 Provider 生成 Tool，再检查哪些 Tool 允许在 Plan 模式使用。
    /// </summary>
    private static ChatClientAgentOptions CreateAgentOptions(
        ResolvedAgentDefinition definition,
        AgentCapabilityComposition capabilities,
        AgentModeProvider? modeProvider,
        ILoggerFactory loggerFactory
    )
    {
        var chatOptions = new ChatOptions
        {
            ModelId = definition.ModelId,
            Instructions = AgentRuntimeFactoryUtil.BuildInstructions(definition.SystemPrompt),
            Tools = capabilities.Tools.Count == 0 ? null : capabilities.Tools.ToList(),
            MaxOutputTokens = definition.MaxOutputTokens,
            Reasoning = definition.ReasoningEffort is { } effort ? new ReasoningOptions { Effort = effort } : null,
            // 配置了 Response Schema 时启用结构化输出；未配置时保持现有行为。
            ResponseFormat = definition.ResponseFormat,
        };
        // 在所有 Provider 生成 Tool 后添加 Plan 模式的执行检查。
        // Adds the Plan mode execution checks after all providers have supplied their tools.
        var contextProviders = capabilities.ContextProviders.ToList();
        if (modeProvider != null)
        {
            contextProviders.Add(
                new PlanModeToolGuardProvider(
                    modeProvider,
                    capabilities.PlanModeAllowedToolNames,
                    loggerFactory.CreateLogger<PlanModeToolGuardProvider>()
                )
            );
        }

        var usesLocalHistory = definition.ChatHistoryProvider is AgwChatHistoryProvider;
        return new ChatClientAgentOptions
        {
            // Agent 的标识和展示信息。
            Id = definition.Id,
            Name = definition.Name,
            Description = definition.Description,
            // 设置 Model 参数、历史读写方式，以及运行时提供 Context 和 Tool 的 Provider。
            ChatOptions = chatOptions,
            ChatHistoryProvider = definition.ChatHistoryProvider,
            AIContextProviders = contextProviders,
            // 使用 BuildChatClient 配置好的 Pipeline，避免 SDK 再次添加默认 Middleware。
            UseProvidedChatClientAsIs = true,
            // 每次 Model 请求后保存历史，保留 Run 的中间进度；需要配合下方的 UsePerServiceCallChatHistoryPersistence。
            RequirePerServiceCallChatHistoryPersistence = true,
            // Agw 依赖每次请求的历史回调来推进 Step，遇到远程历史冲突时立即终止。
            // Agw advances Steps through per-call history callbacks, so fail on a remote history conflict.
            WarnOnChatHistoryProviderConflict = true,
            ThrowOnChatHistoryProviderConflict = usesLocalHistory,
            ClearOnChatHistoryProviderConflict = !usesLocalHistory,
        };
    }

    /// <summary>配置 ChatClient Pipeline，处理 Model 请求、Tool 调用、审批和历史消息。</summary>
    private static IChatClient BuildChatClient(
        IChatClient chatClient,
        ResolvedAgentDefinition definition,
        AgentCapabilityComposition capabilities,
        FunctionLoopContextTracker? functionLoopContextTracker,
        ILoggerFactory loggerFactory,
        IServiceProvider services
    )
    {
        // 请求按注册顺序处理，响应按相反顺序返回。
        // Requests follow registration order and responses travel in reverse.
        var chatClientBuilder = chatClient.AsBuilder();
        ConfigureToolInvocationPipeline(chatClientBuilder, definition, loggerFactory, services);
        // 复制 Function Loop 使用的消息，避免历史处理修改原始内容；批准后继续执行时，跳过已添加的 Context。
        if (functionLoopContextTracker != null)
        {
            chatClientBuilder.Use(innerClient => new FunctionLoopMessageIsolationChatClient(
                innerClient,
                functionLoopContextTracker
            ));
        }

        chatClientBuilder.Use(static innerClient => new ToolOrderingChatClient(innerClient));

        // 每次请求 Model 前处理历史，包括加入新消息、整理顺序、保存进度和 Compaction。
        var history = definition.ChatHistoryProvider as AgwChatHistoryProvider;
        if (history is { TracksSteps: true })
            chatClientBuilder.Use(inner => new ModelCallScopeChatClient(
                inner,
                history,
                loggerFactory.CreateLogger<ModelCallScopeChatClient>()
            ));
        ConfigureHistoryPipeline(chatClientBuilder, definition, loggerFactory);
        if (
            definition.AgentsMd != null
            || capabilities.ConversationContextSources.Count > 0
            || capabilities.ContextAttachmentSources.Count > 0
        )
        {
            chatClientBuilder.Use(innerClient => new ConversationContextChatClient(
                innerClient,
                capabilities.ConversationContextSources,
                capabilities.ContextAttachmentSources,
                history,
                definition.AgentsMd
            ));
        }

        // 移除空消息和已处理的 Function 审批响应，避免发送 Model 无法接收的内容；MCP 审批响应仍保留。
        chatClientBuilder.Use(static innerClient => new ModelInputFilteringChatClient(innerClient));
        if (history is { TracksSteps: true })
            chatClientBuilder.Use(inner => new ModelCallDispatchChatClient(inner, history));
        // 模型调用的 chat span 是当前 Step span 的子 span；EnableSensitiveData 决定是否记录请求和响应内容。
        // The model call's chat span is a child of the current step span; EnableSensitiveData decides whether request and response content is recorded.
        chatClientBuilder.Use(static innerClient => new StepActivityChatClient(innerClient));
        chatClientBuilder.UseOpenTelemetry(
            sourceName: AgwTelemetry.GenAISourceName,
            configure: options => options.EnableSensitiveData = definition.CaptureMessageContent
        );
        chatClientBuilder.Use(static innerClient => new ReasoningEffortActivityChatClient(innerClient));

        return chatClientBuilder.Build(services);
    }

    private static void ConfigureToolInvocationPipeline(
        ChatClientBuilder builder,
        ResolvedAgentDefinition definition,
        ILoggerFactory loggerFactory,
        IServiceProvider services
    )
    {
        var toolInvocationExceptionHandler = new ToolInvocationExceptionHandler(
            loggerFactory.CreateLogger<ToolInvocationExceptionHandler>(),
            definition.CaptureMessageContent,
            definition.AgentsMd
        );
        builder
            // 将批准绑定到原始调用，保留同一批次中无需审批的调用。
            // Binds approvals to their original calls and preserves calls that need no approval in the same batch.
            .UseApprovalResponseBinding(loggerFactory)
            .UseApprovalNotRequiredFunctionBypassing()
            // 用户输入请求在 FullAccess 下也等待用户响应。
            // User input requests wait for a user response even under FullAccess.
            .Use(inner => new HumanInteractionDescriptionChatClient(
                inner,
                services.GetService(typeof(IHumanInteractionContextAccessor)) as IHumanInteractionContextAccessor
            ))
            // FunctionInvoker 将 Tool 异常转换为模型可以接收的错误结果。
            // The function invoker converts tool exceptions into error results for the model.
            .UseFunctionInvocation(
                loggerFactory,
                functionInvokingClient =>
                    functionInvokingClient.FunctionInvoker = toolInvocationExceptionHandler.InvokeAsync
            )
            // FunctionInvoker 创建工具 span；FunctionInvokingChatClient 取不到 ActivitySource，不再重复创建。
            // The function invoker creates tool spans; FunctionInvokingChatClient gets no ActivitySource and creates none.
            .Use(static inner => new FunctionInvocationTelemetryBoundaryChatClient(inner));
    }

    /// <summary>
    /// 配置每次 Model 请求的历史处理，包括加入新消息、保存记录和 Compaction。
    /// </summary>
    private static void ConfigureHistoryPipeline(
        ChatClientBuilder chatClientBuilder,
        ResolvedAgentDefinition definition,
        ILoggerFactory loggerFactory
    )
    {
        var compactionStateKey = definition.CompactionProvider is CompactionProvider compactionProvider
            ? compactionProvider.StateKeys.SingleOrDefault()
            : null;
        chatClientBuilder
            // 把用户在 Turn 运行期间提交的 Steer 追加到本次请求末尾，随工具结果一起整理并保存到历史。
            // Appends the Steer inputs the user submitted while the turn runs to the end of this request, organized and saved to history with the tool results.
            .Use(static innerClient => new SteerInjectionChatClient(innerClient))
            // 将执行期间追加的消息加入本次请求，一起整理并保存到历史。
            .UseMessageInjection();
        // 在加载历史之前识别本轮输入和 Steer 中的文件引用。
        // Resolve mentions in current inputs and steers before loading conversation history.
        if (definition.AgentsMd is { } instructions)
        {
            chatClientBuilder.Use(
                async (messages, options, next, token) =>
                {
                    var inputs = messages as IReadOnlyList<ChatMessage> ?? messages.ToArray();
                    await instructions.DiscoverInputAsync(inputs, token).ConfigureAwait(false);
                    await next(inputs, options, token).ConfigureAwait(false);
                }
            );
        }
        chatClientBuilder
            // 保存前先整理消息顺序，让 Tool 调用和对应结果相邻。
            .Use(static innerClient => new FunctionResultOrderingChatClient(innerClient))
            // 每次 Model 请求前加载历史，请求成功后保存新消息，保留 Function Loop 的中间进度。
            .UsePerServiceCallChatHistoryPersistence()
            // 加载历史后再次整理顺序，处理本次 Tool 结果对应历史中某次调用的情况。
            .Use(static innerClient => new FunctionResultOrderingChatClient(innerClient));
        if (definition.CompactionProvider != null)
        {
            chatClientBuilder
                // 临时调整 Session 信息，避免 SDK 把本地历史误认为由 Model 服务管理而跳过 Compaction；结束后恢复。
                .Use(innerClient => new LocalHistoryCompactionScopeChatClient(
                    innerClient,
                    compactionStateKey,
                    loggerFactory.CreateLogger<LocalHistoryCompactionScopeChatClient>()
                ))
                // 每次请求 Model 前，由 Compaction Provider 决定是否需要缩短历史内容。
                .UseAIContextProviders(definition.CompactionProvider);
        }
    }

    /// <summary>配置 Agent Pipeline，处理自动继续执行、状态通知和审批。</summary>
    private static AIAgent BuildAgentPipeline(
        AIAgent innerAgent,
        ResolvedAgentDefinition definition,
        AgentCapabilityComposition capabilities,
        AgentModeProvider? modeProvider,
        ILoggerFactory loggerFactory,
        IServiceProvider services
    )
    {
        var agentBuilder = innerAgent.AsBuilder();
        if (capabilities.LoopEvaluators.Count > 0)
        {
            // LoopEvaluator 判断 Agent 是否需要继续执行；LoopAgent 最多允许 10 次迭代。
            agentBuilder.Use(
                (inner, _) =>
                    new LoopAgent(
                        inner,
                        capabilities.LoopEvaluators,
                        new LoopAgentOptions { MaxIterations = 10 },
                        loggerFactory
                    )
            );
        }

        ConfigureToolFeedback(agentBuilder, capabilities, modeProvider, definition.AgentsMd != null);

        var interactions =
            services.GetService(typeof(HumanInteractionContextAccessor)) as HumanInteractionContextAccessor;
        // 维护完整审批批次：按权限快照与有效授权自动决定工具审批，其余请求作为一个批次交给 TurnExecutor 或 Workflow。
        agentBuilder.Use((inner, _) => new MafApprovalBatchAgent(inner, interactions, capabilities.AutoApprovalRules));
        // 按本轮权限快照同步授权，并记录已经过批次校验的可复用授权。
        agentBuilder.Use((inner, _) => new MafApprovalGrantAgent(inner, interactions));
        return agentBuilder.Build(services);
    }

    /// <summary>向客户端发送 Todo、Mode 的最新状态和 Tool 相关提示。</summary>
    private static void ConfigureToolFeedback(
        AIAgentBuilder agentBuilder,
        AgentCapabilityComposition capabilities,
        AgentModeProvider? modeProvider,
        bool hasProjectInstructions
    )
    {
        // 用 GetService 查找 AgwTodoProvider，即使它被其他 Provider 包装也能找到。
        var todoProvider = capabilities
            .ContextProviders.Select(static provider => provider.GetService<AgwTodoProvider>())
            .FirstOrDefault(static provider => provider != null);
        if (
            hasProjectInstructions
            || todoProvider != null
            || modeProvider != null
            || capabilities.ToolWarnings.Count > 0
            || capabilities.ToolInvocationWarnings.Count > 0
        )
        {
            var feedback = new ToolFeedbackMiddleware(
                todoProvider,
                modeProvider,
                capabilities.ToolWarnings,
                capabilities.ToolInvocationWarnings
            );
            agentBuilder.Use(runFunc: feedback.RunAsync, runStreamingFunc: feedback.RunStreamingAsync);
        }
    }
}
