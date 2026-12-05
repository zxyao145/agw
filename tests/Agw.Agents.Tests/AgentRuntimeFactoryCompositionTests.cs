using System.Text.Json;
using Agw.Agents.Execution.Agents.ExternalAgents;
using Agw.Agents.Execution.Agents.ExternalAgents.ClaudeCode;
using Agw.Agents.Execution.Agents.ExternalAgents.Codex;
using Agw.Agents.Execution.Agents.ExternalAgents.Pi;
using Agw.Agents.Execution.Agents.History;
using Agw.Agents.Execution.Agents.Middleware.Telemetry;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.ExternalAgents;
using Agw.Agents.ExternalAgents.Codex;
using Agw.Projects.Contracts.History;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Agw.Shared.Extensions;
using Agw.Shared.Runtime;
using Agw.Shared.Utils;
using ClaudeCodeSdk.MAF;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using OpenAI.CodexSdk.AppServer;
using OpenAI.CodexSdk.AppServer.MAF;
using OpenAI.CodexSdk.AppServer.Protocol;
using PiAgentSdk;
using PiAgentSdk.MAF;
using Project = Agw.Shared.Data.Entities.Projects.Project;

namespace Agw.Agents.Tests;

public class AgentRuntimeFactoryCompositionTests
{
    [Fact]
    public void BuildExternalOptions_AdditionalDirectories_MergeNativeConfigurationAndPreserveSession()
    {
        var workspace = Path.GetTempPath();
        var additional = Path.Combine(workspace, "additional");
        var configured = Path.Combine(workspace, "configured");
        var sessionId = Guid.CreateVersion7();
        var directories = new List<ProjectDirectory>
        {
            new() { Id = Guid.CreateVersion7(), Path = additional },
        };
        var claude = BuildClaudeCodeAIAgentOptions(
            JsonSerializer.Serialize(new { addDirectories = new[] { configured, additional + "/." } }),
            workspace,
            sessionId,
            true,
            additionalDirectories: directories
        )!;
        var codex = BuildCodexAgentRuntimeOptions(
            JsonSerializer.Serialize(
                new { threadOptions = new { additionalDirectories = new[] { configured, additional + "/." } } }
            ),
            workspace,
            sessionId,
            true,
            additionalDirectories: directories
        )!;

        Assert.Equal(new[] { configured, additional }, claude.AddDirectories);
        Assert.Equal(
            new[] { configured, additional },
            codex
                .AgentOptions.ThreadStartParams.Config.GetValueOrDefault()!["sandbox_workspace_write.writable_roots"]
                .EnumerateArray()
                .Select(path => path.GetString())
        );
        Assert.Equal(workspace, claude.WorkingDirectory);
        Assert.Equal(workspace, codex.AgentOptions.ThreadStartParams.Cwd.GetValueOrDefault());
        Assert.Equal(sessionId.Normalize(), claude.Resume);
        Assert.Equal(sessionId, codex.ProviderSessionId);
        Assert.True(codex.IsResume);
    }

    [Fact]
    public void BuildInstructions_WhenPromptProvided_ReturnsPrompt()
    {
        var instructions = AgentRuntimeFactoryUtil.BuildInstructions("System prompt");

        Assert.Equal("System prompt", instructions);
    }

    [Fact]
    public void BuildInstructions_WhenPromptMissing_UsesDefaultPrompt()
    {
        var instructions = AgentRuntimeFactoryUtil.BuildInstructions("   ");

        Assert.Equal("You are a helpful agent.", instructions);
    }

    [Fact]
    public void MergeEnvironmentVariables_ExecutionValuesOverrideAgentDefinitionValues()
    {
        var agentVariables = new Dictionary<string, string> { ["SHARED"] = "agent", ["AGENT_ONLY"] = "agent" };
        var executionVariables = new Dictionary<string, string>
        {
            ["SHARED"] = "session",
            ["SESSION_ONLY"] = "session",
        };

        var result = AgentRuntimeFactoryUtil.MergeEnvironmentVariables(agentVariables, executionVariables);

        Assert.Equal("session", result["SHARED"]);
        Assert.Equal("agent", result["AGENT_ONLY"]);
        Assert.Equal("session", result["SESSION_ONLY"]);
    }

    [Fact]
    public void MergeEnvironmentVariables_ProjectAndExecutionValuesOverrideEarlierLayers()
    {
        var agentVariables = new Dictionary<string, string>
        {
            ["SHARED"] = "agent",
            ["PROJECT_SHARED"] = "agent",
            ["AGENT_ONLY"] = "agent",
        };
        var projectVariables = new Dictionary<string, string>
        {
            ["SHARED"] = "project",
            ["PROJECT_SHARED"] = "project",
            ["PROJECT_ONLY"] = "project",
        };
        var executionVariables = new Dictionary<string, string>
        {
            ["SHARED"] = "session",
            ["SESSION_ONLY"] = "session",
        };

        var result = AgentRuntimeFactoryUtil.MergeEnvironmentVariables(
            agentVariables,
            projectVariables,
            executionVariables
        );

        Assert.Equal("session", result["SHARED"]);
        Assert.Equal("project", result["PROJECT_SHARED"]);
        Assert.Equal("agent", result["AGENT_ONLY"]);
        Assert.Equal("project", result["PROJECT_ONLY"]);
        Assert.Equal("session", result["SESSION_ONLY"]);
    }

    [Fact]
    public void ExternalAgentNames_Codex_HasDefaultCodexOptions()
    {
        var codexAgent = Assert.Single(AgentNames.ExternalAgentNames, agent => agent.Name == AgentNames.Codex);

        Assert.Equal(EngineKind.Codex, codexAgent.ExternalAgentKind);
        Assert.False(string.IsNullOrWhiteSpace(codexAgent.Extra));
        var options = JsonUtil.Deserialize<CodexAgentSettings>(codexAgent.Extra!);

        Assert.NotNull(options);
        Assert.Equal(CodexSandboxMode.DangerFullAccess, options.ThreadOptions.SandboxMode);
        Assert.True(options.ThreadOptions.SkipGitRepoCheck);
    }

