using Agw.Files.Abstracts;
using Agw.Projects.Application.ExecutionTraces;
using Agw.Projects.Application.Facades;
using Agw.Projects.Application.Persistence;
using Agw.Projects.Contracts.Execution;
using Agw.Projects.Contracts.Metrics;
using Agw.Projects.Contracts.Runtime;
using Agw.Projects.Domain.Services;
using Agw.Projects.Infrastructure;
using Agw.Projects.Infrastructure.ExecutionTraces;
using Agw.Projects.Infrastructure.ExecutionTraces.JaegerQueryService;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace Agw.Projects;

public static class DependencyInjection
{
    public static IServiceCollection AddProjects(this IServiceCollection services, IConfiguration configuration)
    {
        services.AddScoped<
            Agw.Projects.Contracts.IUserProjectInitializer,
            Agw.Projects.Application.UserProjectInitializer
        >();
        services.AddScoped<ConversationHistoryDomainService>();
        services.AddScoped<ProjectResourceBindingDomainService>();
        services.AddScoped<ITaskAppService, TaskAppService>();
        services.AddScoped<IProjectAppService, ProjectAppService>();
        services.AddScoped<IProjectFileSystemConfigurationProvider, ProjectFileSystemConfigurationProvider>();
        services.AddHybridCache();
        services.AddSingleton<ProjectOwnershipCache>();
        services.AddScoped<IProjectDefaultResolver, ProjectDefaultResolver>();
        services.AddScoped<IProjectOwnershipFacade, ProjectOwnershipFacade>();
        services.AddScoped<ITaskSessionBindingService, TaskSessionBindingService>();
        services.AddScoped<TaskExecutionAppService>();
        services.AddScoped<IProjectTaskFacade, ProjectTaskFacade>();
        services.AddScoped<IProjectConversationAccessFacade, ProjectConversationAccessFacade>();
        services.AddScoped<IProjectProviderSessionFacade, ProjectProviderSessionFacade>();
        services.AddScoped<IExternalTaskSnapshotStore, ExternalTaskSnapshotStore>();
        services.AddScoped<IProjectRuntimeFacade, ProjectRuntimeFacade>();
        services.AddScoped<IProjectMetricsFacade, ProjectMetricsFacade>();
        services.AddScoped<ProjectConversationAppService>();
        services.AddScoped<ProjectConversationImageAppService>();
        services.AddScoped<ProjectResolver>();
        services.AddScoped<IConversationHandoffProvider, ConversationHandoffProvider>();

        services
            .AddOptions<ExecutionTraceProjectionOptions>()
            .Bind(configuration.GetSection(ExecutionTraceProjectionOptions.SectionName))
            .Validate(
                options => options.MaxTreeNodes > 0 && options.MaxContentBytes > 0,
                "Execution trace projection limits must be positive."
            )
            .ValidateOnStart();

        services
            .AddOptions<ConversationHistoryOptions>()
            .Bind(configuration.GetSection(ConversationHistoryOptions.SectionName))
            .Validate(options => Enum.IsDefined(options.Mode), "Unknown conversation history mode.")
            .Validate(
                options =>
                    options.FlushIntervalSeconds > 0 && options.FlushIntervalSeconds <= (uint.MaxValue - 1) / 1000,
                "History flush interval must be positive and fit the supported timer range."
            )
            .Validate(options => options.MaxBufferedBytes > 0, "History buffer limit must be positive.")
            .ValidateOnStart();
        services.AddSingleton<ConversationHistoryStore>();
        services.AddSingleton<Agw.Projects.Contracts.History.IConversationHistoryStore>(sp =>
            sp.GetRequiredService<ConversationHistoryStore>()
        );
        services.AddScoped<Agw.Projects.Contracts.History.IConversationTurnStore, ConversationTurnStore>();
        services.AddScoped<Agw.Projects.Contracts.History.IAsyncQuestionStore, AsyncQuestionStore>();
        services.AddScoped<ConversationTurnQueryService>();
        services.AddScoped<ExecutionTraceQueryService>();
        services.AddSingleton<IAgentUsageRecorder, AgentUsageRecorder>();

        return services;
    }

