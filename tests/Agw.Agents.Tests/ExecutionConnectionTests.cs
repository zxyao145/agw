using System.Collections.Concurrent;
using System.Data.Common;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Security.Claims;
using System.Text.Json;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Agents.Definitions.Persistence;
using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Agents.Execution.Agentflows.Checkpoints.Durable;
using Agw.Agents.Execution.Agentflows.Runtime;
using Agw.Agents.Execution.Agentflows.Turns;
using Agw.Agents.Execution.Agents.Composition;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Agents.Sessions;
using Agw.Agents.Execution.Agents.Turns;
using Agw.Agents.Execution.Commands;
using Agw.Agents.Execution.Commands.Exec;
using Agw.Agents.Execution.Commands.Hitl;
using Agw.Agents.Execution.Commands.Mode;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.Inbound.Connections;
using Agw.Agents.Execution.Inbound.SignalR;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Outbound.SignalR;
using Agw.Agents.Execution.Runtimes;
using Agw.Agents.Execution.Runtimes.InProcess;
using Agw.Agents.Execution.Turns;
using Agw.Auth.Application;
using Agw.Files;
using Agw.Files.Abstracts;
using Agw.Infrastructure.Data;
using Agw.Infrastructure.Settings;
using Agw.Integrations.Application.Persistence;
using Agw.Integrations.Extensions;
using Agw.Projects.Application;
using Agw.Projects.Application.Facades;
using Agw.Projects.Application.Persistence;
using Agw.Projects.Contracts.Execution;
using Agw.Projects.Contracts.Runtime;
using Agw.Settings;
using Agw.Settings.Application.Persistence;
using Agw.Shared.Contracts;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Agw.Shared.Runtime;
using Agw.Shared.Tooling;
using Microsoft.Agents.AI;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace Agw.Agents.Tests;