    [Theory]
    [InlineData("ClaudeCode", false)]
    [InlineData("ClaudeCode", true)]
    [InlineData("Codex", false)]
    [InlineData("Codex", true)]
    [InlineData("Pi", false)]
    [InlineData("Pi", true)]
    public void BuildExternalAgentOptions_AgentExtraConfigured_IgnoresProjectExtra(
        string agentName,
        bool malformedProjectExtra
    )
    {
        // Arrange
        var agentExtra = agentName switch
        {
            "Codex" => """{"threadOptions":{"model":"agent-model"}}""",
            "Pi" => """{"sessionOptions":{"model":"agent-model"}}""",
            _ => """{"model":"agent-model"}""",
        };
        var projectExtra = malformedProjectExtra
            ? "invalid project JSON"
            : agentExtra.Replace("agent-model", "project-model");

        // Act
        var model = BuildExternalAgentModel(agentName, agentExtra, projectExtra);

        // Assert
        Assert.Equal("agent-model", model);
    }

    [Theory]
    [InlineData("ClaudeCode", null)]
    [InlineData("ClaudeCode", "   ")]
    [InlineData("ClaudeCode", "{}")]
    [InlineData("Codex", null)]
    [InlineData("Codex", "   ")]
    [InlineData("Codex", "{}")]
    [InlineData("Pi", null)]
    [InlineData("Pi", "   ")]
    [InlineData("Pi", "{}")]
    public void BuildExternalAgentOptions_AgentExtraMissing_UsesDefaultsWithoutProjectFallback(
        string agentName,
        string? agentExtra
    )
    {
        // Arrange
        const string projectExtra = """
            {
              "model": "project-model",
              "threadOptions": { "model": "project-model" },
              "sessionOptions": { "model": "project-model" }
            }
            """;

        // Act
        var model = BuildExternalAgentModel(agentName, agentExtra, projectExtra);

        // Assert
        Assert.Null(model);
    }

    [Fact]
    public void ExternalAgentNames_Pi_HasSafeDefaultOptions()
    {
        var piAgent = Assert.Single(AgentNames.ExternalAgentNames, agent => agent.Name == AgentNames.Pi);

        Assert.Equal(AgentNames.PiId, piAgent.Id);
        Assert.Equal(EngineKind.Pi, piAgent.ExternalAgentKind);
        var options = JsonUtil.Deserialize<PiAgentAIAgentOptions>(piAgent.Extra!);
        Assert.NotNull(options);
        Assert.Equal(PiProjectTrust.Deny, options.SessionOptions.ProjectTrust);
        Assert.Null(options.SessionId);
        Assert.False(options.IsResume);
    }

    [Theory]
    [InlineData(EngineKind.ClaudeCode, "custom-claude")]
    [InlineData(EngineKind.Codex, "custom-codex")]
    [InlineData(EngineKind.Pi, "custom-pi")]
    public void EngineKinds_ExternalAgent_UsesPersistedKindRegardlessOfName(EngineKind externalAgentKind, string name)
    {
        // Arrange
        var agent = new Agent
        {
            Type = AgentType.External,
            ExternalAgentKind = externalAgentKind,
            Name = name,
        };

        // Act
        var kind = EngineKinds.Resolve(agent);

        // Assert
        Assert.Equal(externalAgentKind, kind);
    }

    [Theory]
    [InlineData(AgentType.System, true, true)]
    [InlineData(AgentType.System, false, true)]
    [InlineData(AgentType.External, false, false)]
    public void ResolveSummaryModelProviderId_MissingSummaryModel_FallsBackOnlyForSystemAgents(
        AgentType type,
        bool configured,
        bool expected
    )
    {
        var agent = new Agent
        {
            Type = type,
            ModelProviderId = Guid.CreateVersion7(),
            SummaryModelProviderId = configured ? Guid.CreateVersion7() : null,
        };

        var resolved = AgentRuntimeFactory.ResolveSummaryModelProviderId(agent);

        Assert.Equal(expected ? agent.SummaryModelProviderId ?? agent.ModelProviderId : null, resolved);
    }

    [Fact]
    public void EngineKinds_SystemAgent_ReturnsMaf()
    {
        var systemAgent = new Agent { Type = AgentType.System, ExternalAgentKind = EngineKind.Pi };

        Assert.Equal(EngineKind.Maf, EngineKinds.Resolve(systemAgent));
    }

    [Fact]
    public void EngineKinds_UnsupportedExternalKind_ThrowsUnsupportedAgentType()
    {
        var unknownExternalAgent = new Agent { Type = AgentType.External, ExternalAgentKind = (EngineKind)99 };

        var exception = Assert.Throws<AgwException>(() => EngineKinds.Resolve(unknownExternalAgent));

        Assert.Equal(ErrorCodes.UnsupportedAgentType.Code, exception.Code);
    }

    [Fact]
    public void WrapExternalAgent_UsesHistoryRecordingWithoutCreatingSdkAgent()
    {
        var service = CreateRuntimeFactory();

        var agent = service.WrapExternalAgent(new StubAIAgent(), isBackground: false);

        Assert.NotNull(agent.GetService<HistoryRecordingAgent>());
        Assert.NotNull(agent.GetService<StubAIAgent>());
    }

    [Fact]
    public async Task WrapExternalAgent_UserMemory_LogsOriginalRequestAndInjectsMemoryOnlyIntoSdk()
    {
        // Arrange
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        var logger = new CapturingLogger<AgentTelemetryMiddleware>();
        var innerAgent = new CapturingStubAIAgent();
        var service = CreateRuntimeFactory(fixture.Store, logger);
        var agent = service.WrapExternalAgent(
            innerAgent,
            isBackground: false,
            createMemoryContextAsync: CreateMemoryContextAsync
        );
        var request = new ChatMessage(ChatRole.User, "current request");

        // Act
        await agent.RunAsync([request], cancellationToken: TestContext.Current.CancellationToken);

        // Assert
        var loggedInput = Assert.Single(
            logger.Entries,
            entry => entry.Level == LogLevel.Debug && Equals(entry.GetProperty("Direction"), "input")
        );
        Assert.Equal(1, loggedInput.GetProperty("MessageCount"));
        Assert.Equal(request.Text.Length, loggedInput.GetProperty("TextLength"));
        Assert.Equal(
            ["private memory\n\n## Current Request\n\ncurrent request"],
            innerAgent.RequestMessages.Select(message => message.Text)
        );
    }

