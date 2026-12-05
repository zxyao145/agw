using System.Text.Json;
using Agw.Agents.Application.A2A;
using Agw.Agents.Application.Acp;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Execution.Agents.Contracts;
using Agw.Agents.Execution.Agents.ExternalAgents;
using Agw.Agents.Execution.Agents.ExternalAgents.A2A;
using Agw.Agents.Execution.Agents.ExternalAgents.Acp;
using Agw.Agents.Execution.Agents.ExternalAgents.ClaudeCode;
using Agw.Agents.Execution.Agents.ExternalAgents.Codex;
using Agw.Agents.Execution.Agents.ExternalAgents.Pi;
using Agw.Agents.Execution.Agents.History;
using Agw.Agents.Execution.Agents.Middleware.Approval;
using Agw.Agents.Execution.Agents.Middleware.Telemetry;
using Agw.Agents.Execution.Steering;
using Agw.Agents.ExternalAgents;
using Agw.Agents.ExternalAgents.A2A;
using Agw.Agents.ExternalAgents.Acp;
using Agw.Auth.Contracts;
using Agw.Files.Abstracts;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Agw.Shared.Extensions;
using Agw.Shared.Utils;
using Agw.Tools.Impl.ToolBlocks.UserMemory;
using ClaudeCodeSdk.MAF;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using OpenAI.CodexSdk.AppServer;
using OpenAI.CodexSdk.AppServer.MAF;
using PiAgentSdk;
using PiAgentSdk.MAF;

namespace Agw.Agents.Execution.Agents.Runtime;

