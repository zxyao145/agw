using Agw.Agents.Application.Persistence;
using Agw.Agents.Contracts.Catalog;
using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Agents.Execution.Agentflows.Publishing;
using Agw.Agents.Execution.Agentflows.Runtime;
using Agw.Agents.Execution.Agentflows.Turns;
using Agw.Agents.Execution.Agentflows.Workflows;
using Agw.Agents.Execution.Agents.Composition;
using Agw.Agents.Execution.Agents.Context.Workspace;
using Agw.Agents.Execution.Agents.ExternalAgents.Codex;
using Agw.Agents.Execution.Agents.History;
using Agw.Agents.Execution.Agents.Middleware.Telemetry;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Agents.Sessions;
using Agw.Agents.Execution.Agents.Turns;
using Agw.Agents.Execution.Commands;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.Diagnostics;
using Agw.Agents.Execution.HumanInteraction;
using Agw.Agents.Execution.Inbound.Connections;
using Agw.Agents.Execution.Inbound.Facades;
using Agw.Agents.Execution.Inbound.SignalR;
using Agw.Agents.Execution.Messaging.Durable;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Outbound.SignalR;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Runtimes.Durable;
using Agw.Agents.Execution.Runtimes.InProcess;
using Agw.Agents.Execution.Summaries;
using Agw.Agents.Execution.Turns;
using Agw.Files.Abstracts;
using Agw.Shared.Diagnostics;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using StackExchange.Redis;

namespace Agw.Agents.Execution;

/// <summary>
/// 注册 Agent 执行运行时与其传输边界。
/// </summary>
public static class DependencyInjection
{
    public sealed record RegistrationOptions(
        bool AddExecutionTransport = true,
        bool AddDistributedWorker = true,
        bool AddRuntime = true
    );

    public static IServiceCollection AddDatabaseExecutionTraceCollection(this IServiceCollection services)
    {
        services.AddMetrics();
        services.TryAddSingleton(TimeProvider.System);
        return services.AddHostedService<ExecutionTraceActivityCollector>();
    }

    public static IServiceCollection AddExtensionCapabilities(this IServiceCollection services)
    {
        services.AddSingleton<
            Agents.Composition.IExtensionCapabilityCatalog,
            Agents.Composition.ExtensionCapabilityCatalog
        >();
        services.AddScoped<
            Agents.Composition.IExtensionExecutionSelectionResolver,
            Agents.Composition.ExtensionExecutionSelectionResolver
        >();
        return services;
    }

