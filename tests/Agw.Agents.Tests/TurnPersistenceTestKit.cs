using System.Security.Claims;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Contracts.Catalog;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.Services;
using Agw.Agents.Definitions.Facades;
using Agw.Agents.Definitions.Persistence;
using Agw.Agents.Execution.Agents.Composition;
using Agw.Agents.Execution.Commands.Setting;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.Inbound.Connections;
using Agw.Agents.Execution.Messaging.Durable;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Runtimes;
using Agw.Agents.Execution.Runtimes.Contracts;
using Agw.Agents.Execution.Runtimes.Durable;
using Agw.Agents.Execution.Runtimes.InProcess;
using Agw.Agents.Execution.Turns;
using Agw.Auth.Application;
using Agw.Files;
using Agw.Files.Abstracts;
using Agw.Infrastructure.Agents;
using Agw.Infrastructure.Data;
using Agw.Infrastructure.Projects;
using Agw.Infrastructure.Settings;
using Agw.Integrations.Application.Facades;
using Agw.Integrations.Application.Persistence;
using Agw.Integrations.Extensions;
using Agw.Projects;
using Agw.Projects.Application;
using Agw.Projects.Application.Facades;
using Agw.Projects.Application.Persistence;
using Agw.Projects.Contracts.Execution;
using Agw.Projects.Contracts.History;
using Agw.Projects.Contracts.Runtime;
using Agw.Projects.Domain.Services;
using Agw.Providers.Application.Facades;
using Agw.Settings;
using Agw.Settings.Application.Persistence;
using Agw.Shared.Configuration;
using Agw.Shared.Contracts;
using Agw.Shared.Contracts.Conversations;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Diagnostics;
using Agw.Shared.Runtime;
using Agw.Skills.Application.Facades;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Npgsql;

namespace Agw.Agents.Tests;

/// <summary>
/// Turn 受理与 Durable 测试共用的数据库与服务：真实的 AgwDbContext、Projects 的 Turn 与历史存储、Infrastructure 的受理事务与租约，以及 Durable 协调器。
/// 默认使用 SQLite 文件数据库；PostgreSQL 版本在隔离的测试服务器上创建独立数据库。
/// The database and services shared by turn acceptance and durable tests: the real AgwDbContext, the Projects turn and history stores, the Infrastructure acceptance transaction and leases, and the durable coordinator.
/// SQLite file databases are the default; the PostgreSQL variant creates its own database on an isolated test server.
/// </summary>
internal sealed class TurnPersistenceTestKit : IAsyncDisposable
{
    public const string UserId = "user-id";
    public const string ContextId = "context-1";

    private readonly List<AsyncServiceScope> _scopes = [];
    private readonly Func<ValueTask> _dropDatabase;
    private ServiceProvider? _projectRuntimeServices;