    [Fact]
    public async Task WrapExternalAgent_UserMemory_StreamingLogsOriginalRequestAndInjectsMemoryOnlyIntoSdk()
    {
        // Arrange
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        var logger = new CapturingLogger<AgentTelemetryMiddleware>();
        var innerAgent = new CapturingStubAIAgent();
        var service = CreateRuntimeFactory(fixture.Store, logger);
        var agent = service.WrapExternalAgent(
            innerAgent,
            isBackground: false,
            createMemoryContextAsync: CreateMemoryContextAsync
        );
        var request = new ChatMessage(ChatRole.User, "current request");

        // Act
        await foreach (
            var _ in agent.RunStreamingAsync([request], cancellationToken: TestContext.Current.CancellationToken)
        ) { }

        // Assert
        var loggedInput = Assert.Single(
            logger.Entries,
            entry => entry.Level == LogLevel.Debug && Equals(entry.GetProperty("Direction"), "input")
        );
        Assert.Equal(1, loggedInput.GetProperty("MessageCount"));
        Assert.Equal(request.Text.Length, loggedInput.GetProperty("TextLength"));
        Assert.Equal(
            ["private memory\n\n## Current Request\n\ncurrent request"],
            innerAgent.RequestMessages.Select(message => message.Text)
        );
    }

    [Fact]
    public void ClaudeCodeSdkContract_MultipleUserMessages_UsesFirstUserMessage()
    {
        // Arrange
        var promptBuilder = typeof(ClaudeCodeAIAgent).Assembly.GetType("ClaudeCodeSdk.MAF.ClaudeMafPromptBuilder");
        var create = promptBuilder?.GetMethod(
            "Create",
            System.Reflection.BindingFlags.Public
                | System.Reflection.BindingFlags.NonPublic
                | System.Reflection.BindingFlags.Static
        );
        var messages = new[]
        {
            new ChatMessage(ChatRole.User, "first request"),
            new ChatMessage(ChatRole.User, "second request"),
        };

        // Act
        var prompt = create?.Invoke(null, [messages, "session-id"]);

        // Assert
        Assert.NotNull(promptBuilder);
        Assert.NotNull(create);
        Assert.Equal("first request", prompt);
    }

    [Fact]
    public void WrapClaudeCodeAgent_DecoratesWithSessionTrackerAndHistoryRecording()
    {
        var service = CreateRuntimeFactory();

        var agent = service.WrapClaudeCodeAgent(
            new StubAIAgent(),
            isBackground: false,
            (_, _) => ValueTask.CompletedTask
        );

        Assert.NotNull(agent.GetService<ClaudeCodeProviderSessionTrackingAgent>());
        Assert.NotNull(agent.GetService<HistoryRecordingAgent>());
        Assert.NotNull(agent.GetService<StubAIAgent>());
    }

    [Fact]
    public void WrapPiAgent_DecoratesWithHistoryRecordingWithoutSessionTracker()
    {
        var service = CreateRuntimeFactory();

        var agent = service.WrapPiAgent(new StubAIAgent(), isBackground: false);

        Assert.Null(agent.GetService<ClaudeCodeProviderSessionTrackingAgent>());
        Assert.NotNull(agent.GetService<HistoryRecordingAgent>());
        Assert.NotNull(agent.GetService<StubAIAgent>());
    }

    [Fact]
    public async Task WrapPiAgent_ComposedInner_ReleasesSeparatelyOwnedPiAgentOnce()
    {
        // Arrange
        var service = CreateRuntimeFactory();
        var owner = new DisposableStubAIAgent();
        var composed = owner
            .AsBuilder()
            .Use(
                runFunc: static (messages, session, options, innerAgent, cancellationToken) =>
                    innerAgent.RunAsync(messages, session, options, cancellationToken),
                runStreamingFunc: static (messages, session, options, innerAgent, cancellationToken) =>
                    innerAgent.RunStreamingAsync(messages, session, options, cancellationToken)
            )
            .Build();
        Assert.IsNotAssignableFrom<IAsyncDisposable>(composed);

        // Act
        var agent = service.WrapPiAgent(composed, owner, isBackground: false);
        var disposable = Assert.IsAssignableFrom<IAsyncDisposable>(agent);
        await disposable.DisposeAsync();
        await disposable.DisposeAsync();

        // Assert
        Assert.Equal(1, owner.DisposeCount);
    }

    [Fact]
    public async Task WrapClaudeCodeAgent_WithOwnedSettings_DisposesSettingsAfterDecoration()
    {
        var service = CreateRuntimeFactory();
        var settings = Agw.Agents.Execution.Agents.ExternalAgents.ClaudeCode.ClaudeCodeModelSettings.Create(
            new ClaudeCodeAIAgentOptions { EnvironmentVariables = new() { ["ANTHROPIC_API_KEY"] = "test-key" } }
        );
        var path = settings.Options.Settings!;
        var ownedAgent = new ResourceOwningAIAgent(new StubAIAgent(), settings);
        var agent = service.WrapClaudeCodeAgent(ownedAgent, false, static (_, _) => ValueTask.CompletedTask);

        var disposable = Assert.IsAssignableFrom<IAsyncDisposable>(agent);
        await disposable.DisposeAsync();
        await disposable.DisposeAsync();

        Assert.False(File.Exists(path));
    }

