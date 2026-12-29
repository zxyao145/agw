using System.ClientModel;
using Agw.Agents.Execution.Agents.Composition;
using Agw.Agents.Execution.Agents.Context.Workspace;
using Agw.Agents.Execution.Agents.Contracts;
using Agw.Agents.Execution.Agents.ExternalAgents;
using Agw.Agents.Execution.Agents.History;
using Agw.Agents.Execution.Agents.Middleware.Approval;
using Agw.Agents.Execution.Agents.Middleware.ModelInput;
using Agw.Agents.Execution.Agents.Middleware.Telemetry;
using Agw.Agents.Execution.Agents.Tools;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Extensions.Contracts;
using Agw.Providers.Contracts;
using Agw.Providers.Contracts.References;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Diagnostics;
using Agw.Shared.Exceptions;
using Agw.Shared.Tooling;
using Anthropic;
using Anthropic.Core;
using Microsoft.Agents.AI;
using Microsoft.Agents.AI.Compaction;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging;
using OpenAI;
using OpenAI.Responses;

namespace Agw.Agents.Execution.Agents.Runtime;

public partial class AgentRuntimeFactory
{
    private async Task<AIAgent?> CreateDefinitionAgentAsync(
        Agent agentDefinition,
        Project project,
        Guid conversationId,
        IReadOnlyDictionary<string, string> environmentVariables,
        string defaultMode,
        CancellationToken cancellationToken,
        int backgroundDepth = 0,
        bool deferHumanInteractions = false,
        IReadOnlyList<ExtensionExecutionPin>? extensionPins = null,
        ExtensionCapabilitySnapshot? acceptedExtensionCapabilities = null,
        IReadOnlyList<Guid>? extensionIds = null,
        BackgroundToolPolicy toolPolicy = BackgroundToolPolicy.Default,
        Action<bool>? reportQuestionCapability = null
    )
    {
        if (!agentDefinition.ModelProviderId.HasValue)
        {
            return null;
        }

        var runtimeConfiguration = await _agentAppService.GetModelRuntimeConfigurationAsync(
            agentDefinition.ModelProviderId.Value
        );
        if (runtimeConfiguration == null)
        {
            return null;
        }

        var model = runtimeConfiguration.Model;
        var provider = runtimeConfiguration.Provider;
        // Ollama 允许无认证连接，认证由 OllamaChatClientFactory 按启用的 API Key 处理。
        // Ollama allows unauthenticated connections; OllamaChatClientFactory handles enabled API keys.
        ProviderAuthConfigSnapshot? authConfig = null;
        if (provider.ProviderType != ProviderType.OllamaNative)
        {
            var authConfigs = provider.AuthConfigs.Where(x => x.Enable).ToList();
            if (authConfigs.Count == 0)
            {
                _logger.LogError("no auth config for provider:{ProviderName}", provider.Name);
                return null;
            }

            authConfig = authConfigs[Random.Shared.Next(authConfigs.Count)];
        }

        var supportsHostedWebSearch = provider.ProviderType == ProviderType.OpenAIResponses;
        Func<IReadOnlyList<Guid>, CancellationToken, ValueTask<IReadOnlyList<AIAgent>>>? backgroundAgentFactory =
            backgroundDepth == 0
                ? (ids, token) =>
                    CreateBackgroundAgentsAsync(
                        ids,
                        agentDefinition.Id,
                        project,
                        conversationId,
                        environmentVariables,
                        defaultMode,
                        token,
                        extensionPins,
                        acceptedExtensionCapabilities,
                        extensionIds
                    )
                : null;
        var capabilities = await _capabilityComposer
            .ComposeAsync(
                agentDefinition,
                project,
                environmentVariables,
                cancellationToken,
                supportsHostedWebSearch,
                defaultMode,
                backgroundAgentFactory,
                conversationId,
                deferHumanInteractions,
                extensionPins,
                acceptedExtensionCapabilities,
                extensionIds,
                toolPolicy: toolPolicy
            )
            .ConfigureAwait(false);
        AIAgent? aiAgent = null;
        try
        {
            reportQuestionCapability?.Invoke(
                capabilities.Tools.Any(tool => tool.Name == ToolDefinitionNames.AskUserQuestion)
            );
            var skillsProvider = await CreateSkillsProviderAsync(
                    agentDefinition,
                    project,
                    capabilities.PluginSkills,
                    capabilities,
                    cancellationToken
                )
                .ConfigureAwait(false);
            if (skillsProvider != null)
            {
                capabilities.AddResource(skillsProvider);
                capabilities.AddContextProvider(skillsProvider);
                capabilities.AddAutoApprovalRule(AgentSkillsProvider.ReadOnlyToolsAutoApprovalRule);
                capabilities.AddPlanModeAllowedToolNames([
                    AgentSkillsProvider.LoadSkillToolName,
                    AgentSkillsProvider.ReadSkillResourceToolName,
                ]);
            }

            // 可能失败的解析放在创建 ChatClient 之前；ChatClient 创建后直接交给 AsAgwAgent，由 capabilities 负责释放。
            // Parsing that can fail runs before the chat client exists; the new client goes straight to AsAgwAgent,
            // which hands it to capabilities for disposal.
            var responseFormat = AgentResponseSchemaFormat.Create(agentDefinition, provider.ProviderType);
            var historyProvider = CreateHistoryProvider(EngineKind.Maf, structuredResult: responseFormat != null);
            var chatClient = provider.ProviderType switch
            {
                ProviderType.OpenAIChatCompletions => CreateOpenAiChatClient(
                    model,
                    provider,
                    authConfig!,
                    AgentRuntimeFactoryUtil.BuildInstructions(agentDefinition.SystemPrompt)
                ),
                ProviderType.OpenAIResponses => CreateOpenAiResponsesChatClient(
                    model,
                    provider,
                    authConfig!,
                    AgentRuntimeFactoryUtil.BuildInstructions(agentDefinition.SystemPrompt),
                    useLocalHistory: true
                ),
                ProviderType.Anthropic => CreateAnthropicChatClient(model, provider, authConfig!),
                ProviderType.OllamaNative => _ollamaChatClientFactory.CreateClient(model, provider),
                _ => throw new AgwException(
                    ErrorCodes.UnsupportedProviderType,
                    $"Provider type '{provider.ProviderType}' is not supported"
                ),
            };

            _logger.LogInformation("Creating definition agent {AgentName}", agentDefinition.Name);
            aiAgent = chatClient.AsAgwAgent(
                new ResolvedAgentDefinition
                {
                    Id = agentDefinition.Id.ToString("N"),
                    Name = agentDefinition.Name,
                    Description = agentDefinition.Description,
                    SystemPrompt = agentDefinition.SystemPrompt,
                    ModelId = model.Name,
                    CaptureMessageContent = _captureMessageContent,
                    ChatHistoryProvider = historyProvider,
                    AgentsMd = new AgentsMdContext(
                        new AgentsMdReader(
                            _fileSystemResolver,
                            project.Id,
                            AgentRuntimeFactoryUtil.GetWorkspaceSnapshot(project),
                            _logger
                        ),
                        model.MaxContextWindowTokens - model.MaxOutputTokens
                    ),
                    CompactionProvider = new CompactionProvider(
                        ContextWindowCompactionPipeline.Create(model.MaxContextWindowTokens, model.MaxOutputTokens),
                        stateKey: $"agw.compaction.{agentDefinition.Id:N}",
                        loggerFactory: _loggerFactory
                    ),
                    MaxOutputTokens = model.MaxOutputTokens,
                    ReasoningEffort = AgentReasoningEffortMapping.ToChatReasoningEffort(
                        agentDefinition.ReasoningEffort
                    ),
                    ResponseFormat = responseFormat,
                },
                capabilities,
                _loggerFactory,
                _services
            );
            aiAgent = new HistoryRecordingAgent(aiAgent, historyProvider, null, _logger);
            var agentBuilder = aiAgent
                .AsBuilder()
                .Use(runFunc: _telemetryMiddleware.RunAsync, runStreamingFunc: _telemetryMiddleware.RunStreamingAsync);
            if (backgroundDepth > 0)
            {
                var approvalMiddleware = new BackgroundAgentApprovalMiddleware();
                agentBuilder.Use(
                    runFunc: approvalMiddleware.RejectNewApprovalAsync,
                    runStreamingFunc: approvalMiddleware.RejectNewApprovalStreamingAsync
                );
            }

            aiAgent = agentBuilder.Build();
            if (responseFormat != null)
            {
                aiAgent = new AgentResponseSchemaExecutionAgent(
                    aiAgent,
                    "system",
                    "none",
                    provider.ProviderType.ToString()
                );
            }

            return new ResourceOwningAIAgent(aiAgent, capabilities);
        }
        catch
        {
            if (aiAgent != null)
            {
                await DisposeAgentWithoutThrowingAsync(aiAgent).ConfigureAwait(false);
            }

            await DisposeResourceWithoutThrowingAsync(capabilities).ConfigureAwait(false);
            throw;
        }
    }

