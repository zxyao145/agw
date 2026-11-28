using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Agents.Execution.Agents.Sessions;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.Messaging.Durable;
using Agw.Agents.Execution.Runtimes.Durable;
using Agw.Shared.Diagnostics;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace Agw.Agents.Tests;

public sealed class ExecutionRuntimeConfigurationTests
{
    [Fact]
    public void AddAgentExecution_RegistersCheckpointAndSessionStoresWithExpectedLifetimes()
    {
        // Arrange
        var services = new ServiceCollection();

        // Act
        services.AddAgentExecution(new ConfigurationBuilder().Build());

        // Assert
        Assert.Contains(
            services,
            descriptor =>
                descriptor.ServiceType == typeof(AgentflowCheckpointStore)
                && descriptor.Lifetime == ServiceLifetime.Singleton
        );
        Assert.Contains(
            services,
            descriptor =>
                descriptor.ServiceType == typeof(AgentSessionStateStore)
                && descriptor.Lifetime == ServiceLifetime.Scoped
        );
    }

    [Fact]
    public void AddAgentExecution_DefaultConfiguration_UsesInProcessProvider()
    {
        var configuration = new ConfigurationBuilder().Build();
        var services = new ServiceCollection();

        services.AddAgentExecution(configuration);
        using var provider = services.BuildServiceProvider();

        Assert.Equal(
            ExecutionProvider.InProcess,
            provider.GetRequiredService<IOptions<ExecutionRuntimeOptions>>().Value.Provider
        );
        Assert.Null(provider.GetService<DurableExecutionCoordinator>());
    }

    [Fact]
    public void AddAgentExecution_ProviderChangesAfterRegistration_KeepsStartupProvider()
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection([
                new(ExecutionRuntimeConfiguration.ProviderKey, nameof(ExecutionProvider.InProcess)),
            ])
            .Build();
        var services = new ServiceCollection().AddAgents(configuration).AddAgentExecution(configuration);
        configuration[ExecutionRuntimeConfiguration.ProviderKey] = nameof(ExecutionProvider.Distributed);
        using var provider = services.BuildServiceProvider();