public class ExecutionConnectionTests
{
    private static readonly TimeSpan TurnTimeout = TimeSpan.FromSeconds(10);

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ConnectionQueries_WhileRuntimeQueryIsPending_UseIndependentDbContext(bool changePermission)
    {
        // Arrange: real SQLite queries, with the runtime query paused inside EF's concurrency guard.
        var ct = TestContext.Current.CancellationToken;
        var connectionString = $"Data Source={Guid.NewGuid():N};Mode=Memory;Cache=Shared";
        await using var database = new SqliteConnection(connectionString);
        await database.OpenAsync(ct);
        var blocker = new BlockingQueryInterceptor();
        var task = new AgentExecutionTask
        {
            TaskId = Guid.CreateVersion7(),
            ProjectConversationId = Guid.CreateVersion7(),
            ProjectId = Guid.CreateVersion7(),
            ContextId = "context",
        };
        var command = CreateExecCommand();
        var factories = new List<DatabaseAgentRuntimeFactory>();
        var kit = new InProcessCoordinatorTestKit();
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddOptions<ExecutionRuntimeOptions>();
        services.AddDbContext<AgwDbContext>(options => options.UseSqlite(connectionString).AddInterceptors(blocker));
        services.AddScoped<IAgentsDbContext>(sp => sp.GetRequiredService<AgwDbContext>());
        services.AddScoped<IProjectsDbContext>(sp => sp.GetRequiredService<AgwDbContext>());
        services.AddScoped<IUserInfoService, UserInfoService>();
        services.AddScoped<ProjectResolver>();
        services.AddScoped<IProjectDefaultResolver, ProjectDefaultResolver>();
        services.AddScoped<ExecutionPermissionService>();
        services.AddScoped<IAgentflowRevisionSnapshotReader, AgentflowRevisionSnapshotReader>();
        services.AddScoped<AgentflowAgentNodeEnumerator>();
        services.AddScoped<ExecutionInputService>();
        services.AddScoped<AgentflowNodeModeService>();
        services.AddScoped<IAgentflowNodeModeRequestStore, AgentflowNodeModeRequestStore>();
        services.AddSingleton<IOptions<ExecutionProviderOptions>>(Options.Create(new ExecutionProviderOptions()));
        services.AddSingleton<IApplicationLock>(InMemoryApplicationLock.Shared);
        var dataRoot = Path.Combine(
            AppContext.BaseDirectory,
            ".scratch",
            "execution-connection",
            Guid.CreateVersion7().ToString("N")
        );
        services.AddSingleton(
            AgwDataPaths.Resolve(Path.Combine(dataRoot, "data"), dataRoot, Path.Combine(dataRoot, "logs"))
        );
        services.AddFiles(new ConfigurationBuilder().Build());
        var extensionConfiguration = new ConfigurationBuilder()
            .AddInMemoryCollection(
                new Dictionary<string, string?> { ["Extensions:Directory"] = Path.Combine(dataRoot, "extensions") }
            )
            .Build();
        services.AddScoped<ISettingsDbContext>(provider => provider.GetRequiredService<AgwDbContext>());
        services.AddScoped<ISettingsPersistence, EfSettingsPersistence>();
        services.AddScoped<IIntegrationsDbContext>(provider => provider.GetRequiredService<AgwDbContext>());
        services.AddIntegrations(extensionConfiguration);
        services.AddScoped<ICurrentUser, UserInfoService>();
        services.AddSettings();
        services.AddTestExtensions(extensionConfiguration);
        services.AddScoped<IExtensionExecutionSelectionResolver>(provider =>
        {
            var dbContext = provider.GetRequiredService<AgwDbContext>();
            var userInfo = provider.GetRequiredService<IUserInfoService>();
            return new ExtensionExecutionSelectionResolver(
                TurnPersistenceTestKit.CreateAgentAppService(dbContext, userInfo, InMemoryApplicationLock.Shared),
                new AgentflowDefinitionReader(provider.GetRequiredService<IAgentsDbContext>()),
                provider.GetRequiredService<IExtensionCapabilityCatalog>(),
                provider.GetRequiredService<IConnectionCapabilityResolver>()
            );
        });
        services.AddSingleton(TimeProvider.System);
        services.AddScoped<AgentflowCheckpointStore>();
        services.AddSingleton<IProjectTaskFacade>(provider => new FakeProjectTaskFacade(
            task,
            async resolved =>
            {
                await using var seedScope = provider.CreateAsyncScope();
                var seedDb = seedScope.ServiceProvider.GetRequiredService<AgwDbContext>();
                seedDb.ProjectConversations.Add(
                    new ProjectConversation
                    {
                        Id = resolved.ProjectConversationId,
                        ProjectId = resolved.ProjectId,
                        ContextId = resolved.ContextId,
                        CreateBy = "user-id",
                    }
                );
                await seedDb.SaveChangesAsync(ct);
            }
        ));
        services.AddScoped<
            Agw.Projects.Contracts.History.IConversationTurnStore,
            Agw.Projects.Infrastructure.ConversationTurnStore
        >();
        services.AddScoped<ITurnAcceptanceWriter, Agw.Infrastructure.Agents.TurnAcceptanceWriter>();
        services.AddSingleton<TurnBroadcastRegistry>();
        services.AddSingleton<InProcessTurnRegistry>();
        services.AddSingleton<IProjectRuntimeFacade>(new FakeProjectRuntimeFacade());
        services.AddSingleton<IAgwFileSystemResolver>(kit);
        services.AddScoped<IAgentRuntimeFactory>(sp =>
        {
            var factory = new DatabaseAgentRuntimeFactory(sp.GetRequiredService<AgwDbContext>(), blocker);
            factories.Add(factory);
            return factory;
        });
        services.AddScoped(_ => new AgentTurnExecutor(
            null,
            null,
            null,
            ExecutionTestScopes.TelemetryOptions,
            NullLogger<AgentTurnExecutor>.Instance
        ));
        services.AddScoped(_ => new AgentflowTurnExecutor(
            null!,
            null!,
            ExecutionTestScopes.TelemetryOptions,
            NullLogger<AgentflowTurnExecutor>.Instance
        ));
        services.AddScoped<ExecutionContextFactory>();
        services.AddScoped<InProcessExecutionCoordinatorFactory>();
        services.AddScoped<TurnAcceptanceService>();
        services.AddScoped<IProjectConversationAccessFacade, ProjectConversationAccessFacade>();
        services.AddScoped<ExecutionConnectionContextFactory>();
        await using var provider = services.BuildServiceProvider(new ServiceProviderOptions { ValidateScopes = true });
        await using (var seedScope = provider.CreateAsyncScope())
        {
            var db = seedScope.ServiceProvider.GetRequiredService<AgwDbContext>();
            await db.Database.EnsureCreatedAsync(ct);
            db.Projects.Add(
                new Project
                {
                    Id = task.ProjectId,
                    Name = ProjectDefaults.DefaultBuiltInName,
                    Type = ProjectType.DefaultBuiltIn,
                    CreateBy = "user-id",
                }
            );
            db.Agents.Add(
                new Agent
                {
                    Id = command.AgentId!.Value,
                    Name = "test",
                    CreateBy = "user-id",
                }
            );
            await db.SaveChangesAsync(ct);
        }
        var scope = provider.CreateAsyncScope();
        var context = scope
            .ServiceProvider.GetRequiredService<ExecutionConnectionContextFactory>()
            .Create("user-id", new NullSink(), CancellationToken.None);
        await using var connection = new ExecutionConnection(
            "connection",
            "user-id",
            scope,
            new ExecutionCommandDispatcher([]),
            context,
            NullLogger.Instance
        );
        await context.ApplySettingsAsync(ExecutionSettings.CreateDefault(), ct);
        await context.StartTurnAsync(command, ct);
        await blocker.Started.Task.WaitAsync(TurnTimeout, ct);
        var runtimeFactory = Assert.Single(factories);
        try
        {
            // Act: a connection command must finish while the runtime still owns an active database operation.
            if (changePermission)
            {
                await context.SetPermissionModeAsync(AgwPermissionMode.AlwaysAsk, ct);
                Assert.Equal(AgwPermissionMode.AlwaysAsk, context.Settings!.PermissionMode);
            }
            else
            {
                var checkpoints = await connection.GetAgentflowCheckpointsAsync(Guid.CreateVersion7(), ct);
                Assert.Empty(checkpoints);
            }
            Assert.True(context.HasActiveTurn);
            Assert.False(runtimeFactory.Disposed);
        }
        finally
        {
            blocker.Release.TrySetResult();
            await context.WhenIdleAsync().WaitAsync(TurnTimeout, ct);
        }

        // Assert: the runtime scope remains valid through completion and is released with the connection.
        Assert.Equal(1, runtimeFactory.AgentCount);
        await connection.DisposeAsync();
        Assert.True(Assert.Single(runtimeFactory.Created).IsDisposed);
        Assert.True(runtimeFactory.Disposed);
    }

