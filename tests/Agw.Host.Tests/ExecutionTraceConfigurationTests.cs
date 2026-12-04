using Agw.Agents.Application.Persistence;
using Agw.Host.Hosting;
using Agw.Projects.Application.Persistence;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Xunit;

namespace Agw.Host.Tests;

public sealed class ExecutionTraceConfigurationTests
{
    [Fact]
    public void AddExecutionTraces_DefaultProvider_RegistersDatabaseCollectionWithoutOtlp()
    {
        var configuration = new ConfigurationBuilder().Build();
        var provider = ExecutionTraceConfiguration.ResolveProvider(configuration);
        var services = new ServiceCollection().AddExecutionTraces(configuration, provider);

        Assert.Equal(ExecutionTraceProvider.Database, provider);
        Assert.Contains(services, service => service.ServiceType == typeof(IExecutionTraceReader));
        Assert.Contains(services, service => service.ServiceType == typeof(IExecutionTraceWriter));
        Assert.Contains(
            services,
            service =>
                service.ServiceType == typeof(IHostedService)
                && service.ImplementationType?.Name == "ExecutionTraceActivityCollector"
        );
    }

    [Theory]
    [InlineData(ExecutionTraceProvider.Tempo)]
    [InlineData(ExecutionTraceProvider.Jaeger)]
    public void AddExecutionTraces_ExternalProvider_RegistersOnlyTheSelectedReader(ExecutionTraceProvider selection)
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(
                new Dictionary<string, string?>
                {
                    ["Traces:Provider"] = selection.ToString(),
                    [$"Traces:{selection}:Endpoint"] = "http://127.0.0.1:16685",
                    ["OpenTelemetry:OtlpEndpoint"] = "http://127.0.0.1:4317",
                }
            )
            .Build();

        var provider = ExecutionTraceConfiguration.ResolveProvider(configuration);
        var services = new ServiceCollection().AddExecutionTraces(configuration, provider);

        Assert.Equal(selection, provider);
        Assert.Single(services, service => service.ServiceType == typeof(IExecutionTraceReader));
        Assert.DoesNotContain(services, service => service.ServiceType == typeof(IExecutionTraceWriter));
        Assert.DoesNotContain(
            services,
            service =>
                service.ServiceType == typeof(IHostedService)
                && service.ImplementationType?.Name == "ExecutionTraceActivityCollector"
        );
    }

    [Theory]
    [InlineData("Tempo", "", "http://tempo:3200", "OpenTelemetry:OtlpEndpoint")]
    [InlineData("Tempo", "http://collector:4317", "grpc://tempo:3200", "Traces:Tempo")]
    [InlineData("Jaeger", "http://collector:4317", "", "Traces:Jaeger")]
    [InlineData("Unknown", "", "", "Traces:Provider")]
    public void ResolveProvider_InvalidConfiguration_IdentifiesTheInvalidSetting(
        string provider,
        string otlpEndpoint,
        string queryEndpoint,
        string invalidSetting
    )
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(
                new Dictionary<string, string?>
                {
                    ["Traces:Provider"] = provider,
                    [$"Traces:{provider}:Endpoint"] = queryEndpoint,
                    ["OpenTelemetry:OtlpEndpoint"] = otlpEndpoint,
                }
            )
            .Build();

        var error = Assert.Throws<AgwException>(() => ExecutionTraceConfiguration.ResolveProvider(configuration));

        Assert.Contains(invalidSetting, error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void ResolveProvider_LegacyConfiguration_IdentifiesKeysToMove()
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(
                new Dictionary<string, string?>
                {
                    ["ExecutionTraces:Tempo:Endpoint"] = "http://tempo:3200",
                    ["ExecutionTraces:MaxContentBytes"] = "512",
                }
            )
            .Build();

        var error = Assert.Throws<AgwException>(() => ExecutionTraceConfiguration.ResolveProvider(configuration));

        Assert.Contains("ExecutionTraces:Tempo:Endpoint", error.Message, StringComparison.Ordinal);
        Assert.Contains("ExecutionTraces:MaxContentBytes", error.Message, StringComparison.Ordinal);
        Assert.Contains("Traces:Provider", error.Message, StringComparison.Ordinal);
    }
}
