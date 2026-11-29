using Agw.Agents.Execution;
using Agw.Infrastructure.ExecutionTraces;
using Agw.Projects;
using Agw.Shared.Exceptions;
using Agw.Shared.Utils;
using ProjectRegistration = Agw.Projects.DependencyInjection;

namespace Agw.Host.Hosting;

public enum ExecutionTraceProvider
{
    Database,
    Tempo,
    Jaeger,
}

public static class ExecutionTraceConfiguration
{
    public static ExecutionTraceProvider ResolveProvider(IConfiguration configuration)
    {
        var legacy = configuration.GetSection("ExecutionTraces");
        if (legacy.Exists())
        {
            var keys = legacy.AsEnumerable().Where(setting => setting.Value != null).Select(setting => setting.Key);
            throw new AgwException(
                ErrorCodes.InvalidSetupConfiguration,
                "Move the legacy ExecutionTraces configuration keys to Traces and set Traces:Provider "
                    + $"for Tempo deployments. Keys: {string.Join(", ", keys)}."
            );
        }

        var configuredProvider = configuration["Traces:Provider"] ?? nameof(ExecutionTraceProvider.Database);
        if (!Enum.GetNames<ExecutionTraceProvider>().Contains(configuredProvider, StringComparer.OrdinalIgnoreCase))
            throw new AgwException(
                ErrorCodes.InvalidSetupConfiguration,
                "Traces:Provider must be Database, Tempo, or Jaeger."
            );
        var provider = Enum.Parse<ExecutionTraceProvider>(configuredProvider, ignoreCase: true);
        if (provider == ExecutionTraceProvider.Database)
            return provider;

        if (!HttpEndpoint.TryCreate(configuration["OpenTelemetry:OtlpEndpoint"], out _))
            throw new AgwException(
                ErrorCodes.InvalidSetupConfiguration,
                $"OpenTelemetry:OtlpEndpoint must be an HTTP(S) URL for Traces:Provider={provider}."
            );

        if (provider == ExecutionTraceProvider.Tempo)
            ProjectRegistration.ValidateTempoExecutionTraceReader(configuration);
        else
            ProjectRegistration.ValidateJaegerExecutionTraceReader(configuration);

        return provider;
    }

    public static IServiceCollection AddExecutionTraces(
        this IServiceCollection services,
        IConfiguration configuration,
        ExecutionTraceProvider provider
    ) =>
        provider switch
        {
            ExecutionTraceProvider.Database => services
                .AddDatabaseExecutionTraceCollection()
                .AddDatabaseExecutionTraceReader()
                .AddExecutionTraceWriter(),
            ExecutionTraceProvider.Tempo => services.AddTempoExecutionTraceReader(configuration),
            ExecutionTraceProvider.Jaeger => services.AddJaegerExecutionTraceReader(configuration),
            _ => throw new AgwException(ErrorCodes.InvalidSetupConfiguration, "Traces:Provider is invalid."),
        };
}