    /// <summary>
    /// 根据配置注册 InProcess 或 Distributed execution 实现。
    /// </summary>
    public static IServiceCollection AddAgentExecution(
        this IServiceCollection services,
        IConfiguration configuration,
        RegistrationOptions? registrationOptions = null
    )
    {
        registrationOptions ??= new RegistrationOptions();
        var executionOptions =
            configuration.GetSection(ExecutionRuntimeOptions.SectionName).Get<ExecutionRuntimeOptions>()
            ?? new ExecutionRuntimeOptions();
        // 模块注册和执行服务共享启动时的配置。
        // Module registration and execution services share the startup settings.
        var runtimeOptions = Options.Create(executionOptions);
        services.AddSingleton(runtimeOptions);
        services.AddSingleton<IOptions<ExecutionProviderOptions>>(runtimeOptions);
        services.AddSingleton(
            Options.Create(
                configuration.GetSection(AgwTelemetryOptions.SectionName).Get<AgwTelemetryOptions>()
                    ?? new AgwTelemetryOptions()
            )
        );
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddScoped<ICodexImagePathReader, CodexImagePathReader>();
        services.AddSingleton<IAgentExecutionContextAccessor, AgentExecutionContextAccessor>();
        services.AddScoped<IAgentflowMermaidProvider, AgentflowMermaidProvider>();
        services.AddScoped<IAgentflowRevisionUsageReader, AgentflowRevisionUsageReader>();
        services.AddSingleton<AgentflowCheckpointStore>();
        services.AddScoped<AgentflowCheckpointRestorePlanBuilder>();
        services.AddSingleton<OllamaChatClientFactory>();
        services.AddScoped<ISummaryChatClientFactory, SummaryChatClientFactory>();
        services.AddScoped<IModelResponseGenerator, ModelResponseGenerator>();
        services.AddScoped<IRepositoryCommitMessageGenerator, RepositoryCommitMessageGenerator>();
        if (!registrationOptions.AddRuntime && executionOptions.Provider != ExecutionProvider.Distributed)
            throw new AgwException(
                ErrorCodes.DurableExecutionUnavailable,
                "A submission-only Host requires Distributed execution."
            );
        if (registrationOptions.AddRuntime)
        {
            services.AddSingleton<IAgentInstructionsSource, ProjectInstructionsSource>();
            services.AddScoped<AgentflowRuntimeFactory>();
            services.AddScoped<AgentflowCheckpointSupport>();
            services.AddScoped<AgentflowTurnExecutor>();
            services.TryAddSingleton(TimeProvider.System);
            services.AddSingleton<HistorySessionState>();
            services.AddSingleton<IProviderSessionState>(serviceProvider =>
                serviceProvider.GetRequiredService<HistorySessionState>()
            );
            services.AddSingleton<IConversationHistoryWriter, ConversationHistoryWriter>();
            services.AddScoped<AgentSessionStateStore>();
            services.AddScoped<IAgentflowNodeModeRequestStore, AgentflowNodeModeRequestStore>();
            services.AddScoped(provider =>
                ActivatorUtilities.CreateInstance<AgentCapabilityComposer>(
                    provider,
                    provider.GetRequiredService<IExtensionCapabilityCatalog>()
                )
            );
            services.AddScoped<AgentTurnExecutor>();
            services.AddScoped<ExternalProviderSessionBindings>();
            services.AddScoped<AgentRuntimeConfiguration>();
            services.AddScoped(serviceProvider =>
                ActivatorUtilities.CreateInstance<AgentRuntimeFactory>(serviceProvider)
            );
            services.AddScoped<IAgentRuntimeFactory>(serviceProvider =>
                serviceProvider.GetRequiredService<AgentRuntimeFactory>()
            );
            if (executionOptions.Provider == ExecutionProvider.InProcess)
                services.AddScoped<InProcessExecutionCoordinatorFactory>();
        }
        services.AddSingleton<TurnBroadcastRegistry>();
        services.AddSingleton<InProcessTurnRegistry>();
        services.AddSingleton<Agw.Agents.Contracts.Execution.IInProcessExtensionExecutionUsage>(provider =>
            provider.GetRequiredService<InProcessTurnRegistry>()
        );
        services.AddSingleton<QuestionDispatcher>();
        services.AddScoped<IQuestionResponseFacade, QuestionResponseFacade>();
        if (executionOptions.Provider == ExecutionProvider.InProcess)
            services.AddSingleton<ITurnOutputSource, InProcessTurnOutputSource>();
        services.AddScoped(provider =>
            ActivatorUtilities.CreateInstance<TurnAcceptanceService>(
                provider,
                provider.GetRequiredService<IExtensionCapabilityCatalog>(),
                provider.GetRequiredService<IExtensionExecutionSelectionResolver>()
            )
        );
        services.AddScoped<AgentExecutionFacade>();
        services.AddScoped<IAgentExecutionFacade>(provider => provider.GetRequiredService<AgentExecutionFacade>());
        services.AddScoped<IDurableAgentExecutionFacade>(provider =>
            provider.GetRequiredService<AgentExecutionFacade>()
        );
        services.AddScoped<IBackgroundExecutionFacade, BackgroundExecutionFacade>();
        services.AddSingleton<BackgroundExecutionHost>();
        services.AddHostedService(provider => provider.GetRequiredService<BackgroundExecutionHost>());
        if (registrationOptions.AddRuntime)
        {
            services.AddScoped<IAgentTurnSummaryService, AgentTurnSummaryService>();
            services.AddScoped<AgentflowPublishEventsModelGenerator>();
            if (registrationOptions.AddExecutionTransport)
            {
                services.AddSingleton<IConversationGroupFactory, SignalRConversationGroupFactory>();
                services.AddSingleton(provider => new ConversationBroadcastRegistry(
                    provider.GetRequiredService<IServiceScopeFactory>(),
                    provider.GetRequiredService<IConversationGroupFactory>(),
                    provider.GetRequiredService<ITurnOutputSource>(),
                    provider.GetRequiredService<ILoggerFactory>(),
                    waitForDiscovery: executionOptions.Provider == ExecutionProvider.Distributed
                ));
                services.AddExecutionCommands();
                services.AddScoped<ExecutionCommandDispatcher>();
                services.AddScoped<ExecutionConnectionContextFactory>();
                services.AddSingleton<ExecutionConnectionRegistry>();
            }
            services.AddScoped<ExecutionContextFactory>();
            services.AddSingleton<HumanInteractionContextAccessor>();
            services.AddSingleton<IHumanInteractionContextAccessor>(serviceProvider =>
                serviceProvider.GetRequiredService<HumanInteractionContextAccessor>()
            );
            services.AddSingleton<AgentTelemetryMiddleware>();
        }

        if (executionOptions.Provider == ExecutionProvider.Distributed)
        {
            ValidateDistributedConfiguration(configuration, executionOptions);
            services.AddScoped<DurableExecutionStore>();
            services.AddScoped<DurableSteerStore>();
            services.AddScoped<DurableExecutionInstanceStore>();
            services.AddSingleton<DurableWorkerIdentity>();
            services.AddSingleton<DurableExecutionEventLog>();
            AddEventProjection(services, executionOptions);
            services.AddSingleton<DurableExecutionCoordinator>();
            services.AddSingleton<ITurnOutputSource, DurableTurnOutputSource>();
            if (
                registrationOptions.AddRuntime
                && (registrationOptions.AddExecutionTransport || registrationOptions.AddDistributedWorker)
            )
            {
                services.AddSingleton<DurableExecutionChangeMonitor>();
                services.AddHostedService(provider => provider.GetRequiredService<DurableExecutionChangeMonitor>());
            }
            if (registrationOptions.AddRuntime && registrationOptions.AddExecutionTransport)
                services.AddHostedService<ConversationTurnDiscoveryService>();
            if (registrationOptions.AddRuntime && registrationOptions.AddDistributedWorker)
            {
                services.AddSingleton<DurableSegmentScheduler>();
                services.AddHostedService<DistributedExecutionWorker>();
            }
        }

        return services;
    }