    public async Task<AIAgent?> CreateMagenticManagerAgentAsync(
        Guid modelProviderId,
        string? instructions,
        CancellationToken cancellationToken = default
    )
    {
        var configuration =
            await _agentAppService.GetModelRuntimeConfigurationAsync(modelProviderId).ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.ResourceNotFound, "Magentic manager model is unavailable.");
        var model = configuration.Model;
        var provider = configuration.Provider;
        var stableInstructions = instructions ?? string.Empty;
        ProviderAuthConfigSnapshot? authConfig = null;
        if (provider.ProviderType != ProviderType.OllamaNative)
        {
            var authConfigs = provider.AuthConfigs.Where(config => config.Enable).ToArray();
            if (authConfigs.Length == 0)
            {
                throw new AgwException(
                    ErrorCodes.InvalidParam,
                    "The Magentic manager model has no enabled auth config."
                );
            }

            authConfig = authConfigs[Random.Shared.Next(authConfigs.Length)];
        }

        var chatClient = provider.ProviderType switch
        {
            ProviderType.OpenAIChatCompletions => CreateOpenAiChatClient(
                model,
                provider,
                authConfig!,
                stableInstructions
            ),
            ProviderType.OpenAIResponses => CreateOpenAiResponsesChatClient(
                model,
                provider,
                authConfig!,
                stableInstructions,
                useLocalHistory: false
            ),
            ProviderType.Anthropic => CreateAnthropicChatClient(model, provider, authConfig!),
            ProviderType.OllamaNative => _ollamaChatClientFactory.CreateClient(model, provider),
            _ => throw new AgwException(
                ErrorCodes.UnsupportedProviderType,
                $"Provider type '{provider.ProviderType}' is not supported."
            ),
        };
        var resources = new AgentResourceLease();
        try
        {
            var configuredChatClient = chatClient
                .AsBuilder()
                .UseOpenTelemetry(
                    sourceName: AgwTelemetry.GenAISourceName,
                    configure: options => options.EnableSensitiveData = _captureMessageContent
                )
                .Build(_services);
            resources.Add(configuredChatClient);
            const string managerName = "Magentic manager";
            var managerClient = new RecordedModelCallChatClient(
                configuredChatClient,
                usage => _telemetryMiddleware.RecordWorkflowUsageAsync(managerName, usage),
                _loggerFactory.CreateLogger<RecordedModelCallChatClient>()
            );
            var manager = managerClient.AsAIAgent(
                new ChatClientAgentOptions
                {
                    Id = $"magentic-manager-{modelProviderId:N}",
                    Name = managerName,
                    Description = "Agentflow orchestration manager",
                    ChatOptions = new ChatOptions
                    {
                        ModelId = model.Name,
                        Instructions = instructions,
                        MaxOutputTokens = model.MaxOutputTokens,
                    },
                    UseProvidedChatClientAsIs = true,
                },
                _loggerFactory,
                _services
            );
            return new ResourceOwningAIAgent(manager, resources);
        }
        catch
        {
            await resources.DisposeAsync().ConfigureAwait(false);
            throw;
        }
    }

    private IChatClient CreateOpenAiChatClient(
        ModelProviderModelSnapshot model,
        ModelProviderProviderSnapshot provider,
        ProviderAuthConfigSnapshot authConfig,
        string stableInstructions
    )
    {
        var apiKey = ResolveApiKey(authConfig);
        var credential = new ApiKeyCredential(apiKey);
        var options = new OpenAIClientOptions { Endpoint = new Uri(provider.Endpoint) };
        var client = new OpenAIClient(credential, options);
        var chatCompletionClient = client.GetChatClient(model.Name);
        var reasoningClient = OpenAiReasoningChatClient.Create(chatCompletionClient, options.Endpoint);
        return OpenAiChatCompletionsPromptCachingChatClient.Create(
            reasoningClient,
            options.Endpoint,
            model.Name,
            stableInstructions
        );
    }

    private IChatClient CreateAnthropicChatClient(
        ModelProviderModelSnapshot model,
        ModelProviderProviderSnapshot provider,
        ProviderAuthConfigSnapshot authConfig
    )
    {
        var anthropicClientOptions = new ClientOptions
        {
            ApiKey = ResolveApiKey(authConfig),
            BaseUrl = provider.Endpoint,
        };
        var client = new AnthropicClient(anthropicClientOptions);
        return AnthropicReasoningChatClient.Create(
            AnthropicPromptCachingChatClient.Create(client, model.Name),
            new Uri(provider.Endpoint)
        );
    }

    private IChatClient CreateOpenAiResponsesChatClient(
        ModelProviderModelSnapshot model,
        ModelProviderProviderSnapshot provider,
        ProviderAuthConfigSnapshot authConfig,
        string stableInstructions,
        bool useLocalHistory
    )
    {
        var apiKey = ResolveApiKey(authConfig);
        var credential = new ApiKeyCredential(apiKey);
        var options = new OpenAIClientOptions { Endpoint = new Uri(provider.Endpoint) };
        var client = new OpenAIClient(credential, options);
#pragma warning disable OPENAI001
        var responsesChatClient = OpenAiResponsesReasoningChatClient.Create(
            client.GetResponsesClient().AsIChatClient(model.Name),
            options.Endpoint
        );
        return OpenAiResponsesPromptCachingChatClient.Create(
            useLocalHistory ? WithLocalResponsesHistory(responsesChatClient) : responsesChatClient,
            options.Endpoint,
            model.Name,
            stableInstructions
        );
    }

    // Prompt Cache 处理原始选项后再设置 store，防止 SDK 将响应 ID 用作远程会话标识。
    // Set store after prompt caching inspects the original options so the SDK keeps history local.
    internal static IChatClient WithLocalResponsesHistory(IChatClient client) =>
        client
            .AsBuilder()
            .ConfigureOptions(options =>
            {
                var factory = options.RawRepresentationFactory;
                options.RawRepresentationFactory = inner =>
                {
                    var responseOptions =
                        factory?.Invoke(inner) as CreateResponseOptions ?? new CreateResponseOptions();
                    responseOptions.StoredOutputEnabled = false;
                    return responseOptions;
                };
            })
            .Build();
