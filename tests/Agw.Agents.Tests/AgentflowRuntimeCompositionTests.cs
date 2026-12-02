using System.Reflection;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Contracts.Messages;
using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Agents.Execution.Agentflows.Runtime;
using Agw.Agents.Execution.Agentflows.Turns;
using Agw.Agents.Execution.Agentflows.Workflows;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.HumanInteraction.InProcess;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Summaries;
using Agw.Infrastructure.Data;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Repositories;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Tests;

public partial class AgentflowTurnExecutorTests
{
    [Theory]
    [InlineData("InProcess")]
    [InlineData("Distributed")]
    public async Task AddAgentExecution_RuntimeCollaborators_AreScopedAndResolveThroughTheSameFacade(
        string executionProvider
    )
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(
                new Dictionary<string, string?>
                {
                    ["Execution:Provider"] = executionProvider,
                    ["Database:Provider"] = "postgres",
                }
            )
            .Build();
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddScoped<IAgentsDbContext>(_ => new AgwDbContext(
            new DbContextOptionsBuilder<AgwDbContext>().UseSqlite("Data Source=:memory:").Options
        ));
        services.AddAgents(configuration);
        services.AddAgentExecution(
            configuration,
            new Agw.Agents.Execution.DependencyInjection.RegistrationOptions(
                AddExecutionTransport: false,
                AddDistributedWorker: false
            )
        );
        services.AddSingleton<IApplicationLock, InMemoryApplicationLock>();
        services.AddSingleton<Agw.Projects.Contracts.History.IConversationHistoryStore>(
            provider => new ConversationHistoryStore(
                provider.GetRequiredService<IServiceScopeFactory>(),
                Microsoft.Extensions.Logging.Abstractions.NullLogger<ConversationHistoryStore>.Instance,
                TimeProvider.System
            )
        );
        services.AddScoped<IRepository<Agentflow>>(_ => new TestRepository<Agentflow>([], flow => flow.Id));
        services.AddScoped<IRepository<AgentflowNode>>(_ => new TestRepository<AgentflowNode>([], node => node.NodeId));
        services.AddScoped<IRepository<AgentflowEdge>>(_ => new TestRepository<AgentflowEdge>([], edge => edge.EdgeId));
        services.AddScoped<IAgentflowDefinitionReader>(provider => new TestAgentflowDefinitionReader(
            provider.GetRequiredService<IRepository<Agentflow>>(),
            provider.GetRequiredService<IRepository<AgentflowNode>>(),
            provider.GetRequiredService<IRepository<AgentflowEdge>>()
        ));
        services.AddScoped<Agw.Auth.Contracts.IUserInfoService>(_ => new TestUserInfoService());
        services.AddScoped<IAgentRuntimeFactory>(_ => new StubAgentRuntimeFactory(Guid.CreateVersion7()));
        services.AddScoped<IProviderSessionState>(_ => new StubProviderSessionState());
        services.AddScoped<IAgentTurnSummaryService>(_ => new RecordingSummaryService());
        services.AddScoped<Agw.Projects.Contracts.Runtime.IProjectDefaultResolver>(
            _ => new TestProjectDefaultResolver()
        );
        services.AddScoped<Agw.Projects.Contracts.Runtime.IProjectRuntimeFacade>(_ => new TestProjectRuntimeFacade());
        var types = new[]
        {
            typeof(AgentflowRuntimeFactory),
            typeof(AgentflowCheckpointSupport),
            typeof(AgentflowTurnExecutor),
        };
        foreach (var type in types)
            Assert.Equal(
                ServiceLifetime.Scoped,
                Assert.Single(services, descriptor => descriptor.ServiceType == type).Lifetime
            );
        await using var provider = services.BuildServiceProvider(new ServiceProviderOptions { ValidateScopes = true });
        await using var first = provider.CreateAsyncScope();
        await using var second = provider.CreateAsyncScope();

