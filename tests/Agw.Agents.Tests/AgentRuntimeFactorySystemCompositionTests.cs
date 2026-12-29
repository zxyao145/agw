using System.Collections;
using System.IO.Compression;
using System.Linq.Expressions;
using System.Net.Http.Headers;
using System.Reflection;
using System.Security.Claims;
using Agw.Agents.Contracts.Execution;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Facades;
using Agw.Agents.Execution.Agents.Composition;
using Agw.Agents.Execution.Agents.Context.Conversation;
using Agw.Agents.Execution.Agents.Context.Workspace;
using Agw.Agents.Execution.Agents.Contracts;
using Agw.Agents.Execution.Agents.History;
using Agw.Agents.Execution.Agents.Middleware.History;
using Agw.Agents.Execution.Agents.Middleware.Telemetry;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.HumanInteraction.Infrastructure.Maf;
using Agw.Agents.Execution.Runtimes;
using Agw.Auth.Application;
using Agw.Auth.Contracts;
using Agw.Extensions.Contracts;
using Agw.Infrastructure.Configuration;
using Agw.Infrastructure.Data;
using Agw.Infrastructure.Repositories;
using Agw.Infrastructure.Settings;
using Agw.Infrastructure.Skills;
using Agw.Integrations.Mcp;
using Agw.Projects.Contracts.History;
using Agw.Projects.Contracts.Runtime;
using Agw.Projects.Infrastructure;
using Agw.Providers.Contracts;
using Agw.Settings;
using Agw.Settings.Application.Persistence;
using Agw.Shared.Contracts;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Integrations;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Data.Entities.Providers;
using Agw.Shared.Data.Entities.Skills;
using Agw.Shared.Data.Repositories;
using Agw.Shared.Exceptions;
using Agw.Shared.Runtime;
using Agw.Shared.Tooling;
using Agw.Skills.Application;
using Agw.Skills.Application.Facades;
using Agw.Skills.Contracts;
using Agw.Skills.Contracts.References;
using Agw.Skills.Contracts.Registration;
using Agw.Skills.Domain.Services;
using Agw.Skills.Execution;
using Agw.Skills.Infrastructure;
using Agw.Skills.Infrastructure.Content;
using Agw.Skills.Infrastructure.Remote;
using Agw.Testing;
using Agw.Tools.Abstractions;
using Agw.Tools.Impl.ToolBlocks.UserMemory;
using Agw.Tools.ToolBlocks;
using Medallion.Threading.Postgres;
using Microsoft.Agents.AI;
using Microsoft.Agents.AI.Compaction;
using Microsoft.AspNetCore.Http;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace Agw.Agents.Tests;

public class AgentRuntimeFactorySystemCompositionTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task CreateAiAgentAsync_SystemAgent_ComposesProjectCapabilitiesAndPassesEffectiveEnvironmentToMcp(
        bool includeUserMemory
    )
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        using var userScope = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], "Test"))
        );
        using var toolServices = new ServiceCollection().BuildServiceProvider();
        var root = Path.Combine(AppContext.BaseDirectory, ".runtime-composition", Guid.CreateVersion7().ToString("N"));
        Directory.CreateDirectory(Path.Combine(root, "legacy-agent-skill"));
        Directory.CreateDirectory(Path.Combine(root, "project-skill"));
        await File.WriteAllTextAsync(
            Path.Combine(root, "legacy-agent-skill", "SKILL.md"),
            "---\nname: agent-skill\ndescription: Agent instructions\n---\nInstructions",
            cancellationToken
        );
        await File.WriteAllTextAsync(
            Path.Combine(root, "project-skill", "SKILL.md"),
            "---\nname: project-skill\ndescription: Project instructions\n---\nInstructions",
            cancellationToken
        );
        var overriddenPluginSkillDirectory = Path.Combine(root, "plugin-overridden-skill");
        var pluginSkillDirectory = Path.Combine(root, "plugin-skill");
        Directory.CreateDirectory(overriddenPluginSkillDirectory);
        Directory.CreateDirectory(pluginSkillDirectory);
        File.WriteAllText(Path.Combine(overriddenPluginSkillDirectory, "SKILL.md"), "# overridden");
        File.WriteAllText(Path.Combine(pluginSkillDirectory, "SKILL.md"), "# plugin");
        File.WriteAllText(Path.Combine(pluginSkillDirectory, "untrusted.py"), "print('do not run')");

        await using var connection = new SqliteConnection("Data Source=:memory:;Foreign Keys=True");
        await connection.OpenAsync(cancellationToken);
        var dbOptions = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(connection)
            .UseSnakeCaseNamingConvention()
            .Options;
        await using var dbContext = new AgwDbContext(dbOptions);
        await dbContext.Database.EnsureCreatedAsync(cancellationToken);

        var modelProviderId = Guid.CreateVersion7();
        var modelId = Guid.CreateVersion7();
        var providerId = Guid.CreateVersion7();
        var agentMcpServerId = Guid.CreateVersion7();
        var projectMcpServerId = Guid.CreateVersion7();
        var agentSkillId = Guid.CreateVersion7();
        var projectSkillId = Guid.CreateVersion7();
        var remoteSkillId = Guid.CreateVersion7();
        var connectionId = Guid.CreateVersion7();
        var classSkillRegistration = new TestSkillRegistration();

        dbContext.Models.Add(
            new AgwAiModel
            {
                Id = modelId,
                Name = "test-model",
                MaxContextWindowTokens = 128_000,
                MaxOutputTokens = 16_000,
                CreateBy = "tester",
            }
        );
        dbContext.Providers.Add(
            new Provider
            {
                Id = providerId,
                Name = "test-provider",
                ProviderType = ProviderType.OpenAIChatCompletions,
                Endpoint = "https://example.test/v1",
                CreateBy = "tester",
                AuthConfigs =
                [
                    new ProviderAuthConfig
                    {
                        Id = Guid.CreateVersion7(),
                        ProviderId = providerId,
                        AuthType = ProviderAuthType.ApiKey,
                        ApiKey = "test-api-key",
                        Enable = true,
                        CreateBy = "tester",
                    },
                ],
            }
        );
        dbContext.ModelProviders.Add(
            new ModelProviderRelation
            {
                Id = modelProviderId,
                ModelId = modelId,
                ProviderId = providerId,
                CreateBy = "tester",
            }
        );
        dbContext.McpToolServers.AddRange(
            new McpServer
            {
                Id = agentMcpServerId,
                Name = "agent_mcp",
                Enabled = true,
                CreateBy = "tester",
            },
            new McpServer
            {
                Id = projectMcpServerId,
                Name = "project_mcp",
                Enabled = true,
                CreateBy = "tester",
            }
        );
        dbContext.Skills.AddRange(
            new Skill
            {
                Id = agentSkillId,
                Name = "agent-skill",
                Description = "agent skill",
                Kind = SkillKind.Local,
                ContentPath = "legacy-agent-skill",
                CreateBy = "tester",
            },
            new Skill
            {
                Id = projectSkillId,
                Name = "project-skill",
                Description = "project skill",
                Kind = SkillKind.Local,
                ContentPath = "project-skill",
                CreateBy = "tester",
            },
            new Skill
            {
                Id = remoteSkillId,
                Name = "remote-skill",
                Description = "remote skill",
                Kind = SkillKind.Remote,
                ContentPath = string.Empty,
                RemoteUrl = "https://example.test/remote-skill",
                CreateBy = "tester",
            },
            new Skill
            {
                Id = classSkillRegistration.Id,
                Name = classSkillRegistration.Name,
                Description = classSkillRegistration.Description,
                Kind = SkillKind.BuiltIn,
                ContentPath = string.Empty,
            }
        );
        await dbContext.SaveChangesAsync(cancellationToken);

        var agentAppService = CreateAgentAppService(dbContext);
        var project = new Project
        {
            Id = Guid.CreateVersion7(),
            Workspace = Path.Combine(root, "workspace"),
            Tools =
            [
                new ToolValue { Definition = new DiffToolDefinition() },
                new ToolValue { Definition = new WebFetchToolDefinition() },
            ],
            EnvironmentVariables = new Dictionary<string, string>
            {
                ["SHARED"] = "project",
                ["PROJECT_ONLY"] = "project",
            },
            ProjectMcpToolServers = [new ProjectMcpServerRelation { McpToolServerId = projectMcpServerId }],
            ProjectSkillRelations =
            [
                new ProjectSkillRelation { SkillId = projectSkillId },
                new ProjectSkillRelation { SkillId = remoteSkillId },
                new ProjectSkillRelation { SkillId = classSkillRegistration.Id },
            ],
            ProjectConnectionRelations = [new ProjectConnectionRelation { ConnectionId = connectionId }],
        };
        var agent = new Agent
        {
            Id = Guid.CreateVersion7(),
            Name = "system-agent",
            DisplayName = "System Agent",
            Type = AgentType.System,
            ModelProviderId = modelProviderId,
            Tools =
            [
                new ToolValue { Definition = new GitCloneToolDefinition() },
                new ToolValue { Definition = new WebFetchToolDefinition() },
            ],
            EnvironmentVariables = new Dictionary<string, string> { ["SHARED"] = "agent", ["AGENT_ONLY"] = "agent" },
            AgentMcpToolServers = [new AgentMcpServerRelation { McpToolServerId = agentMcpServerId }],
            AgentSkillRelations =
            [
                new AgentSkillRelation { SkillId = agentSkillId },
                new AgentSkillRelation { SkillId = classSkillRegistration.Id },
            ],
            AgentConnectionRelations = [new AgentConnectionRelation { ConnectionId = connectionId }],
        };
        if (includeUserMemory)
        {
            project.Tools =
            [
                .. project.Tools!,
                new ToolBlockValue { Definition = new UserMemoryToolBlockDefinition() },
            ];
        }
        var mcpMaterializer = new TestMcpToolMaterializer();
        var connectionResource = new TrackingResource();
        var remoteSkillResolver = new TestRemoteSkillContentResolver();
        var connectionResolver = new TestConnectionCapabilityResolver(
            CreateResolution(
                pluginSkills:
                [
                    new PluginSkillReference
                    {
                        PluginId = "github",
                        SkillId = "agent-skill",
                        Description = "overridden",
                        SkillFilePath = Path.Combine(overriddenPluginSkillDirectory, "SKILL.md"),
                    },
                    new PluginSkillReference
                    {
                        PluginId = "github",
                        SkillId = "plugin-skill",
                        Description = "plugin",
                        SkillFilePath = Path.Combine(pluginSkillDirectory, "SKILL.md"),
                    },
                ],
                resource: connectionResource
            )
        );

        await using var runtimeServices = CreateSkillServices(dbContext, AgwDataPaths.Resolve(root, root));
        var toolRegistry = CreateToolRegistry(runtimeServices);
        var runtimeService = CreateRuntimeFactory(
            dbContext,
            agentAppService,
            new TestProjectRuntimeFacade(project),
            toolRegistry,
            AgwDataPaths.Resolve(root, root),
            connectionResolver,
            mcpMaterializer,
            [classSkillRegistration],
            remoteSkillResolver,
            toolBlocks: [new UserMemoryToolBlock(toolServices.GetRequiredService<IServiceScopeFactory>())],
            runtimeServices: runtimeServices
        );
        var request = new CreateAiAgentRequest
        {
            Agent = agent,
            ProjectId = project.Id,
            EnvironmentVariables = new Dictionary<string, string>
            {
                ["SHARED"] = "session",
                ["SESSION_ONLY"] = "session",
            },
        };
        var method = typeof(AgentRuntimeFactory).GetMethod(
            "CreateAiAgentAsync",
            BindingFlags.Instance | BindingFlags.NonPublic,
            [typeof(CreateAiAgentRequest), typeof(CancellationToken)]
        );

        try
        {
            Assert.NotNull(method);
            var agentTask = Assert.IsType<Task<AIAgent?>>(method.Invoke(runtimeService, [request, cancellationToken]));
            var aiAgent = await agentTask;

            Assert.NotNull(aiAgent);
            var recordingAgent = aiAgent!.GetService<Agw.Agents.Execution.Agents.History.HistoryRecordingAgent>();
            Assert.NotNull(recordingAgent);
            var requestContext = Assert.IsType<ConversationContextChatClient>(
                aiAgent.GetService<ConversationContextChatClient>()
            );
            Assert.NotNull(FindInObjectGraph<AgentsMdContext>(requestContext));
            var agentOptions = FindInObjectGraph<ChatClientAgentOptions>(aiAgent!);
            var chatOptions = Assert.IsType<ChatOptions>(agentOptions.ChatOptions);
            Assert.Equal("You are a helpful agent.", chatOptions.Instructions);
            Assert.Equal(16_000, chatOptions.MaxOutputTokens);
            Assert.NotNull(chatOptions.Tools);
            Assert.Equal(
                new[] { "agent_mcp", "agw_job_list", "diff", "git_clone", "project_mcp", "web_fetch" }
                    .OrderBy(name => name, StringComparer.Ordinal)
                    .ToArray(),
                chatOptions.Tools.Select(tool => tool.Name).OrderBy(name => name, StringComparer.Ordinal).ToArray()
            );

            Assert.Equal(2, mcpMaterializer.Calls.Count);
            Assert.Equal(
                new[] { "agent_mcp", "project_mcp" },
                mcpMaterializer.Calls.Select(call => call.ServerName).OrderBy(name => name).ToArray()
            );
            foreach (var call in mcpMaterializer.Calls)
            {
                Assert.Equal("session", call.EnvironmentVariables["SHARED"]);
                Assert.Equal("agent", call.EnvironmentVariables["AGENT_ONLY"]);
                Assert.Equal("project", call.EnvironmentVariables["PROJECT_ONLY"]);
                Assert.Equal("session", call.EnvironmentVariables["SESSION_ONLY"]);
            }

            Assert.NotNull(agentOptions.AIContextProviders);
            var contextProviders = agentOptions.AIContextProviders.ToArray();
            Assert.Equal(includeUserMemory ? 3 : 2, contextProviders.Length);
            Assert.DoesNotContain(contextProviders, provider => provider is CompactionProvider);
            var compactionScope = Assert.IsType<LocalHistoryCompactionScopeChatClient>(
                aiAgent!.GetService<LocalHistoryCompactionScopeChatClient>()
            );
            var compactionProvider = FindInObjectGraph<CompactionProvider>(compactionScope);
            Assert.Equal($"agw.compaction.{agent.Id:N}", Assert.Single(compactionProvider.StateKeys));
            if (includeUserMemory)
                Assert.IsType<UserMemoryProvider>(contextProviders[0].GetService<UserMemoryProvider>());
            var instructionsProvider = Assert.IsType<AgwWorkspaceProvider>(contextProviders[^2]);
            var skillsProvider = Assert.IsType<AgentSkillsProvider>(contextProviders[^1]);
            var instructionsContext = await instructionsProvider.InvokingAsync(
                new AIContextProvider.InvokingContext(aiAgent, null, new AIContext()),
                cancellationToken
            );
            Assert.Contains(project.Workspace, instructionsContext.Instructions, StringComparison.Ordinal);
            var providerStrings = CollectStringsInObjectGraph(skillsProvider);
            var persistedSkill = await dbContext
                .Skills.AsNoTracking()
                .SingleAsync(skill => skill.Id == agentSkillId, cancellationToken);
            var agentSkillDirectory = Path.Combine(root, persistedSkill.ContentPath);
            Assert.Contains(agentSkillDirectory, providerStrings);
            Assert.Contains(Path.Combine(root, "project-skill"), providerStrings);
            var fileSource = TraverseObjectGraph(skillsProvider)
                .OfType<AgentFileSkillsSource>()
                .Single(source => CollectStringsInObjectGraph(source).Contains(agentSkillDirectory));
            var loadedSkills = await fileSource.GetSkillsAsync(
                new AgentSkillsSourceContext(aiAgent, null),
                cancellationToken
            );
            Assert.Equal(
                ["agent-skill", "project-skill"],
                loadedSkills.Select(skill => skill.Frontmatter.Name).Order().ToArray()
            );
            Assert.Contains(pluginSkillDirectory, providerStrings);
            Assert.DoesNotContain(overriddenPluginSkillDirectory, providerStrings);
            Assert.Equal(1, classSkillRegistration.CreateCount);
            Assert.Single(TraverseObjectGraph(skillsProvider).OfType<TestClassSkill>());
            var remoteSkill = Assert.Single(TraverseObjectGraph(skillsProvider).OfType<RemoteAgentSkill>());
            var remoteContent = await remoteSkill.GetContentAsync(cancellationToken);
            Assert.Contains("remote instructions", remoteContent, StringComparison.Ordinal);
            Assert.Equal([remoteSkillId], remoteSkillResolver.ResolvedSkillIds);
            var pluginFileSource = TraverseObjectGraph(skillsProvider)
                .OfType<AgentFileSkillsSource>()
                .Single(source => CollectStringsInObjectGraph(source).Contains(pluginSkillDirectory));
            var pluginSourceStrings = CollectStringsInObjectGraph(pluginFileSource);
            Assert.DoesNotContain(".py", pluginSourceStrings);
            Assert.DoesNotContain(".js", pluginSourceStrings);
            Assert.DoesNotContain(".cs", pluginSourceStrings);
            var skillsInstructionPrompt = Assert.Single(
                providerStrings,
                value =>
                    value.Contains("Skill files are stored outside the project workspace.", StringComparison.Ordinal)
            );
            Assert.Contains("{skills}", skillsInstructionPrompt, StringComparison.Ordinal);
            Assert.Contains(AgentSkillsProvider.LoadSkillToolName, skillsInstructionPrompt, StringComparison.Ordinal);
            Assert.Contains(
                AgentSkillsProvider.ReadSkillResourceToolName,
                skillsInstructionPrompt,
                StringComparison.Ordinal
            );
            Assert.Contains(
                AgentSkillsProvider.RunSkillScriptToolName,
                skillsInstructionPrompt,
                StringComparison.Ordinal
            );
            Assert.Contains(
                "Never use bash, glob, ls, or project file tools to locate skill files.",
                skillsInstructionPrompt,
                StringComparison.Ordinal
            );
            Assert.Contains("Do not search the project workspace.", skillsInstructionPrompt, StringComparison.Ordinal);
            Assert.Contains(".py", providerStrings);
            Assert.Contains(".js", providerStrings);
            Assert.Contains(".cs", providerStrings);
            Assert.DoesNotContain(".csx", providerStrings);
            Assert.DoesNotContain(".sh", providerStrings);
            Assert.DoesNotContain(".ps1", providerStrings);

            var approvalAgent = Assert.IsType<MafApprovalBatchAgent>(aiAgent!.GetService<MafApprovalBatchAgent>());
            var rulesField = typeof(MafApprovalBatchAgent).GetField(
                "_autoApprovalRules",
                BindingFlags.Instance | BindingFlags.NonPublic
            );
            Assert.NotNull(rulesField);
            var approvalRules = Assert.IsAssignableFrom<
                IReadOnlyList<Func<ToolAutoApprovalRuleContext, ValueTask<bool>>>
            >(rulesField.GetValue(approvalAgent));
            Assert.True(await ApprovesAsync(approvalRules, new FunctionCallContent("read", "load_skill")));
            Assert.False(await ApprovesAsync(approvalRules, new FunctionCallContent("write", "run_shell")));
            Assert.DoesNotContain(ToolApprovalAgent.AllToolsAutoApprovalRule, approvalRules);

            async Task<bool> ApprovesAsync(
                IReadOnlyList<Func<ToolAutoApprovalRuleContext, ValueTask<bool>>> rules,
                FunctionCallContent call
            )
            {
                foreach (var candidate in rules)
                    if (await candidate(new ToolAutoApprovalRuleContext(call, aiAgent!, null, [], null)))
                        return true;
                return false;
            }

            await Assert.IsAssignableFrom<IAsyncDisposable>(aiAgent).DisposeAsync();
            Assert.True(connectionResource.Disposed);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task CreateAiAgentAsync_OllamaSystemAgent_ReturnsOwnedChatClient(bool withApiKey)
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        var root = Path.Combine(
            FindRepositoryRoot(AppContext.BaseDirectory),
            "artifacts",
            "ollama-tests",
            Guid.CreateVersion7().ToString("N")
        );
        Directory.CreateDirectory(root);
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var dbOptions = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(connection)
            .UseSnakeCaseNamingConvention()
            .Options;
        await using var dbContext = new AgwDbContext(dbOptions);
        await dbContext.Database.EnsureCreatedAsync(cancellationToken);
        var modelProviderId = await SeedOllamaModelProviderAsync(dbContext, withApiKey, cancellationToken);

        var project = new Project { Id = Guid.CreateVersion7(), Workspace = Path.Combine(root, "workspace") };
        var agent = new Agent
        {
            Id = Guid.CreateVersion7(),
            Name = "ollama-agent",
            DisplayName = "Ollama Agent",
            Type = AgentType.System,
            ModelProviderId = modelProviderId,
        };
        using var httpClientFactory = new RecordingHttpClientFactory();
        await using var runtimeServices = CreateSkillServices(dbContext, AgwDataPaths.Resolve(root, root));
        var runtimeService = CreateRuntimeFactory(
            dbContext,
            CreateAgentAppService(dbContext),
            new TestProjectRuntimeFacade(project),
            CreateToolRegistry(runtimeServices),
            AgwDataPaths.Resolve(root, root),
            new TestConnectionCapabilityResolver(CreateResolution([], new TrackingResource())),
            new TestMcpToolMaterializer(),
            httpClientFactory: httpClientFactory,
            runtimeServices: runtimeServices
        );

        try
        {
            var aiAgent = await InvokeCreateAiAgentAsync(runtimeService, agent, project, cancellationToken);

            Assert.NotNull(aiAgent);
            var metadata = aiAgent.GetService<ChatClientMetadata>();
            Assert.NotNull(metadata);
            Assert.Equal("ollama", metadata.ProviderName);
            Assert.Equal("qwen3:4b", metadata.DefaultModelId);
            Assert.Equal(new Uri("http://ollama.test/ollama/"), metadata.ProviderUri);
            var chatOptions = Assert.IsType<ChatOptions>(
                FindInObjectGraph<ChatClientAgentOptions>(aiAgent).ChatOptions
            );
            Assert.Equal("qwen3:4b", chatOptions.ModelId);
            Assert.Equal(2048, chatOptions.MaxOutputTokens);
            var httpClient = Assert.Single(httpClientFactory.Clients);
            Assert.Equal(
                withApiKey ? new AuthenticationHeaderValue("Bearer", "ollama-key") : null,
                httpClient.DefaultRequestHeaders.Authorization
            );

            await Assert.IsAssignableFrom<IAsyncDisposable>(aiAgent).DisposeAsync();
            await Assert.ThrowsAsync<ObjectDisposedException>(() =>
                httpClient.GetAsync("api/version", cancellationToken)
            );
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public async Task CreateAiAgentAsync_SystemAgentWithReasoningEffort_RequestCarriesEffort()
    {
        var definition = CreateSystemAgent("system", AgentReasoningEffort.High);

        var efforts = await RunOllamaAgentsAsync(
            [definition],
            async (runtime, project, history, cancellationToken) =>
            {
                var agent = await InvokeCreateAiAgentAsync(runtime, definition, project, cancellationToken);
                await using var lifetime = Assert.IsAssignableFrom<IAsyncDisposable>(agent);
                await RunAgentAsync(history, agent!, cancellationToken);
            }
        );

        Assert.Equal("high", Assert.Single(efforts));
    }

    [Fact]
    public async Task CreateAiAgentAsync_BackgroundAgentWithOwnReasoningEffort_UsesEachDefinition()
    {
        var parent = CreateSystemAgent("parent", AgentReasoningEffort.Low);
        var background = CreateSystemAgent("background", AgentReasoningEffort.ExtraHigh);

        var efforts = await RunOllamaAgentsAsync(
            [parent, background],
            async (runtime, project, history, cancellationToken) =>
            {
                var parentAgent = await InvokeCreateAiAgentAsync(runtime, parent, project, cancellationToken);
                await using var parentLifetime = Assert.IsAssignableFrom<IAsyncDisposable>(parentAgent);
                await RunAgentAsync(history, parentAgent!, cancellationToken);

                var method = typeof(AgentRuntimeFactory).GetMethod(
                    "CreateBackgroundAgentsAsync",
                    BindingFlags.Instance | BindingFlags.NonPublic
                );
                Assert.NotNull(method);
                var backgroundAgentsTask = Assert.IsType<ValueTask<IReadOnlyList<AIAgent>>>(
                    method.Invoke(
                        runtime,
                        [
                            new[] { background.Id },
                            parent.Id,
                            project,
                            Guid.CreateVersion7(),
                            new Dictionary<string, string>(),
                            "execute",
                            cancellationToken,
                            null,
                            null,
                            null,
                        ]
                    )
                );
                var backgroundAgent = Assert.Single(await backgroundAgentsTask);
                await using var backgroundLifetime = Assert.IsAssignableFrom<IAsyncDisposable>(backgroundAgent);
                await RunAgentAsync(history, backgroundAgent, cancellationToken);
            }
        );

        Assert.Equal(["low", "high"], efforts);
    }

    [Fact]
    public async Task CreateRuntimeAsync_AgentflowNodeWithReasoningEffort_RequestCarriesEffort()
    {
        var definition = CreateSystemAgent("node", AgentReasoningEffort.Medium);

        var efforts = await RunOllamaAgentsAsync(
            [definition],
            async (runtime, project, history, cancellationToken) =>
            {
                await using var node = Assert.IsType<AgentRuntime>(
                    await runtime.CreateRuntimeAsync(
                        definition.Id,
                        new AgentExecutionTask
                        {
                            ProjectId = project.Id,
                            ProjectConversationId = history.ConversationId,
                            ContextId = HistoryTestFixture.ContextId,
                        },
                        new ExecutionSettings(project.Id, history.ConversationId),
                        cancellationToken,
                        new AgentflowNodeSessionKey(Guid.CreateVersion7(), "node", definition.DisplayName)
                    )
                );
                await RunAgentAsync(history, node.Agent, node.Session, cancellationToken);
            }
        );

        Assert.Equal("medium", Assert.Single(efforts));
    }

    private static async Task<string?[]> RunOllamaAgentsAsync(
        Agent[] definitions,
        Func<AgentRuntimeFactory, Project, HistoryTestFixture, CancellationToken, Task> runAgentsAsync
    )
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        using var userScope = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], "Test"))
        );
        await using var server = await OllamaChatClientFactoryTests.LocalOllamaServer.StartAsync(cancellationToken);
        await using var history = await HistoryTestFixture.CreateAsync();
        var root = Path.Combine(
            FindRepositoryRoot(AppContext.BaseDirectory),
            "artifacts",
            "ollama-tests",
            Guid.CreateVersion7().ToString("N")
        );
        Directory.CreateDirectory(root);
        try
        {
            var configuration = new ConfigurationBuilder()
                .AddInMemoryCollection(
                    new Dictionary<string, string?>
                    {
                        ["Database:Provider"] = "sqlite",
                        ["Database:ConnectionString"] = $"Data Source={Path.Combine(root, "agw.db")};Pooling=False",
                        ["Execution:Provider"] = "InProcess",
                        ["Extensions:Directory"] = Path.Combine(root, "extensions"),
                    }
                )
                .Build();
            await using var services = ExternalAgentHarness.BuildServices(root, configuration);
            await using var scope = services.CreateAsyncScope();
            var dbContext = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
            await dbContext.Database.EnsureCreatedAsync(cancellationToken);
            var modelProviderId = await SeedOllamaModelProviderAsync(
                dbContext,
                withApiKey: false,
                cancellationToken,
                server.Address
            );
            var project = new Project
            {
                Id = history.ProjectId,
                Name = "Ollama",
                Type = ProjectType.UserDefined,
                Workspace = Path.Combine(root, "workspace"),
            };
            dbContext.Projects.Add(project);
            dbContext.ProjectConversations.Add(
                new ProjectConversation
                {
                    Id = history.ConversationId,
                    ProjectId = project.Id,
                    ContextId = HistoryTestFixture.ContextId,
                    Title = "Ollama",
                }
            );
            foreach (var definition in definitions)
            {
                definition.ModelProviderId = modelProviderId;
            }
            dbContext.Agents.AddRange(definitions);
            await dbContext.SaveChangesAsync(cancellationToken);

            var runtime = scope.ServiceProvider.GetRequiredService<AgentRuntimeFactory>();
            await runAgentsAsync(runtime, project, history, cancellationToken);

            var requests = server.Requests;
            Assert.All(requests, request => Assert.Equal("/api/chat", request.Path));
            return requests.Select(request => request.Body.RootElement.GetProperty("think").GetString()).ToArray();
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public async Task CreateAiAgentAsync_OllamaInvalidStoredResponseSchema_FailsBeforeCreatingChatClient()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        var root = Path.Combine(
            FindRepositoryRoot(AppContext.BaseDirectory),
            "artifacts",
            "ollama-tests",
            Guid.CreateVersion7().ToString("N")
        );
        Directory.CreateDirectory(root);
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var dbOptions = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(connection)
            .UseSnakeCaseNamingConvention()
            .Options;
        await using var dbContext = new AgwDbContext(dbOptions);
        await dbContext.Database.EnsureCreatedAsync(cancellationToken);
        var modelProviderId = await SeedOllamaModelProviderAsync(dbContext, withApiKey: false, cancellationToken);

        var project = new Project { Id = Guid.CreateVersion7(), Workspace = Path.Combine(root, "workspace") };
        // 未经接口校验直接写入的 ResponseSchema：根节点不是对象。
        // A ResponseSchema written without API validation: the root is not an object.
        var agent = new Agent
        {
            Id = Guid.CreateVersion7(),
            Name = "ollama-agent",
            DisplayName = "Ollama Agent",
            Type = AgentType.System,
            ModelProviderId = modelProviderId,
            ResponseSchema = "[]",
            AgentConnectionRelations = [new AgentConnectionRelation { ConnectionId = Guid.CreateVersion7() }],
        };
        var connectionResource = new TrackingResource();
        using var httpClientFactory = new RecordingHttpClientFactory();
        await using var runtimeServices = CreateSkillServices(dbContext, AgwDataPaths.Resolve(root, root));
        var runtimeService = CreateRuntimeFactory(
            dbContext,
            CreateAgentAppService(dbContext),
            new TestProjectRuntimeFacade(project),
            CreateToolRegistry(runtimeServices),
            AgwDataPaths.Resolve(root, root),
            new TestConnectionCapabilityResolver(CreateResolution([], connectionResource)),
            new TestMcpToolMaterializer(),
            httpClientFactory: httpClientFactory,
            runtimeServices: runtimeServices
        );

        try
        {
            var exception = await Assert.ThrowsAsync<AgwException>(() =>
                InvokeCreateAiAgentAsync(runtimeService, agent, project, cancellationToken)
            );

            Assert.Equal(ErrorCodes.InvalidParam.Code, exception.Code);
            // 解析失败发生在创建 ChatClient 之前，没有遗留未释放的 HttpClient；已组合的能力资源照常释放。
            // Parsing fails before the chat client exists, leaving no undisposed HttpClient; composed capability
            // resources are still released.
            Assert.Empty(httpClientFactory.Clients);
            Assert.True(connectionResource.Disposed);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    private static async Task<Guid> SeedOllamaModelProviderAsync(
        AgwDbContext dbContext,
        bool withApiKey,
        CancellationToken cancellationToken,
        string endpoint = "http://ollama.test/ollama"
    )
    {
        var modelProviderId = Guid.CreateVersion7();
        var modelId = Guid.CreateVersion7();
        var providerId = Guid.CreateVersion7();
        dbContext.Models.Add(
            new AgwAiModel
            {
                Id = modelId,
                Name = "qwen3:4b",
                MaxContextWindowTokens = 8192,
                MaxOutputTokens = 2048,
                CreateBy = "tester",
            }
        );
        dbContext.Providers.Add(
            new Provider
            {
                Id = providerId,
                Name = "ollama",
                ProviderType = ProviderType.OllamaNative,
                Endpoint = endpoint,
                CreateBy = "tester",
                AuthConfigs = withApiKey
                    ?
                    [
                        new ProviderAuthConfig
                        {
                            Id = Guid.CreateVersion7(),
                            ProviderId = providerId,
                            AuthType = ProviderAuthType.ApiKey,
                            ApiKey = "ollama-key",
                            Enable = true,
                            CreateBy = "tester",
                        },
                    ]
                    : [],
            }
        );
        dbContext.ModelProviders.Add(
            new ModelProviderRelation
            {
                Id = modelProviderId,
                ModelId = modelId,
                ProviderId = providerId,
                CreateBy = "tester",
            }
        );
        await dbContext.SaveChangesAsync(cancellationToken);
        return modelProviderId;
    }

    private static Agent CreateSystemAgent(string name, AgentReasoningEffort reasoningEffort) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            Name = name,
            DisplayName = name,
            Type = AgentType.System,
            ReasoningEffort = reasoningEffort,
            CreateBy = "tester",
        };

    private static async Task RunAgentAsync(
        HistoryTestFixture history,
        AIAgent agent,
        CancellationToken cancellationToken
    ) => await RunAgentAsync(history, agent, await history.CreateSessionAsync(agent), cancellationToken);

    private static async Task RunAgentAsync(
        HistoryTestFixture history,
        AIAgent agent,
        AgentSession session,
        CancellationToken cancellationToken
    )
    {
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);
        await using var turn = history.BeginTurn();
        turn.Scope.Telemetry.BeginInvocation(root, captureMessageContent: false);
        await foreach (
            var _ in agent.RunStreamingAsync(
                [new ChatMessage(ChatRole.User, "7")],
                session,
                cancellationToken: cancellationToken
            )
        ) { }
    }

    private static Task<AIAgent?> InvokeCreateAiAgentAsync(
        AgentRuntimeFactory runtimeService,
        Agent agent,
        Project project,
        CancellationToken cancellationToken
    )
    {
        var method = typeof(AgentRuntimeFactory).GetMethod(
            "CreateAiAgentAsync",
            BindingFlags.Instance | BindingFlags.NonPublic,
            [typeof(CreateAiAgentRequest), typeof(CancellationToken)]
        );
        Assert.NotNull(method);
        return Assert.IsType<Task<AIAgent?>>(
            method.Invoke(
                runtimeService,
                [
                    new CreateAiAgentRequest
                    {
                        Agent = agent,
                        ProjectId = project.Id,
                        EnvironmentVariables = new Dictionary<string, string>(),
                    },
                    cancellationToken,
                ]
            )
        );
    }

    [Theory]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    [InlineData(false, false)]
    public async Task CreateSkillsProviderAsync_ClassSkillSelection_UsesAgentOrProjectRelationOnce(
        bool agentSelected,
        bool projectSelected
    )
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        var root = Path.Combine(Path.GetTempPath(), $"agw-class-skill-selection-{Guid.CreateVersion7():N}");
        Directory.CreateDirectory(root);
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var dbOptions = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(connection)
            .UseSnakeCaseNamingConvention()
            .Options;
        await using var dbContext = new AgwDbContext(dbOptions);
        await dbContext.Database.EnsureCreatedAsync(cancellationToken);
        var registration = new TestSkillRegistration();
        dbContext.Skills.Add(
            new Skill
            {
                Id = registration.Id,
                Name = registration.Name,
                Description = registration.Description,
                Kind = SkillKind.BuiltIn,
                ContentPath = string.Empty,
            }
        );
        await dbContext.SaveChangesAsync(cancellationToken);

        var project = new Project
        {
            Id = Guid.CreateVersion7(),
            Workspace = root,
            ProjectSkillRelations = projectSelected ? [new ProjectSkillRelation { SkillId = registration.Id }] : [],
        };
        var agent = new Agent
        {
            Id = Guid.CreateVersion7(),
            Name = "system-agent",
            Type = AgentType.System,
            AgentSkillRelations = agentSelected ? [new AgentSkillRelation { SkillId = registration.Id }] : [],
        };
        await using var runtimeServices = CreateSkillServices(dbContext, AgwDataPaths.Resolve(root, root));
        var runtimeService = CreateRuntimeFactory(
            dbContext,
            CreateAgentAppService(dbContext),
            new TestProjectRuntimeFacade(project),
            CreateToolRegistry(runtimeServices),
            AgwDataPaths.Resolve(root, root),
            new TestConnectionCapabilityResolver(CreateResolution([], new TrackingResource())),
            new TestMcpToolMaterializer(),
            [registration],
            runtimeServices: runtimeServices
        );
        var method = typeof(AgentRuntimeFactory).GetMethod(
            "CreateSkillsProviderAsync",
            BindingFlags.Instance | BindingFlags.NonPublic,
            [
                typeof(Agent),
                typeof(Project),
                typeof(IReadOnlyList<PluginSkillReference>),
                typeof(AgentCapabilityComposition),
                typeof(CancellationToken),
            ]
        );

        await using var capabilities = AgwAgentTestHost.Capabilities();
        try
        {
            Assert.NotNull(method);
            var providerTask = Assert.IsType<Task<AgentSkillsProvider?>>(
                method.Invoke(
                    runtimeService,
                    [agent, project, Array.Empty<PluginSkillReference>(), capabilities, cancellationToken]
                )
            );
            var provider = await providerTask;

            if (!agentSelected && !projectSelected)
            {
                Assert.Null(provider);
                Assert.Equal(0, registration.CreateCount);
                Assert.Empty(capabilities.Tools);
                return;
            }

            var skillsProvider = Assert.IsType<AgentSkillsProvider>(provider);
            Assert.Equal(1, registration.CreateCount);
            var tool = Assert.IsAssignableFrom<AIFunction>(Assert.Single(capabilities.Tools));
            Assert.Equal("agw_job_list", tool.Name);
            Assert.Contains(tool.Name, capabilities.PlanModeAllowedToolNames);
            var result = await tool.InvokeAsync(new AIFunctionArguments(), cancellationToken);
            Assert.Equal(project.Id.ToString(), result?.ToString());
            Assert.Single(TraverseObjectGraph(skillsProvider).OfType<TestClassSkill>());
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public async Task ResolveLocalSkillPathsAsync_CancellationToken_CancelsSkillLockWait()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        using var userScope = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "skill-cancel-test")], "Test"))
        );
        var root = Path.Combine(AppContext.BaseDirectory, ".skill-test-data", Guid.CreateVersion7().ToString("N"));
        Directory.CreateDirectory(root);
        var paths = AgwDataPaths.Resolve(root, root);
        paths.EnsureCreated();
        var skillId = Guid.CreateVersion7();
        var contentPath = $"skills/{skillId:N}-{Guid.CreateVersion7():N}/local-skill";
        var skillDirectory = Path.Combine(paths.Root, contentPath);
        Directory.CreateDirectory(skillDirectory);
        await File.WriteAllTextAsync(
            Path.Combine(skillDirectory, "SKILL.md"),
            "---\nname: local-skill\ndescription: description\n---\nInstructions",
            cancellationToken
        );
        var databasePath = Path.Combine(root, "skills.db");
        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite($"Data Source={databasePath};Cache=Shared")
            .Options;

        try
        {
            await using var dbContext = new AgwDbContext(options);
            await dbContext.Database.EnsureCreatedAsync(cancellationToken);
            dbContext.Skills.Add(
                new Skill
                {
                    Id = skillId,
                    Name = "local-skill",
                    Description = "description",
                    Kind = SkillKind.Local,
                    ContentPath = contentPath,
                    CreateBy = "skill-cancel-test",
                }
            );
            await dbContext.SaveChangesAsync(cancellationToken);

            await using var skillServices = CreateSkillServices(dbContext, paths);
            var runtime = CreateRuntimeFactory(
                dbContext,
                CreateAgentAppService(dbContext),
                new TestProjectRuntimeFacade(new Project { Id = Guid.CreateVersion7() }),
                CreateToolRegistry(skillServices),
                paths,
                new TestConnectionCapabilityResolver(CreateResolution([], new TrackingResource())),
                new TestMcpToolMaterializer(),
                httpClientFactory: skillServices.GetRequiredService<IHttpClientFactory>(),
                runtimeServices: skillServices
            );
            var resolveMethod = typeof(AgentRuntimeFactory).GetMethod(
                "ResolveLocalSkillPathsAsync",
                BindingFlags.Instance | BindingFlags.NonPublic,
                [
                    typeof(IReadOnlyList<SkillReferenceSnapshot>),
                    typeof(AgentCapabilityComposition),
                    typeof(CancellationToken),
                ]
            );
            Assert.NotNull(resolveMethod);

            await using var capabilities = AgwAgentTestHost.Capabilities();
            var lease = await InMemoryApplicationLock.Shared.AcquireAsync(
                SkillMutationLock.GetResourceName(skillId),
                cancellationToken
            );
            Task<string[]> resolveTask;
            try
            {
                using var cancelled = new CancellationTokenSource();
                cancelled.Cancel();
                resolveTask = Assert.IsType<Task<string[]>>(
                    resolveMethod.Invoke(
                        runtime,
                        [
                            new[]
                            {
                                new SkillReferenceSnapshot(
                                    skillId,
                                    "local-skill",
                                    "description",
                                    SkillKind.Local,
                                    contentPath
                                ),
                            },
                            capabilities,
                            cancelled.Token,
                        ]
                    )
                );
            }
            finally
            {
                await lease.DisposeAsync();
            }

            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => resolveTask);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public async Task CreateRuntimeAsync_LocalSkillUpdated_ReadsResourceFromEachRuntimeVersion()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        using var userScope = ExternalAgentHarness.EnterUser();
        await using var harness = await ExternalAgentHarness.CreateAsync(
            new Agent
            {
                Name = "skill-runtime-fixture",
                DisplayName = "Skill runtime fixture",
                Type = AgentType.External,
                ExternalAgentKind = EngineKind.Pi,
            },
            new AgentCreateCommand()
        );

        var service = harness.Services.GetRequiredService<SkillAppService>();
        var userId = UserInfoUtil.RequiredUserId;
        var created = await service.CreateAsync(
            new Skill
            {
                Name = "local-skill",
                Description = "Description",
                Kind = SkillKind.Local,
            },
            CreateLocalSkillArchive("Version 1"),
            userId,
            cancellationToken: cancellationToken
        );
        var agentId = Guid.CreateVersion7();
        await harness.QueryAsync(db =>
        {
            var provider = new Provider
            {
                Id = Guid.CreateVersion7(),
                Name = "local-skill-provider",
                Endpoint = "https://example.test/v1",
                ProviderType = ProviderType.OpenAIChatCompletions,
                AuthConfigs = [new ProviderAuthConfig { ApiKey = "test-key" }],
            };
            var model = new AgwAiModel { Id = Guid.CreateVersion7(), Name = "test-model" };
            var relation = new ModelProviderRelation
            {
                Id = Guid.CreateVersion7(),
                Model = model,
                Provider = provider,
            };
            db.ModelProviders.Add(relation);
            db.Agents.Add(
                new Agent
                {
                    Id = agentId,
                    Name = "local-skill-agent",
                    DisplayName = "Local Skill Agent",
                    ModelProviderId = relation.Id,
                    AgentSkillRelations = [new AgentSkillRelation { SkillId = created.Skill.Id }],
                }
            );
            return db.SaveChangesAsync(cancellationToken);
        });

        var factory = harness.Services.GetRequiredService<AgentRuntimeFactory>();
        var task = new AgentExecutionTask
        {
            ProjectId = harness.ProjectId,
            ProjectConversationId = harness.ConversationId,
            ContextId = ExternalAgentHarness.ContextId,
        };
        var settings = new ExecutionSettings(harness.ProjectId, harness.ConversationId);
        await using var runtime = Assert.IsType<AgentRuntime>(
            await factory.CreateRuntimeAsync(agentId, task, settings, cancellationToken)
        );
        var oldResourceReader = await DiscoverSkillResourceReaderAsync(runtime, cancellationToken);
        var paths = harness.Services.GetRequiredService<AgwDataPaths>();
        var oldDirectory = Path.Combine(paths.Root, created.Skill.ContentPath);
        await service.UpdateAsync(
            created.Skill.Id,
            "local-skill",
            "Description",
            CreateLocalSkillArchive("Version 2"),
            userId,
            cancellationToken: cancellationToken
        );

        var arguments = new AIFunctionArguments
        {
            Services = harness.Services,
            ["skillName"] = "local-skill",
            ["resourceName"] = "references/example.md",
        };
        Assert.Equal("Version 1", (await oldResourceReader.InvokeAsync(arguments, cancellationToken))?.ToString());

        await using var updatedRuntime = Assert.IsType<AgentRuntime>(
            await factory.CreateRuntimeAsync(agentId, task, settings, cancellationToken)
        );
        var newResourceReader = await DiscoverSkillResourceReaderAsync(updatedRuntime, cancellationToken);
        Assert.Equal("Version 2", (await newResourceReader.InvokeAsync(arguments, cancellationToken))?.ToString());

        await runtime.DisposeAsync();
        Assert.False(Directory.Exists(oldDirectory));
    }

    private static async Task<AIFunction> DiscoverSkillResourceReaderAsync(
        AgentRuntime runtime,
        CancellationToken cancellationToken
    )
    {
        var provider = FindInObjectGraph<AgentSkillsProvider>(runtime.Agent);
        var context = await provider.InvokingAsync(
            new AIContextProvider.InvokingContext(runtime.Agent, runtime.Session, new AIContext()),
            cancellationToken
        );
        return Assert.Single(
            context.Tools!.OfType<AIFunction>(),
            tool => tool.Name == AgentSkillsProvider.ReadSkillResourceToolName
        );
    }

    private static IFormFile CreateLocalSkillArchive(string referenceContent)
    {
        var stream = new MemoryStream();
        using (var zip = new ZipArchive(stream, ZipArchiveMode.Create, leaveOpen: true))
        {
            using (var writer = new StreamWriter(zip.CreateEntry("SKILL.md").Open()))
            {
                writer.Write("---\nname: local-skill\ndescription: Description\n---\nRead references/example.md.");
            }
            using (var writer = new StreamWriter(zip.CreateEntry("references/example.md").Open()))
            {
                writer.Write(referenceContent);
            }
        }
        stream.Position = 0;
        return new FormFile(stream, 0, stream.Length, "Archive", "local-skill.zip");
    }

    private static AgentAppService CreateAgentAppService(AgwDbContext dbContext)
    {
        var connectionRepository = new EfRepository<Connection>(dbContext);
        var modelProviderRepository = new EfRepository<ModelProviderRelation>(dbContext);
        var modelRepository = new EfRepository<AgwAiModel>(dbContext);
        var providerRepository = new EfRepository<Provider>(dbContext);
        var skillRepository = new EfRepository<Skill>(dbContext);
        var userInfo = new TestUserInfoService();
        return TestAgentAppService.Create(
            dbContext,
            new TestConnectionReferenceFacade(connectionRepository, userInfo),
            new TestModelProviderReferenceFacade(
                modelProviderRepository,
                modelRepository,
                providerRepository,
                userInfo
            ),
            new TestSkillReferenceFacade(skillRepository, userInfo),
            userInfo,
            new Agw.Infrastructure.Agents.AgentDeletionCoordinator(
                dbContext,
                Agw.Shared.Coordination.InMemoryApplicationLock.Shared,
                TurnPersistenceTestKit.CreateRevisionUsageReader(dbContext)
            )
        );
    }

    private static AgentRuntimeFactory CreateRuntimeFactory(
        AgwDbContext dbContext,
        AgentAppService appService,
        IProjectRuntimeFacade projectRuntimeFacade,
        ToolRegistryService toolRegistry,
        AgwDataPaths dataPaths,
        IConnectionCapabilityResolver connectionCapabilityResolver,
        IMcpToolMaterializer mcpToolMaterializer,
        IEnumerable<IAgentSkillRegistration>? skillRegistrations = null,
        IRemoteSkillContentResolver? remoteSkillContentResolver = null,
        IEnumerable<IToolBlock>? toolBlocks = null,
        IHttpClientFactory? httpClientFactory = null,
        IServiceProvider? runtimeServices = null,
        IConversationHistoryStore? historyStore = null,
        HistorySessionState? historySessionState = null,
        IAgentUsageRecorder? usageRecorder = null
    )
    {
        var services = runtimeServices ?? throw new InvalidOperationException("Runtime services are required.");
        var effectiveHistorySessionState = historySessionState ?? new HistorySessionState();
        return new AgentRuntimeFactory(
            appService,
            projectRuntimeFacade,
            new AgentCapabilityComposer(
                appService,
                toolRegistry,
                connectionCapabilityResolver,
                mcpToolMaterializer,
                new ToolBlockRegistry(toolBlocks ?? []),
                NullLogger<AgentCapabilityComposer>.Instance,
                services.GetRequiredService<IExtensionCapabilityCatalog>(),
                [new ProjectInstructionsSource()]
            ),
            historyStore
                ?? new ConversationHistoryStore(
                    new ServiceCollection().BuildServiceProvider().GetRequiredService<IServiceScopeFactory>(),
                    NullLogger<ConversationHistoryStore>.Instance,
                    TimeProvider.System
                ),
            effectiveHistorySessionState,
            providerBindings: null!,
            dataPaths,
            fileSystemResolver: null!,
            sessionStateStore: null!,
            NullLogger<AgentRuntimeFactory>.Instance,
            new AgentTelemetryMiddleware(
                effectiveHistorySessionState,
                usageRecorder!,
                NullLogger<AgentTelemetryMiddleware>.Instance
            ),
            summaryService: null!,
            services: services,
            projectDefaults: new TestProjectDefaultResolver(),
            configuration: new AgentRuntimeConfiguration(appService, projectRuntimeFacade),
            ollamaChatClientFactory: new OllamaChatClientFactory(httpClientFactory!),
            skillRegistrations: skillRegistrations ?? [],
            localSkillContentResolver: services.GetService<ILocalSkillContentResolver>()!,
            remoteSkillContentResolver: remoteSkillContentResolver,
            loggerFactory: NullLoggerFactory.Instance,
            conversationHistoryWriter: null,
            humanInteractionContextAccessor: null,
            executionContext: null,
            timeProvider: TimeProvider.System,
            generatedToolCatalog: null,
            executionOptions: Options.Create(new ExecutionRuntimeOptions()),
            telemetryOptions: ExecutionTestScopes.TelemetryOptions
        );
    }

    private static ServiceProvider CreateSkillServices(AgwDbContext dbContext, AgwDataPaths paths)
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(
                new Dictionary<string, string?> { ["Extensions:Directory"] = Path.Combine(paths.Root, "extensions") }
            )
            .Build();
        var services = new ServiceCollection();
        services.AddOptions();
        services.AddHttpClient();
        services.AddSingleton(paths);
        services.AddSingleton(dbContext);
        services.AddSingleton<ISettingsDbContext>(dbContext);
        services.AddScoped<ISettingsPersistence, EfSettingsPersistence>();
        services.AddScoped<ICurrentUser, UserInfoService>();
        services.AddScoped<IUserInfoService, UserInfoService>();
        services.AddSettings();
        services.AddTestExtensions(configuration);
        services.AddSingleton<ILocalSkillContentResolver>(provider =>
        {
            var user = new UserInfoService();
            var refreshLock = new RemoteSkillRefreshLockRouter(
                provider.GetRequiredService<IOptionsMonitor<DatabaseSettings>>(),
                provider.GetRequiredService<IOptionsMonitor<DistributedLockSettings>>(),
                (_, connectionString) => new PostgresDistributedSynchronizationProvider(connectionString),
                NullLogger<RemoteSkillRefreshLockRouter>.Instance
            );
            return new LocalSkillContentFacade(
                new SkillAppService(
                    dbContext,
                    new AgentCatalogFacade(dbContext, user),
                    new SkillNameUniquenessDomainService(new SkillRepository(dbContext, user)),
                    paths,
                    NullLogger<SkillAppService>.Instance,
                    new RemoteSkillHttpClient(provider.GetRequiredService<IHttpClientFactory>()),
                    refreshLock,
                    InMemoryApplicationLock.Shared,
                    TimeProvider.System,
                    user,
                    new SkillContentRetirement(
                        paths,
                        InMemoryApplicationLock.Shared,
                        NullLogger<SkillContentRetirement>.Instance
                    )
                )
            );
        });
        return services.BuildServiceProvider();
    }

    private static string FindRepositoryRoot(string startPath)
    {
        var directory = new DirectoryInfo(startPath);
        while (directory != null && !File.Exists(Path.Combine(directory.FullName, "Agw.slnx")))
        {
            directory = directory.Parent;
        }

        return directory?.FullName ?? throw new InvalidOperationException("Could not locate the repository root.");
    }

    private static ToolRegistryService CreateToolRegistry(IServiceProvider services)
    {
        return new ToolRegistryService(
            NullLogger<ToolRegistryService>.Instance,
            services,
            services.GetRequiredService<IExtensionGenerationCatalog>()
        );
    }

    internal static T FindInObjectGraph<T>(object root)
        where T : class
    {
        foreach (var value in TraverseObjectGraph(root))
        {
            if (value is T match)
            {
                return match;
            }
        }

        throw new Xunit.Sdk.XunitException($"Could not find {typeof(T).Name} in the agent object graph.");
    }

    private static IReadOnlySet<string> CollectStringsInObjectGraph(object root) =>
        TraverseObjectGraph(root).OfType<string>().ToHashSet(StringComparer.Ordinal);

    private static IEnumerable<object> TraverseObjectGraph(object root)
    {
        var pending = new Queue<(object Value, int Depth)>();
        var visited = new HashSet<object>(ReferenceEqualityComparer.Instance);
        pending.Enqueue((root, 0));

        while (pending.Count > 0)
        {
            var (value, depth) = pending.Dequeue();
            if (!visited.Add(value) || depth > 10)
            {
                continue;
            }

            yield return value;
            if (value is IEnumerable enumerable and not string)
            {
                foreach (var child in enumerable)
                {
                    if (child != null)
                    {
                        pending.Enqueue((child, depth + 1));
                    }
                }
            }

            for (var type = value.GetType(); type != null; type = type.BaseType)
            {
                foreach (
                    var field in type.GetFields(
                        BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly
                    )
                )
                {
                    var child = field.GetValue(value);
                    if (child != null && !child.GetType().IsValueType)
                    {
                        pending.Enqueue((child, depth + 1));
                    }
                }
            }
        }
    }

    private sealed record McpListCall(string ServerName, IReadOnlyDictionary<string, string> EnvironmentVariables);

    private sealed class TestMcpToolMaterializer : IMcpToolMaterializer
    {
        public List<McpListCall> Calls { get; } = [];

        public Task<ConnectionToolLease> MaterializeAsync(
            McpEndpointDescriptor descriptor,
            McpRuntimeOverrides? runtimeOverrides = null,
            CancellationToken cancellationToken = default
        )
        {
            Calls.Add(
                new McpListCall(
                    descriptor.Name,
                    new Dictionary<string, string>(
                        runtimeOverrides?.EnvironmentVariables ?? new Dictionary<string, string>(),
                        StringComparer.Ordinal
                    )
                )
            );
            var tools = new AITool[] { new TestTool(descriptor.Name).ToAITool() };
            var lease = (ConnectionToolLease)
                Activator.CreateInstance(
                    typeof(ConnectionToolLease),
                    BindingFlags.Instance | BindingFlags.NonPublic,
                    binder: null,
                    args: [tools, Array.Empty<IAsyncDisposable>()],
                    culture: null
                )!;
            return Task.FromResult(lease);
        }
    }

    private sealed class TestConnectionCapabilityResolver : IConnectionCapabilityResolver
    {
        private readonly ConnectionCapabilityResolution _resolution;

        public TestConnectionCapabilityResolver(ConnectionCapabilityResolution resolution)
        {
            _resolution = resolution;
        }

        public Task<ConnectionCapabilityResolution> ResolveAsync(
            Guid projectId,
            IReadOnlyCollection<Guid> connectionIds,
            CancellationToken cancellationToken
        ) => Task.FromResult(_resolution);
    }

    private static ConnectionCapabilityResolution CreateResolution(
        IReadOnlyList<PluginSkillReference> pluginSkills,
        IAsyncDisposable resource
    )
    {
        var lease = new ConnectionCapabilityLease();
        typeof(ConnectionCapabilityLease)
            .GetMethod("Add", BindingFlags.Instance | BindingFlags.NonPublic)!
            .Invoke(lease, [resource]);
        return (ConnectionCapabilityResolution)
            Activator.CreateInstance(
                typeof(ConnectionCapabilityResolution),
                BindingFlags.Instance | BindingFlags.NonPublic,
                binder: null,
                args:
                [
                    Array.Empty<AITool>(),
                    Array.Empty<AITool>(),
                    Array.Empty<ResolvedMcpCapabilitySource>(),
                    pluginSkills,
                    Array.Empty<ConnectionCapabilityWarning>(),
                    lease,
                ],
                culture: null
            )!;
    }

    private sealed class TrackingResource : IAsyncDisposable
    {
        public bool Disposed { get; private set; }

        public ValueTask DisposeAsync()
        {
            Disposed = true;
            return ValueTask.CompletedTask;
        }
    }