#pragma warning restore OPENAI001

    private string ResolveApiKey(ProviderAuthConfigSnapshot authConfig)
    {
        return authConfig.ApiKey!;
    }

    private async ValueTask<IReadOnlyList<AIAgent>> CreateBackgroundAgentsAsync(
        IReadOnlyList<Guid> agentIds,
        Guid parentAgentId,
        Project project,
        Guid conversationId,
        IReadOnlyDictionary<string, string> environmentVariables,
        string defaultMode,
        CancellationToken cancellationToken,
        IReadOnlyList<ExtensionExecutionPin>? extensionPins,
        ExtensionCapabilitySnapshot? acceptedExtensionCapabilities,
        IReadOnlyList<Guid>? extensionIds
    )
    {
        var agents = new List<AIAgent>();
        try
        {
            foreach (var agentId in agentIds.Where(id => id != parentAgentId).Distinct())
            {
                var definition = await _agentAppService.GetAgentForCurrentUserAsync(agentId);
                if (definition == null)
                {
                    continue;
                }

                AIAgent? agent;
                if (definition.Type == AgentType.System)
                {
                    agent = await CreateDefinitionAgentAsync(
                            definition,
                            project,
                            conversationId,
                            environmentVariables,
                            defaultMode,
                            cancellationToken,
                            backgroundDepth: 1,
                            extensionPins: extensionPins,
                            acceptedExtensionCapabilities: acceptedExtensionCapabilities,
                            extensionIds: extensionIds
                        )
                        .ConfigureAwait(false);
                }
                else if (definition.Type == AgentType.External)
                {
                    var request = new CreateAiAgentRequest
                    {
                        Agent = definition,
                        ProjectId = project.Id,
                        ConversationId = conversationId,
                        EnvironmentVariables = environmentVariables,
                        IsResume = false,
                        ExtensionPins = extensionPins,
                        ExtensionIds = extensionIds,
                        AcceptedExtensionCapabilities = acceptedExtensionCapabilities,
                    };
                    agent = await CreateExternalAgentAsync(
                            request,
                            project,
                            environmentVariables,
                            cancellationToken,
                            isBackground: true
                        )
                        .ConfigureAwait(false);
                }
                else
                {
                    continue;
                }

                if (agent != null)
                {
                    // 作用域层不释放内层 Agent，释放职责交给外层的资源持有包装。
                    // The scope layer does not dispose the inner Agent; the outer resource wrapper owns disposal.
                    agents.Add(
                        new ResourceOwningAIAgent(
                            new BackgroundAgentScopeAgent(
                                agent,
                                definition.Id,
                                EngineKinds.Resolve(definition.Type, definition.ExternalAgentKind)
                            ),
                            (IAsyncDisposable)agent
                        )
                    );
                }
            }

            return agents;
        }
        catch
        {
            foreach (var agent in agents)
            {
                await DisposeAgentWithoutThrowingAsync(agent).ConfigureAwait(false);
            }

            throw;
        }
    }

    private static async ValueTask DisposeAgentWithoutThrowingAsync(AIAgent agent)
    {
        try
        {
            switch (agent)
            {
                case IAsyncDisposable asyncDisposable:
                    await asyncDisposable.DisposeAsync().ConfigureAwait(false);
                    break;
                case IDisposable disposable:
                    disposable.Dispose();
                    break;
            }
        }
        catch { }
    }

    private static async ValueTask DisposeResourceWithoutThrowingAsync(IAsyncDisposable resource)
    {
        try
        {
            await resource.DisposeAsync().ConfigureAwait(false);
        }
        catch { }
    }
}