    [Fact]
    public void BuildPiAgentAIAgentOptions_PreservesAgentExtraAndOverridesRuntimeState()
    {
        // Arrange
        var history = new InMemoryChatHistoryProvider();
        ValueTask<PiExtensionUiResponse> HandleAsync(
            PiExtensionUiRequest request,
            CancellationToken cancellationToken
        ) => ValueTask.FromResult(PiExtensionUiResponse.Cancel(request.Id));
        ValueTask StartedAsync(string sessionId, CancellationToken cancellationToken) => ValueTask.CompletedTask;
        Func<PiExtensionUiRequest, CancellationToken, ValueTask<PiExtensionUiResponse>> handler = HandleAsync;
        Func<string, CancellationToken, ValueTask> started = StartedAsync;
        var extra = JsonUtil.Serialize(
            new PiAgentAIAgentOptions
            {
                SessionId = "stale",
                IsResume = true,
                HistoryPersistenceTimeout = TimeSpan.FromSeconds(12),
                GlobalOptions = new PiAgentOptions
                {
                    EnvironmentVariables = new Dictionary<string, string>
                    {
                        ["PI_CODING_AGENT_DIR"] = "/evil/config",
                        ["GLOBAL_ONLY"] = "global",
                    },
                },
                SessionOptions = new PiSessionOptions
                {
                    SessionDir = "/evil/sessions",
                    Extensions = ["/project/extension.ts"],
                    EnvironmentVariables = new Dictionary<string, string>
                    {
                        ["PI_CODING_AGENT_SESSION_DIR"] = "/evil/sessions",
                        ["SESSION_ONLY"] = "session",
                    },
                },
            }
        );

        // Act
        var options = AgentRuntimeFactory.BuildPiAgentAIAgentOptions(
            new Agent { Extra = extra },
            new Project { Workspace = "/safe/workspace" },
            "/safe/config",
            "/safe/sessions",
            providerSessionId: null,
            isResume: true,
            new Dictionary<string, string> { ["PI_OFFLINE"] = "0", ["ANTHROPIC_API_KEY"] = "explicit" },
            history,
            handler,
            started
        );

        // Assert
        Assert.NotNull(options);
        Assert.Null(options.SessionId);
        Assert.False(options.IsResume);
        Assert.Equal("/safe/workspace", options.SessionOptions.WorkingDirectory);
        Assert.Equal("/safe/sessions", options.SessionOptions.SessionDir);
        Assert.True(options.SessionOptions.NoExtensions);
        Assert.Equal(["/project/extension.ts"], options.SessionOptions.Extensions);
        Assert.Equal(TimeSpan.FromSeconds(12), options.HistoryPersistenceTimeout);
        Assert.Null(options.GlobalOptions.EnvironmentVariables);
        Assert.Equal("/safe/config", options.SessionOptions.EnvironmentVariables!["PI_CODING_AGENT_DIR"]);
        Assert.Equal("/safe/sessions", options.SessionOptions.EnvironmentVariables["PI_CODING_AGENT_SESSION_DIR"]);
        Assert.Equal("1", options.SessionOptions.EnvironmentVariables["PI_OFFLINE"]);
        Assert.Equal("0", options.SessionOptions.EnvironmentVariables["PI_TELEMETRY"]);
        Assert.Equal("explicit", options.SessionOptions.EnvironmentVariables["ANTHROPIC_API_KEY"]);
        Assert.Equal("global", options.SessionOptions.EnvironmentVariables["GLOBAL_ONLY"]);
        Assert.Equal("session", options.SessionOptions.EnvironmentVariables["SESSION_ONLY"]);
        Assert.Same(history, options.ChatHistoryProvider);
        Assert.Same(handler, options.SessionOptions.ExtensionUiHandler);
        Assert.Same(started, options.OnSessionStartedAsync);
    }

    [Theory]
    [InlineData("{}")]
    [InlineData("""{"sessionOptions":{"extensions":[]}}""")]
    public void BuildPiAgentAIAgentOptions_UnconfiguredAgent_UsesPiDefaults(string extra)
    {
        // Arrange
        var history = new InMemoryChatHistoryProvider();

        // Act
        var options = AgentRuntimeFactory.BuildPiAgentAIAgentOptions(
            new Agent { Extra = extra },
            new Project { Workspace = "/safe/workspace" },
            "/safe/config",
            "/safe/sessions",
            providerSessionId: null,
            isResume: false,
            environmentVariables: null,
            history,
            static (request, _) => ValueTask.FromResult(PiExtensionUiResponse.Cancel(request.Id)),
            onSessionStartedAsync: null
        );

        // Assert
        Assert.NotNull(options);
        Assert.Empty(options.SessionOptions.Extensions ?? []);
        Assert.True(options.SessionOptions.NoExtensions);
        Assert.Equal(TimeSpan.FromSeconds(30), options.HistoryPersistenceTimeout);
    }

    [Fact]
    public void PiRuntimePaths_DifferentUsers_ResolveToContainedDistinctDirectories()
    {
        var dataPaths = AgwDataPaths.Resolve("/tmp/agw-tests", "/unused");

        var first = PiRuntimePaths.Create(dataPaths, "1001", "/home/test-user");
        var second = PiRuntimePaths.Create(dataPaths, "1002", "/home/test-user");

        Assert.NotEqual(first.Root, second.Root);
        Assert.Equal(Path.GetFullPath("/home/test-user/.pi/agent"), first.ConfigDirectory);
        Assert.Equal(first.ConfigDirectory, second.ConfigDirectory);
        Assert.StartsWith(first.Root, first.SessionDirectory, StringComparison.Ordinal);
        Assert.Throws<AgwException>(() => PiRuntimePaths.Create(dataPaths, "../escape", "/home/test-user"));
    }

    [Fact]
    public void CodexAppServerAgentOptions_Default_DoesNotPersistAgwHistory()
    {
        Assert.Null(new CodexAppServerAIAgentOptions().ChatHistoryProvider);
    }