        var runtime = provider.GetRequiredService<IOptions<ExecutionRuntimeOptions>>().Value;
        Assert.Equal(ExecutionProvider.InProcess, runtime.Provider);
        Assert.Same(runtime, provider.GetRequiredService<IOptions<ExecutionProviderOptions>>().Value);
        Assert.Null(provider.GetService<DurableExecutionCoordinator>());
    }

    [Fact]
    public void AddAgents_InvalidProviderName_ThrowsWhenBindingOptions()
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection([new(ExecutionRuntimeConfiguration.ProviderKey, "invalid")])
            .Build();
        using var provider = new ServiceCollection().AddAgents(configuration).BuildServiceProvider();

        var error = Assert.Throws<InvalidOperationException>(() =>
            provider.GetRequiredService<IOptions<ExecutionProviderOptions>>().Value
        );

        Assert.Contains(ExecutionRuntimeConfiguration.ProviderKey, error.Message);
    }

    [Fact]
    public void AddAgentExecution_DistributedWithSqlite_FailsFast()
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(
                new Dictionary<string, string?>
                {
                    ["Execution:Provider"] = "Distributed",
                    ["Database:Provider"] = "sqlite",
                }
            )
            .Build();

        var exception = Assert.Throws<AgwException>(() => new ServiceCollection().AddAgentExecution(configuration));

        Assert.Equal(ErrorCodes.DurableExecutionUnavailable.Code, exception.Code);
        Assert.Contains("Database:Provider=postgres", exception.Message);
    }

    [Fact]
    public void AddAgentExecution_DistributedWithPostgresEventStream_DoesNotRequireRedis()
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(
                new Dictionary<string, string?>
                {
                    ["Execution:Provider"] = "Distributed",
                    ["Database:Provider"] = "postgres",
                }
            )
            .Build();
        var services = new ServiceCollection();

        services.AddAgentExecution(configuration);

        Assert.Contains(services, descriptor => descriptor.ServiceType == typeof(DurableExecutionEventLog));
        Assert.DoesNotContain(services, descriptor => descriptor.ServiceType == typeof(RedisExecutionEventProjection));
        Assert.DoesNotContain(
            services,
            descriptor => descriptor.ServiceType == typeof(StackExchange.Redis.IConnectionMultiplexer)
        );
    }

    [Fact]
    public void AddAgentExecution_RedisEventStreamWithoutConnectionString_FailsFast()
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(
                new Dictionary<string, string?>
                {
                    ["Execution:Provider"] = "Distributed",
                    ["Database:Provider"] = "postgres",
                    ["Execution:Distributed:EventStream:Provider"] = "Redis",
                }
            )
            .Build();

        var exception = Assert.Throws<AgwException>(() => new ServiceCollection().AddAgentExecution(configuration));

        Assert.Equal(ErrorCodes.DurableExecutionUnavailable.Code, exception.Code);
        Assert.Contains("EventStream:Redis:ConnectionString", exception.Message);
    }

    [Fact]
    public void AddAgentExecution_DistributedWithInMemoryLock_FailsFast()
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(
                new Dictionary<string, string?>
                {
                    ["Execution:Provider"] = "Distributed",
                    ["Database:Provider"] = "postgres",
                    ["DistributedLock:Provider"] = "inmemory",
                }
            )
            .Build();

        var exception = Assert.Throws<AgwException>(() => new ServiceCollection().AddAgentExecution(configuration));

        Assert.Equal(ErrorCodes.DurableExecutionUnavailable.Code, exception.Code);
        Assert.Contains("DistributedLock:Provider=postgres", exception.Message);
    }

    [Fact]
    public void AddAgentExecution_DistributedWithInvalidWorkerSettings_FailsFast()
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(
                new Dictionary<string, string?>
                {
                    ["Execution:Provider"] = "Distributed",
                    ["Database:Provider"] = "postgres",
                    ["Execution:Distributed:MaxConcurrentExecutions"] = "0",
                }
            )
            .Build();

        var exception = Assert.Throws<AgwException>(() => new ServiceCollection().AddAgentExecution(configuration));

        Assert.Equal(ErrorCodes.DurableExecutionUnavailable.Code, exception.Code);
        Assert.Contains("must be positive", exception.Message);
    }

    [Fact]
    public void AddAgentExecution_DistributedWithRedisEventStream_RegistersRedisAndWorker()
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(
                new Dictionary<string, string?>
                {
                    ["Execution:Provider"] = "Distributed",
                    ["Database:Provider"] = "postgres",
                    ["Execution:Distributed:EventStream:Provider"] = "Redis",
                    ["Execution:Distributed:EventStream:Redis:ConnectionString"] = "redis:6379",
                }
            )
            .Build();
        var services = new ServiceCollection();

        services.AddAgentExecution(configuration);

        Assert.Contains(services, descriptor => descriptor.ImplementationType == typeof(DistributedExecutionWorker));
        Assert.Contains(services, descriptor => descriptor.ServiceType == typeof(DurableExecutionCoordinator));
        Assert.Contains(services, descriptor => descriptor.ServiceType == typeof(DurableExecutionEventLog));
        Assert.Contains(services, descriptor => descriptor.ServiceType == typeof(RedisExecutionEventProjection));
    }

    [Theory]
    [InlineData("10", "10")]
    [InlineData("0", "30")]
    public void AddAgentExecution_DistributedWithInvalidLease_FailsFast(string renewSeconds, string leaseSeconds)
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(
                new Dictionary<string, string?>
                {
                    ["Execution:Provider"] = "Distributed",
                    ["Database:Provider"] = "postgres",
                    ["Execution:Distributed:LeaseRenewSeconds"] = renewSeconds,
                    ["Execution:Distributed:LeaseSeconds"] = leaseSeconds,
                }
            )
            .Build();

        var exception = Assert.Throws<AgwException>(() => new ServiceCollection().AddAgentExecution(configuration));

        Assert.Equal(ErrorCodes.DurableExecutionUnavailable.Code, exception.Code);
        Assert.Contains("LeaseSeconds must exceed LeaseRenewSeconds", exception.Message);
    }

    [Fact]
    public void AddAgentExecution_CaptureMessageContentFalse_BindsTelemetryOptions()
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(
                new Dictionary<string, string?> { ["OpenTelemetry:CaptureMessageContent"] = "false" }
            )
            .Build();
        var services = new ServiceCollection();

        services.AddAgentExecution(configuration);
        using var provider = services.BuildServiceProvider();

        Assert.False(provider.GetRequiredService<IOptions<AgwTelemetryOptions>>().Value.CaptureMessageContent);
    }

    [Fact]
    public void AddAgentExecution_NoTelemetrySection_CaptureMessageContentTrue()
    {
        var services = new ServiceCollection();

        services.AddAgentExecution(new ConfigurationBuilder().Build());
        using var provider = services.BuildServiceProvider();

        Assert.True(provider.GetRequiredService<IOptions<AgwTelemetryOptions>>().Value.CaptureMessageContent);
    }
}