        Assert.IsType<AgentflowMermaidProvider>(
            first.ServiceProvider.GetRequiredService<Agw.Agents.Contracts.Catalog.IAgentflowMermaidProvider>()
        );
        foreach (var type in types)
        {
            Assert.Same(first.ServiceProvider.GetRequiredService(type), first.ServiceProvider.GetRequiredService(type));
            Assert.NotSame(
                first.ServiceProvider.GetRequiredService(type),
                second.ServiceProvider.GetRequiredService(type)
            );
        }
    }

    [Fact]
    public void TurnExecutorConstructor_DependsOnlyOnRuntimeFactoryCheckpointsHistoryAndTelemetryOptions()
    {
        var types = Assert
            .Single(typeof(AgentflowTurnExecutor).GetConstructors())
            .GetParameters()
            .Select(parameter => parameter.ParameterType)
            .ToHashSet();

        Assert.Equal(5, types.Count);
        Assert.Contains(typeof(AgentflowRuntimeFactory), types);
        Assert.Contains(typeof(AgentflowCheckpointSupport), types);
        Assert.Contains(
            typeof(Microsoft.Extensions.Options.IOptions<Agw.Shared.Diagnostics.AgwTelemetryOptions>),
            types
        );
        Assert.Contains(typeof(Microsoft.Extensions.Logging.ILogger<AgentflowTurnExecutor>), types);
        Assert.Contains(typeof(Agw.Projects.Contracts.History.IConversationHistoryStore), types);
    }

    [Theory]
    [InlineData(typeof(AgentflowTurnExecutor))]
    [InlineData(typeof(AgentflowRuntimeFactory))]
    [InlineData(typeof(AgentflowCheckpointSupport))]
    public void TurnCollaboratorFields_DoNotRetainPerExecutionState(Type type)
    {
        var fields = type.GetFields(BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly);

        Assert.NotEmpty(fields);
        Assert.All(
            fields,
            field =>
            {
                Assert.True(field.IsInitOnly);
                Assert.False(typeof(System.Collections.IEnumerable).IsAssignableFrom(field.FieldType));
                Assert.False(
                    field.FieldType.Namespace?.StartsWith("Microsoft.Agents.AI.Workflows", StringComparison.Ordinal)
                        == true
                );
            }
        );
    }

    [Fact]
    public async Task ExecuteStreamingAsync_RuntimeCreationAndCleanupFail_ReportsOriginalException()
    {
        var agent = new ScriptedAgent([], failOnDispose: true);
        var failure = new InvalidOperationException("construction failed");
        var count = 0;
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.Agent, AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            _ => ++count == 1 ? agent : throw failure
        );

        var messages = new List<AgwMessage>();
        await foreach (
            var message in fixture.Service.ExecuteStreamingAsync(
                fixture.Flow.Id,
                "run",
                TestContext.Current.CancellationToken
            )
        )
            messages.Add(message);

        var error = Assert.Single(
            messages,
            message =>
                string.Equals(
                    AgwMessageClassifier.GetMessageType(message),
                    AgwMessageTypes.WorkflowError,
                    StringComparison.Ordinal
                )
        );
        Assert.Equal("construction failed", Assert.Single(error.Contents.OfType<AgwErrorContent>()).Content);
        Assert.Equal(1, agent.DisposeCount);
    }

    [Fact]
    public async Task ExecuteStreamingAsync_CancelAfterHumanRequest_DoesNotEmitFinished()
    {
        var agent = new ScriptedAgent(["must not run"]);
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.HumanGate, AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            _ => agent
        );
        using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        var messages = new List<AgwMessage>();
        var sink = new InteractionTestSink
        {
            OnWrite = (message, _) =>
            {
                messages.Add(message);
                cancellation.Cancel();
                return ValueTask.CompletedTask;
            },
        };
        var interactions = new InProcessInteractionSession(sink);

        await foreach (
            var message in fixture.Service.ExecuteStreamingAsync(
                fixture.Flow.Id,
                "input",
                cancellation.Token,
                interactionHandler: interactions
            )
        )
        {
            messages.Add(message);
        }

        Assert.Equal(["input", "interaction-request"], ConversationShapes(messages));
        Assert.Empty(agent.Inputs);
        Assert.Equal(0, agent.DisposeCount);
    }

    [Fact]
    public async Task ExecuteDurableSegmentAsync_SinkFails_PropagatesAndDisposes()
    {
        var agent = new ScriptedAgent(["done"]);
        var fixture = CreateCharacterizationFixture([AgentflowNodeKind.Agent, AgentflowNodeKind.Output], _ => agent);
        var manifest = CreateManifest(fixture.Flow.Id);
        var failure = new InvalidOperationException("sink failed");

        var exception = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            fixture.Service.ExecuteDurableSegmentInScopeAsync(
                manifest,
                new(manifest.TurnId, 0, [], null),
                new FailingSegmentSink(failure),
                TestContext.Current.CancellationToken
            )
        );

        Assert.Same(failure, exception);
        Assert.Equal(0, agent.DisposeCount);
    }

    private sealed class FailingSegmentSink : IExecutionMessageSink
    {
        private readonly Exception _failure;

        public FailingSegmentSink(Exception failure)
        {
            _failure = failure;
        }

        public ValueTask WriteAsync(AgwMessage message, CancellationToken cancellationToken) =>
            ValueTask.FromException(_failure);
    }
}