public partial class AgentRuntimeFactory
{
    private static readonly HashSet<string> PiReservedEnvironmentKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "PI_CODING_AGENT_DIR",
        "PI_CODING_AGENT_SESSION_DIR",
        "PI_OFFLINE",
        "PI_SKIP_VERSION_CHECK",
        "PI_TELEMETRY",
    };

    private async Task<AIAgent?> CreateExternalAgentAsync(
        CreateAiAgentRequest request,
        Project project,
        IReadOnlyDictionary<string, string> environmentVariables,
        CancellationToken cancellationToken,
        bool isBackground = false
    )
    {
        var engineKind = EngineKinds.Resolve(request.Agent);
        if (request.ToolPolicy == BackgroundToolPolicy.None && !BackgroundToolPolicySupport.SupportsNoTools(engineKind))
        {
            throw new AgwException(
                ErrorCodes.BackgroundToolPolicyUnsupported,
                $"The {engineKind} engine cannot run with tools disabled."
            );
        }

        if (engineKind == EngineKind.A2A)
        {
            return await CreateA2AAgentAsync(request, isBackground, cancellationToken).ConfigureAwait(false);
        }

        var workspace = AgentRuntimeFactoryUtil.ApplyWorkspaceSnapshot(project);
        await AgentRuntimeFactoryUtil
            .ValidateWorkspaceAsync(
                _services.GetRequiredService<IProjectWorkspaceAccess>(),
                workspace,
                cancellationToken
            )
            .ConfigureAwait(false);

        var modelConfiguration = await _agentAppService
            .GetExternalModelRuntimeConfigurationAsync(request.Agent.ExternalAgentKind, request.Agent.ModelProviderId)
            .ConfigureAwait(false);
        var capabilities = await _capabilityComposer
            .ComposeAsync(
                request.Agent,
                project,
                environmentVariables,
                cancellationToken,
                defaultMode: request.DefaultMode,
                conversationId: request.ConversationId,
                deferHumanInteractions: request.DeferHumanInteractions,
                toolPolicy: request.ToolPolicy
            )
            .ConfigureAwait(false);
        AIAgent? aiAgent = null;
        IAsyncDisposable? externalAgentResource = null;
        try
        {
            var userMemoryProvider = capabilities
                .ContextProviders.Select(static provider => provider.GetService<UserMemoryProvider>())
                .SingleOrDefault(static provider => provider != null);
            Func<CancellationToken, ValueTask<ChatMessage?>>? createMemoryContextAsync =
                userMemoryProvider == null ? null : userMemoryProvider.CreateContextMessageAsync;
            if (project.AdditionalDirectories.Count > 0)
            {
                var memoryContext = createMemoryContextAsync;
                createMemoryContextAsync = async token =>
                {
                    var memory = memoryContext == null ? null : await memoryContext(token).ConfigureAwait(false);
                    var context = new ChatMessage(
                        ChatRole.System,
                        $"Primary working directory: {project.Workspace}\nAdditional Project directories (file references use @<absolutePath>, with quotes around paths containing spaces):\n"
                            + string.Join(
                                "\n",
                                project.AdditionalDirectories.Select(directory =>
                                    $"- directoryId={directory.Id:D}: {directory.Path}"
                                )
                            )
                    );
                    if (memory != null)
                    {
                        foreach (var content in memory.Contents)
                        {
                            context.Contents.Add(content);
                        }
                    }
                    return context;
                };
            }
            var hasResponseSchema = !string.IsNullOrWhiteSpace(request.Agent.ResponseSchema);
            var historyProvider = CreateHistoryProvider(
                EngineKinds.Resolve(request.Agent),
                structuredResult: hasResponseSchema
            );
            var creation = await CreateExternalAgentWithDecoratorsAsync(
                    request,
                    project,
                    environmentVariables,
                    historyProvider,
                    createMemoryContextAsync,
                    isBackground,
                    modelConfiguration,
                    cancellationToken
                )
                .ConfigureAwait(false);
            if (creation == null)
            {
                await DisposeResourceWithoutThrowingAsync(capabilities).ConfigureAwait(false);
                return null;
            }

            aiAgent = creation.Agent;
            externalAgentResource = creation.OwnedResource;

            if (hasResponseSchema)
            {
                aiAgent = new AgentResponseSchemaExecutionAgent(
                    aiAgent!,
                    "external",
                    EngineKinds.Resolve(request.Agent).ToString(),
                    modelConfiguration?.Provider.ProviderType.ToString() ?? "default"
                );
            }

            if (externalAgentResource != null)
            {
                aiAgent = new ResourceOwningAIAgent(aiAgent!, externalAgentResource);
                externalAgentResource = null;
            }

            return new ResourceOwningAIAgent(aiAgent!, capabilities);
        }
        catch
        {
            if (aiAgent != null)
            {
                await DisposeAgentWithoutThrowingAsync(aiAgent).ConfigureAwait(false);
            }

            if (externalAgentResource != null)
            {
                await DisposeResourceWithoutThrowingAsync(externalAgentResource).ConfigureAwait(false);
            }

            await DisposeResourceWithoutThrowingAsync(capabilities).ConfigureAwait(false);
            throw;
        }
    }

    private async Task<AIAgent?> CreateA2AAgentAsync(
        CreateAiAgentRequest request,
        bool isBackground,
        CancellationToken cancellationToken
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        var agent = request.Agent;
        ExecutionPermissionService.Validate(agent, _executionProvider, request.PermissionMode);
        var remote = A2ARemoteAgent.Create(
            agent,
            _services.GetRequiredService<IA2ARemoteHttpClientFactory>(),
            _services.GetRequiredService<IOptions<A2ARemoteAgentOptions>>().Value,
            _timeProvider,
            _loggerFactory.CreateLogger<A2ARemoteAgent>()
        );
        try
        {
            var decorated = DecorateExternalAgent(
                remote,
                CreateHistoryProvider(EngineKind.A2A, structuredResult: false),
                isBackground,
                createMemoryContextAsync: null
            );
            return new ResourceOwningAIAgent(decorated, remote);
        }
        catch
        {
            await remote.DisposeAsync();
            throw;
        }
    }

    private async Task<ExternalAgentCreation?> CreateExternalAgentWithDecoratorsAsync(
        CreateAiAgentRequest request,
        Project project,
        IReadOnlyDictionary<string, string> environmentVariables,
        AgwChatHistoryProvider historyProvider,
        Func<CancellationToken, ValueTask<ChatMessage?>>? createMemoryContextAsync,
        bool isBackground,
        AgentModelRuntimeConfiguration? modelConfiguration,
        CancellationToken cancellationToken
    )
    {
        ExecutionPermissionService.Validate(request.Agent, _executionProvider, request.PermissionMode);
        var kind = EngineKinds.Resolve(request.Agent);
        AIAgent? aiAgent;
        IAsyncDisposable? ownedResource = null;
        switch (kind)
        {
            case EngineKind.ClaudeCode:
                aiAgent = CreateClaudeCodeAgent(
                    request.Agent,
                    project,
                    request.ProviderSessionId,
                    request.IsResume,
                    environmentVariables,
                    isBackground,
                    historyProvider,
                    request.PermissionMode,
                    modelConfiguration,
                    request.ToolPolicy,
                    request.ReportQuestionCapability
                );
                break;
            case EngineKind.Codex:
                var codexCreation = await CreateCodexAgentAsync(
                        request.Agent,
                        project,
                        request.ProviderSessionId,
                        request.IsResume,
                        environmentVariables,
                        request.OnExternalSessionStartedAsync,
                        request.OnExternalTurnStartedAsync,
                        request.PermissionMode,
                        modelConfiguration,
                        isBackground,
                        request.ReportQuestionCapability,
                        cancellationToken
                    )
                    .ConfigureAwait(false);
                if (codexCreation == null)
                {
                    return null;
                }
                aiAgent = codexCreation.Agent;
                ownedResource = codexCreation.OwnedResource;
                break;
            case EngineKind.Pi:
                aiAgent = CreatePiAgent(
                    request.Agent,
                    project,
                    request.ProviderSessionId,
                    request.IsResume,
                    environmentVariables,
                    request.OnExternalSessionStartedAsync,
                    isBackground,
                    historyProvider,
                    createMemoryContextAsync,
                    modelConfiguration
                );
                break;
            case EngineKind.ACP:
                aiAgent = CreateAcpAgent(
                    request,
                    project,
                    environmentVariables,
                    historyProvider,
                    createMemoryContextAsync,
                    isBackground
                );
                break;
            default:
                return null;
        }

        if (aiAgent == null)
        {
            return null;
        }

        try
        {
            aiAgent = kind switch
            {
                EngineKind.ClaudeCode => WrapClaudeCodeAgent(
                    aiAgent,
                    historyProvider,
                    isBackground,
                    request.OnExternalSessionStartedAsync,
                    createMemoryContextAsync
                ),
                EngineKind.Codex => WrapExternalAgent(aiAgent, historyProvider, isBackground, createMemoryContextAsync),
                EngineKind.Pi or EngineKind.ACP => aiAgent,
                _ => null,
            };
            return aiAgent == null ? null : new ExternalAgentCreation(aiAgent, ownedResource);
        }
        catch
        {
            if (aiAgent != null)
            {
                await DisposeAgentWithoutThrowingAsync(aiAgent).ConfigureAwait(false);
            }

            if (ownedResource != null)
            {
                await DisposeResourceWithoutThrowingAsync(ownedResource).ConfigureAwait(false);
            }
            throw;
        }
    }

    internal AIAgent WrapExternalAgent(
        AIAgent aiAgent,
        bool isBackground,
        Func<CancellationToken, ValueTask<ChatMessage?>>? createMemoryContextAsync = null
    ) =>
        WrapExternalAgent(
            aiAgent,
            CreateHistoryProvider(EngineKind.Codex, structuredResult: false),
            isBackground,
            createMemoryContextAsync
        );

    private AIAgent WrapExternalAgent(
        AIAgent aiAgent,
        AgwChatHistoryProvider historyProvider,
        bool isBackground,
        Func<CancellationToken, ValueTask<ChatMessage?>>? createMemoryContextAsync
    ) => DecorateExternalAgent(aiAgent, historyProvider, isBackground, createMemoryContextAsync);

    internal AIAgent WrapClaudeCodeAgent(
        AIAgent aiAgent,
        bool isBackground,
        Func<string, CancellationToken, ValueTask>? onProviderSessionStartedAsync,
        Func<CancellationToken, ValueTask<ChatMessage?>>? createMemoryContextAsync = null
    ) =>
        WrapClaudeCodeAgent(
            aiAgent,
            CreateHistoryProvider(EngineKind.ClaudeCode, structuredResult: false),
            isBackground,
            onProviderSessionStartedAsync,
            createMemoryContextAsync
        );

    private AIAgent WrapClaudeCodeAgent(
        AIAgent aiAgent,
        AgwChatHistoryProvider historyProvider,
        bool isBackground,
        Func<string, CancellationToken, ValueTask>? onProviderSessionStartedAsync,
        Func<CancellationToken, ValueTask<ChatMessage?>>? createMemoryContextAsync
    )
    {
        var ownedResource = aiAgent as IAsyncDisposable;
        aiAgent = new ClaudeCodeProviderSessionTrackingAgent(aiAgent, onProviderSessionStartedAsync);
        var decorated = DecorateExternalAgent(aiAgent, historyProvider, isBackground, createMemoryContextAsync);
        return ownedResource == null ? decorated : new ResourceOwningAIAgent(decorated, ownedResource);
    }

    internal AIAgent WrapPiAgent(
        AIAgent aiAgent,
        bool isBackground,
        Func<CancellationToken, ValueTask<ChatMessage?>>? createMemoryContextAsync = null
    ) =>
        DecorateExternalAgent(
            aiAgent,
            CreateHistoryProvider(EngineKind.Pi, structuredResult: false),
            isBackground,
            createMemoryContextAsync
        );

    internal AIAgent WrapPiAgent(AIAgent aiAgent, IAsyncDisposable ownedResource, bool isBackground) =>
        WrapPiAgent(
            aiAgent,
            ownedResource,
            CreateHistoryProvider(EngineKind.Pi, structuredResult: false),
            isBackground,
            createMemoryContextAsync: null
        );

    private AIAgent WrapPiAgent(
        AIAgent aiAgent,
        IAsyncDisposable ownedResource,
        AgwChatHistoryProvider historyProvider,
        bool isBackground,
        Func<CancellationToken, ValueTask<ChatMessage?>>? createMemoryContextAsync
    ) =>
        new ResourceOwningAIAgent(
            DecorateExternalAgent(aiAgent, historyProvider, isBackground, createMemoryContextAsync),
            ownedResource
        );

    private AIAgent DecorateExternalAgent(
        AIAgent aiAgent,
        AgwChatHistoryProvider historyProvider,
        bool isBackground,
        Func<CancellationToken, ValueTask<ChatMessage?>>? createMemoryContextAsync
    )
    {
        aiAgent = new HistoryRecordingAgent(aiAgent, historyProvider, createMemoryContextAsync, _logger);

        var agentBuilder = aiAgent
            .AsBuilder()
            .Use(runFunc: _telemetryMiddleware.RunAsync, runStreamingFunc: _telemetryMiddleware.RunStreamingAsync);
        if (isBackground)
        {
            var approvalMiddleware = new BackgroundAgentApprovalMiddleware();
            agentBuilder.Use(
                runFunc: approvalMiddleware.RejectNewApprovalAsync,
                runStreamingFunc: approvalMiddleware.RejectNewApprovalStreamingAsync
            );
        }

        return agentBuilder.Build();
    }

    private AIAgent CreateAcpAgent(
        CreateAiAgentRequest request,
        Project project,
        IReadOnlyDictionary<string, string> environmentVariables,
        AgwChatHistoryProvider historyProvider,
        Func<CancellationToken, ValueTask<ChatMessage?>>? createMemoryContextAsync,
        bool isBackground
    )
    {
        var agent = request.Agent;
        var workingDirectory = Path.GetFullPath(PathUtil.ExpandTilde(project.Workspace)!);
        var settings = AcpAgentSettingsJson.Parse(agent.Extra ?? ExternalAgentDefaults.GetDefaultExtra(EngineKind.ACP));
        var runtime = new AcpAgentRuntimeOptions(
            agent.Id,
            agent.Name,
            settings,
            workingDirectory,
            project.AdditionalDirectories.Select(directory => directory.Path).ToArray(),
            environmentVariables,
            request.ProviderSessionId,
            request.OnExternalSessionStartedAsync,
            _services.GetRequiredService<IOptions<AcpAgentOptions>>().Value
        );
        var logger = _loggerFactory.CreateLogger<AcpAgent>();
        var permissions = new AcpPermissionBridge(
            _humanInteractionContextAccessor,
            allowInteraction: !isBackground && _executionProvider == ExecutionProvider.InProcess,
            request.PermissionMode,
            workingDirectory,
            agent.Id,
            _executionContext,
            _externalApprovals,
            logger
        );
        var acp = new AcpAgent(
            runtime,
            new AcpLaunchResolver(_services.GetRequiredService<IAcpInstalledAgentCatalog>()),
            permissions,
            logger,
            _timeProvider
        );
        var bound = acp.AsBuilder()
            .Use(runFunc: permissions.BindRunAsync, runStreamingFunc: permissions.BindRunStreamingAsync)
            .Build();
        return new ResourceOwningAIAgent(
            DecorateExternalAgent(bound, historyProvider, isBackground, createMemoryContextAsync),
            acp
        );
    }

    private AIAgent? CreateClaudeCodeAgent(
        Agent agent,
        Project project,
        string? providerSessionId,
        bool isResume,
        IReadOnlyDictionary<string, string>? environmentVariables,
        bool isBackground,
        AgwChatHistoryProvider historyProvider,
        AgwPermissionMode? permissionMode,
        AgentModelRuntimeConfiguration? modelConfiguration,
        BackgroundToolPolicy toolPolicy,
        Action<bool>? reportQuestionCapability
    )
    {
        var options = BuildClaudeCodeAIAgentOptions(
            agent,
            project,
            providerSessionId is null ? null : Guid.Parse(providerSessionId),
            isResume,
            environmentVariables,
            historyProvider,
            permissionMode,
            toolPolicy
        );
        if (options == null)
        {
            _logger.LogError("agent.Extra Deserialize to options error");
            return null;
        }

        var interactionBridge = new ClaudeCodeAskUserQuestionBridge(
            _humanInteractionContextAccessor,
            allowInteraction: !isBackground,
            permissionMode: permissionMode,
            workingDirectory: options.WorkingDirectory,
            agentId: agent.Id,
            executionContext: _executionContext,
            cache: _externalApprovals
        );
        options = ExternalAgentModelOptions.ApplyClaudeCode(options, modelConfiguration);
        reportQuestionCapability?.Invoke(
            !isBackground && options.DisallowedTools?.Any(name => name is "AskUserQuestion" or "*") != true
        );
        options = options with { CanUseTool = interactionBridge.HandleAsync };
        var modelSettings = modelConfiguration == null ? null : ClaudeCodeModelSettings.Create(options);
        try
        {
            var aiAgent = new ClaudeCodeAIAgent(modelSettings?.Options ?? options, _logger)
                .AsBuilder()
                .Use(runFunc: interactionBridge.BindRunAsync, runStreamingFunc: interactionBridge.BindRunStreamingAsync)
                .Build();
            return modelSettings == null ? aiAgent : new ResourceOwningAIAgent(aiAgent, modelSettings);
        }
        catch
        {
            modelSettings?.Dispose();
            throw;
        }
    }

    private static ClaudeCodeAIAgentOptions? BuildClaudeCodeAIAgentOptions(
        Agent agent,
        Project project,
        Guid? providerSessionId,
        bool isResume,
        IReadOnlyDictionary<string, string>? environmentVariables = null,
        ChatHistoryProvider? chatHistoryProvider = null,
        AgwPermissionMode? permissionMode = null,
        BackgroundToolPolicy toolPolicy = BackgroundToolPolicy.Default
    )
    {
        var extra = agent.Extra;
        if (string.IsNullOrWhiteSpace(extra) || IsEmptyJsonObject(extra))
        {
            extra = ExternalAgentDefaults.GetDefaultExtra(EngineKind.ClaudeCode);
        }

        var options = JsonUtil.Deserialize<ClaudeCodeAIAgentOptions>(extra);
        if (options == null)
        {
            return null;
        }

        options = options with
        {
            PermissionMode =
                permissionMode == AgwPermissionMode.FullAccess ? ClaudeCodeSdk.Types.PermissionMode.bypassPermissions
                : permissionMode.HasValue ? ClaudeCodeSdk.Types.PermissionMode.@default
                : options.PermissionMode,
            WorkingDirectory = PathUtil.ExpandTilde(project.Workspace),
            AddDirectories = MergeAdditionalDirectories(
                options.AddDirectories,
                project.AdditionalDirectories,
                project.Workspace
            ),
            IncludePartialMessages = true,
            ContinueConversation = false,
            Resume = null,
            SessionId = null,
            ChatHistoryProvider = chatHistoryProvider,
        };

        if (providerSessionId.HasValue)
        {
            options = isResume
                ? options with
                {
                    Resume = providerSessionId.Value.Normalize(),
                }
                : options with
                {
                    SessionId = providerSessionId.Value,
                };
        }

        options = ApplyResponseSchema(options, agent.ResponseSchema);
        options = ApplyEnvironmentVariables(options, environmentVariables);
        return BackgroundToolPolicySupport.ApplyClaudeCode(options, toolPolicy);
    }

    /// <summary>
    /// Passes the configured response schema through the CLI's <c>--json-schema</c> argument. The schema
    /// wins over a same-named Extra Settings entry, and the SDK renders ExtraArgs through the process
    /// argument list so the JSON stays safely escaped and out of shell interpretation. The CLI validates
    /// the final result against the schema; a run without a schema-conforming result fails there instead
    /// of degrading to plain text.
    /// </summary>
    internal static ClaudeCodeAIAgentOptions ApplyResponseSchema(
        ClaudeCodeAIAgentOptions options,
        string? responseSchema
    )
    {
        if (string.IsNullOrWhiteSpace(responseSchema))
        {
            return options;
        }

        var extraArgs = new Dictionary<string, string?>(options.ExtraArgs ?? new Dictionary<string, string?>())
        {
            ["json-schema"] = responseSchema,
        };
        return options with { ExtraArgs = extraArgs };
    }

    private async Task<ExternalAgentCreation?> CreateCodexAgentAsync(
        Agent agent,
        Project project,
        string? providerSessionId,
        bool isResume,
        IReadOnlyDictionary<string, string>? environmentVariables,
        Func<string, CancellationToken, ValueTask>? onThreadStartedAsync,
        Func<string, Guid, CancellationToken, ValueTask>? onTurnStartedAsync,
        AgwPermissionMode? permissionMode,
        AgentModelRuntimeConfiguration? modelConfiguration,
        bool isBackground,
        Action<bool>? reportQuestionCapability,
        CancellationToken cancellationToken
    )
    {
        var runtimeOptions = BuildCodexAgentRuntimeOptions(
            agent,
            project,
            providerSessionId,
            isResume,
            environmentVariables,
            onThreadStartedAsync,
            permissionMode,
            _executionProvider,
            isBackground
        );
        if (runtimeOptions != null)
            runtimeOptions = runtimeOptions with { OnTurnStartedAsync = onTurnStartedAsync };
        if (runtimeOptions == null)
        {
            _logger.LogError("agent.Extra Deserialize to options error");
            return null;
        }
        reportQuestionCapability?.Invoke(runtimeOptions.RequestUserInputEnabled);

        var options = ExternalAgentModelOptions.ApplyCodex(runtimeOptions.AgentOptions, modelConfiguration);
        options = ApplyCodexResponseSchema(options, agent.ResponseSchema);
        var binding = new CodexProviderSessionBinding(
            runtimeOptions.OnThreadStartedAsync,
            runtimeOptions.OnTurnStartedAsync,
            hasPersistedProviderSession: providerSessionId is not null
        );
        var onResponseUpdate = options.OnResponseUpdateAsync;
        options = options with
        {
            OnResponseUpdateAsync = async (update, token) =>
            {
                if (onResponseUpdate != null)
                {
                    await onResponseUpdate(update, token).ConfigureAwait(false);
                }

                await binding.OnResponseUpdateAsync(update, token).ConfigureAwait(false);
            },
        };

        var client = await CodexAppServerClient
            .StartAsync(runtimeOptions.ClientOptions, cancellationToken)
            .ConfigureAwait(false);
        try
        {
            var bridge = new CodexRequestUserInputBridge(
                _humanInteractionContextAccessor!,
                _logger,
                allowInteraction: !isBackground
            );
            client.RegisterItemToolRequestUserInputHandler(bridge.HandleAsync);
            var codex = new CodexProviderSessionTrackingAgent(
                client,
                options,
                runtimeOptions.ProviderSessionId,
                runtimeOptions.IsResume
            );
            return new ExternalAgentCreation(
                new ExternalSteerAgent(
                    codex
                        .AsBuilder()
                        .Use(runFunc: bridge.BindRunAsync, runStreamingFunc: bridge.BindRunStreamingAsync)
                        .Build(),
                    _ => new CodexSteerTarget(client, _logger),
                    _logger
                ),
                client
            );
        }
        catch
        {
            await client.DisposeAsync().ConfigureAwait(false);
            throw;
        }
    }

    private AIAgent? CreatePiAgent(
        Agent agent,
        Project project,
        string? providerSessionId,
        bool isResume,
        IReadOnlyDictionary<string, string>? environmentVariables,
        Func<string, CancellationToken, ValueTask>? onSessionStartedAsync,
        bool isBackground,
        AgwChatHistoryProvider historyProvider,
        Func<CancellationToken, ValueTask<ChatMessage?>>? createMemoryContextAsync,
        AgentModelRuntimeConfiguration? modelConfiguration
    )
    {
        var paths = PiRuntimePaths.Create(_dataPaths, UserInfoUtil.RequiredUserId);
        paths.EnsureCreated();
        var interactionBridge = new PiExtensionUiBridge(
            _humanInteractionContextAccessor,
            allowInteraction: !isBackground
        );
        var options = BuildPiAgentAIAgentOptions(
            agent,
            project,
            paths.ConfigDirectory,
            paths.SessionDirectory,
            providerSessionId is null ? null : Guid.Parse(providerSessionId),
            isResume,
            environmentVariables,
            historyProvider,
            interactionBridge.HandleAsync,
            onSessionStartedAsync
        );
        if (options == null)
        {
            _logger.LogError("agent.Extra Deserialize to Pi options error");
            return null;
        }

        options = ExternalAgentModelOptions.ApplyPi(options, modelConfiguration);
        options = options with { };
        var piAgent = new PiAgentAIAgent(options, _logger);
        var interactionAgent = new ExternalSteerAgent(
            piAgent
                .AsBuilder()
                .Use(runFunc: interactionBridge.BindRunAsync, runStreamingFunc: interactionBridge.BindRunStreamingAsync)
                .Build(),
            session => new PiSteerTarget(piAgent, session, _logger),
            _logger
        );
        // MAF builder proxies do not retain IAsyncDisposable, so keep the concrete process owner outside the full chain.
        return WrapPiAgent(interactionAgent, piAgent, historyProvider, isBackground, createMemoryContextAsync);
    }

    internal static PiAgentAIAgentOptions? BuildPiAgentAIAgentOptions(
        Agent agent,
        Project project,
        string configDirectory,
        string sessionDirectory,
        Guid? providerSessionId,
        bool isResume,
        IReadOnlyDictionary<string, string>? environmentVariables,
        ChatHistoryProvider chatHistoryProvider,
        Func<PiExtensionUiRequest, CancellationToken, ValueTask<PiExtensionUiResponse>> extensionUiHandler,
        Func<string, CancellationToken, ValueTask>? onSessionStartedAsync
    )
    {
        var extra = agent.Extra;
        if (string.IsNullOrWhiteSpace(extra) || IsEmptyJsonObject(extra))
        {
            extra = ExternalAgentDefaults.GetDefaultExtra(EngineKind.Pi);
        }

        var options = JsonUtil.Deserialize<PiAgentAIAgentOptions>(extra);
        if (options == null)
        {
            return null;
        }

        var globalOptions = options.GlobalOptions ?? new PiAgentOptions();
        var sessionOptions = options.SessionOptions ?? new PiSessionOptions();
        var mergedEnvironment = new Dictionary<string, string>(StringComparer.Ordinal);
        MergePiEnvironment(mergedEnvironment, globalOptions.EnvironmentVariables);
        MergePiEnvironment(mergedEnvironment, sessionOptions.EnvironmentVariables);
        MergePiEnvironment(mergedEnvironment, environmentVariables);
        mergedEnvironment["PI_CODING_AGENT_DIR"] = configDirectory;
        mergedEnvironment["PI_CODING_AGENT_SESSION_DIR"] = sessionDirectory;
        mergedEnvironment["PI_OFFLINE"] = "1";
        mergedEnvironment["PI_SKIP_VERSION_CHECK"] = "1";
        mergedEnvironment["PI_TELEMETRY"] = "0";

        globalOptions = globalOptions with { EnvironmentVariables = null };
        sessionOptions = sessionOptions with
        {
            WorkingDirectory = PathUtil.ExpandTilde(project.Workspace),
            SessionDir = sessionDirectory,
            NoSession = false,
            NoExtensions = true,
            EnvironmentVariables = mergedEnvironment,
            ExtensionUiHandler = extensionUiHandler,
        };

        return options with
        {
            GlobalOptions = globalOptions,
            SessionOptions = sessionOptions,
            SessionId = providerSessionId?.ToString("D"),
            IsResume = providerSessionId.HasValue && isResume,
            ChatHistoryProvider = chatHistoryProvider,
            OnSessionStartedAsync = onSessionStartedAsync,
        };
    }

    private static void MergePiEnvironment(
        IDictionary<string, string> target,
        IReadOnlyDictionary<string, string>? source
    )
    {
        if (source == null)
        {
            return;
        }

        foreach (var (key, value) in source)
        {
            if (!PiReservedEnvironmentKeys.Contains(key))
            {
                target[key] = value;
            }
        }
    }

    private static CodexAgentRuntimeOptions? BuildCodexAgentRuntimeOptions(
        Agent agent,
        Project project,
        string? providerSessionId,
        bool isResume,
        IReadOnlyDictionary<string, string>? environmentVariables = null,
        Func<string, CancellationToken, ValueTask>? onThreadStartedAsync = null,
        AgwPermissionMode? permissionMode = null,
        ExecutionProvider provider = ExecutionProvider.InProcess,
        bool isBackground = false
    )
    {
        var extra = agent.Extra;
        if (string.IsNullOrWhiteSpace(extra) || IsEmptyJsonObject(extra))
        {
            extra = ExternalAgentDefaults.GetDefaultExtra(EngineKind.Codex);
        }

        ExecutionPermissionService.Validate(agent, provider, permissionMode);
        return CodexAgentRuntimeOptionsMapper.Build(
            extra,
            project,
            providerSessionId,
            isResume,
            environmentVariables,
            onThreadStartedAsync,
            permissionMode,
            isBackground
        );
    }

    internal static CodexAppServerAIAgentOptions ApplyCodexResponseSchema(
        CodexAppServerAIAgentOptions options,
        string? responseSchema
    )
    {
        if (string.IsNullOrWhiteSpace(responseSchema))
        {
            return options;
        }

        JsonElement outputSchema;
        try
        {
            using var document = JsonDocument.Parse(responseSchema);
            if (document.RootElement.ValueKind != JsonValueKind.Object)
            {
                throw new AgwException(ErrorCodes.InvalidParam, "Agent responseSchema must be a JSON object.");
            }

            outputSchema = document.RootElement.Clone();
        }
        catch (JsonException)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Agent responseSchema is not valid JSON.");
        }

        var configureTurnStart = options.ConfigureTurnStart;
        return options with
        {
            ConfigureTurnStart = (runOptions, parameters) =>
            {
                var configured = configureTurnStart?.Invoke(runOptions, parameters) ?? parameters;
                return configured with { OutputSchema = outputSchema };
            },
        };
    }

    public static ClaudeCodeAIAgentOptions ApplyEnvironmentVariables(
        ClaudeCodeAIAgentOptions options,
        IReadOnlyDictionary<string, string>? environmentVariables
    )
    {
        ArgumentNullException.ThrowIfNull(options);

        if (environmentVariables is not { Count: > 0 })
        {
            return options;
        }

        var merged = new Dictionary<string, string?>(StringComparer.Ordinal);
        if (options.EnvironmentVariables != null)
        {
            foreach (var (key, value) in options.EnvironmentVariables)
            {
                merged[key] = value;
            }
        }

        foreach (var (key, value) in environmentVariables)
        {
            merged[key] = value;
        }

        return options with
        {
            EnvironmentVariables = merged,
        };
    }

    internal static IReadOnlyList<string> MergeAdditionalDirectories(
        IEnumerable<string>? configured,
        IReadOnlyList<ProjectDirectory> directories,
        string? workspace
    )
    {
        var root = string.IsNullOrWhiteSpace(workspace)
            ? Environment.CurrentDirectory
            : ProjectWorkspacePaths.Normalize(workspace);
        return (configured ?? [])
            .Concat(directories.Select(directory => directory.Path))
            .Select(path => Path.TrimEndingDirectorySeparator(Path.GetFullPath(PathUtil.ExpandTilde(path), root)))
            .Distinct(ProjectWorkspacePaths.Comparer)
            .ToArray();
    }

    private sealed record ExternalAgentCreation(AIAgent Agent, IAsyncDisposable? OwnedResource);

    private static bool IsEmptyJsonObject(string value)
    {
        var hasOpen = false;
        foreach (var c in value)
        {
            if (char.IsWhiteSpace(c))
            {
                continue;
            }

            if (!hasOpen)
            {
                if (c != '{')
                    return false;
                hasOpen = true;
                continue;
            }

            if (c != '}')
                return false;
            return true;
        }

        return false;
    }
}