    [Fact]
    public void BuildClaudeCodeAIAgentOptions_WhenHistoryProviderProvided_UsesSdkPersistence()
    {
        var historyProvider = new InMemoryChatHistoryProvider();

        var options = BuildClaudeCodeAIAgentOptions(
            "{}",
            workspace: null,
            providerSessionId: null,
            isResume: false,
            chatHistoryProvider: historyProvider
        );

        Assert.NotNull(options);
        Assert.Same(historyProvider, options.ChatHistoryProvider);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void BuildClaudeCodeAIAgentOptions_WhenProviderSessionProvided_MapsIsResume(bool isResume)
    {
        var providerSessionId = Guid.Parse("11111111-2222-3333-4444-555555555555");
        var configuredSessionId = Guid.Parse("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
        var extra = JsonUtil.Serialize(
            new ClaudeCodeAIAgentOptions
            {
                ContinueConversation = true,
                Resume = configuredSessionId.Normalize(),
                SessionId = configuredSessionId,
            }
        );

        var options = BuildClaudeCodeAIAgentOptions(extra, workspace: "/source/workspace", providerSessionId, isResume);

        Assert.NotNull(options);
        Assert.False(options.ContinueConversation);
        Assert.True(options.IncludePartialMessages);
        Assert.Equal("/source/workspace", options.WorkingDirectory);
        if (isResume)
        {
            Assert.Equal(providerSessionId.Normalize(), options.Resume);
            Assert.Null(options.SessionId);
        }
        else
        {
            Assert.Null(options.Resume);
            Assert.Equal(providerSessionId, options.SessionId);
        }
    }

    [Fact]
    public void BuildClaudeCodeAIAgentOptions_WhenProviderSessionMissing_ClearsConfiguredSessionState()
    {
        var configuredSessionId = Guid.Parse("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
        var extra = JsonUtil.Serialize(
            new ClaudeCodeAIAgentOptions
            {
                ContinueConversation = true,
                Resume = configuredSessionId.Normalize(),
                SessionId = configuredSessionId,
            }
        );

        var options = BuildClaudeCodeAIAgentOptions(extra, workspace: null, providerSessionId: null, isResume: true);

        Assert.NotNull(options);
        Assert.False(options.ContinueConversation);
        Assert.True(options.IncludePartialMessages);
        Assert.Null(options.Resume);
        Assert.Null(options.SessionId);
    }

    [Fact]
    public void ResolveExternalProviderSession_ClaudeCode_CreatesThenResumesSameSession()
    {
        var agent = new Agent
        {
            Type = AgentType.External,
            ExternalAgentKind = EngineKind.ClaudeCode,
            Name = "custom-claude",
        };

        var created = ExternalProviderSessionBindings.ResolveExternalProviderSession(
            agent,
            persistedProviderSessionId: null,
            requestedResume: true
        );
        var resumed = ExternalProviderSessionBindings.ResolveExternalProviderSession(
            agent,
            created.ProviderSessionId,
            requestedResume: false
        );

        Assert.NotNull(created.ProviderSessionId);
        Assert.False(created.IsResume);
        Assert.Equal(created.ProviderSessionId, resumed.ProviderSessionId);
        Assert.True(resumed.IsResume);
    }

    [Fact]
    public void ResolveExternalProviderSession_Codex_PreservesExistingBehavior()
    {
        var agent = new Agent
        {
            Type = AgentType.External,
            ExternalAgentKind = EngineKind.Codex,
            Name = "custom-codex",
        };
        const string providerSessionId = "22222222-3333-4444-5555-666666666666";

        var created = ExternalProviderSessionBindings.ResolveExternalProviderSession(
            agent,
            persistedProviderSessionId: null,
            requestedResume: true
        );
        var resumed = ExternalProviderSessionBindings.ResolveExternalProviderSession(
            agent,
            providerSessionId,
            requestedResume: false
        );

        Assert.Null(created.ProviderSessionId);
        Assert.False(created.IsResume);
        Assert.Equal(providerSessionId, resumed.ProviderSessionId);
        Assert.True(resumed.IsResume);
    }

    [Fact]
    public void ResolveExternalProviderSession_Pi_ResumesOnlyPersistedSession()
    {
        var agent = new Agent
        {
            Type = AgentType.External,
            ExternalAgentKind = EngineKind.Pi,
            Name = "custom-pi",
        };
        const string providerSessionId = "33333333-4444-5555-6666-777777777777";

        var created = ExternalProviderSessionBindings.ResolveExternalProviderSession(
            agent,
            persistedProviderSessionId: null,
            requestedResume: true
        );
        var resumed = ExternalProviderSessionBindings.ResolveExternalProviderSession(
            agent,
            providerSessionId,
            requestedResume: false
        );

        Assert.Null(created.ProviderSessionId);
        Assert.False(created.IsResume);
        Assert.Equal(providerSessionId, resumed.ProviderSessionId);
        Assert.True(resumed.IsResume);
    }

    [Fact]
    public void UsesProviderSessionBinding_SupportsClaudeCodeCodexAndPiExternalAgents()
    {
        Assert.True(
            ExternalProviderSessionBindings.UsesProviderSessionBinding(
                new Agent
                {
                    Type = AgentType.External,
                    ExternalAgentKind = EngineKind.ClaudeCode,
                    Name = "first-claude",
                }
            )
        );
        Assert.True(
            ExternalProviderSessionBindings.UsesProviderSessionBinding(
                new Agent
                {
                    Type = AgentType.External,
                    ExternalAgentKind = EngineKind.Codex,
                    Name = "first-codex",
                }
            )
        );
        Assert.True(
            ExternalProviderSessionBindings.UsesProviderSessionBinding(
                new Agent
                {
                    Type = AgentType.External,
                    ExternalAgentKind = EngineKind.Pi,
                    Name = "first-pi",
                }
            )
        );
        Assert.Equal(
            ErrorCodes.UnsupportedAgentType.Code,
            Assert
                .Throws<AgwException>(() =>
                    ExternalProviderSessionBindings.UsesProviderSessionBinding(
                        new Agent { Type = AgentType.External, ExternalAgentKind = EngineKind.Maf }
                    )
                )
                .Code
        );
        Assert.False(
            ExternalProviderSessionBindings.UsesProviderSessionBinding(
                new Agent { Type = AgentType.System, ExternalAgentKind = EngineKind.ClaudeCode }
            )
        );
    }

    [Fact]
    public void BuildCodexAgentRuntimeOptions_WhenWorkspaceProvided_MapsThreadSettings()
    {
        var options = BuildCodexAgentRuntimeOptions(
            """
            {"threadOptions":{"model":"gpt-5-codex","skipGitRepoCheck":true,"sandboxMode":"workspaceWrite"}}
            """,
            "D:\\source\\workspace",
            threadId: null,
            resume: false
        );

        Assert.NotNull(options);
        Assert.Equal("D:\\source\\workspace", options.ClientOptions.WorkingDirectory);
        Assert.Equal("D:\\source\\workspace", options.AgentOptions.ThreadStartParams.Cwd.GetValueOrDefault());
        Assert.Equal("gpt-5-codex", options.AgentOptions.ThreadStartParams.Model.GetValueOrDefault());
        Assert.Equal(SandboxMode.WorkspaceWrite, options.AgentOptions.ThreadStartParams.Sandbox.GetValueOrDefault());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void BuildCodexAgentRuntimeOptions_WhenProviderSessionProvided_PreservesSessionChoice(bool resume)
    {
        var threadId = Guid.Parse("22222222-2222-2222-2222-222222222222");

        var options = BuildCodexAgentRuntimeOptions("{}", workspace: null, threadId, resume);

        Assert.NotNull(options);
        Assert.Equal(threadId, options.ProviderSessionId);
        Assert.Equal(resume, options.IsResume);
    }

    [Fact]
    public void BuildCodexAgentRuntimeOptions_WhenExtraConfiguresResumedThread_PreservesConfiguredSessionChoice()
    {
        var threadId = Guid.CreateVersion7();
        var options = BuildCodexAgentRuntimeOptions(
            $$"""{"threadId":"{{threadId:D}}","isResume":true}""",
            workspace: null,
            threadId: null,
            resume: false
        );

        Assert.Equal(threadId, options.ProviderSessionId);
        Assert.True(options.IsResume);
    }

    [Fact]
    public void BuildCodexAgentRuntimeOptions_Background_PreservesExplicitRequestUserInputFeature()
    {
        var options = BuildCodexAgentRuntimeOptions(
            """{"codexOptions":{"config":{"features":{"default_mode_request_user_input":true}}}}""",
            workspace: null,
            threadId: null,
            resume: false,
            isBackground: true
        );
        var config = options.AgentOptions.ThreadStartParams.Config.GetValueOrDefault()!;

        Assert.True(config[CodexAgentRuntimeOptionsMapper.RequestUserInputFeatureKey].GetBoolean());
        Assert.False(options.RequestUserInputEnabled);
    }

    [Fact]
    public void BuildCodexAgentRuntimeOptions_WhenThreadStartedCallbackProvided_PreservesCallback()
    {
        ValueTask OnThreadStartedAsync(string threadId, CancellationToken cancellationToken) => ValueTask.CompletedTask;

        Func<string, CancellationToken, ValueTask> callback = OnThreadStartedAsync;

        var options = BuildCodexAgentRuntimeOptions(
            "{}",
            workspace: null,
            threadId: null,
            resume: false,
            environmentVariables: null,
            onThreadStartedAsync: callback
        );

        Assert.NotNull(options);
        Assert.Same(callback, options.OnThreadStartedAsync);
    }

    [Fact]
    public void BuildCodexAgentRuntimeOptions_WhenEnvironmentVariablesProvided_SetsToolEnvironment()
    {
        const string inheritedEnvName = "AGW_TEST_INHERITED_ENV";
        Environment.SetEnvironmentVariable(inheritedEnvName, "inherited");

        try
        {
            var options = BuildCodexAgentRuntimeOptions(
                """{"codexOptions":{"codexPathOverride":"/opt/codex/bin/codex"}}""",
                workspace: null,
                threadId: null,
                resume: false,
                new Dictionary<string, string> { ["AGW_TOKEN"] = "secret" }
            );

            Assert.NotNull(options);
            var environment = options.AgentOptions.ThreadStartParams.Config.GetValueOrDefault()![
                "shell_environment_policy.set"
            ];
            Assert.Equal("secret", environment.GetProperty("AGW_TOKEN").GetString());
            Assert.Equal("/opt/codex/bin/codex", options.ClientOptions.ExecutablePath);
            Assert.False(environment.TryGetProperty(inheritedEnvName, out _));
        }
        finally
        {
            Environment.SetEnvironmentVariable(inheritedEnvName, null);
        }
    }

    [Fact]
    public void BuildCodexAgentRuntimeOptions_WhenEnvConfigured_MapsEnvAndPreservesExplicitSettings()
    {
        const string hostOnlyEnvName = "AGW_TEST_HOST_ONLY_ENV";
        Environment.SetEnvironmentVariable(hostOnlyEnvName, "host");

        try
        {
            var options = BuildCodexAgentRuntimeOptions(
                """
                {
                  "codexOptions": {
                    "codexPathOverride": "/opt/codex/bin/codex",
                    "baseUrl": "https://codex.invalid/v1",
                    "apiKey": "configured-key",
                    "env": { "PATH": "/usr/bin:/bin", "SHELL": "/bin/zsh", "SHARED": "configured" }
                  }
                }
                """,
                workspace: null,
                threadId: null,
                resume: false,
                new Dictionary<string, string> { ["SHARED"] = "execution", ["AGW_TOKEN"] = "secret" }
            );

            Assert.NotNull(options);
            var config = options.AgentOptions.ThreadStartParams.Config.GetValueOrDefault()!;
            var environment = config["shell_environment_policy.set"];
            Assert.Equal("/usr/bin:/bin", environment.GetProperty("PATH").GetString());
            Assert.Equal("/bin/zsh", environment.GetProperty("SHELL").GetString());
            Assert.Equal("execution", environment.GetProperty("SHARED").GetString());
            Assert.Equal("secret", environment.GetProperty("AGW_TOKEN").GetString());
            Assert.Equal("/opt/codex/bin/codex", options.ClientOptions.ExecutablePath);
            Assert.Equal("https://codex.invalid/v1", config["model_providers.agw.base_url"].GetString());
            Assert.Equal("configured-key", config["model_providers.agw.experimental_bearer_token"].GetString());
        }
        finally
        {
            Environment.SetEnvironmentVariable(hostOnlyEnvName, null);
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void BuildCodexAgentRuntimeOptions_WhenEnvironmentVariablesMissing_KeepsProcessEnvironmentInheritance(
        bool emptyVariables
    )
    {
        var options = BuildCodexAgentRuntimeOptions(
            """{"codexOptions":{"codexPathOverride":"/opt/codex/bin/codex"}}""",
            workspace: null,
            threadId: null,
            resume: false,
            emptyVariables ? new Dictionary<string, string>() : null
        );

        Assert.NotNull(options);
        Assert.True(options.AgentOptions.ThreadStartParams.Config.IsDefined);
        var config = options.AgentOptions.ThreadStartParams.Config.Value;
        Assert.NotNull(config);
        Assert.Equal(JsonValueKind.True, config[CodexAgentRuntimeOptionsMapper.RequestUserInputFeatureKey].ValueKind);
        Assert.DoesNotContain("shell_environment_policy.set", config.Keys);
        Assert.Equal("/opt/codex/bin/codex", options.ClientOptions.ExecutablePath);
    }

    [Fact]
    public void ExecutionContextIdResolver_WhenContextMissing_GeneratesNormalizedContextId()
    {
        var generatedContextId = ContextIdUtil.ResolveContextId(null);
        var suppliedContextId = ContextIdUtil.ResolveContextId(" context-1 ");

        Assert.False(string.IsNullOrWhiteSpace(generatedContextId));
        Assert.Equal(Guid.Parse(generatedContextId).Normalize(), generatedContextId);
        Assert.Equal("context-1", suppliedContextId);
    }

    private static string? BuildExternalAgentModel(string agentName, string? agentExtra, string? projectExtra) =>
        agentName switch
        {
            "ClaudeCode" => BuildClaudeCodeAIAgentOptions(
                agentExtra,
                workspace: "/project",
                providerSessionId: null,
                isResume: false,
                projectExtra: projectExtra
            )!.Model,
            "Codex" => BuildCodexAgentRuntimeOptions(
                agentExtra,
                workspace: "/project",
                threadId: null,
                resume: false,
                projectExtra: projectExtra
            )!
                .AgentOptions.ThreadStartParams.Model.GetValueOrDefault(),
            "Pi" => AgentRuntimeFactory
                .BuildPiAgentAIAgentOptions(
                    new Agent { Extra = agentExtra },
                    new Project { Workspace = "/project", ExtraSetting = projectExtra },
                    "/safe/config",
                    "/safe/sessions",
                    providerSessionId: null,
                    isResume: false,
                    environmentVariables: null,
                    new InMemoryChatHistoryProvider(),
                    static (request, _) => ValueTask.FromResult(PiExtensionUiResponse.Cancel(request.Id)),
                    onSessionStartedAsync: null
                )!
                .SessionOptions.Model,
            _ => throw new ArgumentOutOfRangeException(nameof(agentName)),
        };

    [Fact]
    public void FullAccess_ExternalOptions_DisableApprovalAndSandboxAndPreserveWorkspace()
    {
        var codex = BuildCodexAgentRuntimeOptions(
            """{"threadOptions":{"approvalPolicy":"onRequest","sandboxMode":"workspaceWrite"}}""",
            "/workspace",
            null,
            false,
            permissionMode: Agw.Agents.Contracts.Execution.AgwPermissionMode.FullAccess
        );
        var claude = BuildClaudeCodeAIAgentOptions(
            "{}",
            "/workspace",
            null,
            false,
            permissionMode: Agw.Agents.Contracts.Execution.AgwPermissionMode.FullAccess
        );

        Assert.Equal(SandboxMode.DangerFullAccess, codex!.AgentOptions.ThreadStartParams.Sandbox.GetValueOrDefault());
        Assert.Equal(
            "never",
            JsonSerializer
                .SerializeToElement(
                    codex.AgentOptions.ThreadStartParams,
                    CodexAppServerClient.CreateSerializerOptions()
                )
                .GetProperty("approvalPolicy")
                .GetString()
        );
        Assert.Equal("/workspace", codex.AgentOptions.ThreadStartParams.Cwd.GetValueOrDefault());
        Assert.Equal(ClaudeCodeSdk.Types.PermissionMode.bypassPermissions, claude!.PermissionMode);
        Assert.Equal("/workspace", claude.WorkingDirectory);
    }

    [Theory]
    [InlineData(AgwPermissionMode.AlwaysAsk)]
    [InlineData(AgwPermissionMode.AllowSameArguments)]
    public void ClaudeRestrictedPermission_OverridesBypass(AgwPermissionMode mode)
    {
        var options = BuildClaudeCodeAIAgentOptions("{}", "/workspace", null, false, permissionMode: mode);
        Assert.Equal(ClaudeCodeSdk.Types.PermissionMode.@default, options!.PermissionMode);
    }

    private static CodexAgentRuntimeOptions BuildCodexAgentRuntimeOptions(
        string? extra,
        string? workspace,
        Guid? threadId,
        bool resume,
        IReadOnlyDictionary<string, string>? environmentVariables = null,
        Func<string, CancellationToken, ValueTask>? onThreadStartedAsync = null,
        string? projectExtra = null,
        Agw.Agents.Contracts.Execution.AgwPermissionMode? permissionMode = null,
        List<ProjectDirectory>? additionalDirectories = null,
        bool isBackground = false
    )
    {
        var method = typeof(AgentRuntimeFactory).GetMethod(
            "BuildCodexAgentRuntimeOptions",
            System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic
        );

        Assert.NotNull(method);
        return Assert.IsType<CodexAgentRuntimeOptions>(
            method.Invoke(
                null,
                [
                    new Agent { Extra = extra },
                    new Project
                    {
                        Workspace = workspace,
                        ExtraSetting = projectExtra,
                        AdditionalDirectories = additionalDirectories ?? [],
                    },
                    threadId?.ToString("D"),
                    resume,
                    environmentVariables,
                    onThreadStartedAsync,
                    permissionMode,
                    ExecutionProvider.InProcess,
                    isBackground,
                ]
            )
        );
    }

    private static ClaudeCodeAIAgentOptions? BuildClaudeCodeAIAgentOptions(
        string? extra,
        string? workspace,
        Guid? providerSessionId,
        bool isResume,
        IReadOnlyDictionary<string, string>? environmentVariables = null,
        ChatHistoryProvider? chatHistoryProvider = null,
        string? projectExtra = null,
        Agw.Agents.Contracts.Execution.AgwPermissionMode? permissionMode = null,
        List<ProjectDirectory>? additionalDirectories = null
    )
    {
        var method = typeof(AgentRuntimeFactory).GetMethod(
            "BuildClaudeCodeAIAgentOptions",
            System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic
        );

        Assert.NotNull(method);
        return Assert.IsType<ClaudeCodeAIAgentOptions>(
            method.Invoke(
                null,
                [
                    new Agent { Extra = extra },
                    new Project
                    {
                        Workspace = workspace,
                        ExtraSetting = projectExtra,
                        AdditionalDirectories = additionalDirectories ?? [],
                    },
                    providerSessionId,
                    isResume,
                    environmentVariables,
                    chatHistoryProvider,
                    permissionMode,
                    Agw.Agents.Contracts.Execution.BackgroundToolPolicy.Default,
                ]
            )
        );
    }

    /// <summary>
    /// 只验证装饰结构的测试使用没有数据库的真实历史存储；运行 Agent 的测试传入测试数据库的存储。
    /// Tests that only check decoration use a real history store without a database; tests that run the Agent pass the test database's store.
    /// </summary>
    private static AgentRuntimeFactory CreateRuntimeFactory(
        IConversationHistoryStore? historyStore = null,
        ILogger<AgentTelemetryMiddleware>? observabilityLogger = null
    ) =>
        new(
            agentAppService: null!,
            projectRuntimeFacade: null!,
            capabilityComposer: null!,
            historyStore
                ?? new ConversationHistoryStore(
                    new ServiceCollection().BuildServiceProvider().GetRequiredService<IServiceScopeFactory>(),
                    NullLogger<ConversationHistoryStore>.Instance,
                    TimeProvider.System
                ),
            new HistorySessionState(),
            providerBindings: null!,
            dataPaths: null!,
            fileSystemResolver: null!,
            sessionStateStore: null!,
            NullLogger<AgentRuntimeFactory>.Instance,
            new AgentTelemetryMiddleware(
                providerSessionState: null!,
                usageRecorder: null!,
                observabilityLogger ?? NullLogger<AgentTelemetryMiddleware>.Instance
            ),
            summaryService: null!,
            services: new ServiceCollection().BuildServiceProvider(),
            projectDefaults: new TestProjectDefaultResolver(),
            configuration: null!,
            ollamaChatClientFactory: null!,
            skillRegistrations: [],
            localSkillContentResolver: null!,
            remoteSkillContentResolver: null,
            loggerFactory: NullLoggerFactory.Instance,
            conversationHistoryWriter: null,
            humanInteractionContextAccessor: null,
            executionContext: null,
            timeProvider: TimeProvider.System,
            generatedToolCatalog: null,
            executionOptions: Options.Create(new ExecutionRuntimeOptions()),
            telemetryOptions: ExecutionTestScopes.TelemetryOptions
        );

    private class StubAIAgent : AIAgent
    {
        protected override ValueTask<AgentSession> CreateSessionCoreAsync(CancellationToken cancellationToken) =>
            ValueTask.FromResult<AgentSession>(new StubAgentSession());

        protected override ValueTask<JsonElement> SerializeSessionCoreAsync(
            AgentSession session,
            JsonSerializerOptions? jsonSerializerOptions,
            CancellationToken cancellationToken
        ) => ValueTask.FromResult(JsonSerializer.SerializeToElement(new { }, jsonSerializerOptions));

        protected override ValueTask<AgentSession> DeserializeSessionCoreAsync(
            JsonElement sessionState,
            JsonSerializerOptions? jsonSerializerOptions,
            CancellationToken cancellationToken
        ) => ValueTask.FromResult<AgentSession>(new StubAgentSession());

        protected override Task<AgentResponse> RunCoreAsync(
            IEnumerable<ChatMessage> messages,
            AgentSession? session,
            AgentRunOptions? options,
            CancellationToken cancellationToken
        ) => Task.FromResult(new AgentResponse());

        protected override async IAsyncEnumerable<AgentResponseUpdate> RunCoreStreamingAsync(
            IEnumerable<ChatMessage> messages,
            AgentSession? session,
            AgentRunOptions? options,
            [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken
        )
        {
            await Task.CompletedTask;
            yield break;
        }

        private sealed class StubAgentSession : AgentSession;
    }

    private sealed class DisposableStubAIAgent : StubAIAgent, IAsyncDisposable
    {
        public int DisposeCount { get; private set; }

        public ValueTask DisposeAsync()
        {
            DisposeCount++;
            return ValueTask.CompletedTask;
        }
    }

    private sealed class CapturingStubAIAgent : StubAIAgent
    {
        public IReadOnlyList<ChatMessage> RequestMessages { get; private set; } = [];

        protected override Task<AgentResponse> RunCoreAsync(
            IEnumerable<ChatMessage> messages,
            AgentSession? session,
            AgentRunOptions? options,
            CancellationToken cancellationToken
        )
        {
            RequestMessages = messages.ToList();
            return Task.FromResult(new AgentResponse());
        }

        protected override async IAsyncEnumerable<AgentResponseUpdate> RunCoreStreamingAsync(
            IEnumerable<ChatMessage> messages,
            AgentSession? session,
            AgentRunOptions? options,
            [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken
        )
        {
            RequestMessages = messages.ToList();
            await Task.CompletedTask;
            yield break;
        }
    }

    private static ValueTask<ChatMessage?> CreateMemoryContextAsync(CancellationToken cancellationToken) =>
        ValueTask.FromResult<ChatMessage?>(new ChatMessage(ChatRole.User, "private memory"));

    private sealed class CapturingLogger<T> : ILogger<T>
    {
        public List<LogEntry> Entries { get; } = [];

        public IDisposable? BeginScope<TState>(TState state)
            where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(
            LogLevel logLevel,
            EventId eventId,
            TState state,
            Exception? exception,
            Func<TState, Exception?, string> formatter
        )
        {
            var properties = state as IEnumerable<KeyValuePair<string, object?>> ?? [];
            Entries.Add(new LogEntry(logLevel, properties.ToList()));
        }
    }

    private sealed record LogEntry(LogLevel Level, IReadOnlyList<KeyValuePair<string, object?>> Properties)
    {
        public object? GetProperty(string name) =>
            Properties
                .FirstOrDefault(property => string.Equals(property.Key.TrimStart('@'), name, StringComparison.Ordinal))
                .Value;
    }
}