    private TurnPersistenceTestKit(
        DbContextOptions<AgwDbContext> dbOptions,
        Func<ValueTask> dropDatabase,
        TimeProvider clock,
        ExecutionRuntimeOptions executionOptions,
        Action<IServiceCollection>? configure
    )
    {
        DbOptions = dbOptions;
        _dropDatabase = dropDatabase;
        Clock = clock;
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSingleton(clock);
        var dataRoot = Path.Combine(
            AppContext.BaseDirectory,
            ".scratch",
            "turn-persistence",
            Guid.CreateVersion7().ToString("N")
        );
        services.AddSingleton(
            AgwDataPaths.Resolve(Path.Combine(dataRoot, "data"), dataRoot, Path.Combine(dataRoot, "logs"))
        );
        services.AddFiles(new ConfigurationBuilder().Build());
        services.AddSingleton<IApplicationLock>(Locks);
        services.AddScoped(_ => new AgwDbContext(DbOptions));
        services.AddScoped<IAgentsDbContext>(provider => provider.GetRequiredService<AgwDbContext>());
        services.AddScoped<IAgentConversationChangesWriter>(provider => provider.GetRequiredService<AgwDbContext>());
        services.AddScoped<IProjectsDbContext>(provider => provider.GetRequiredService<AgwDbContext>());
        services.AddScoped<IIntegrationsDbContext>(provider => provider.GetRequiredService<AgwDbContext>());
        services.AddIntegrations(new ConfigurationBuilder().Build());
        services.AddScoped<IUserInfoService, UserInfoService>();
        services.AddScoped<IAgentCatalogFacade, AgentCatalogFacade>();
        services.AddScoped<IConversationExecutionGate, ConversationExecutionGate>();
        services.AddScoped<IProjectProviderSessionCoordinator, ProjectProviderSessionCoordinator>();
        services.AddScoped<ITaskSessionBindingService, TaskSessionBindingService>();
        services.AddScoped<IProjectProviderSessionFacade, ProjectProviderSessionFacade>();
        services.AddScoped<IAgentflowRevisionSnapshotReader, AgentflowRevisionSnapshotReader>();
        services.AddScoped<IDurableExecutionScopeMaintenance, DurableExecutionScopeMaintenance>();
        services.AddScoped<IExtensionExecutionUsage, DurableExecutionScopeMaintenance>();
        services.AddScoped<IDurableExecutionEventSequence, DurableExecutionEventSequence>();
        services.AddScoped<IConversationTurnStore, ConversationTurnStore>();
        services.AddScoped<IAsyncQuestionStore, AsyncQuestionStore>();
        services.AddScoped<ITurnAcceptanceWriter, TurnAcceptanceWriter>();
        services.AddSingleton<IDurableExecutionLeases, DurableExecutionLeases>();
        services.AddSingleton(Options.Create(executionOptions));
        services.AddSingleton<TurnBroadcastRegistry>();
        services.AddSingleton<InProcessTurnRegistry>();
        services.AddSingleton(provider => new ConversationHistoryStore(
            provider.GetRequiredService<IServiceScopeFactory>(),
            Locks,
            NullLogger<ConversationHistoryStore>.Instance,
            clock
        ));
        services.AddSingleton<IConversationHistoryStore>(provider =>
            provider.GetRequiredService<ConversationHistoryStore>()
        );
        services.AddScoped<DurableExecutionStore>();
        services.AddScoped<DurableSteerStore>();
        services.AddSingleton<DurableWorkerIdentity>();
        services.AddSingleton<DurableExecutionEventLog>();
        services.AddSingleton<DurableExecutionCoordinator>();
        configure?.Invoke(services);
        if (!services.Any(descriptor => descriptor.ServiceType == typeof(IExtensionCapabilityCatalog)))
        {
            var extensionConfiguration = new ConfigurationBuilder()
                .AddInMemoryCollection(
                    new Dictionary<string, string?> { ["Extensions:Directory"] = Path.Combine(dataRoot, "extensions") }
                )
                .Build();
            services.AddScoped<ISettingsDbContext>(provider => provider.GetRequiredService<AgwDbContext>());
            services.AddScoped<ISettingsPersistence, EfSettingsPersistence>();
            services.AddScoped<ICurrentUser, UserInfoService>();
            services.AddSettings();
            services.AddTestExtensions(extensionConfiguration);
        }
        Services = services.BuildServiceProvider();
    }

    public TimeProvider Clock { get; }

    public DbContextOptions<AgwDbContext> DbOptions { get; }

    public InMemoryApplicationLock Locks { get; } = new();

    public ServiceProvider Services { get; }

    public TurnBroadcastRegistry Broadcasts => Services.GetRequiredService<TurnBroadcastRegistry>();

    public InProcessTurnRegistry InProcessTurns => Services.GetRequiredService<InProcessTurnRegistry>();

    public DurableExecutionCoordinator Coordinator => Services.GetRequiredService<DurableExecutionCoordinator>();

    public IDurableExecutionLeases Leases => Services.GetRequiredService<IDurableExecutionLeases>();

