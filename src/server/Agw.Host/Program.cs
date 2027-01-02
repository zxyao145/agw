using System.Collections.Concurrent;
using System.Net;
using System.Reflection;
using Agw.A2A.Extensions;
using Agw.Agents;
using Agw.Agents.Contracts.Execution;
using Agw.Agents.Execution;
using Agw.Agents.Execution.Diagnostics;
using Agw.Agents.ExternalAgents.Acp;
using Agw.Auth.Extensions;
using Agw.Events;
using Agw.Events.Api;
using Agw.Extensions;
using Agw.Extensions.Contracts;
using Agw.Files;
using Agw.Host.Data;
using Agw.Host.Hosting;
using Agw.Host.Logging;
using Agw.Host.Middleware;
using Agw.Host.OpenApi;
using Agw.Host.Runtime;
using Agw.Infrastructure;
using Agw.Infrastructure.Configuration;
using Agw.Infrastructure.Data;
using Agw.Infrastructure.Data.Encryption;
using Agw.Integrations.Extensions;
using Agw.Jobs;
using Agw.Notifications;
using Agw.Notifications.Api;
using Agw.Projects;
using Agw.Providers;
using Agw.Settings;
using Agw.Setup.Middleware;
using Agw.Setup.Services;
using Agw.Shared.Configuration;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Data.Abstractions;
using Agw.Shared.Exceptions;
using Agw.Shared.Results;
using Agw.Shared.Runtime;
using Agw.Skills;
using Agw.Tools;
using Bens.Results;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using OpenTelemetry.Logs;
using OpenTelemetry.Metrics;
using OpenTelemetry.Resources;
using OpenTelemetry.Trace;
using Scalar.AspNetCore;
using Serilog;
using Serilog.Core;
using Serilog.Debugging;

namespace Agw.Host;

