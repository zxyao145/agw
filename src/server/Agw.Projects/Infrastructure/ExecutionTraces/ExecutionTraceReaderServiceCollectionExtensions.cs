using Agw.Projects.Application.ExecutionTraces;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace Agw.Projects.Infrastructure.ExecutionTraces;

public static class ExecutionTraceReaderServiceCollectionExtensions
{
    public static IServiceCollection AddExecutionTraceReader(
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
            .AddOptions<ExecutionTraceProjectionOptions>()
            .Bind(configuration.GetSection(ExecutionTraceProjectionOptions.SectionName))
            .Validate(
                options => options.MaxTreeNodes > 0 && options.MaxContentBytes > 0,
                "Execution trace projection limits must be positive."
            )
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
}