    public static IServiceCollection AddTempoExecutionTraceReader(
        this IServiceCollection services,
        IConfiguration configuration
    )
    {
        services.TryAddSingleton(TimeProvider.System);
        services
            .AddOptions<TempoExecutionTraceReaderOptions>()
            .Bind(configuration.GetSection(TempoExecutionTraceReaderOptions.SectionName))
            .Validate(TempoExecutionTraceReaderOptions.IsValid, "Tempo trace reader options are invalid.")
            .ValidateOnStart();

        services
            .AddHttpClient(
                TempoExecutionTraceReader.HttpClientName,
                (_, client) =>
                {
                    client.Timeout = Timeout.InfiniteTimeSpan;
                }
            )
            .ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler { AllowAutoRedirect = false });

        services.AddSingleton<IExecutionTraceReader, TempoExecutionTraceReader>();
        return services;
    }

    public static IServiceCollection AddJaegerExecutionTraceReader(
        this IServiceCollection services,
        IConfiguration configuration
    )
    {
        services.TryAddSingleton(TimeProvider.System);
        var section = configuration.GetSection(JaegerExecutionTraceReaderOptions.SectionName);
        var jaegerOptions = section.Get<JaegerExecutionTraceReaderOptions>() ?? new JaegerExecutionTraceReaderOptions();
        services
            .AddOptions<JaegerExecutionTraceReaderOptions>()
            .Bind(section)
            .Validate(JaegerExecutionTraceReaderOptions.IsValid, "Jaeger trace reader options are invalid.")
            .ValidateOnStart();

        services
            .AddGrpcClient<QueryService.QueryServiceClient>(
                JaegerExecutionTraceReader.ClientName,
                clientOptions =>
                {
                    if (!string.IsNullOrWhiteSpace(jaegerOptions.Endpoint))
                    {
                        clientOptions.Address = new Uri(jaegerOptions.Endpoint, UriKind.Absolute);
                    }
                }
            )
            .ConfigureChannel(channelOptions =>
            {
                channelOptions.MaxReceiveMessageSize = jaegerOptions.MaxResponseBytes;
            });

        services.AddSingleton<IExecutionTraceReader, JaegerExecutionTraceReader>();
        return services;
    }

    public static void ValidateTempoExecutionTraceReader(IConfiguration configuration) =>
        ValidateExecutionTraceReader<TempoExecutionTraceReaderOptions>(
            configuration.GetSection(TempoExecutionTraceReaderOptions.SectionName),
            static options => options.Endpoint,
            TempoExecutionTraceReaderOptions.IsValid,
            "Traces:Tempo requires a valid HTTP(S) query Endpoint."
        );

    public static void ValidateJaegerExecutionTraceReader(IConfiguration configuration) =>
        ValidateExecutionTraceReader<JaegerExecutionTraceReaderOptions>(
            configuration.GetSection(JaegerExecutionTraceReaderOptions.SectionName),
            static options => options.Endpoint,
            JaegerExecutionTraceReaderOptions.IsValid,
            "Traces:Jaeger requires a valid HTTP(S) gRPC query Endpoint."
        );

    private static void ValidateExecutionTraceReader<TOptions>(
        IConfigurationSection section,
        Func<TOptions, string?> getEndpoint,
        Func<TOptions, bool> isValid,
        string errorMessage
    )
        where TOptions : class
    {
        var options = section.Get<TOptions>();
        if (options is null || string.IsNullOrWhiteSpace(getEndpoint(options)) || !isValid(options))
        {
            throw new AgwException(ErrorCodes.InvalidSetupConfiguration, errorMessage);
        }
    }
}