    [Fact]
    public async Task ListPinnedRevisionsAsync_InProcessCheckpoint_RequiresLiveCurrentRuntimeOccurrence()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var fixture = await CreateFixtureAsync();
        using var userScope = UserInfoUtil.Push(
            new ClaimsPrincipal(
                new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "user-id")], authenticationType: "Test")
            )
        );
        await using var dbContext = fixture.Persistence.CreateContext();
        var flowId = Guid.CreateVersion7();
        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var taskId = Guid.CreateVersion7();
        var turnId = Guid.CreateVersion7();
        var occurrenceId = Guid.CreateVersion7();
        dbContext.Projects.Add(
            new Project
            {
                Id = projectId,
                Name = "Checkpoint pins",
                CreateBy = "user-id",
            }
        );
        dbContext.ProjectConversations.Add(
            new ProjectConversation
            {
                Id = conversationId,
                ProjectId = projectId,
                ContextId = "checkpoint-context",
                Title = "Checkpoint pins",
                CreateBy = "user-id",
            }
        );
        dbContext.Agentflows.Add(
            new Agentflow
            {
                Id = flowId,
                Name = "Checkpoint pins",
                LatestRevision = 1,
                PublishedRevision = 1,
                CreateBy = "user-id",
            }
        );
        dbContext.AgentflowRevisions.Add(
            new AgentflowRevision
            {
                AgentflowId = flowId,
                Revision = 1,
                CreateBy = "user-id",
            }
        );
        dbContext.ProjectConversationTurns.Add(
            new ProjectConversationTurn
            {
                Id = turnId,
                ProjectConversationId = conversationId,
                TaskId = taskId,
                TargetId = flowId,
                RuntimeType = AgentRuntimeType.Agentflow,
                Status = ProjectConversationTurnStatus.Running,
                InputMessageId = Guid.CreateVersion7(),
                FirstSequence = 1,
                StartedAt = TimeProvider.System.GetUtcNow(),
                Extra = new ProjectConversationTurnExtra { AgentflowRevision = 1, AgentflowDependencies = [] },
            }
        );
        var record = new AgentflowCheckpointRecord
        {
            Id = occurrenceId,
            SourceTurnId = turnId,
            ProjectId = projectId,
            ProjectConversationId = conversationId,
            ContextId = "checkpoint-context",
            TaskId = taskId,
            AgentflowId = flowId,
            AgentflowRevision = 1,
            RuntimeVersion = AgentflowCheckpointRuntime.Version,
            UserId = "user-id",
            IsDurable = false,
            BoundarySequence = 1,
            MarkersJson = "[]",
            CheckpointJson = "{}",
            CreateBy = "user-id",
        };
        dbContext.AgentflowCheckpoints.Add(record);
        await dbContext.SaveChangesAsync(cancellationToken);

        var task = new AgentExecutionTask
        {
            TaskId = taskId,
            ProjectConversationId = conversationId,
            ProjectId = projectId,
            ContextId = "checkpoint-context",
        };
        var runtime = AgentflowRuntimeFactory.CreateRuntime(
            flowId,
            task,
            new ExecutionSettings(projectId, conversationId),
            deferHumanInteractions: false
        );
        using var payload = JsonDocument.Parse("{}");
        var checkpoint = new AgentflowCheckpointSnapshot(
            occurrenceId,
            turnId,
            flowId,
            1,
            1,
            AgentflowCheckpointRuntime.Version,
            [],
            new AgentflowRevisionSnapshot(1, []),
            new DurableAgentflowCheckpoint
            {
                SessionId = "session",
                CheckpointId = "checkpoint",
                Payload = payload.RootElement.Clone(),
            }
        );
        var runtimeHost = new InProcessTurnHost(
            new ExecutionTarget(flowId, AgentRuntimeType.Agentflow),
            runtime,
            "workspace",
            DirectoryIdentitySnapshot.Capture([AppContext.BaseDirectory]),
            0
        );
        var coordinator = (InProcessExecutionCoordinator)
            typeof(ExecutionConnectionContext)
                .GetField("_inProcess", BindingFlags.Instance | BindingFlags.NonPublic)!
                .GetValue(fixture.Context)!;
        typeof(InProcessExecutionCoordinator)
            .GetProperty(nameof(InProcessExecutionCoordinator.Host), BindingFlags.Instance | BindingFlags.NonPublic)!
            .SetValue(coordinator, runtimeHost);

        using var signalRHost = await new HostBuilder()
            .ConfigureServices(services => services.AddSignalR())
            .StartAsync(cancellationToken);
        await using var registry = new ExecutionConnectionRegistry(
            signalRHost.Services.GetRequiredService<IServiceScopeFactory>(),
            signalRHost.Services.GetRequiredService<IHubContext<ExecutionHub, IExecutionHubClient>>(),
            signalRHost.Services.GetRequiredService<IHostApplicationLifetime>(),
            NullLoggerFactory.Instance
        );
        Assert.True(GetConnections(registry).TryAdd("connection", fixture.Connection));
        var reader = new AgentflowRevisionUsageReader(
            dbContext,
            new ConversationTurnStore(dbContext, TimeProvider.System),
            new AgentflowRevisionSnapshotReader(dbContext),
            registry
        );

        Assert.Empty(await reader.ListPinnedRevisionsAsync(cancellationToken));
        runtime.CheckpointState.Register(checkpoint);
        Assert.Contains((flowId, 1), await reader.ListPinnedRevisionsAsync(cancellationToken));

        record.RuntimeVersion--;
        await dbContext.SaveChangesAsync(cancellationToken);
        Assert.Empty(await reader.ListPinnedRevisionsAsync(cancellationToken));

        record.RuntimeVersion = AgentflowCheckpointRuntime.Version;
        await dbContext.SaveChangesAsync(cancellationToken);
        await fixture.Connection.DisposeAsync();
        Assert.Empty(await reader.ListPinnedRevisionsAsync(cancellationToken));
    }

    private sealed class BlockingQueryInterceptor : DbCommandInterceptor
    {
        public DbContext? RuntimeContext { get; set; }
        public TaskCompletionSource Started { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public override async ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(
            DbCommand command,
            CommandEventData eventData,
            InterceptionResult<DbDataReader> result,
            CancellationToken cancellationToken = default
        )
        {
            if (ReferenceEquals(eventData.Context, RuntimeContext))
            {
                Started.TrySetResult();
                await Release.Task.WaitAsync(cancellationToken);
            }
            return result;
        }
    }

    /// <summary>
    /// 在运行作用域的 DbContext 上构造 Runtime；模型调用读取数据库，查询在拦截器中暂停。
    /// Builds Runtimes on the runtime scope's DbContext; the model call reads the database and the query pauses in the interceptor.
    /// </summary>
    private sealed class DatabaseAgentRuntimeFactory : IAgentRuntimeFactory, IAsyncDisposable
    {
        private readonly AgwDbContext _db;
        private readonly BlockingQueryInterceptor _blocker;

        public DatabaseAgentRuntimeFactory(AgwDbContext db, BlockingQueryInterceptor blocker)
        {
            _db = db;
            _blocker = blocker;
        }

        public List<AgentRuntime> Created { get; } = [];
        public bool Disposed { get; private set; }
        public int AgentCount { get; set; }

        public async Task<AgentRuntime?> CreateRuntimeAsync(
            Guid agentId,
            AgentExecutionTask task,
            ExecutionSettings settings,
            CancellationToken cancellationToken = default,
            AgentflowNodeSessionKey? nodeSessionKey = null
        )
        {
            _blocker.RuntimeContext = _db;
            var agent = new CountingAgent(this, _db);
            var runtime = new AgentRuntime(
                NullLogger.Instance,
                agent,
                await agent.CreateSessionAsync(cancellationToken),
                task.ProjectId,
                task.ContextId,
                sessionStateScope: null
            );
            Created.Add(runtime);
            return runtime;
        }

        public Task<bool> IsRuntimeCurrentAsync(AgentRuntime runtime, CancellationToken cancellationToken = default) =>
            Task.FromResult(!runtime.IsDisposed);

        public Task<Microsoft.Agents.AI.AIAgent?> CreateMagenticManagerAgentAsync(
            Guid modelProviderId,
            string? instructions,
            CancellationToken cancellationToken = default
        ) => throw new NotSupportedException();

        public Task SetModeAsync(AgentRuntime runtime, string mode, CancellationToken cancellationToken = default) =>
            throw new NotSupportedException();

        public ValueTask DisposeAsync()
        {
            Disposed = true;
            return ValueTask.CompletedTask;
        }
    }

    private sealed class CountingAgent : AIAgent
    {
        private readonly DatabaseAgentRuntimeFactory _owner;
        private readonly AgwDbContext _db;

        public CountingAgent(DatabaseAgentRuntimeFactory owner, AgwDbContext db)
        {
            _owner = owner;
            _db = db;
        }

        protected override ValueTask<AgentSession> CreateSessionCoreAsync(CancellationToken cancellationToken) =>
            ValueTask.FromResult<AgentSession>(new CountingSession());

        protected override ValueTask<JsonElement> SerializeSessionCoreAsync(
            AgentSession session,
            JsonSerializerOptions? jsonSerializerOptions,
            CancellationToken cancellationToken
        ) => ValueTask.FromResult(JsonSerializer.SerializeToElement(new { }));

        protected override ValueTask<AgentSession> DeserializeSessionCoreAsync(
            JsonElement sessionState,
            JsonSerializerOptions? jsonSerializerOptions,
            CancellationToken cancellationToken
        ) => ValueTask.FromResult<AgentSession>(new CountingSession());

        protected override Task<AgentResponse> RunCoreAsync(
            IEnumerable<ChatMessage> messages,
            AgentSession? session,
            AgentRunOptions? options,
            CancellationToken cancellationToken
        ) => throw new NotSupportedException();

        protected override async IAsyncEnumerable<AgentResponseUpdate> RunCoreStreamingAsync(
            IEnumerable<ChatMessage> messages,
            AgentSession? session,
            AgentRunOptions? options,
            [EnumeratorCancellation] CancellationToken cancellationToken
        )
        {
            _owner.AgentCount = await _db.Agents.CountAsync(cancellationToken);
            yield return new AgentResponseUpdate(ChatRole.Assistant, "done");
        }

        private sealed class CountingSession : AgentSession;
    }

    [Fact]
    public async Task DetachAsync_IdleRuntime_DisposesAndRemovesImmediately()
    {
        await using var fixture = await CreateFixtureAsync();
        await using var connection = fixture.Connection;
        await fixture.Context.StartTurnAsync(
            await fixture.CreateExecCommandAsync(),
            TestContext.Current.CancellationToken
        );
        await fixture.Context.WhenIdleAsync();
        var removed = false;

        await connection.DetachAsync(() => removed = true);

        Assert.True(Assert.Single(fixture.Runtimes.Created).IsDisposed);
        Assert.True(removed);
    }

    [Fact]
    public async Task DetachAsync_RunningTurn_RemovesAfterTurnCompletes()
    {
        await using var fixture = await CreateFixtureAsync(holdTurnOpen: true);
        await using var connection = fixture.Connection;
        await fixture.Context.StartTurnAsync(
            await fixture.CreateExecCommandAsync(),
            TestContext.Current.CancellationToken
        );
        await fixture.Runtimes.TurnStarts.WaitAsync(TurnTimeout, TestContext.Current.CancellationToken);
        var removed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        await connection.DetachAsync(() => removed.TrySetResult());
        Assert.False(removed.Task.IsCompleted);

        fixture.Runtimes.ReleaseHeldTurns();
        await removed.Task.WaitAsync(TurnTimeout, TestContext.Current.CancellationToken);

        Assert.True(Assert.Single(fixture.Runtimes.Created).IsDisposed);
        Assert.False(Assert.Single(fixture.Runtimes.Agents).Canceled);
    }

    [Fact]
    public async Task DetachAsync_WaitingForHuman_KeepsTurnWaiting()
    {
        await using var fixture = await CreateFixtureAsync(requestsApproval: true);
        await using var connection = fixture.Connection;
        var token = TestContext.Current.CancellationToken;
        var command = await fixture.CreateExecCommandAsync();
        await fixture.Context.StartTurnAsync(command, token);
        await fixture.Sink.InteractionRequested.Task.WaitAsync(TurnTimeout, token);
        var caller = await CreateCallerAsync(fixture, extensionId: null);
        await using var callerConnection = caller.Connection;
        var removed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        await connection.DetachAsync(() => removed.TrySetResult());

        Assert.False(removed.Task.IsCompleted);
        var subscription = await caller.Connection.SubscribeConversationAsync(null, token);
        Assert.Equal(command.TurnId, subscription.ActiveTurnId);
        var interactionId = Assert.Single(subscription.PendingInteractionIds);
        await caller.Context.SubmitHumanDecisionAsync(
            new HumanResponseCommand(new ToolApprovalDecision { InteractionId = interactionId, Approved = false })
            {
                TurnId = command.TurnId,
            },
            token
        );
        await removed.Task.WaitAsync(TurnTimeout, token);
        Assert.Equal(
            "completed",
            (await caller.Sink.Finished.Task.WaitAsync(TurnTimeout, token)).AdditionalProperties!["status"]
        );
    }

    [Fact]
    public async Task Interrupt_FromSubscriberConnection_StopsInProcessTurn()
    {
        await using var fixture = await CreateFixtureAsync(holdTurnOpen: true);
        await using var connection = fixture.Connection;
        var token = TestContext.Current.CancellationToken;
        var command = await fixture.CreateExecCommandAsync();
        await fixture.Context.StartTurnAsync(command, token);
        await fixture.Runtimes.TurnStarts.WaitAsync(TurnTimeout, token);
        var agent = Assert.Single(fixture.Runtimes.Agents);
        var caller = await CreateCallerAsync(fixture, extensionId: null);
        await using var callerConnection = caller.Connection;
        var removed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await connection.DetachAsync(() => removed.TrySetResult());

        var subscribed = await callerConnection.SubscribeConversationAsync(null, token);
        Assert.Equal(command.TurnId, subscribed.ActiveTurnId);
        Assert.False(agent.Canceled);
        await caller.Context.InterruptTurnAsync(command.TurnId, null, token);
        var finish = await caller.Sink.Finished.Task.WaitAsync(TurnTimeout, token);
        Assert.Equal("interrupted", finish.AdditionalProperties!["status"]);
        await removed.Task.WaitAsync(TurnTimeout, token);
        Assert.True(agent.Canceled);
        Assert.Equal(
            1L,
            caller.Sink.Messages.First(AgwMessageClassifier.IsTurnStart).AdditionalProperties!["turnSequence"]
        );
    }

    [Fact]
    public async Task Interrupt_FromReadOnlyExtensionConnection_ThrowsConversationReadOnly()
    {
        var token = TestContext.Current.CancellationToken;
        await using var fixture = await CreateFixtureAsync(holdTurnOpen: true);
        await using var connection = fixture.Connection;
        await fixture.Context.StartTurnAsync(await fixture.CreateExecCommandAsync(), token);
        await fixture.Runtimes.TurnStarts.WaitAsync(TurnTimeout, token);
        var agent = Assert.Single(fixture.Runtimes.Agents);
        var caller = await CreateCallerAsync(fixture, TestExtensionIds.Sample);
        await using var callerConnection = caller.Connection;
        Assert.NotNull((await callerConnection.SubscribeConversationAsync(null, token)).ActiveTurnId);

        var exception = await Assert.ThrowsAsync<Agw.Shared.Exceptions.AgwException>(() =>
            caller.Context.InterruptTurnAsync(null, null, token)
        );

        Assert.Equal(Agw.Shared.Exceptions.ErrorCodes.ConversationReadOnly.Code, exception.Code);
        Assert.False(agent.Canceled);
        Assert.True(fixture.Context.HasActiveTurn);
        fixture.Runtimes.ReleaseHeldTurns();
        await fixture.Context.WhenIdleAsync().WaitAsync(TurnTimeout, token);
    }

    [Theory]
    [InlineData(null)]
    [InlineData(TestExtensionIds.Sample)]
    public async Task Interrupt_FromHostOrCreator_StopsTurn(string? extensionId)
    {
        var token = TestContext.Current.CancellationToken;
        await using var fixture = await CreateFixtureAsync(holdTurnOpen: true);
        await using var connection = fixture.Connection;
        await fixture.Context.StartTurnAsync(await fixture.CreateExecCommandAsync(), token);
        await fixture.Runtimes.TurnStarts.WaitAsync(TurnTimeout, token);
        var agent = Assert.Single(fixture.Runtimes.Agents);
        await using (var db = fixture.Persistence.CreateContext())
        {
            await db
                .ProjectConversations.IgnoreQueryFilters()
                .Where(conversation => conversation.Id == fixture.Context.ProjectConversationId)
                .ExecuteUpdateAsync(
                    setters => setters.SetProperty(conversation => conversation.ExtensionId, TestExtensionIds.Sample),
                    token
                );
        }
        var caller = await CreateCallerAsync(fixture, extensionId);
        await using var callerConnection = caller.Connection;
        await callerConnection.SubscribeConversationAsync(null, token);
        await caller.Context.InterruptTurnAsync(null, null, token);

        await agent.Cancellation.WaitAsync(TurnTimeout, token);
        await fixture.Context.WhenIdleAsync().WaitAsync(TurnTimeout, token);
        Assert.True(agent.Canceled);
    }

    [Fact]
    public async Task StartTurn_PreviousTurnRunning_ThrowsExecutionBusy()
    {
        var token = TestContext.Current.CancellationToken;
        await using var fixture = await CreateFixtureAsync(holdTurnOpen: true);
        await using var connection = fixture.Connection;
        var first = await fixture.CreateExecCommandAsync();
        await fixture.Context.StartTurnAsync(first, token);
        await fixture.Runtimes.TurnStarts.WaitAsync(TurnTimeout, token);
        var caller = await CreateCallerAsync(fixture, extensionId: null);
        await using var callerConnection = caller.Connection;
        var next = await fixture.CreateExecCommandAsync();
        next.ConversationId = first.ConversationId;

        var exception = await Assert.ThrowsAsync<AgwException>(() => caller.Context.StartTurnAsync(next, token));
        Assert.Equal(ErrorCodes.ExecutionBusy.Code, exception.Code);

        await callerConnection.SubscribeConversationAsync(null, token);
        fixture.Runtimes.ReleaseHeldTurns();
        await caller.Sink.Finished.Task.WaitAsync(TurnTimeout, token);
        await caller.Context.StartTurnAsync(next, token);
        await fixture.Runtimes.TurnStarts.WaitAsync(TurnTimeout, token);
        await caller.Context.InterruptTurnAsync(next.TurnId, null, token);
        await caller.Context.WhenIdleAsync().WaitAsync(TurnTimeout, token);
    }

    [Fact]
    public async Task Interrupt_BeforeActiveTurnIsBound_InterruptsWhenBound()
    {
        var turnId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var broadcast = new TurnBroadcast(turnId, "user-id", TimeProvider.System);
        var registry = new InProcessTurnRegistry();
        registry.Register(Guid.CreateVersion7(), conversationId, broadcast);
        var target = Assert.IsType<InProcessTurnTarget>(registry.FindConversation(conversationId, "user-id"));
        Assert.Null(registry.Find(turnId, "another-user"));
        Assert.Null(target.ActiveTurn);

        target.RequestInterrupt();
        var source = new CancellationTokenSource();
        await using var active = new ActiveTurn(Task.CompletedTask, source);
        target.Bind(active);

        Assert.True(source.IsCancellationRequested);
        Assert.False(target.Released.IsCompleted);
        registry.Release(turnId, "user-id");
        Assert.True(target.Released.IsCompletedSuccessfully);
        Assert.Null(registry.FindConversation(conversationId, "user-id"));
    }

    [Fact]
    public async Task SetModeAsync_AgentflowBeforeFirstTurn_SavesRequestForCommandAgentflow()
    {
        using var owner = TurnPersistenceTestKit.EnterUser();
        await using var fixture = await CreateFixtureAsync(includeNodeModeServices: true);
        await using var connection = fixture.Connection;
        var token = TestContext.Current.CancellationToken;
        var task = await fixture.Persistence.SeedConversationAsync();
        var agent = new Agent
        {
            Id = Guid.NewGuid(),
            Name = "reviewer",
            Type = AgentType.System,
            CreateBy = TurnPersistenceTestKit.UserId,
            Tools = [new ToolBlockValue { Definition = new ModeToolBlockDefinition() }],
        };
        var flow = new Agentflow
        {
            Id = Guid.NewGuid(),
            Name = "review-flow",
            PublishedRevision = 1,
            LatestRevision = 1,
            CreateBy = TurnPersistenceTestKit.UserId,
        };
        await using (var seed = fixture.Persistence.CreateContext())
        {
            seed.Agents.Add(agent);
            seed.Agentflows.Add(flow);
            seed.AgentflowRevisions.Add(new AgentflowRevision { AgentflowId = flow.Id, Revision = 1 });
            seed.AgentflowNodes.Add(
                new AgentflowNode
                {
                    AgentflowId = flow.Id,
                    AgentflowRevision = 1,
                    NodeId = "review",
                    Name = "Review",
                    Kind = AgentflowNodeKind.Agent,
                    RelateId = agent.Id,
                }
            );
            await seed.SaveChangesAsync(token);
        }
        await fixture.Context.ApplySettingsAsync(
            TurnPersistenceTestKit.CreateSettings(task.ProjectId, task.ProjectConversationId),
            token
        );

        await fixture.Context.SetModeAsync(
            new SetModeCommand
            {
                AgentId = agent.Id,
                AgentflowId = flow.Id,
                NodePath = "review",
                Mode = "plan",
            },
            token
        );

        var request = await fixture.NodeModeContext!.AgentflowNodeModeRequests.SingleAsync(token);
        var status = Assert.Single(
            fixture.Sink.Messages.Where(message =>
                message.AdditionalProperties?["type"]?.ToString() == AgwMessageTypes.ModeStatus
            )
        );
        Assert.Equal(task.ProjectConversationId, request.ProjectConversationId);
        Assert.Equal(flow.Id, request.AgentflowId);
        Assert.Equal("review", request.NodePath);
        Assert.Equal(agent.Id, request.AgentId);
        Assert.Equal("plan", request.Mode);
        Assert.Equal("review", status.AdditionalProperties!["nodePath"]);
        Assert.Equal(flow.Id, status.AdditionalProperties["agentflowId"]);
        Assert.Equal(true, status.AdditionalProperties["pending"]);
    }

    [Fact]
    public async Task SetModeAsync_NodeFieldsPartial_ReturnsInvalidParamWithoutSaving()
    {
        using var owner = TurnPersistenceTestKit.EnterUser();
        await using var fixture = await CreateFixtureAsync(includeNodeModeServices: true);
        await using var connection = fixture.Connection;
        var token = TestContext.Current.CancellationToken;
        var pathOnly = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Context.SetModeAsync(
                new SetModeCommand
                {
                    AgentId = Guid.CreateVersion7(),
                    NodePath = "review",
                    Mode = "plan",
                },
                token
            )
        );
        var revisionOnly = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Context.SetModeAsync(
                new SetModeCommand
                {
                    AgentId = Guid.CreateVersion7(),
                    AgentflowRevision = 1,
                    Mode = "plan",
                },
                token
            )
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, pathOnly.Code);
        Assert.Equal(ErrorCodes.InvalidParam.Code, revisionOnly.Code);
        Assert.Empty(fixture.NodeModeContext!.AgentflowNodeModeRequests);
    }

    private static async Task<ConnectionFixture> CreateFixtureAsync(
        bool holdTurnOpen = false,
        bool requestsApproval = false,
        IExecutionMessageSink? messageSink = null,
        bool includeNodeModeServices = false
    )
    {
        var provider = new ServiceCollection().BuildServiceProvider();
        var persistence = await TurnPersistenceTestKit.CreateAsync();
        var kit = new InProcessCoordinatorTestKit();
        kit.Runtimes.HoldTurnOpen = holdTurnOpen;
        kit.Runtimes.RequestsApproval = requestsApproval;
        var agents = new TestExecutionAgents();
        var sink = new RecordingSink();
        var transport = new ConversationTestTransport(
            persistence.Services,
            new InProcessTurnOutputSource(persistence.Broadcasts)
        );
        var connectionId = transport.Register(messageSink ?? sink);
        var task = new AgentExecutionTask
        {
            TaskId = Guid.CreateVersion7(),
            ProjectConversationId = Guid.CreateVersion7(),
            ProjectId = Guid.CreateVersion7(),
            ContextId = "context",
            CreateTime = TimeProvider.System.GetUtcNow(),
        };
        AgwDbContext? nodeModeContext = null;
        AgentflowNodeModeService? nodeModes = null;
        IAgentflowNodeModeRequestStore? nodeModeRequests = null;
        if (includeNodeModeServices)
        {
            nodeModeContext = persistence.CreateContext();
            var input = new ExecutionInputService(
                nodeModeContext,
                new AgentflowRevisionSnapshotReader(nodeModeContext),
                new AgentflowAgentNodeEnumerator(nodeModeContext),
                new FakeProjectRuntimeFacade(),
                new ProjectDefaultResolver(new ProjectResolver(nodeModeContext, new UserInfoService())),
                Options.Create(new ExecutionProviderOptions())
            );
            nodeModes = new AgentflowNodeModeService(nodeModeContext, input);
            nodeModeRequests = new AgentflowNodeModeRequestStore(
                nodeModeContext,
                NullLogger<AgentflowNodeModeRequestStore>.Instance
            );
        }
        var projectTasks = new FakeProjectTaskFacade(task, resolved => persistence.SeedConversationAsync(resolved));
        var context = new ExecutionConnectionContext(
            "user-id",
            messageSink ?? sink,
            CancellationToken.None,
            persistence.CreateAcceptance(
                projectTasks,
                new FakeProjectRuntimeFacade(),
                conversations: transport.Conversations
            ),
            projectTasks,
            persistence.CreateConversationAccess(),
            kit.CreateFactory(agents.ContextFactory, persistence),
            durableCoordinator: null,
            connectionId: connectionId,
            conversations: transport.Conversations,
            nodeModes: nodeModes,
            nodeModeRequests: nodeModeRequests
        );
        var connection = new ExecutionConnection(
            connectionId,
            "user-id",
            provider.CreateAsyncScope(),
            new ExecutionCommandDispatcher([]),
            context,
            NullLogger.Instance
        );
        Assert.Equal("user-id", connection.UserId);
        return new ConnectionFixture(connection, context, kit, agents, sink, persistence, transport, nodeModeContext);
    }

    /// <summary>
    /// 发出停止请求的另一条连接（重新加载的页面或 extension 的会话），设置中带它的请求方身份，配置为目标连接的对话。
    /// Another connection that sends the stop request (a reloaded page or an extension session), with its requester identity in its settings and configured for the target connection's conversation.
    /// </summary>
    private static async Task<(
        ExecutionConnection Connection,
        ExecutionConnectionContext Context,
        RecordingSink Sink
    )> CreateCallerAsync(ConnectionFixture fixture, string? extensionId)
    {
        var task = new AgentExecutionTask
        {
            TaskId = Guid.CreateVersion7(),
            ProjectConversationId = fixture.Context.ProjectConversationId!.Value,
            ProjectId = fixture.Context.ProjectId!.Value,
            ContextId = "context",
            CreateTime = TimeProvider.System.GetUtcNow(),
        };
        var projectTasks = new FakeProjectTaskFacade(
            task,
            resolved => fixture.Persistence.SeedConversationAsync(resolved)
        );
        var sink = new RecordingSink();
        var connectionId = fixture.Transport.Register(sink);
        var context = new ExecutionConnectionContext(
            "user-id",
            sink,
            CancellationToken.None,
            fixture.Persistence.CreateAcceptance(
                projectTasks,
                new FakeProjectRuntimeFacade(),
                conversations: fixture.Transport.Conversations
            ),
            projectTasks,
            fixture.Persistence.CreateConversationAccess(),
            fixture.Kit.CreateFactory(fixture.Agents.ContextFactory, fixture.Persistence),
            durableCoordinator: null,
            connectionId: connectionId,
            conversations: fixture.Transport.Conversations
        );
        await context.ApplySettingsAsync(
            TurnPersistenceTestKit.CreateSettings(task.ProjectId, task.ProjectConversationId, extensionId),
            TestContext.Current.CancellationToken
        );
        var connection = new ExecutionConnection(
            connectionId,
            "user-id",
            new ServiceCollection().BuildServiceProvider().CreateAsyncScope(),
            new ExecutionCommandDispatcher([]),
            context,
            NullLogger.Instance
        );
        return (connection, context, sink);
    }

    internal static ConcurrentDictionary<string, ExecutionConnection> GetConnections(
        ExecutionConnectionRegistry registry
    ) =>
        (ConcurrentDictionary<string, ExecutionConnection>)
            typeof(ExecutionConnectionRegistry)
                .GetField("_connections", BindingFlags.Instance | BindingFlags.NonPublic)!
                .GetValue(registry)!;

    private static ExecCommand CreateExecCommand() =>
        new(AgentRuntimeType.Agent, new AgwUserInput { Contents = [] })
        {
            AgentId = Guid.CreateVersion7(),
            ConversationId = Guid.CreateVersion7(),
        };

    /// <summary>
    /// 连接测试环境；释放时删除它的测试数据库，连接本身由测试先行释放。
    /// The connection test environment; disposing it deletes its test database, after the test disposes the connection.
    /// </summary>
    private sealed record ConnectionFixture(
        ExecutionConnection Connection,
        ExecutionConnectionContext Context,
        InProcessCoordinatorTestKit Kit,
        TestExecutionAgents Agents,
        RecordingSink Sink,
        TurnPersistenceTestKit Persistence,
        ConversationTestTransport Transport,
        AgwDbContext? NodeModeContext
    ) : IAsyncDisposable
    {
        public TestAgentRuntimeFactory Runtimes => Kit.Runtimes;

        public async Task<ExecCommand> CreateExecCommandAsync()
        {
            var command = ExecutionConnectionTests.CreateExecCommand();
            Agents.Add(command.AgentId!.Value);
            await Persistence.SeedAgentAsync(command.AgentId.Value);
            return command;
        }

        public async ValueTask DisposeAsync()
        {
            if (NodeModeContext != null)
            {
                await NodeModeContext.DisposeAsync();
            }

            await Persistence.DisposeAsync();
        }
    }

    private sealed class FakeProjectTaskFacade : IProjectTaskFacade
    {
        public Task<int?> GetGenerationAsync(Guid conversationId, CancellationToken cancellationToken = default) =>
            Task.FromResult<int?>(0);

        private readonly ProjectTaskSnapshot _task;
        private readonly Func<AgentExecutionTask, Task> _seed;
        private readonly HashSet<Guid> _savedConversationIds = [];

        /// <summary>
        /// 只有受理时解析过的对话才算已保存，与真实 Facade 一样按项目匹配。
        /// Only a conversation resolved at acceptance counts as saved, matched by project as the real Facade does.
        /// </summary>
        public Task<string?> FindContextIdAsync(
            Guid projectId,
            Guid conversationId,
            CancellationToken cancellationToken = default
        ) =>
            Task.FromResult(
                projectId == _task.ProjectId && _savedConversationIds.Contains(conversationId) ? _task.ContextId : null
            );

        /// <summary>
        /// seed 写入解析出的任务所属的对话，受理事务按真实规则校验它。
        /// seed writes the conversation of the resolved task so the acceptance transaction checks it by the real rules.
        /// </summary>
        public FakeProjectTaskFacade(AgentExecutionTask task, Func<AgentExecutionTask, Task> seed)
        {
            _task = ToSnapshot(task);
            _seed = seed;
        }

        public async Task<ProjectTaskSnapshot> ResolveAsync(
            ResolveProjectTaskRequest request,
            CancellationToken cancellationToken = default
        )
        {
            _savedConversationIds.Add(request.ConversationId);
            var resolved = _task with { ProjectConversationId = request.ConversationId };
            await _seed(
                new AgentExecutionTask
                {
                    TaskId = resolved.TaskId,
                    ProjectId = resolved.ProjectId,
                    ProjectConversationId = resolved.ProjectConversationId,
                    ContextId = resolved.ContextId,
                }
            );
            return resolved;
        }

        public Task<ProjectTaskSnapshot?> GetAsync(Guid taskId, CancellationToken cancellationToken = default) =>
            throw new NotSupportedException();

        public Task<ProjectTaskSnapshot> GetOrCreateAsync(
            StartProjectTaskRequest request,
            CancellationToken cancellationToken = default
        ) => throw new NotSupportedException();

        public Task<IReadOnlyDictionary<Guid, Guid>> ResolveConversationIdsAsync(
            IReadOnlyCollection<Guid> taskIds,
            CancellationToken cancellationToken = default
        ) => throw new NotSupportedException();
    }

    private sealed class FakeProjectRuntimeFacade : IProjectRuntimeFacade
    {
        public Task<ProjectRuntimeSnapshot?> GetForCurrentUserAsync(
            Guid projectId,
            CancellationToken cancellationToken = default
        ) =>
            Task.FromResult<ProjectRuntimeSnapshot?>(
                new ProjectRuntimeSnapshot(
                    projectId,
                    "project",
                    AppContext.BaseDirectory,
                    null,
                    [],
                    new Dictionary<string, string>(),
                    [],
                    [],
                    []
                )
            );

        public Task<string?> GetWorkspaceAsync(Guid projectId, CancellationToken cancellationToken = default) =>
            Task.FromResult<string?>(AppContext.BaseDirectory);
    }

    private static ProjectTaskSnapshot ToSnapshot(AgentExecutionTask task) =>
        new(
            task.TaskId,
            task.ProjectConversationId,
            task.ProjectId,
            task.ContextId,
            task.Title,
            ProjectTaskStatus.Pending,
            task.ErrorMessage,
            task.CreateTime,
            task.UpdateTime,
            task.FinishedTime
        );

    private sealed class NullSink : IExecutionMessageSink
    {
        public ValueTask WriteAsync(AgwMessage message, CancellationToken cancellationToken) => ValueTask.CompletedTask;
    }

    private sealed class RecordingSink : IExecutionMessageSink
    {
        private readonly ConcurrentQueue<AgwMessage> _messages = new();

        public TaskCompletionSource InteractionRequested { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        public TaskCompletionSource<AgwMessage> Finished { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        public IReadOnlyList<AgwMessage> Messages => _messages.ToArray();

        public ValueTask WriteAsync(AgwMessage message, CancellationToken cancellationToken)
        {
            _messages.Enqueue(message);
            if (AgwMessageClassifier.IsInteractionRequest(message))
                InteractionRequested.TrySetResult();
            if (AgwMessageClassifier.IsTurnFinished(message))
                Finished.TrySetResult(message);
            return ValueTask.CompletedTask;
        }
    }
}