    public static async Task<TurnPersistenceTestKit> CreateAsync(
        TimeProvider? clock = null,
        ExecutionRuntimeOptions? executionOptions = null,
        Action<IServiceCollection>? configure = null,
        params IInterceptor[] interceptors
    )
    {
        var path = Path.Combine(AppContext.BaseDirectory, "test-databases", $"agw-turns-{Guid.NewGuid():N}.db");
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite($"Data Source={path};Pooling=False")
            .UseSnakeCaseNamingConvention()
            .AddInterceptors(interceptors)
            .Options;
        var kit = new TurnPersistenceTestKit(
            options,
            () =>
            {
                File.Delete(path);
                return ValueTask.CompletedTask;
            },
            clock ?? TimeProvider.System,
            executionOptions ?? new ExecutionRuntimeOptions(),
            configure
        );
        await using var context = kit.CreateContext();
        await context.Database.EnsureCreatedAsync(TestContext.Current.CancellationToken);
        return kit;
    }

    /// <summary>
    /// 在隔离的 PostgreSQL 测试服务器上创建独立数据库并执行真实迁移；释放时删除该数据库。数据库时间取 PostgreSQL 的 now()。
    /// Creates a dedicated database on an isolated PostgreSQL test server and applies the real migrations; disposal drops that database. Database time comes from PostgreSQL now().
    /// </summary>
    public static async Task<TurnPersistenceTestKit> CreatePostgresAsync(
        string adminConnectionString,
        ExecutionRuntimeOptions? executionOptions = null,
        Action<IServiceCollection>? configure = null,
        params IInterceptor[] interceptors
    )
    {
        var token = TestContext.Current.CancellationToken;
        var settings = new NpgsqlConnectionStringBuilder(adminConnectionString) { Pooling = false };
        var adminSettings = settings.ConnectionString;
        var database = $"agw_turn_test_{Guid.NewGuid():N}";
        await using (var admin = new NpgsqlConnection(adminSettings))
        {
            await admin.OpenAsync(token);
            await using var create = new NpgsqlCommand($"CREATE DATABASE \"{database}\"", admin);
            await create.ExecuteNonQueryAsync(token);
        }
        settings.Database = database;
        var options = new DbContextOptionsBuilder<AgwDbContext>();
        AgwDbContextOptionsConfigurator.Configure(options, DatabaseProvider.Postgres, settings.ConnectionString);
        options.AddInterceptors(interceptors);
        var kit = new TurnPersistenceTestKit(
            options.Options,
            async () =>
            {
                await using var admin = new NpgsqlConnection(adminSettings);
                await admin.OpenAsync(CancellationToken.None);
                await using var drop = new NpgsqlCommand($"DROP DATABASE \"{database}\" WITH (FORCE)", admin);
                await drop.ExecuteNonQueryAsync(CancellationToken.None);
            },
            TimeProvider.System,
            executionOptions ?? new ExecutionRuntimeOptions(),
            configure
        );
        await using var context = kit.CreateContext();
        await context.Database.MigrateAsync(token);
        return kit;
    }

    /// <summary>
    /// 与本环境共用数据库的另一个实例：服务、协调器、广播与实例身份都独立；释放时不删除数据库。
    /// Another instance sharing this kit's database, with its own services, coordinator, broadcasts and instance identity; disposal keeps the database.
    /// </summary>
    public TurnPersistenceTestKit CreatePeer(
        ExecutionRuntimeOptions? executionOptions = null,
        Action<IServiceCollection>? configure = null
    ) =>
        new(
            DbOptions,
            () => ValueTask.CompletedTask,
            Clock,
            executionOptions ?? new ExecutionRuntimeOptions(),
            configure
        );

    public AgwDbContext CreateContext() => new(DbOptions);

    public async Task SeedAgentAsync(Guid agentId, string userId = UserId)
    {
        await using var context = CreateContext();
        context.Agents.Add(
            new Agent
            {
                Id = agentId,
                Name = $"test-agent-{agentId:N}",
                Type = AgentType.System,
                CreateBy = userId,
            }
        );
        await context.SaveChangesAsync(TestContext.Current.CancellationToken);
    }