#pragma warning disable MAAI001

    private sealed class TestSkillRegistration : IAgentSkillRegistration
    {
        public Guid Id { get; } = Guid.Parse("11111111-1111-1111-8888-000000000002");

        public string Name => "agw-job";

        public string Description => "Manage jobs.";

        public int CreateCount { get; private set; }

        public IReadOnlyList<IProjectScopedAgwTool> Tools => [new TestSkillTool()];

        public AgentSkill Create(Guid projectId)
        {
            CreateCount++;
            return new TestClassSkill();
        }
    }

    private sealed class TestSkillTool : IProjectScopedAgwTool
    {
        public string Name => "agw_job_list";
        public AgwToolPermission RequiredPermission => AgwToolPermission.ReadOnly;
        public bool AllowInPlanMode => true;

        public AITool ToAITool(Guid projectId) => AIFunctionFactory.Create(() => projectId.ToString(), Name);
    }

    internal sealed class TestClassSkill : AgentClassSkill<TestClassSkill>
    {
        public override AgentSkillFrontmatter Frontmatter { get; } = new("agw-job", "Manage jobs.");

        protected override string Instructions => "Manage jobs in the current project.";
    }

    private sealed class TestRemoteSkillContentResolver : IRemoteSkillContentResolver
    {
        public List<Guid> ResolvedSkillIds { get; } = [];

        public Task<RemoteSkillDefinition> ResolveAsync(Guid skillId, CancellationToken cancellationToken = default)
        {
            ResolvedSkillIds.Add(skillId);
            return Task.FromResult(
                new RemoteSkillDefinition("remote-skill", "remote skill", "remote instructions", ["remote"])
            );
        }
    }