public static class AgwHostApplication
{
    [Obsolete]
    public static async Task RunAsync(string[] args, AgwHostProfile profile, params IAgwHostModule[] modules)
    {
        var hasControlPlane = profile is AgwHostProfile.ControlPlane or AgwHostProfile.Standalone;
        var hasDataPlane = profile is AgwHostProfile.DataPlane or AgwHostProfile.Standalone;
        var contentRootPath = AppContext.BaseDirectory;
        // 启动失败诊断使用的阶段和相关路径；发布运行信息后启动完成。
        // Stage and related path for startup failure diagnostics; startup completes after publishing runtime information.
        var startupStage = ServerStartupStage.Configuration;
        string? startupPath = null;
        var started = false;

        try
        {
            if (args.Length > 0 && string.Equals(args[0], "serve", StringComparison.OrdinalIgnoreCase))
            {
                args = args[1..];
            }

            if (
                string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("ASPNETCORE_URLS"))
                && !string.Equals(
                    Environment.GetEnvironmentVariable("DOTNET_RUNNING_IN_CONTAINER"),
                    "true",
                    StringComparison.OrdinalIgnoreCase
                )
            )
            {
                Environment.SetEnvironmentVariable("ASPNETCORE_URLS", LocalServerEndpointResolver.ResolveDefaultUrl());
            }

            var builder = WebApplication.CreateBuilder(
                new WebApplicationOptions { Args = args, ContentRootPath = contentRootPath }
            );

            startupStage = ServerStartupStage.DataPaths;
            var dataPaths = AgwDataPaths.ResolveFromConfiguration(builder.Configuration);
            if (await AcpCommand.TryRunAsync(args, builder.Configuration, dataPaths))
                return;

            startupStage = ServerStartupStage.Directories;
            dataPaths.EnsureCreated(directory => startupPath = directory);

            startupStage = ServerStartupStage.Logger;
            startupPath = dataPaths.LogsDirectory;
            Log.Logger = CreateLogger(builder.Configuration, dataPaths, profile);
            Log.Information("Starting Agw {HostProfile} Host", profile);

            startupStage = ServerStartupStage.Deployment;
            startupPath = dataPaths.Root;
            ServerDeploymentConfiguration.Apply(builder.Configuration);
            ServerDeploymentConfiguration.Validate(profile, builder.Configuration);
            var traceProvider = ExecutionTraceConfiguration.ResolveProvider(builder.Configuration);

            // Server 第一次访问数据库之前确立 WAL，命令行子命令也包括在内。
            // WAL is established before the Server's first database access, including command-line subcommands.
            startupStage = ServerStartupStage.Database;
            var databaseSettings =
                builder.Configuration.GetSection(DatabaseSettings.SectionName).Get<DatabaseSettings>()
                ?? new DatabaseSettings();
            var databaseConnectionString = DatabaseConnectionStringResolver.Resolve(
                databaseSettings.Provider,
                databaseSettings.ConnectionString,
                dataPaths
            );
            if (databaseSettings.Provider == DatabaseProvider.Sqlite)
            {
                startupPath = new SqliteConnectionStringBuilder(databaseConnectionString).DataSource;
                var databaseFile = SqliteJournalMode.EnsureWriteAheadLog(databaseConnectionString);
                Log.Information("SQLite database {DatabaseFile} uses WAL journal mode", databaseFile ?? ":memory:");
            }

            startupStage = ServerStartupStage.HostStart;
            builder.Services.AddSingleton(dataPaths);
            builder.Services.AddSingleton(TimeProvider.System);
            builder
                .Services.AddDataProtection()
                .ConfigureAgwApplication()
                .PersistKeysToFileSystem(new DirectoryInfo(dataPaths.KeysDirectory));

            // Use Serilog for logging
            builder.Host.UseSerilog();

            // Configure OpenTelemetry
            var serviceName = builder.Configuration.GetValue<string>("OpenTelemetry:ServiceName") ?? $"Agw.{profile}";
            if (profile != AgwHostProfile.Standalone && string.Equals(serviceName, "Agw", StringComparison.Ordinal))
            {
                serviceName = $"Agw.{profile}";
            }
            var serviceVersion = builder.Configuration.GetValue<string>("OpenTelemetry:ServiceVersion") ?? "1.0.0";
            var configuredOtlpEndpoint = builder.Configuration.GetValue<string>("OpenTelemetry:OtlpEndpoint");

            if (!string.IsNullOrWhiteSpace(configuredOtlpEndpoint))
            {
                var otlpEndpoint = new Uri(configuredOtlpEndpoint);
                builder
                    .Services.AddOpenTelemetry()
                    .ConfigureResource(resource =>
                        resource.AddService(serviceName: serviceName, serviceVersion: serviceVersion)
                    )
                    .WithTracing(tracing =>
                        tracing
                            .AddAspNetCoreInstrumentation()
                            .AddHttpClientInstrumentation()
                            .AddEntityFrameworkCoreInstrumentation(options =>
                            {
                                options.EnrichWithIDbCommand = (activity, command) =>
                                {
                                    activity.SetTag("db.command.text", command.CommandText);
                                };
                            })
                            .AddSource("Agw.*")
                            // 执行中创建的 chat span 补上 gen_ai.conversation.id。
                            // Adds gen_ai.conversation.id to chat spans created during execution.
                            .AddProcessor(serviceProvider => new GenAIConversationActivityProcessor(
                                serviceProvider.GetRequiredService<IAgentExecutionContextAccessor>()
                            ))
                            .AddOtlpExporter(options =>
                            {
                                options.Endpoint = otlpEndpoint;
                            })
                    )
                    .WithMetrics(metrics =>
                        metrics
                            .AddAspNetCoreInstrumentation()
                            .AddHttpClientInstrumentation()
                            .AddMeter("Agw.*")
                            .AddOtlpExporter(options =>
                            {
                                options.Endpoint = otlpEndpoint;
                            })
                    );

                builder.Logging.AddOpenTelemetry(logging =>
                {
                    logging.IncludeFormattedMessage = true;
                    logging.IncludeScopes = true;
                    logging.AddOtlpExporter(options =>
                    {
                        options.Endpoint = otlpEndpoint;
                    });
                });
            }

            builder.Services.AddExecutionTraces(builder.Configuration, traceProvider);

            if (hasControlPlane)
            {
                var mvcBuilder = builder
                    .Services.AddControllersWithViews()
                    .AddJsonOptions(options =>
                    {
                        options.JsonSerializerOptions.ReferenceHandler = System
                            .Text
                            .Json
                            .Serialization
                            .ReferenceHandler
                            .IgnoreCycles;
                        options.JsonSerializerOptions.AllowOutOfOrderMetadataProperties = true;
                    });
                foreach (var module in modules)
                {
                    module.AddApplicationParts(mvcBuilder.PartManager);
                }

                builder.Services.Configure<ApiBehaviorOptions>(options =>
                {
                    options.InvalidModelStateResponseFactory = context =>
                        ApiResult.BadRequest(context.ModelState, code: ErrorCodes.InvalidParam.Code);
                });
                ConfigureOpenApi(builder.Services);
            }
            builder.Services.AddApiResult();
            builder.Services.AddHttpClient();
            var allowedOrigins = builder.Configuration.GetSection("Auth:AllowedOrigins").Get<string[]>() ?? [];
            builder.Services.AddCors(options =>
            {
                options.AddPolicy(
                    "AgwDesktop",
                    policy =>
                    {
                        policy.WithOrigins(allowedOrigins).AllowAnyHeader().AllowAnyMethod().AllowCredentials();
                    }
                );
            });
            if (hasDataPlane)
            {
                builder.Services.AddSignalR(options =>
                {
                    options.MaximumReceiveMessageSize = 16 * 1024 * 1024;
                });
            }
            builder.Services.Configure<ForwardedHeadersOptions>(options =>
            {
                options.ForwardedHeaders =
                    ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedHost | ForwardedHeaders.XForwardedProto;
                options.ForwardLimit = 1;
                var configuredProxies =
                    builder.Configuration.GetSection("ReverseProxy:TrustedProxies").Get<string[]>() ?? [];
                foreach (var configuredProxy in configuredProxies)
                {
                    if (IPAddress.TryParse(configuredProxy, out var address))
                        options.KnownProxies.Add(address);
                }
            });
            builder.Services.AddHealthChecks();

            // add module
            var moduleServices = builder.Services;
            if (hasDataPlane)
            {
                moduleServices.AddA2A(builder.Configuration);
            }
            moduleServices
                .AddTools(builder.Configuration)
                .AddAgents(builder.Configuration)
                .AddAgentExecution(
                    builder.Configuration,
                    new Agw.Agents.Execution.DependencyInjection.RegistrationOptions(
                        AddExecutionTransport: hasDataPlane,
                        AddDistributedWorker: hasDataPlane,
                        AddRuntime: hasDataPlane
                    )
                )
                .AddFiles(builder.Configuration)
                .AddInfrastructure(builder.Configuration)
                .AddExtensionInfrastructure()
                .AddExtensions(builder.Configuration, profile.ToString())
                .AddExtensionMarketplace(profile == AgwHostProfile.Standalone)
                .AddExtensionCapabilities()
                .AddEvents(runWorkers: hasControlPlane)
                .AddNotifications(builder.Configuration, runWorkers: hasControlPlane)
                .AddJobs()
                .AddProviders(builder.Configuration)
                .AddSkills(builder.Configuration)
                .AddProjects(builder.Configuration)
                .AddAuth()
                .AddSettings()
                .AddSetup(builder.Configuration, readOnly: profile == AgwHostProfile.DataPlane)
                .AddIntegrations(builder.Configuration);

            if (hasControlPlane)
            {
                builder.Services.AddOidcAuthentication(builder.Configuration, builder.Environment);
                builder.Services.AddEventWorkers();
            }

            // 数据库 AuditUserId 提供者
            builder.Services.AddScoped<IEntityAuditUserIdProvider, EntityAuditUserIdProvider>();

            builder.Services.AddHybridCache();
            builder.Services.AddScoped<IExtensionDeploymentIdentity, ExtensionDeploymentIdentity>();
            builder.Services.AddExtensionHostCapability<Agw.Projects.Contracts.Runtime.IProjectRuntimeFacade>();
            builder.Services.AddExtensionHostCapability<Agw.Projects.Contracts.Runtime.IProjectOwnershipFacade>();
            builder.Services.AddExtensionHostCapability<Agw.Projects.Contracts.Runtime.IProjectDefaultResolver>();
            builder.Services.AddExtensionHostCapability<Agw.Skills.Contracts.References.ISkillReferenceFacade>();
            builder.Services.AddExtensionHostCapability<Agw.Events.Contracts.IEventPublisher>();
            builder.Services.AddExtensionHostCapability<IExtensionCallerAccessor>();
            builder.Services.AddSingleton<IExtensionServerAddress, ExtensionServerAddress>();
            builder.Services.AddExtensionHostCapability<IExtensionServerAddress>();
            builder.Services.AddExtensionHostCapability<Agw.Events.Contracts.IEventScheduler>();
            builder.Services.AddExtensionHostCapability<Agw.Events.Contracts.IEventSubscriptionFacade>();
            builder.Services.AddExtensionHostCapability<Agw.Events.Contracts.IEventSourceFacade>();
            builder.Services.AddExtensionHostCapability<Agw.Events.Contracts.IEventContextFacade>();
            builder.Services.AddExtensionHostCapability<Agw.Notifications.Contracts.INotificationFacade>();
            builder.Services.AddExtensionHostCapability<Agw.Notifications.Contracts.INotificationAnswerFacade>();
            builder.Services.AddExtensionHostCapability<Agw.Agents.Contracts.Execution.IQuestionResponseFacade>();
            builder.Services.AddExtensionHostCapability<Agw.Agents.Contracts.Execution.IBackgroundExecutionFacade>();
            builder.Services.AddExtensionHostCapability<Agw.Agents.Contracts.Catalog.IAgentCatalogFacade>();
            builder.Services.AddExtensionHostCapability<Agw.Integrations.Contracts.IConnectionAuthorizationFacade>();

            var app = builder.Build();
            var stateStore = app.Services.GetRequiredService<DatabaseInitializationStateStore>();
            await stateStore.RefreshAsync();
            if (hasControlPlane && await ServerCommand.TryRunAsync(args, stateStore))
                return;
            _ = app.Services.GetRequiredService<ToolRegistryService>();
            Log.Information("Database provider: {DatabaseProvider}", databaseSettings.Provider);
            Log.Debug(
                "Database connection string: {DatabaseConnectionString}",
                DatabaseConnectionStringResolver.ToSafeLogValue(databaseConnectionString)
            );

            // 首次 Setup 负责迁移和示例数据。后续启动先迁移表结构，再维护系统数据。
            // Setup migrates and seeds examples. Subsequent starts migrate before maintaining system data.
            if (hasControlPlane)
            {
                using var scope = app.Services.CreateScope();
                var configuredSetupInitializer = scope.ServiceProvider.GetRequiredService<ConfiguredSetupInitializer>();
                var initializedFromConfiguration = await configuredSetupInitializer.InitializeIfConfiguredAsync();
                if (!initializedFromConfiguration && stateStore.IsInitialized)
                {
                    await using var initializationLock = await scope
                        .ServiceProvider.GetRequiredService<IApplicationLock>()
                        .AcquireAsync("host-startup-initialization", CancellationToken.None);
                    startupStage = ServerStartupStage.Database;
                    var database = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
                    await database.Database.MigrateAsync();
                    startupStage = ServerStartupStage.HostStart;
                    var seeder = scope.ServiceProvider.GetRequiredService<DbSeeder>();
                    await seeder.MaintainSystemDataAsync();
                }
            }

            if (hasControlPlane && app.Environment.IsDevelopment())
            {
                app.MapOpenApi();
                app.MapScalarApiReference();
            }

            app.UseForwardedHeaders();
            app.UseMiddleware<TraceIdResponseHeaderMiddleware>();

            // Add Serilog request logging
            app.UseSerilogRequestLogging(options =>
            {
                options.EnrichDiagnosticContext = (diagnosticContext, httpContext) =>
                {
                    diagnosticContext.Set("RequestHost", httpContext.Request.Host.Value);
                    diagnosticContext.Set("RequestScheme", httpContext.Request.Scheme);
                };
            });
            app.UseMiddleware<ClientClosedRequestMiddleware>();

            app.UseCors("AgwDesktop");
            if (hasControlPlane)
            {
                app.UseMiddleware<InitializationGuardMiddleware>();
            }
            app.UseMiddleware<AgwApiExceptionMiddleware>();
            app.UseAgwAuth();
            if (hasControlPlane)
            {
                app.UseDefaultFiles();
                app.UseStaticFiles();
            }
            app.UseRouting();
            app.UseAuthorization();

            foreach (var module in modules)
            {
                module.MapEndpoints(app);
            }
            if (hasControlPlane)
            {
                app.MapExtensionEndpoints();
                app.MapEventSourcesApi();
                app.MapEventsApi();
                app.MapNotificationsApi();
            }
            app.MapGet("/api/health/live", () => Results.Ok(new { status = "live", hostProfile = profile.ToString() }));
            app.MapGet(
                "/api/health/ready",
                async (IServerInitializationState initializationState, AgwDbContext dbContext) =>
                {
                    if (!initializationState.IsInitialized || !await dbContext.Database.CanConnectAsync())
                    {
                        return Results.StatusCode(StatusCodes.Status503ServiceUnavailable);
                    }
                    return Results.Ok(new { status = "ready", hostProfile = profile.ToString() });
                }
            );
            if (hasControlPlane)
            {
                app.MapFallbackToFile("404.html");
            }

            if (hasControlPlane && !app.Services.GetRequiredService<IServerInitializationState>().IsInitialized)
            {
                var setupCodeService = app.Services.GetRequiredService<SetupCodeService>();
                Log.Warning("Agw remote setup code: {SetupCode}", setupCodeService.CurrentCode);
            }

            Log.Information("Agw Host configured successfully");

            if (
                !app.Services.GetRequiredService<IOptions<ProjectWorkspaceOptions>>().Value.IsolationEnabled
                && app.Configuration.GetSection("Auth:Oidc:Providers")
                    .GetChildren()
                    .Any(provider => provider.GetValue<bool>("Enabled"))
            )
            {
                Log.Warning(
                    "Projects:Workspace:IsolationEnabled is disabled while OIDC providers are enabled; "
                        + "users share ~/.agw/projects and project directory isolation is not enforced"
                );
            }

            if (app.Services.GetRequiredService<IServerInitializationState>().IsInitialized)
            {
                await using var upgradeScope = app.Services.CreateAsyncScope();
                await upgradeScope
                    .ServiceProvider.GetRequiredService<Agw.Infrastructure.Agents.DurableTurnUpgrade>()
                    .UpgradeAsync(CancellationToken.None);
                if (
                    app.Services.GetRequiredService<
                        IOptions<Agw.Agents.Execution.Configuration.ExecutionRuntimeOptions>
                    >().Value.Provider == Agw.Agents.Contracts.Execution.ExecutionProvider.InProcess
                )
                {
                    await upgradeScope
                        .ServiceProvider.GetRequiredService<Agw.Infrastructure.Projects.InProcessTurnRecovery>()
                        .RecoverAsync(CancellationToken.None);
                }
            }

            await app.StartAsync();
            ServerRuntimeDescriptorStore? runtimeStore = null;
            if (profile == AgwHostProfile.Standalone)
            {
                var server = app.Services.GetRequiredService<IServer>();
                var serverAddresses = server.Features.Get<IServerAddressesFeature>()?.Addresses ?? app.Urls;
                var serverAddress =
                    serverAddresses
                        .Select(address => Uri.TryCreate(address, UriKind.Absolute, out var uri) ? uri : null)
                        .FirstOrDefault(uri => uri is { Scheme: "http" or "https" })
                    ?? new Uri(Environment.GetEnvironmentVariable("ASPNETCORE_URLS")!.Split(';')[0]);
                var publicHost = serverAddress.Host is "0.0.0.0" or "[::]" or "::" ? "127.0.0.1" : serverAddress.Host;
                var publicUrl = new UriBuilder(serverAddress) { Host = publicHost }.Uri.GetLeftPart(
                    UriPartial.Authority
                );
                var serverVersion =
                    Assembly
                        .GetEntryAssembly()
                        ?.GetCustomAttribute<AssemblyInformationalVersionAttribute>()
                        ?.InformationalVersion
                    ?? Assembly.GetEntryAssembly()?.GetName().Version?.ToString()
                    ?? "0.0.0-dev";
                runtimeStore = new ServerRuntimeDescriptorStore(dataPaths);
                await runtimeStore.WriteAsync(
                    new ServerRuntimeDescriptor(
                        SchemaVersion: 1,
                        Pid: Environment.ProcessId,
                        BaseUrl: publicUrl,
                        Port: serverAddress.Port,
                        ServerVersion: serverVersion,
                        ApiMajorVersion: 1,
                        StartedAt: app.Services.GetRequiredService<TimeProvider>().GetUtcNow()
                    )
                );
            }

            started = true;
            try
            {
                await app.WaitForShutdownAsync();
            }
            finally
            {
                if (runtimeStore != null)
                {
                    await runtimeStore.DeleteIfOwnedAsync(Environment.ProcessId);
                }
            }
        }
        catch (HostAbortedException hae)
        {
            Log.Warning(hae, "HostAbortedException");
        }
        catch (Exception ex) when (!started)
        {
            ServerStartupFailure.Write(Console.Error, TimeProvider.System, startupStage, profile, startupPath, ex);
            Log.Fatal(ex, "Agw {HostProfile} Host failed to start during {StartupStage}", profile, startupStage);
            Environment.ExitCode = ServerStartupFailure.ExitCode;
        }
        catch (Exception ex)
        {
            Log.Fatal(ex, "Agw Host terminated unexpectedly");
            Environment.ExitCode = 1;
        }
        finally
        {
            Log.CloseAndFlush();
        }
    }

    private static void ConfigureOpenApi(IServiceCollection services)
    {
        services.AddEndpointsApiExplorer();
        services.AddOpenApi(options =>
        {
            options.AddSchemaTransformer<AgwOpenApiSchemaTransformer>();
            options.AddSchemaTransformer<A2ACredentialsSchemaTransformer>();
            options.AddSchemaTransformer<AgentReasoningEffortSchemaTransformer>();
            options.AddDocumentTransformer<ModelResponseSchemaTransformer>();
            options.AddDocumentTransformer<ExtensionOpenApiDocumentTransformer>();
        });
    }

    private static Logger CreateLogger(
        ConfigurationManager configuration,
        AgwDataPaths dataPaths,
        AgwHostProfile profile
    )
    {
        // 构造期间的 SelfLog 消息表示配置错误；构造完成后的异步日志失败只写入 stderr。
        // SelfLog messages during construction are configuration errors; later asynchronous failures only go to stderr.
        var constructionErrors = new ConcurrentQueue<string>();
        SelfLog.Enable(message =>
        {
            Console.Error.WriteLine(message);
            constructionErrors.Enqueue(message);
        });
        var logger = AgwLoggerFactory.CreateLogger(configuration, dataPaths, profile);
        SelfLog.Enable(Console.Error);
        if (constructionErrors.IsEmpty)
            return logger;

        logger.Dispose();
        throw new AgwException(
            ErrorCodes.InvalidParam,
            $"Serilog reported errors while creating the logger: {string.Join(" ", constructionErrors)}"
        );
    }
}