    /// <summary>
    /// 事件提供方为 Redis 时注册 PostgreSQL 已提交事件的 Redis 投影。
    /// Registers the Redis projection of events committed in PostgreSQL when the event provider is Redis.
    /// </summary>
    private static void AddEventProjection(IServiceCollection services, ExecutionRuntimeOptions options)
    {
        if (options.Distributed.EventStream.Provider != ExecutionEventStreamProvider.Redis)
        {
            return;
        }

        services.AddSingleton<IConnectionMultiplexer>(_ =>
        {
            var redisOptions = ConfigurationOptions.Parse(options.Distributed.EventStream.Redis.ConnectionString);
            redisOptions.AbortOnConnectFail = false;
            return ConnectionMultiplexer.Connect(redisOptions);
        });
        services.AddSingleton<RedisExecutionEventProjection>();
    }

    /// <summary>
    /// 在应用启动阶段验证 distributed execution 依赖，避免请求运行后才暴露不完整配置。
    /// </summary>
    private static void ValidateDistributedConfiguration(IConfiguration configuration, ExecutionRuntimeOptions options)
    {
        var databaseProvider = configuration["Database:Provider"] ?? "sqlite";
        if (!string.Equals(databaseProvider, "postgres", StringComparison.OrdinalIgnoreCase))
        {
            throw new AgwException(
                ErrorCodes.DurableExecutionUnavailable,
                "Execution:Provider=Distributed requires Database:Provider=postgres."
            );
        }
        var distributedLockProvider = configuration["DistributedLock:Provider"];
        if (
            !string.IsNullOrWhiteSpace(distributedLockProvider)
            && !string.Equals(distributedLockProvider, "postgres", StringComparison.OrdinalIgnoreCase)
        )
        {
            throw new AgwException(
                ErrorCodes.DurableExecutionUnavailable,
                "Execution:Provider=Distributed requires DistributedLock:Provider=postgres or an empty value that follows the PostgreSQL database provider."
            );
        }
        var eventStream = options.Distributed.EventStream;
        if (!Enum.IsDefined(eventStream.Provider))
        {
            throw new AgwException(
                ErrorCodes.DurableExecutionUnavailable,
                $"Execution event stream provider '{eventStream.Provider}' is not supported."
            );
        }
        if (
            eventStream.Provider == ExecutionEventStreamProvider.Redis
            && string.IsNullOrWhiteSpace(eventStream.Redis.ConnectionString)
        )
        {
            throw new AgwException(
                ErrorCodes.DurableExecutionUnavailable,
                "Execution:Distributed:EventStream:Redis:ConnectionString is required when the event stream provider is Redis."
            );
        }
        if (
            options.Distributed.WorkerPollingMilliseconds <= 0
            || options.Distributed.MaxConcurrentExecutions <= 0
            || options.Distributed.LeaseRenewSeconds <= 0
            || options.Distributed.LeaseSeconds <= options.Distributed.LeaseRenewSeconds
            || eventStream.ReadPollingMilliseconds <= 0
            || eventStream.ReadBatchSize <= 0
            || eventStream.WriteIntervalMilliseconds < 0
            || eventStream.WriteBatchSize <= 0
            || (eventStream.Provider == ExecutionEventStreamProvider.Redis && eventStream.Redis.StreamTtlMinutes <= 0)
        )
        {
            throw new AgwException(
                ErrorCodes.DurableExecutionUnavailable,
                "Distributed execution worker, event stream polling, batch, and Redis TTL settings must be positive, and LeaseSeconds must exceed LeaseRenewSeconds."
            );
        }
    }
}