#pragma warning restore MAAI001

    private sealed class TestTool : IAgwTool
    {
        public TestTool(string name)
        {
            Name = name;
        }

        public string Name { get; }

        public AgwToolPermission RequiredPermission => AgwToolPermission.None;

        public AITool ToAITool() =>
            AIFunctionFactory.Create((Func<string>)(() => Name), new AIFunctionFactoryOptions { Name = Name });
    }

    private sealed class TestRepository<TEntity> : IRepository<TEntity>
        where TEntity : class
    {
        private readonly List<TEntity> _items;

        public TestRepository(IEnumerable<TEntity> items)
        {
            _items = items.ToList();
        }

        public IQueryable<TEntity> Queryable => _items.AsQueryable();

        public Task<TEntity?> GetByIdAsync(object id) => Task.FromResult<TEntity?>(null);

        public Task<TEntity?> SingleOrDefaultAsync(
            Expression<Func<TEntity, bool>> predicate,
            CancellationToken cancellationToken = default
        ) => Task.FromResult(_items.AsQueryable().SingleOrDefault(predicate));

        public Task<IReadOnlyList<TEntity>> ListAsync(
            Expression<Func<TEntity, bool>>? predicate = null,
            Func<IQueryable<TEntity>, IOrderedQueryable<TEntity>>? orderBy = null
        )
        {
            IQueryable<TEntity> query = _items.AsQueryable();
            if (predicate != null)
            {
                query = query.Where(predicate);
            }

            if (orderBy != null)
            {
                query = orderBy(query);
            }

            return Task.FromResult<IReadOnlyList<TEntity>>(query.ToList());
        }

        public Task<IReadOnlyList<TEntity>> ListAsync(
            Expression<Func<TEntity, bool>>? predicate,
            Func<IQueryable<TEntity>, IOrderedQueryable<TEntity>>? orderBy,
            params Expression<Func<TEntity, object>>[] includes
        ) => ListAsync(predicate, orderBy);

        public Task AddAsync(TEntity entity) => throw new NotSupportedException();

        public void Update(TEntity entity) => throw new NotSupportedException();

        public void Remove(TEntity entity) => throw new NotSupportedException();

        public Task SaveChangesAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    }

    private sealed class TestProjectRuntimeFacade : IProjectRuntimeFacade
    {
        private readonly Project _project;

        public TestProjectRuntimeFacade(Project project)
        {
            _project = project;
        }

        public Task<ProjectRuntimeSnapshot?> GetForCurrentUserAsync(
            Guid projectId,
            CancellationToken cancellationToken = default
        ) => Task.FromResult<ProjectRuntimeSnapshot?>(Map(_project));

        public Task<string?> GetWorkspaceAsync(Guid projectId, CancellationToken cancellationToken = default) =>
            Task.FromResult(_project.Workspace);

        private static ProjectRuntimeSnapshot Map(Project project) =>
            new(
                project.Id,
                project.Name,
                project.Workspace,
                project.ExtraSetting,
                project.Tools,
                project.EnvironmentVariables,
                project.ProjectSkillRelations.Select(relation => relation.SkillId).ToArray(),
                project.ProjectMcpToolServers.Select(relation => relation.McpToolServerId).ToArray(),
                project.ProjectConnectionRelations.Select(relation => relation.ConnectionId).ToArray()
            );
    }
}