    public async Task SeedAgentflowAsync(Guid agentflowId, string userId = UserId)
    {
        await using var context = CreateContext();
        var now = Clock.GetUtcNow();
        context.Agentflows.Add(
            new Agentflow
            {
                Id = agentflowId,
                Name = $"test-agentflow-{agentflowId:N}",
                LatestRevision = 1,
                PublishedRevision = 1,
                CreateBy = userId,
                CreateTime = now,
            }
        );
        context.AgentflowRevisions.Add(
            new AgentflowRevision
            {
                AgentflowId = agentflowId,
                Revision = 1,
                CreateBy = userId,
                CreateTime = now,
                UpdateBy = userId,
            }
        );
        await context.SaveChangesAsync(TestContext.Current.CancellationToken);
    }

    /// <summary>
    /// 在新的作用域中解析服务；作用域随测试环境一起释放。
    /// Resolves a service in a new scope that is disposed with the kit.
    /// </summary>
    public T ResolveScoped<T>()
        where T : notnull
    {
        var scope = Services.CreateAsyncScope();
        _scopes.Add(scope);
        return scope.ServiceProvider.GetRequiredService<T>();
    }

    public static IDisposable EnterUser(string userId = UserId) =>
        UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, userId)], "Test"))
        );

    /// <summary>
    /// 写入一个属于用户的项目与对话，返回对应的项目任务。
    /// Writes a project and conversation owned by the user and returns the matching project task.
    /// </summary>
    public async Task<AgentExecutionTask> SeedConversationAsync(string userId = UserId, string contextId = ContextId)
    {
        var task = new AgentExecutionTask
        {
            TaskId = Guid.CreateVersion7(),
            ProjectConversationId = Guid.CreateVersion7(),
            ProjectId = Guid.CreateVersion7(),
            ContextId = contextId,
            Title = "Turn test",
            CreateTime = Clock.GetUtcNow(),
        };
        await SeedConversationAsync(task, userId);
        return task;
    }

    /// <summary>
    /// 写入属于用户的项目；已经存在时保持不变。
    /// Writes a project owned by the user; an existing project stays unchanged.
    /// </summary>
    public async Task SeedProjectAsync(Guid projectId, string userId = UserId)
    {
        await using var context = CreateContext();
        if (await context.Projects.IgnoreQueryFilters().AnyAsync(project => project.Id == projectId))
            return;
        context.Projects.Add(
            new Project
            {
                Id = projectId,
                Name = $"Test-{projectId:N}",
                Workspace = AppContext.BaseDirectory,
                CreateBy = userId,
            }
        );
        await context.SaveChangesAsync(TestContext.Current.CancellationToken);
    }

    /// <summary>
    /// 写入测试已有任务对应的项目与对话；已经存在的行保持不变。
    /// Writes the project and conversation of a task a test already has; existing rows stay unchanged.
    /// </summary>
    public async Task SeedConversationAsync(
        AgentExecutionTask task,
        string userId = UserId,
        string extensionId = ConversationCreators.Host
    )
    {
        await SeedProjectAsync(task.ProjectId, userId);
        await using var context = CreateContext();
        if (
            !await context
                .ProjectConversations.IgnoreQueryFilters()
                .AnyAsync(conversation => conversation.Id == task.ProjectConversationId)
        )
            context.ProjectConversations.Add(
                new ProjectConversation
                {
                    Id = task.ProjectConversationId,
                    ProjectId = task.ProjectId,
                    ContextId = task.ContextId,
                    Generation = task.Generation,
                    ExtensionId = extensionId,
                    CreateBy = userId,
                }
            );
        await context.SaveChangesAsync(TestContext.Current.CancellationToken);
    }

    /// <summary>
    /// 实际的 Projects 任务解析：解析任务时插入对话并按请求方记录或检查创建方。
    /// The real Projects task resolution: resolving a task inserts the conversation and records or checks the creator for the requester.
    /// </summary>
    public IProjectTaskFacade CreateProjectTasks()
    {
        var scope = Services.CreateAsyncScope();
        _scopes.Add(scope);
        var dbContext = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        var userInfo = new UserInfoService();
        var projectResolver = new ProjectResolver(dbContext, userInfo);
        var taskExecution = new TaskExecutionAppService(
            dbContext,
            projectResolver,
            new ConversationHistoryDomainService(),
            Clock,
            userInfo,
            new ConversationCreatorStore(dbContext)
        );
        return new ProjectTaskFacade(
            taskExecution,
            dbContext,
            new TaskAppService(dbContext, projectResolver, taskExecution, userInfo),
            userInfo
        );
    }

    /// <summary>
    /// 使用 Projects 模块的真实服务创建运行时 Facade。
    /// Creates the runtime facade with the Projects module's production services.
    /// </summary>
    public IProjectRuntimeFacade CreateProjectRuntime()
    {
        var projectServices = _projectRuntimeServices;
        if (projectServices is null)
        {
            var configuration = new ConfigurationBuilder().Build();
            var services = new ServiceCollection();
            services.AddLogging();
            services.AddSingleton(Services.GetRequiredService<AgwDataPaths>());
            services.AddFiles(configuration);
            services.AddProjects(configuration);
            projectServices = services.BuildServiceProvider();
            _projectRuntimeServices = projectServices;
        }

        var scope = Services.CreateAsyncScope();
        _scopes.Add(scope);
        var dbContext = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        var currentUser = new UserInfoService();
        var workspaceAccess = projectServices.GetRequiredService<IProjectWorkspaceAccess>();
        var projectService = new ProjectAppService(
            dbContext,
            new ProjectResourceBindingDomainService(
                new AgentCatalogFacade(dbContext, currentUser),
                new SkillReferenceFacade(dbContext, currentUser),
                new ConnectionReferenceFacade(dbContext, currentUser)
            ),
            new ProjectDeletionCoordinator(
                dbContext,
                Locks,
                scope.ServiceProvider.GetRequiredService<IDurableExecutionScopeMaintenance>(),
                Clock
            ),
            new ProjectResolver(dbContext, currentUser),
            currentUser,
            Services.GetRequiredService<AgwDataPaths>(),
            workspaceAccess,
            projectServices.GetRequiredService<ProjectOwnershipCache>()
        );
        return new ProjectRuntimeFacade(projectService, workspaceAccess);
    }

    public ExecutionInputService CreateExecutionInputService(AgwDbContext db) =>
        new(
            db,
            new AgentflowRevisionSnapshotReader(db),
            new AgentflowAgentNodeEnumerator(db),
            CreateProjectRuntime(),
            new ProjectDefaultResolver(new ProjectResolver(db, new UserInfoService())),
            Microsoft.Extensions.Options.Options.Create(new ExecutionProviderOptions())
        );

    /// <summary>
    /// 实际的写入检查：extension 只能写入自己创建的对话、开放对话与草稿对话。
    /// The real write check: an extension may write only its own, open and draft conversations.
    /// </summary>
    public IProjectConversationAccessFacade CreateConversationAccess()
    {
        var scope = Services.CreateAsyncScope();
        _scopes.Add(scope);
        return new ProjectConversationAccessFacade(scope.ServiceProvider.GetRequiredService<AgwDbContext>());
    }

    /// <summary>
    /// 为对话写入一个已结束的 Turn 行，与一次已受理的 Turn 一致。
    /// Writes a finished turn row for the conversation, matching one accepted turn.
    /// </summary>
    public async Task AddTurnAsync(Guid conversationId)
    {
        await using var context = CreateContext();
        context.ProjectConversationTurns.Add(
            new ProjectConversationTurn
            {
                Id = Guid.CreateVersion7(),
                ProjectConversationId = conversationId,
                TargetId = Guid.CreateVersion7(),
                Status = ProjectConversationTurnStatus.Completed,
                InputMessageId = Guid.CreateVersion7(),
                StartedAt = Clock.GetUtcNow(),
                FinishedAt = Clock.GetUtcNow(),
            }
        );
        await context.SaveChangesAsync(TestContext.Current.CancellationToken);
    }

    public async Task<ProjectConversation> ReadConversationAsync(Guid conversationId)
    {
        await using var context = CreateContext();
        return await context
            .ProjectConversations.IgnoreQueryFilters()
            .AsNoTracking()
            .SingleAsync(conversation => conversation.Id == conversationId, TestContext.Current.CancellationToken);
    }

    public async Task<int> CountTurnsAsync(Guid conversationId)
    {
        await using var context = CreateContext();
        return await context
            .ProjectConversationTurns.IgnoreQueryFilters()
            .CountAsync(turn => turn.ProjectConversationId == conversationId, TestContext.Current.CancellationToken);
    }

    /// <summary>
    /// 把对话的 Generation 改为指定值，与另一个进程提交的重置一致。
    /// Sets the conversation generation, matching a reset committed by another process.
    /// </summary>
    public async Task SetGenerationAsync(Guid conversationId, int generation)
    {
        await using var context = CreateContext();
        await context
            .ProjectConversations.IgnoreQueryFilters()
            .Where(conversation => conversation.Id == conversationId)
            .ExecuteUpdateAsync(
                setters => setters.SetProperty(conversation => conversation.Generation, generation),
                TestContext.Current.CancellationToken
            );
    }

    /// <summary>
    /// 用真实的受理事务创建受理服务；Durable 协调器为空时是进程内受理。
    /// Creates an acceptance service over the real acceptance transaction; a null durable coordinator means in-process acceptance.
    /// </summary>
    public TurnAcceptanceService CreateAcceptance(
        IProjectTaskFacade? projectTasks,
        IProjectRuntimeFacade projects,
        DurableExecutionCoordinator? durable = null,
        ExecutionPermissionService? permissions = null,
        IExtensionExecutionSelectionResolver? extensionSelectionResolver = null,
        IExtensionCapabilityCatalog? extensionCapabilityCatalog = null,
        ConversationBroadcastRegistry? conversations = null
    )
    {
        var scope = Services.CreateAsyncScope();
        _scopes.Add(scope);
        var dbContext = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        IExtensionCapabilityCatalog catalog =
            extensionCapabilityCatalog ?? scope.ServiceProvider.GetRequiredService<IExtensionCapabilityCatalog>();
        var resolver =
            extensionSelectionResolver
            ?? new ExtensionExecutionSelectionResolver(
                CreateAgentAppService(dbContext, scope.ServiceProvider.GetRequiredService<IUserInfoService>(), Locks),
                new AgentflowDefinitionReader(dbContext),
                catalog,
                scope.ServiceProvider.GetRequiredService<IConnectionCapabilityResolver>()
            );
        return new TurnAcceptanceService(
            projectTasks!,
            projects,
            scope.ServiceProvider.GetRequiredService<ITurnAcceptanceWriter>(),
            scope.ServiceProvider.GetRequiredService<IConversationTurnStore>(),
            Broadcasts,
            InProcessTurns,
            Clock,
            catalog,
            resolver,
            Options.Create(new AgwTelemetryOptions()),
            permissions,
            durable,
            conversations
        );
    }

    internal static AgentAppService CreateAgentAppService(
        AgwDbContext context,
        IUserInfoService currentUser,
        IApplicationLock applicationLock
    )
    {
        var skillReferences = new SkillReferenceFacade(context, currentUser);
        var connectionReferences = new ConnectionReferenceFacade(context, currentUser);
        var modelProviderReferences = new ModelProviderReferenceFacade(context, currentUser);
        var definitionRepository = new AgentDefinitionRepository(context, currentUser);
        return new AgentAppService(
            context,
            new AgentDefinitionDomainService(definitionRepository, modelProviderReferences),
            new AgentResourceBindingDomainService(definitionRepository, skillReferences, connectionReferences),
            modelProviderReferences,
            skillReferences,
            currentUser,
            new AgentDeletionCoordinator(context, applicationLock, CreateRevisionUsageReader(context)),
            applicationLock,
            TestAgentAppService.CardClient,
            TimeProvider.System
        );
    }

    internal static IAgentflowRevisionUsageReader CreateRevisionUsageReader(AgwDbContext context) =>
        new Agw.Agents.Execution.Agentflows.Checkpoints.AgentflowRevisionUsageReader(
            context,
            new Agw.Projects.Infrastructure.ConversationTurnStore(context, TimeProvider.System),
            new AgentflowRevisionSnapshotReader(context)
        );

    /// <summary>
    /// 为直接交给协调器的请求写入对话、Turn 行与本 Turn 的广播，与受理事务提交后的状态一致；请求不带输入行。
    /// Writes the conversation, turn row and turn broadcast for a request handed directly to a coordinator, matching the state after the acceptance transaction; the request carries no input row.
    /// </summary>
    public async Task<ExecutionRequest> RegisterTurnAsync(ExecutionRequest request)
    {
        await SeedConversationAsync(request.Task, request.UserId);
        using var user = EnterUser(request.UserId);
        await using var scope = Services.CreateAsyncScope();
        await scope
            .ServiceProvider.GetRequiredService<IConversationTurnStore>()
            .AcceptAsync(
                new AcceptConversationTurnRequest
                {
                    TurnId = request.TurnId,
                    ProjectId = request.Task.ProjectId,
                    ContextId = request.Task.ContextId,
                    ConversationId = request.Task.ProjectConversationId,
                    Generation = request.Task.Generation,
                    TaskId = request.Task.TaskId,
                    TargetId = request.Target.AgentId,
                    TargetType =
                        request.Target.AgentType == AgentRuntimeType.Agentflow
                            ? ConversationTurnTargetType.Agentflow
                            : ConversationTurnTargetType.Agent,
                },
                TestContext.Current.CancellationToken
            );
        Broadcasts.GetOrCreate(request.TurnId, request.UserId);
        return request with { InputMessageId = null };
    }

    public static TurnEnvelope CreateEnvelope(Guid turnId, AgentExecutionTask task, ExecutionTarget target) =>
        new(
            turnId,
            task.ProjectConversationId,
            target.AgentId,
            target.AgentType,
            turnId.ToString("D"),
            target.AgentflowRevision
        );

    public static AgwUserInput CreateInput(string content) =>
        new()
        {
            MessageId = Guid.CreateVersion7().ToString("D"),
            Contents = [new AgwTextContent { Content = content }],
        };

    public static ExecutionSettings CreateSettings(Guid projectId, Guid conversationId, string? extensionId = null) =>
        SettingCommandMapper.FromCommand(new SettingCommand(projectId, conversationId, extensionId: extensionId));

    public async Task<ProjectConversationTurn> ReadTurnAsync(Guid turnId)
    {
        await using var context = CreateContext();
        return await context
            .ProjectConversationTurns.IgnoreQueryFilters()
            .AsNoTracking()
            .SingleAsync(turn => turn.Id == turnId, TestContext.Current.CancellationToken);
    }

    public async Task<DurableExecutionRecord> ReadExecutionAsync(Guid turnId)
    {
        await using var context = CreateContext();
        return await context
            .DurableExecutions.IgnoreQueryFilters()
            .AsNoTracking()
            .SingleAsync(execution => execution.Id == turnId, TestContext.Current.CancellationToken);
    }

    public async Task<List<DurableExecutionEventRecord>> ReadEventsAsync(Guid turnId)
    {
        await using var context = CreateContext();
        return await context
            .DurableExecutionEvents.IgnoreQueryFilters()
            .AsNoTracking()
            .Where(entry => entry.TurnId == turnId)
            .OrderBy(entry => entry.TurnSequence)
            .ToListAsync(TestContext.Current.CancellationToken);
    }

    public async Task<List<ProjectConversationChatHistory>> ReadHistoryAsync(Guid conversationId)
    {
        await using var context = CreateContext();
        return await context
            .ProjectConversationChatHistories.IgnoreQueryFilters()
            .AsNoTracking()
            .Where(row => row.ConversationId == conversationId && row.ConversationSequence != null)
            .OrderBy(row => row.ConversationSequence)
            .ToListAsync(TestContext.Current.CancellationToken);
    }

    public async ValueTask DisposeAsync()
    {
        foreach (var scope in _scopes)
            await scope.DisposeAsync();
        if (_projectRuntimeServices is not null)
            await _projectRuntimeServices.DisposeAsync();
        await Services.DisposeAsync();
        await _dropDatabase();
    }
}
