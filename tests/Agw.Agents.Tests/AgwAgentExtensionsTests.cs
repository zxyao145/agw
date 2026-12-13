using System.Runtime.CompilerServices;
using System.Security.Claims;
using System.Text.Json;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Agents.Composition;
using Agw.Agents.Execution.Agents.History;
using Agw.Agents.Execution.Agents.Middleware.History;
using Agw.Agents.Execution.Agents.Middleware.ModelInput;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Agents.Tools;
using Agw.Agents.Execution.HumanInteraction.Infrastructure.Maf;
using Agw.Infrastructure.Data;
using Agw.Projects.Application.Persistence;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Agw.Shared.Tooling;
using Agw.Tools.Abstractions.ToolBlocks;
using Agw.Tools.Impl.ToolBlocks.Mode;
using Agw.Tools.Impl.ToolBlocks.Todo;
using Agw.Tools.Runtime;
using Agw.Tools.ToolBlocks;
using Microsoft.Agents.AI;
using Microsoft.Agents.AI.Compaction;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace Agw.Agents.Tests;

public sealed class AgwAgentExtensionsTests : IDisposable
{
    private readonly IDisposable _userScope = UserInfoUtil.Push(
        new ClaimsPrincipal(
            new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], authenticationType: "Test")
        )
    );

    private readonly IDisposable _executionScope = ExecutionTestScopes
        .Scope(ExecutionTestScopes.Context(userId: "tester"))
        .Push();

    [Fact]
    public async Task AsAgwAgent_ModeSwitched_KeepsToolsAndInstructionsIdentical()
    {
        var requests = await CaptureModeSwitchRequestsAsync();
        Assert.Equal(6, requests.Count);
        var first = requests[0];
        var tools = first.GetProperty("tools").GetRawText();
        var system = first.GetProperty("messages")[0];
        Assert.Equal("system", system.GetProperty("role").GetString());
        Assert.Contains("## Agent Mode", system.GetProperty("content").GetString());
        var writeTool = Assert.Single(
            first.GetProperty("tools").EnumerateArray().Select(item => item.GetProperty("function")),
            function => function.GetProperty("name").GetString() == "write_record"
        );
        Assert.Equal("Writes a named record.", writeTool.GetProperty("description").GetString());
        var name = writeTool.GetProperty("parameters").GetProperty("properties").GetProperty("name");
        Assert.Equal("string", name.GetProperty("type").GetString());
        foreach (var request in requests.Skip(1))
        {
            Assert.Equal(tools, request.GetProperty("tools").GetRawText());
            Assert.Equal(system.GetRawText(), request.GetProperty("messages")[0].GetRawText());
        }
    }

    private static async Task<IReadOnlyList<JsonElement>> CaptureModeSwitchRequestsAsync()
    {
        var ct = TestContext.Current.CancellationToken;
        using var owner = HistoryTestFixture.EnterUser();
        await using var historyFixture = await HistoryTestFixture.CreateAsync();
        await using var transport = new OpenAiReasoningChatClientTests.ClientFixture("https://api.openai.com/v1");
        transport.Handler.CompleteAfterTools = true;
        await using var mode = await MaterializeBlockAsync(new ModeToolBlock(), new ModeToolBlockDefinition());
        var modeProvider = Assert.IsType<AgentModeProvider>(
            Assert.Single(mode.ContextProviders).GetService<AgentModeProvider>()
        );
        var lookup = AIFunctionFactory.Create(() => "found", "lookup", "Looks up a record.");
        var restricted = new ApprovalRequiredAIFunction(
            AIFunctionFactory.Create((string name) => name, "write_record", "Writes a named record.")
        );
        mode.Tools.AddRange([restricted, lookup]);
        mode.PlanModeAllowedToolNames.Add(lookup.Name);
        await using var capabilities = AgwAgentTestHost.Capabilities(mode);
        var history = historyFixture.CreateProvider();
        var agent = HistoryTestFixture.Record(
            transport.Client.AsAgwAgent(
                CreateDefinition(history),
                capabilities,
                NullLoggerFactory.Instance,
                historyFixture.Services
            ),
            history
        );
        var session = await historyFixture.CreateSessionAsync(agent);
        foreach (var value in new[] { "execute", "plan", "execute" })
        {
            await modeProvider.SetModeAsync(session, value, ct);
            await AgwAgentTestHost.RunTurnAsync(
                historyFixture,
                agent,
                session,
                new ChatMessage(ChatRole.User, $"Reply in {value} mode.")
            );
        }

        return transport.Handler.Requests;
    }

    [Fact]
    public async Task AsAgwAgent_ConsecutiveModelRequests_EachStartsWithPreviousRequest()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        await using var mode = await MaterializeBlockAsync(new ModeToolBlock(), new ModeToolBlockDefinition());
        var modeProvider = Assert.IsType<AgentModeProvider>(
            Assert.Single(mode.ContextProviders).GetService<AgentModeProvider>()
        );
        var search = AIFunctionFactory.Create(() => "search result", "web_search");
        var model = new RecordingModelClient(
            (index, _) =>
                index is 0 or 1 or 4
                    ? [new FunctionCallContent($"call-{index}", "web_search")]
                    : [new TextContent("done")]
        );
        var history = fixture.CreateProvider();
        var continueOnce = new DelegateLoopEvaluator(
            (_, _) =>
                ValueTask.FromResult(
                    model.Requests.Count == 3 ? LoopEvaluation.Continue("keep going") : LoopEvaluation.Stop()
                )
        );
        mode.Tools.Add(new ApprovalRequiredAIFunction(search));
        mode.LoopEvaluators.Add(continueOnce);
        mode.AutoApprovalRules.Add(ToolApprovalAgent.AllToolsAutoApprovalRule);
        mode.PlanModeAllowedToolNames.Add(search.Name);
        await using var capabilities = AgwAgentTestHost.Capabilities(mode);
        var compaction = new CompactionProvider(
            ContextWindowCompactionPipeline.Create(256_000, 64_000),
            stateKey: "test-compaction"
        );
        var agent = HistoryTestFixture.Record(
            model.AsAgwAgent(
                AgwAgentTestHost.Definition(history, compaction),
                capabilities,
                NullLoggerFactory.Instance,
                fixture.Services
            ),
            history
        );
        var session = await fixture.CreateSessionAsync(agent);
        await modeProvider.SetModeAsync(session, "execute", cancellationToken);

        await AgwAgentTestHost.RunTurnAsync(fixture, agent, session, new ChatMessage(ChatRole.User, "one"));
        await modeProvider.SetModeAsync(session, "plan", cancellationToken);
        await AgwAgentTestHost.RunTurnAsync(fixture, agent, session, new ChatMessage(ChatRole.User, "two"));
        await modeProvider.SetModeAsync(session, "execute", cancellationToken);
        await AgwAgentTestHost.RunTurnAsync(fixture, agent, session, new ChatMessage(ChatRole.User, "three"));

        Assert.Equal(7, model.Requests.Count);
        for (var index = 1; index < model.Requests.Count; index++)
        {
            var previous = model.Requests[index - 1];
            var current = model.Requests[index];
            Assert.Equal(
                previous.Messages.Select(ModelMessageSignature),
                current.Messages.Take(previous.Messages.Count).Select(ModelMessageSignature)
            );
            Assert.Equal(previous.Instructions, current.Instructions);
            Assert.Equal(previous.ToolNames, current.ToolNames);
        }

        Assert.DoesNotContain("Current mode:", model.Requests[0].Instructions, StringComparison.Ordinal);
        Assert.Equal(
            ContextAttachmentTypes.PlanMode,
            ContextAttachmentHistory.GetAttachmentType(model.Requests[4].Messages[^1])
        );
        Assert.Equal(
            ContextAttachmentTypes.PlanModeExit,
            ContextAttachmentHistory.GetAttachmentType(model.Requests[6].Messages[^1])
        );
        Assert.DoesNotContain(
            model.Requests[6].Messages,
            message => message.Text.StartsWith("[Mode changed", StringComparison.Ordinal)
        );
    }

    private static string ModelMessageSignature(ChatMessage message) =>
        JsonSerializer.Serialize(
            new
            {
                Role = message.Role.Value,
                message.Text,
                Calls = message
                    .Contents.OfType<FunctionCallContent>()
                    .Select(call => new
                    {
                        call.CallId,
                        call.Name,
                        call.Arguments,
                    }),
                Results = message
                    .Contents.OfType<FunctionResultContent>()
                    .Select(result => new { result.CallId, result.Result }),
            }
        );

    public void Dispose()
    {
        _executionScope.Dispose();
        _userScope.Dispose();
    }

    [Fact]
    public async Task AsAgwAgent_OwnedCapabilities_DisposeConfiguredChatClientPipeline()
    {
        var client = new StubChatClient();
        var capabilities = AgwAgentTestHost.Capabilities();
        var innerAgent = client.AsAgwAgent(
            CreateDefinition(),
            capabilities,
            NullLoggerFactory.Instance,
            new ServiceCollection().BuildServiceProvider()
        );
        var agent = new ResourceOwningAIAgent(innerAgent, capabilities);

        await agent.DisposeAsync();

        Assert.True(client.Disposed);
    }

    [Fact]
    public async Task AsAgwAgent_CompactionProvider_RunsForEveryModelCallAndSetsOutputLimit()
    {
        var function = AIFunctionFactory.Create(
            (Func<string>)(() => "search result"),
            new AIFunctionFactoryOptions { Name = "web_search" }
        );
        var strategy = new CountingCompactionStrategy();
        var client = new FunctionCallingStubChatClient();
        var agent = client.AsAgwAgent(
            CreateDefinition(
                new InMemoryChatHistoryProvider(),
                new CompactionProvider(strategy, stateKey: "test-compaction"),
                maxOutputTokens: 64_000
            ),
            AgwAgentTestHost.Capabilities(tools: [function]),
            NullLoggerFactory.Instance,
            new ServiceCollection().BuildServiceProvider()
        );
        var session = await agent.CreateSessionAsync(TestContext.Current.CancellationToken);
        var requestMessages = new List<ChatMessage>
        {
            new(ChatRole.User, "previous question"),
            new(ChatRole.Assistant, "previous answer"),
            new(ChatRole.User, "search"),
        };

        await agent.RunAsync(requestMessages, session, cancellationToken: TestContext.Current.CancellationToken);

        Assert.Equal(2, strategy.InvocationCount);
        Assert.Equal([64_000, 64_000], client.MaxOutputTokens);
        Assert.All(
            requestMessages,
            message => Assert.Equal(AgentRequestMessageSourceType.External, message.GetAgentRequestMessageSourceType())
        );

        var serializedSession = await agent.SerializeSessionAsync(
            session,
            cancellationToken: TestContext.Current.CancellationToken
        );
        Assert.Contains("test-compaction", serializedSession.GetRawText(), StringComparison.Ordinal);
        session = await agent.DeserializeSessionAsync(
            serializedSession,
            cancellationToken: TestContext.Current.CancellationToken
        );

        await agent.RunAsync(
            [new ChatMessage(ChatRole.User, "follow up")],
            session,
            cancellationToken: TestContext.Current.CancellationToken
        );

        Assert.Equal(3, strategy.InvocationCount);
        Assert.Equal([64_000, 64_000, 64_000], client.MaxOutputTokens);
    }

    [Fact]
    public async Task AsAgwAgent_NonStreamingToolException_ReturnsSanitizedResultAndContinuesModelLoop()
    {
        // Arrange
        var function = AIFunctionFactory.Create(
            (Func<string>)(() => throw new InvalidOperationException("secret implementation detail")),
            new AIFunctionFactoryOptions { Name = "web_search" }
        );
        var client = new FunctionCallingStubChatClient();
        var agent = client.AsAgwAgent(
            CreateDefinition(new InMemoryChatHistoryProvider()),
            AgwAgentTestHost.Capabilities(tools: [function]),
            NullLoggerFactory.Instance,
            new ServiceCollection().BuildServiceProvider()
        );

        // Act
        var response = await agent.RunAsync(
            [new ChatMessage(ChatRole.User, "search")],
            cancellationToken: TestContext.Current.CancellationToken
        );

        // Assert
        Assert.Contains(response.Messages, message => message.Text == "done");
        Assert.Equal(2, client.Requests.Count);
        var functionResult = Assert.Single(
            client
                .Requests.SelectMany(static messages => messages)
                .SelectMany(message => message.Contents)
                .OfType<FunctionResultContent>()
        );
        var payload = JsonSerializer.SerializeToElement(functionResult.Result);
        Assert.True(payload.TryGetProperty("isError", out var isError), payload.GetRawText());
        Assert.True(isError.GetBoolean());
        Assert.Equal(ErrorCodes.ToolExecutionFailed.Code, payload.GetProperty("code").GetInt32());
        Assert.Equal(ErrorCodes.ToolExecutionFailed.Message, payload.GetProperty("message").GetString());
        Assert.DoesNotContain("secret implementation detail", payload.GetRawText(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task AsAgwAgent_RepeatedContextAcrossSerializedTurns_PreservesLatestMessagesAndAssignsIdentity()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        var client = new RecordingResponseChatClient();
        var contextProvider = new StaticTextContextProvider("memory context");
        var agent = client.AsAgwAgent(
            CreateDefinition(
                new InMemoryChatHistoryProvider(),
                new CompactionProvider(new CountingCompactionStrategy(), stateKey: "repeated-context-compaction")
            ),
            AgwAgentTestHost.Capabilities(contextProviders: [contextProvider]),
            NullLoggerFactory.Instance,
            new ServiceCollection().BuildServiceProvider()
        );
        var session = await agent.CreateSessionAsync(cancellationToken);

        await agent.RunAsync(
            [new ChatMessage(ChatRole.User, "original user request")],
            session,
            cancellationToken: cancellationToken
        );
        var serializedSession = await agent.SerializeSessionAsync(session, cancellationToken: cancellationToken);
        session = await agent.DeserializeSessionAsync(serializedSession, cancellationToken: cancellationToken);

        await agent.RunAsync(
            [new ChatMessage(ChatRole.User, "new user request")],
            session,
            cancellationToken: cancellationToken
        );

        Assert.Equal(2, client.Requests.Count);
        Assert.Contains(client.Requests[1], message => message.Text == "done");
        Assert.Contains(client.Requests[1], message => message.Text == "new user request");
        var firstContext = Assert.Single(client.Requests[0], message => message.Text == "memory context");
        var secondTurnContexts = client.Requests[1].Where(message => message.Text == "memory context").ToList();
        Assert.Equal(2, secondTurnContexts.Count);
        Assert.Contains(secondTurnContexts, message => message.MessageId == firstContext.MessageId);
        var secondContext = Assert.Single(secondTurnContexts, message => message.MessageId != firstContext.MessageId);
        Assert.False(string.IsNullOrWhiteSpace(firstContext.MessageId));
        Assert.False(string.IsNullOrWhiteSpace(secondContext.MessageId));
        Assert.NotEqual(firstContext.MessageId, secondContext.MessageId);
        Assert.Equal(2, contextProvider.ProvidedMessages.Count);
        Assert.All(contextProvider.ProvidedMessages, message => Assert.Null(message.MessageId));
    }

    [Fact]
    public async Task AsAgwAgent_StreamingCompaction_PreservesFunctionLoopContextWithoutDuplication()
    {
        var function = AIFunctionFactory.Create(
            (Func<string>)(() => "search result"),
            new AIFunctionFactoryOptions { Name = "web_search" }
        );
        var client = new FunctionCallingStubChatClient();
        var agent = client.AsAgwAgent(
            CreateDefinition(
                new InMemoryChatHistoryProvider(),
                new CompactionProvider(new CountingCompactionStrategy(), stateKey: "streaming-compaction")
            ),
            AgwAgentTestHost.Capabilities(tools: [function]),
            NullLoggerFactory.Instance,
            new ServiceCollection().BuildServiceProvider()
        );
        var session = await agent.CreateSessionAsync(TestContext.Current.CancellationToken);
        var requestMessage = new ChatMessage(ChatRole.User, "search").WithAgentRequestMessageSource(
            AgentRequestMessageSourceType.AIContextProvider,
            "test-context-provider"
        );
        requestMessage.MessageId = "provider-message-id";

        await foreach (
            var _ in agent.RunStreamingAsync(
                [requestMessage],
                session,
                cancellationToken: TestContext.Current.CancellationToken
            )
        ) { }

        Assert.Equal(
            AgentRequestMessageSourceType.AIContextProvider,
            requestMessage.GetAgentRequestMessageSourceType()
        );
        Assert.Equal("provider-message-id", requestMessage.MessageId);
        Assert.Equal(2, client.Requests.Count);
        var firstContext = Assert.Single(client.Requests[0], message => message.Text == "search");
        Assert.Equal("provider-message-id", firstContext.MessageId);
        Assert.Single(client.Requests[1], message => message.Text == "search");
    }

    [Fact]
    public async Task AsAgwAgent_StreamingFunctionLoop_RemovesEmptyTextContentBeforeNextModelRequest()
    {
        // Arrange
        var function = AIFunctionFactory.Create(
            (Func<string>)(() => "search result"),
            new AIFunctionFactoryOptions { Name = "web_search" }
        );
        var client = new FunctionCallingStubChatClient(functionRoundCount: 2, includeEmptyTextContent: true);
        var agent = client.AsAgwAgent(
            CreateDefinition(
                new InMemoryChatHistoryProvider(),
                new CompactionProvider(new CountingCompactionStrategy(), stateKey: "empty-text-function-loop")
            ),
            AgwAgentTestHost.Capabilities(tools: [function]),
            NullLoggerFactory.Instance,
            new ServiceCollection().BuildServiceProvider()
        );

        // Act
        await foreach (
            var _ in agent.RunStreamingAsync(
                [new ChatMessage(ChatRole.User, "review changes")],
                cancellationToken: TestContext.Current.CancellationToken
            )
        ) { }

        // Assert
        Assert.Equal(3, client.Requests.Count);
        Assert.Equal(
            [0, 1, 2],
            client.Requests.Select(request =>
                request.SelectMany(message => message.Contents).OfType<FunctionResultContent>().Count()
            )
        );
        Assert.All(
            client.Requests,
            request =>
                Assert.DoesNotContain(
                    request.SelectMany(message => message.Contents).OfType<TextContent>(),
                    content => string.IsNullOrEmpty(content.Text)
                )
        );
    }

    [Fact]
    public async Task ModelInputFiltering_EmptyTextAndFunctionApproval_RemovesUnsupportedContent()
    {
        // Arrange
        var innerClient = new RecordingResponseChatClient();
        using var client = new ModelInputFilteringChatClient(innerClient);
        var functionCall = new FunctionCallContent("call-1", "run_shell", new Dictionary<string, object?>());
        var approvalRequest = new ToolApprovalRequestContent("approval-1", functionCall);
        var mcpApproval = new ToolApprovalResponseContent(
            "mcp-approval-1",
            approved: true,
            new McpServerToolCallContent("mcp-call-1", "read_repository", "github")
        );

        // Act
        await client.GetResponseAsync(
            [
                new ChatMessage(ChatRole.User, [approvalRequest.CreateResponse(approved: true), mcpApproval]),
                new ChatMessage(ChatRole.Assistant, [new TextContent(string.Empty), functionCall]),
                new ChatMessage(ChatRole.Tool, [new FunctionResultContent("call-1", "done")]),
            ],
            cancellationToken: TestContext.Current.CancellationToken
        );

        // Assert
        var request = Assert.Single(innerClient.Requests);
        Assert.Equal([ChatRole.User, ChatRole.Assistant, ChatRole.Tool], request.Select(message => message.Role));
        Assert.Same(mcpApproval, Assert.Single(request[0].Contents));
        Assert.Same(functionCall, Assert.Single(request[1].Contents));
        Assert.IsType<FunctionResultContent>(Assert.Single(request[2].Contents));
    }

    [Fact]
    public async Task ContextWindowCompactionStrategy_LongHistory_PreservesSystemAndRecentMessages()
    {
        const string toolCallId = "old-tool-call";
        var messages = new List<ChatMessage> { new(ChatRole.System, "system instructions") };
        for (var turn = 0; turn < 40; turn++)
        {
            messages.Add(new ChatMessage(ChatRole.User, $"user-{turn}: {new string('u', 200)}"));
            if (turn == 2)
            {
                messages.Add(
                    new ChatMessage(
                        ChatRole.Assistant,
                        [new FunctionCallContent(toolCallId, "search", new Dictionary<string, object?>())]
                    )
                );
                messages.Add(
                    new ChatMessage(ChatRole.Tool, [new FunctionResultContent(toolCallId, new string('r', 1_000))])
                );
            }

            messages.Add(new ChatMessage(ChatRole.Assistant, $"assistant-{turn}: {new string('a', 200)}"));
        }

        var compacted = (
            await CompactionProvider.CompactAsync(
                new ContextWindowCompactionStrategy(4_000, 1_000),
                messages,
                cancellationToken: TestContext.Current.CancellationToken
            )
        ).ToList();

        Assert.True(compacted.Count < messages.Count);
        Assert.Contains(compacted, message => message.Role == ChatRole.System);
        Assert.Contains(compacted, message => message.Text.StartsWith("user-39:", StringComparison.Ordinal));
        var compactedCallIds = compacted
            .SelectMany(message => message.Contents)
            .Select(content =>
                content switch
                {
                    FunctionCallContent call => call.CallId,
                    FunctionResultContent result => result.CallId,
                    _ => null,
                }
            )
            .Where(callId => callId == toolCallId)
            .ToList();
        Assert.True(compactedCallIds.Count is 0 or 2);
    }

    [Fact]
    public async Task AsAgwAgent_AutoApprovedFunctionLoop_PreservesHistoryAndDeduplicatesContext()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(connection)
            .UseSnakeCaseNamingConvention()
            .Options;
        await using (var setupContext = new AgwDbContext(options))
        {
            await setupContext.Database.EnsureCreatedAsync(cancellationToken);
        }

        var projectId = Guid.CreateVersion7();
        var projectConversationId = Guid.CreateVersion7();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(
                new Project
                {
                    Id = projectId,
                    Name = "Project",
                    Type = ProjectType.UserDefined,
                    CreateBy = "tester",
                    CreateTime = TimeProvider.System.GetUtcNow(),
                }
            );
            seedContext.ProjectConversations.Add(
                new ProjectConversation
                {
                    Id = projectConversationId,
                    ProjectId = projectId,
                    ContextId = "compaction-context",
                    Title = "Chat",
                    CreateBy = "tester",
                    CreateTime = TimeProvider.System.GetUtcNow(),
                    UpdateBy = "tester",
                    UpdateTime = TimeProvider.System.GetUtcNow(),
                }
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        var services = new ServiceCollection();
        services.AddScoped(_ => new AgwDbContext(options));
        services.AddScoped<DbContext>(provider => provider.GetRequiredService<AgwDbContext>());
        services.AddScoped<IProjectsDbContext>(provider => provider.GetRequiredService<AgwDbContext>());
        await using var serviceProvider = services.BuildServiceProvider();
        var jsonOptions = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        var historySession = new HistorySessionState();
        var historyProvider = CreateHistoryProvider(serviceProvider, historySession, jsonOptions);
        var function = AIFunctionFactory.Create(
            (Func<string>)(() => "search result"),
            new AIFunctionFactoryOptions { Name = "web_search" }
        );
        var client = new FunctionCallingStubChatClient(functionCallCount: 2, functionRoundCount: 3);
        using var todos = new AgwTodoProvider();
        await using var capabilities = AgwAgentTestHost.Capabilities(
            new ToolContribution
            {
                Tools = { new ApprovalRequiredAIFunction(function) },
                ContextProviders =
                {
                    new StaticTextContextProvider("mode context"),
                    todos,
                    new StaticTextContextProvider("memory context"),
                },
                AutoApprovalRules = { ToolApprovalAgent.AllToolsAutoApprovalRule },
                ContextAttachmentSources =
                {
                    new TodoReminderAttachmentSource(todos, new TodoToolBlock().Descriptor.MemberToolNames),
                },
            }
        );
        var agent = client.AsAgwAgent(
            CreateDefinition(
                historyProvider,
                new CompactionProvider(
                    new ContextWindowCompactionStrategy(64_000, 1_000),
                    stateKey: "test-ef-compaction"
                ),
                maxOutputTokens: 1_000
            ),
            capabilities,
            NullLoggerFactory.Instance,
            serviceProvider
        );
        var session = await agent.CreateSessionAsync(cancellationToken);
        historySession.InitializeSessionState(session, "compaction-context", projectId);
        var originalMessages = Enumerable
            .Range(0, 40)
            .SelectMany(turn =>
                new[]
                {
                    new ChatMessage(ChatRole.User, $"user-{turn}: {new string('u', 200)}"),
                    new ChatMessage(ChatRole.Assistant, $"assistant-{turn}: {new string('a', 200)}"),
                }
            )
            .ToList();
        await foreach (
            var _ in agent.RunStreamingAsync(originalMessages, session, cancellationToken: cancellationToken)
        ) { }

        Assert.Equal(4, client.Requests.Count);
        Assert.Equal(
            [0, 2, 4, 6],
            client.Requests.Select(request =>
                request.SelectMany(message => message.Contents).OfType<FunctionResultContent>().Count()
            )
        );
        Assert.All(
            client.Requests,
            request =>
            {
                Assert.Single(request, message => message.Text == "mode context");
                Assert.Single(request, message => message.Text == "memory context");
                Assert.Single(
                    request,
                    message =>
                        ContextAttachmentHistory.GetAttachmentType(message) == ContextAttachmentTypes.TodoReminder
                );
            }
        );
        var modelRequest = client.Requests[0];
        Assert.Contains(modelRequest, message => message.Text.StartsWith("user-0:", StringComparison.Ordinal));
        Assert.Contains(modelRequest, message => message.Text.StartsWith("user-39:", StringComparison.Ordinal));

        await using var verifyContext = new AgwDbContext(options);
        var records = await verifyContext
            .ProjectConversationChatHistories.Where(record => record.ConversationId == projectConversationId)
            .OrderBy(record => record.ConversationSequence)
            .ToListAsync(cancellationToken);
        var storedMessages = records
            .Select(record => JsonSerializer.Deserialize<ChatMessage>(record.ConversationPayload!, jsonOptions)!)
            .ToList();
        Assert.Contains(storedMessages, message => message.Text.StartsWith("user-0:", StringComparison.Ordinal));
        Assert.Contains(storedMessages, message => message.Text.StartsWith("user-39:", StringComparison.Ordinal));
        Assert.Single(
            storedMessages,
            message => ContextAttachmentHistory.GetAttachmentType(message) == ContextAttachmentTypes.TodoReminder
        );
        Assert.Single(storedMessages, message => message.Text == "mode context");
        Assert.Single(storedMessages, message => message.Text == "memory context");
        Assert.Equal(6, storedMessages.SelectMany(message => message.Contents).OfType<FunctionCallContent>().Count());
        Assert.Equal(6, storedMessages.SelectMany(message => message.Contents).OfType<FunctionResultContent>().Count());
    }

    [Theory]
    [InlineData("function-loop-context-v1")]
    [InlineData("function-loop-context-v2")]
    [InlineData("function-result-order-v3")]
    [InlineData("function-result-order-v4")]
    [InlineData("tool-result-eviction-v5")]
    [InlineData("tool-result-eviction-v6")]
    public async Task AsAgwAgent_StalledCompactionState_RebuildsFromCompleteHistory(string legacyVersion)
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        var historyProvider = new MutableChatHistoryProvider();
        var client = new RecordingResponseChatClient();
        var agent = client.AsAgwAgent(
            CreateDefinition(
                historyProvider,
                new CompactionProvider(new CountingCompactionStrategy(), stateKey: "stalled-compaction")
            ),
            AgwAgentTestHost.Capabilities(contextProviders: [new StaticTextContextProvider("memory context")]),
            NullLoggerFactory.Instance,
            new ServiceCollection().BuildServiceProvider()
        );
        var session = await agent.CreateSessionAsync(cancellationToken);

        await agent.RunAsync(
            [new ChatMessage(ChatRole.User, "original user request")],
            session,
            cancellationToken: cancellationToken
        );
        session.StateBag.SetValue("stalled-compaction.agw-index-version", legacyVersion);
        session = await agent.DeserializeSessionAsync(
            await agent.SerializeSessionAsync(session, cancellationToken: cancellationToken),
            cancellationToken: cancellationToken
        );

        historyProvider.Messages =
        [
            new ChatMessage(ChatRole.User, "original user request"),
            new ChatMessage(ChatRole.Assistant, "persisted assistant response"),
        ];
        await agent.RunAsync(
            [new ChatMessage(ChatRole.User, "new user request")],
            session,
            cancellationToken: cancellationToken
        );

        Assert.Equal(2, client.Requests.Count);
        Assert.Contains(client.Requests[1], message => message.Text == "persisted assistant response");
        Assert.Contains(client.Requests[1], message => message.Text == "new user request");
        Assert.Single(client.Requests[1], message => message.Text == "memory context");
        Assert.True(session.StateBag.Serialize().TryGetProperty("stalled-compaction", out _));
        Assert.True(
            session.StateBag.TryGetValue<string>("stalled-compaction.agw-index-version", out var compactionIndexVersion)
        );
        Assert.Equal("tool-result-eviction-v7", compactionIndexVersion);
    }

    [Fact]
    public void AsAgwAgent_WithLoopEvaluator_KeepsLoopAgentOutermost()
    {
        var contribution = new ToolContribution
        {
            ContextProviders = { new AgwTodoProvider() },
            LoopEvaluators = { new StopLoopEvaluator() },
            Warnings = { "Hosted web search fell back to local search." },
        };
        var capabilities = AgwAgentTestHost.Capabilities(contribution);

        var agent = new StubChatClient().AsAgwAgent(
            CreateDefinition(),
            capabilities,
            NullLoggerFactory.Instance,
            new ServiceCollection().BuildServiceProvider()
        );

        Assert.IsType<LoopAgent>(agent);
        Assert.NotNull(agent.GetService<MafApprovalBatchAgent>());
        Assert.Null(agent.GetService<OpenTelemetryAgent>());
    }

    [Fact]
    public void AsAgwAgent_WithoutLoopEvaluator_StillEnablesToolApproval()
    {
        var capabilities = AgwAgentTestHost.Capabilities();

        var agent = new StubChatClient().AsAgwAgent(
            CreateDefinition(),
            capabilities,
            NullLoggerFactory.Instance,
            new ServiceCollection().BuildServiceProvider()
        );

        Assert.NotNull(agent.GetService<MafApprovalBatchAgent>());
        Assert.Null(agent.GetService<OpenTelemetryAgent>());
        Assert.Null(agent.GetService<LoopAgent>());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task AsAgwAgent_PlanModeModelRequestsPnpmFmt_DoesNotInvokeShellOrRequestApproval(bool throughRegistry)
    {
        var invocationCount = 0;
        var shellFunction = AIFunctionFactory.Create(
            (Func<string, string>)(
                command =>
                {
                    invocationCount++;
                    return command;
                }
            ),
            new AIFunctionFactoryOptions { Name = "run_shell" }
        );
        var modeProvider = new AgentModeProvider(new AgentModeProviderOptions { DefaultMode = "plan" });
        await using var contribution = await MaterializeBlockAsync(new ModeToolBlock(), new ModeToolBlockDefinition());
        var client = new IllegalShellCallChatClient();
        var agent = client.AsAgwAgent(
            CreateDefinition(),
            AgwAgentTestHost.Capabilities(
                tools: [new ApprovalRequiredAIFunction(shellFunction)],
                contextProviders: throughRegistry
                    ? [.. contribution.ContextProviders, new DynamicSkillToolsProvider()]
                    : [modeProvider, new DynamicSkillToolsProvider()],
                planModeAllowedToolNames: new HashSet<string>(
                    ["mode_get", "mode_set", "load_skill", "read_skill_resource"],
                    StringComparer.OrdinalIgnoreCase
                )
            ),
            NullLoggerFactory.Instance,
            new ServiceCollection().BuildServiceProvider()
        );
        var session = await agent.CreateSessionAsync(TestContext.Current.CancellationToken);

        var response = await agent.RunAsync(
            [new ChatMessage(ChatRole.User, "Run pnpm fmt")],
            session,
            cancellationToken: TestContext.Current.CancellationToken
        );

        Assert.Equal(0, invocationCount);
        Assert.Contains("run_shell", client.ExposedToolNames);
        Assert.Contains("load_skill", client.ExposedToolNames);
        Assert.Contains("read_skill_resource", client.ExposedToolNames);
        Assert.Contains("run_skill_script", client.ExposedToolNames);
        Assert.DoesNotContain(
            response.Messages.SelectMany(static message => message.Contents),
            static content => content is ToolApprovalRequestContent
        );
        var planModeResult = Assert.Single(
            response.Messages.SelectMany(static message => message.Contents).OfType<FunctionResultContent>()
        );
        Assert.Contains("403_0003 PlanModeToolNotAllowed", planModeResult.Result?.ToString());
    }

    [Fact]
    public async Task AsAgwAgent_ApprovedExecuteToolAfterSwitchingToPlan_DoesNotInvokeTool()
    {
        var invocationCount = 0;
        var shellFunction = AIFunctionFactory.Create(
            (Func<string>)(
                () =>
                {
                    invocationCount++;
                    return "formatted";
                }
            ),
            new AIFunctionFactoryOptions { Name = "run_shell" }
        );
        var modeProvider = new AgentModeProvider(new AgentModeProviderOptions { DefaultMode = "execute" });
        var client = new ApprovalShellCallChatClient();
        var agent = client.AsAgwAgent(
            CreateDefinition(),
            AgwAgentTestHost.Capabilities(
                tools: [new ApprovalRequiredAIFunction(shellFunction)],
                contextProviders: [modeProvider],
                planModeAllowedToolNames: new HashSet<string>(
                    ["mode_get", "mode_set"],
                    StringComparer.OrdinalIgnoreCase
                )
            ),
            NullLoggerFactory.Instance,
            new ServiceCollection().BuildServiceProvider()
        );
        var session = await agent.CreateSessionAsync(TestContext.Current.CancellationToken);
        var firstResponse = await agent.RunAsync(
            [new ChatMessage(ChatRole.User, "Run pnpm fmt")],
            session,
            cancellationToken: TestContext.Current.CancellationToken
        );
        var approvalRequest = Assert.Single(
            firstResponse.Messages.SelectMany(static message => message.Contents).OfType<ToolApprovalRequestContent>()
        );

        await modeProvider.SetModeAsync(session, "plan", TestContext.Current.CancellationToken);
        var secondResponse = await agent.RunAsync(
            [new ChatMessage(ChatRole.User, [approvalRequest.CreateResponse(approved: true)])],
            session,
            cancellationToken: TestContext.Current.CancellationToken
        );

        Assert.Equal(0, invocationCount);
        var result = Assert.Single(
            secondResponse.Messages.SelectMany(static message => message.Contents).OfType<FunctionResultContent>()
        );
        Assert.Contains("403_0003 PlanModeToolNotAllowed", result.Result?.ToString());
        Assert.Contains("Plan mode", result.Result?.ToString(), StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task AsAgwAgent_InvocationWarning_EmitsOnlyAfterToolResult()
    {
        var tool = AIFunctionFactory.Create(
            (Func<string>)(() => "search result"),
            new AIFunctionFactoryOptions { Name = "web_search" }
        );
        var contribution = new ToolContribution
        {
            Tools = { tool },
            InvocationWarnings = { ["web_search"] = "fallback warning" },
        };
        var agent = new FunctionCallingStubChatClient().AsAgwAgent(
            CreateDefinition(),
            AgwAgentTestHost.Capabilities(contribution),
            NullLoggerFactory.Instance,
            new ServiceCollection().BuildServiceProvider()
        );
        var updates = new List<AgentResponseUpdate>();

        await foreach (
            var update in agent.RunStreamingAsync(
                [new ChatMessage(ChatRole.User, "search")],
                cancellationToken: TestContext.Current.CancellationToken
            )
        )
        {
            updates.Add(update);
        }

        var warning = Assert.Single(
            updates,
            update =>
                update.AdditionalProperties?.TryGetValue("type", out var type) == true
                && string.Equals(type?.ToString(), "tool-warning", StringComparison.Ordinal)
        );
        Assert.Equal("fallback warning", warning.Text);
        Assert.Contains(updates.SelectMany(update => update.Contents), content => content is FunctionResultContent);
    }

    [Fact]
    public async Task AsAgwAgent_InvocationWarningWithoutToolCall_DoesNotEmitWarning()
    {
        var contribution = new ToolContribution { InvocationWarnings = { ["web_search"] = "fallback warning" } };
        var agent = new StubChatClient().AsAgwAgent(
            CreateDefinition(),
            AgwAgentTestHost.Capabilities(contribution),
            NullLoggerFactory.Instance,
            new ServiceCollection().BuildServiceProvider()
        );
        var updates = new List<AgentResponseUpdate>();

        await foreach (
            var update in agent.RunStreamingAsync(
                [new ChatMessage(ChatRole.User, "answer without searching")],
                cancellationToken: TestContext.Current.CancellationToken
            )
        )
        {
            updates.Add(update);
        }

        Assert.DoesNotContain(
            updates,
            update =>
                update.AdditionalProperties?.TryGetValue("type", out var type) == true
                && string.Equals(type?.ToString(), "tool-warning", StringComparison.Ordinal)
        );
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task AsAgwAgent_TodoMutations_StreamingEmitsSnapshotAfterEachResult(bool throughRegistry)
    {
        await using var contribution = await MaterializeBlockAsync(new TodoToolBlock(), new TodoToolBlockDefinition());
        var agent = CreateTodoMutationAgent(throughRegistry ? contribution.ContextProviders : null);
        var session = await agent.CreateSessionAsync(TestContext.Current.CancellationToken);
        var updates = new List<AgentResponseUpdate>();

        await foreach (
            var update in agent.RunStreamingAsync(
                [new ChatMessage(ChatRole.User, "manage todos")],
                session,
                cancellationToken: TestContext.Current.CancellationToken
            )
        )
        {
            updates.Add(update);
        }

        AssertTodoSnapshots(updates);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task AsAgwAgent_TodoMutations_NonStreamingEmitsSnapshotAfterEachResult(bool throughRegistry)
    {
        await using var contribution = await MaterializeBlockAsync(new TodoToolBlock(), new TodoToolBlockDefinition());
        var agent = CreateTodoMutationAgent(throughRegistry ? contribution.ContextProviders : null);
        var session = await agent.CreateSessionAsync(TestContext.Current.CancellationToken);

        var response = await agent.RunAsync(
            [new ChatMessage(ChatRole.User, "manage todos")],
            session,
            cancellationToken: TestContext.Current.CancellationToken
        );

        AssertTodoSnapshots(response.Messages.Select(ToolStateSnapshots.ToUpdate).ToList());
    }

    [Fact]
    public async Task AsAgwAgent_ApprovalContinuation_WhenToolFails_KeepsFunctionResultNextToFunctionCall()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(connection)
            .UseSnakeCaseNamingConvention()
            .Options;
        await using (var setupContext = new AgwDbContext(options))
        {
            await setupContext.Database.EnsureCreatedAsync(cancellationToken);
        }

        var projectId = Guid.CreateVersion7();
        var projectConversationId = Guid.CreateVersion7();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(
                new Project
                {
                    Id = projectId,
                    Name = "Project",
                    Type = ProjectType.UserDefined,
                    CreateBy = "tester",
                    CreateTime = TimeProvider.System.GetUtcNow(),
                }
            );
            seedContext.ProjectConversations.Add(
                new ProjectConversation
                {
                    Id = projectConversationId,
                    ProjectId = projectId,
                    ContextId = "context-1",
                    Title = "Chat",
                    CreateBy = "tester",
                    CreateTime = TimeProvider.System.GetUtcNow(),
                    UpdateBy = "tester",
                    UpdateTime = TimeProvider.System.GetUtcNow(),
                }
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        var services = new ServiceCollection();
        services.AddScoped(_ => new AgwDbContext(options));
        services.AddScoped<DbContext>(provider => provider.GetRequiredService<AgwDbContext>());
        services.AddScoped<IProjectsDbContext>(provider => provider.GetRequiredService<AgwDbContext>());
        await using var serviceProvider = services.BuildServiceProvider();
        var historySession = new HistorySessionState();
        var historyProvider = CreateHistoryProvider(
            serviceProvider,
            historySession,
            new JsonSerializerOptions(JsonSerializerDefaults.Web)
        );
        var function = AIFunctionFactory.Create(
            (Func<string>)(() => throw new ArgumentException("old_string not found")),
            new AIFunctionFactoryOptions { Name = "web_search" }
        );
        var client = new FunctionCallingStubChatClient();
        var agent = client.AsAgwAgent(
            CreateDefinition(historyProvider),
            AgwAgentTestHost.Capabilities(tools: [new ApprovalRequiredAIFunction(function)]),
            NullLoggerFactory.Instance,
            serviceProvider
        );
        var session = await agent.CreateSessionAsync(cancellationToken);
        historySession.InitializeSessionState(session, "context-1", projectId, "agentflow:flow-1:node:node-1");
        var firstUpdates = new List<AgentResponseUpdate>();

        await foreach (
            var update in agent.RunStreamingAsync(
                [new ChatMessage(ChatRole.User, "write a file")],
                session,
                cancellationToken: cancellationToken
            )
        )
        {
            firstUpdates.Add(update);
        }

        var approvalRequest = Assert.Single(
            firstUpdates.SelectMany(update => update.Contents).OfType<ToolApprovalRequestContent>()
        );
        var serializedSession = await agent.SerializeSessionAsync(session, cancellationToken: cancellationToken);
        session = await agent.DeserializeSessionAsync(serializedSession, cancellationToken: cancellationToken);
        historySession.InitializeSessionState(session, "context-1", projectId, "agentflow:flow-1:node:node-1");
        var continuation = AgentflowMessageTransforms.ApplyInstructions(
            [
                new ChatMessage(
                    ChatRole.User,
                    [
                        MafApprovalAdapter.CreateResponse(
                            approvalRequest,
                            new ToolApprovalDecision
                            {
                                InteractionId = "approval",
                                Approved = true,
                                Scope = ApprovalScope.AlwaysTool,
                            }
                        ),
                    ]
                ),
            ],
            "Follow the node instructions."
        );
        await foreach (var _ in agent.RunStreamingAsync(continuation, session, cancellationToken: cancellationToken))
        { }

        var secondRequest = Assert.Single(client.Requests.Skip(1));
        var functionResultIndex = secondRequest.FindIndex(message =>
            message.Contents.OfType<FunctionResultContent>().Any()
        );
        Assert.True(functionResultIndex > 0);
        var functionResult = Assert.Single(secondRequest[functionResultIndex].Contents.OfType<FunctionResultContent>());
        var functionCall = Assert.Single(secondRequest[functionResultIndex - 1].Contents.OfType<FunctionCallContent>());
        Assert.Equal(ChatRole.Tool, secondRequest[functionResultIndex].Role);
        Assert.Equal(ChatRole.Assistant, secondRequest[functionResultIndex - 1].Role);
        Assert.Equal(functionCall.CallId, functionResult.CallId);
        var errorPayload = JsonSerializer.SerializeToElement(functionResult.Result);
        Assert.True(errorPayload.GetProperty("isError").GetBoolean());
        Assert.Equal(ErrorCodes.ToolExecutionFailed.Code, errorPayload.GetProperty("code").GetInt32());
        Assert.Equal(ErrorCodes.ToolExecutionFailed.Message, errorPayload.GetProperty("message").GetString());
        Assert.DoesNotContain("old_string not found", errorPayload.GetRawText(), StringComparison.Ordinal);

        await using var verifyContext = new AgwDbContext(options);
        var records = await verifyContext
            .ProjectConversationChatHistories.Where(record => record.ConversationId == projectConversationId)
            .OrderBy(record => record.ConversationSequence)
            .ToListAsync(cancellationToken);
        var jsonOptions = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        var storedMessages = records
            .Select(record => JsonSerializer.Deserialize<ChatMessage>(record.ConversationPayload!, jsonOptions)!)
            .ToList();
        var storedFunctionCallIndex = storedMessages.FindIndex(message =>
            message.Contents.OfType<FunctionCallContent>().Any(content => content.CallId == functionCall.CallId)
        );
        var storedFunctionResultIndex = storedMessages.FindIndex(message =>
            message.Contents.OfType<FunctionResultContent>().Any(content => content.CallId == functionCall.CallId)
        );
        Assert.True(storedFunctionCallIndex >= 0);
        Assert.True(storedFunctionResultIndex >= 0);
        Assert.Equal(storedFunctionCallIndex + 1, storedFunctionResultIndex);
        Assert.Contains(
            storedMessages.Skip(storedFunctionResultIndex + 1),
            message => message.Text == "Follow the node instructions."
        );
    }

    [Fact]
    public async Task FunctionResultOrdering_ExternalUserBeforeFunctionResult_DoesNotReorder()
    {
        var innerClient = new FunctionCallingStubChatClient();
        using var client = new FunctionResultOrderingChatClient(innerClient);

        await client.GetResponseAsync(
            [
                new ChatMessage(ChatRole.User, "next request"),
                new ChatMessage(ChatRole.Tool, [new FunctionResultContent("call-1", "result")]),
            ],
            cancellationToken: TestContext.Current.CancellationToken
        );

        var request = Assert.Single(innerClient.Requests);
        Assert.Equal(ChatRole.User, request[0].Role);
        Assert.Equal(ChatRole.Tool, request[1].Role);
    }

    [Fact]
    public async Task FunctionResultOrdering_HistoricalResultBeforeCurrentResult_MovesCurrentResultNextToCall()
    {
        var innerClient = new FunctionCallingStubChatClient();
        using var client = new FunctionResultOrderingChatClient(innerClient);
        var contextMessage = new ChatMessage(ChatRole.User, "current todo context").WithAgentRequestMessageSource(
            AgentRequestMessageSourceType.AIContextProvider,
            "AgwTodoProvider"
        );

        await foreach (
            var _ in client.GetStreamingResponseAsync(
                [
                    CreateFunctionCallMessage("historical-call"),
                    CreateFunctionResultMessage("historical-call"),
                    CreateFunctionCallMessage("current-call"),
                    contextMessage,
                    CreateFunctionResultMessage("current-call"),
                ],
                cancellationToken: TestContext.Current.CancellationToken
            )
        ) { }

        var request = Assert.Single(innerClient.Requests);
        Assert.Collection(
            request,
            message =>
                Assert.Equal(
                    "historical-call",
                    Assert.IsType<FunctionCallContent>(Assert.Single(message.Contents)).CallId
                ),
            message =>
                Assert.Equal(
                    "historical-call",
                    Assert.IsType<FunctionResultContent>(Assert.Single(message.Contents)).CallId
                ),
            message =>
                Assert.Equal(
                    "current-call",
                    Assert.IsType<FunctionCallContent>(Assert.Single(message.Contents)).CallId
                ),
            message =>
                Assert.Equal(
                    "current-call",
                    Assert.IsType<FunctionResultContent>(Assert.Single(message.Contents)).CallId
                ),
            message =>
                Assert.Equal(
                    AgentRequestMessageSourceType.AIContextProvider,
                    message.GetAgentRequestMessageSourceType()
                )
        );
    }

    [Fact]
    public async Task AsAgwAgent_WithWarning_PersistsWarningBetweenUserAndAssistant()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(connection)
            .UseSnakeCaseNamingConvention()
            .Options;
        await using (var setupContext = new AgwDbContext(options))
        {
            await setupContext.Database.EnsureCreatedAsync(cancellationToken);
        }

        var projectId = Guid.CreateVersion7();
        var projectConversationId = Guid.CreateVersion7();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(
                new Project
                {
                    Id = projectId,
                    Name = "Project",
                    Type = ProjectType.UserDefined,
                    CreateBy = "tester",
                    CreateTime = TimeProvider.System.GetUtcNow(),
                }
            );
            seedContext.ProjectConversations.Add(
                new ProjectConversation
                {
                    Id = projectConversationId,
                    ProjectId = projectId,
                    ContextId = "context-1",
                    Title = "Chat",
                    CreateBy = "tester",
                    CreateTime = TimeProvider.System.GetUtcNow(),
                    UpdateBy = "tester",
                    UpdateTime = TimeProvider.System.GetUtcNow(),
                }
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        var services = new ServiceCollection();
        services.AddScoped(_ => new AgwDbContext(options));
        services.AddScoped<DbContext>(provider => provider.GetRequiredService<AgwDbContext>());
        services.AddScoped<IProjectsDbContext>(provider => provider.GetRequiredService<AgwDbContext>());
        await using var serviceProvider = services.BuildServiceProvider();
        var jsonOptions = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        var historySession = new HistorySessionState();
        var historyStore = CreateHistoryStore(serviceProvider, jsonOptions);
        var historyProvider = AgwChatHistoryProvider.Create(
            historyStore,
            historySession,
            TimeProvider.System,
            EngineKind.Maf,
            structuredResult: false
        );
        var agent = new StubChatClient().AsAgwAgent(
            CreateDefinition(historyProvider),
            AgwAgentTestHost.Capabilities(new ToolContribution { Warnings = { "fallback warning" } }),
            NullLoggerFactory.Instance,
            serviceProvider
        );
        var session = await agent.CreateSessionAsync(cancellationToken);
        historySession.InitializeSessionState(session, "context-1", projectId);
        var runtime = new AgentRuntime(
            NullLogger.Instance,
            agent,
            session,
            projectId,
            "context-1",
            sessionStateScope: null,
            conversationHistoryWriter: new ConversationHistoryWriter(historyStore, TimeProvider.System)
        );

        var executor = new Agw.Agents.Execution.Agents.Turns.AgentTurnExecutor(
            null,
            null,
            null,
            ExecutionTestScopes.TelemetryOptions,
            NullLogger<Agw.Agents.Execution.Agents.Turns.AgentTurnExecutor>.Instance
        );
        await foreach (
            var _ in executor.RunAsync(
                Agw.Agents.Execution.Context.ExecutionScope.Required,
                runtime,
                new Agw.Agents.Execution.Turns.TurnInput(
                    new AgwUserInput
                    {
                        MessageId = "user-1",
                        Author = "$agw",
                        Contents = [new AgwTextContent { Content = "question" }],
                    }
                ),
                cancellationToken
            )
        ) { }

        await using var verifyContext = new AgwDbContext(options);
        var records = await verifyContext
            .ProjectConversationChatHistories.Where(record => record.ConversationId == projectConversationId)
            .OrderBy(record => record.ConversationSequence)
            .ToListAsync(cancellationToken);
        var messages = records
            .Select(record => JsonSerializer.Deserialize<ChatMessage>(record.ConversationPayload!, jsonOptions)!)
            .ToList();

        Assert.Equal(
            [ChatRole.User, ChatRole.System, ChatRole.Assistant, ChatRole.Assistant],
            messages.Select(message => message.Role)
        );
        Assert.Equal("tools", messages[1].AuthorName);
        Assert.Equal("fallback warning", messages[1].Text);
        Assert.True(AgwMessageClassifier.IsResult(messages[^1]));
        Assert.Equal(messages[^2].Text, messages[^1].Text);
    }

    private static ResolvedAgentDefinition CreateDefinition() => CreateDefinition(new InMemoryChatHistoryProvider());

    private static ConversationHistoryStore CreateHistoryStore(
        IServiceProvider services,
        JsonSerializerOptions jsonOptions
    ) =>
        new(
            services.GetRequiredService<IServiceScopeFactory>(),
            NullLogger<ConversationHistoryStore>.Instance,
            TimeProvider.System,
            jsonOptions
        );

    private static AgwChatHistoryProvider CreateHistoryProvider(
        IServiceProvider services,
        HistorySessionState historySession,
        JsonSerializerOptions jsonOptions
    ) =>
        AgwChatHistoryProvider.Create(
            CreateHistoryStore(services, jsonOptions),
            historySession,
            TimeProvider.System,
            EngineKind.Maf,
            structuredResult: false
        );

    private static AIAgent CreateTodoMutationAgent(IReadOnlyList<AIContextProvider>? providers = null) =>
        new TodoFunctionCallingStubChatClient().AsAgwAgent(
            CreateDefinition(),
            AgwAgentTestHost.Capabilities(
                contextProviders: providers ?? [new AgwTodoProvider()],
                loopEvaluators: [new StopLoopEvaluator()]
            ),
            NullLoggerFactory.Instance,
            new ServiceCollection().BuildServiceProvider()
        );

    private static ValueTask<ToolContribution> MaterializeBlockAsync(
        IToolBlock block,
        ToolBlockDefinition definition
    ) =>
        new ToolBlockRegistry([block]).MaterializeAsync(
            [definition],
            ToolBlockScope.Agent,
            new ToolMaterializationContext
            {
                Agent = new Agw.Shared.Data.Entities.Agents.Agent(),
                Project = new Project(),
                Workspace = "/workspace",
                DefaultMode = "plan",
            },
            TestContext.Current.CancellationToken
        );

    private static void AssertTodoSnapshots(IReadOnlyList<AgentResponseUpdate> updates)
    {
        var snapshots = updates
            .Select((update, index) => (Update: update, Index: index))
            .Where(item => IsMessageType(item.Update.AdditionalProperties, AgwMessageTypes.ToolTodoSnapshot))
            .ToList();

        Assert.Equal(5, snapshots.Count);
        Assert.Equal(
            ["todos_add", "todos_complete", "todos_remove", "todos_get_remaining", "todos_get_all"],
            snapshots.Select(item => item.Update.AdditionalProperties!["toolName"]?.ToString())
        );

        foreach (var snapshot in snapshots)
        {
            Assert.True(snapshot.Index > 0);
            var result = Assert.Single(updates[snapshot.Index - 1].Contents.OfType<FunctionResultContent>());
            Assert.Equal(result.CallId, snapshot.Update.AdditionalProperties!["callId"]?.ToString());
            Assert.True(ToolStateSnapshots.RequiresSeparatePersistence(snapshot.Update));
        }

        var addedItems = GetTodoSnapshotItems(snapshots[0].Update);
        Assert.Equal(2, addedItems.GetArrayLength());
        Assert.Equal("First", addedItems[0].GetProperty("title").GetString());
        Assert.False(addedItems[0].GetProperty("isComplete").GetBoolean());
        Assert.Equal("Second", addedItems[1].GetProperty("title").GetString());
        Assert.False(addedItems[1].GetProperty("isComplete").GetBoolean());

        var completedItems = GetTodoSnapshotItems(snapshots[1].Update);
        Assert.Equal(2, completedItems.GetArrayLength());
        Assert.True(completedItems[0].GetProperty("isComplete").GetBoolean());
        Assert.False(completedItems[1].GetProperty("isComplete").GetBoolean());

        var remainingItems = GetTodoSnapshotItems(snapshots[2].Update);
        Assert.Equal(1, remainingItems.GetArrayLength());
        Assert.Equal("First", remainingItems[0].GetProperty("title").GetString());
        Assert.True(remainingItems[0].GetProperty("isComplete").GetBoolean());

        Assert.Equal(0, GetTodoSnapshotItems(snapshots[3].Update).GetArrayLength());

        var allItems = GetTodoSnapshotItems(snapshots[4].Update);
        Assert.Equal(1, allItems.GetArrayLength());
        Assert.Equal("First", allItems[0].GetProperty("title").GetString());
        Assert.True(allItems[0].GetProperty("isComplete").GetBoolean());
    }

    private static JsonElement GetTodoSnapshotItems(AgentResponseUpdate update) =>
        JsonSerializer.SerializeToElement(update.AdditionalProperties!["items"]);

    private static ChatMessage CreateFunctionCallMessage(string callId) =>
        new(ChatRole.Assistant, [new FunctionCallContent(callId, "web_search", new Dictionary<string, object?>())]);

    private static ChatMessage CreateFunctionResultMessage(string callId) =>
        new(ChatRole.Tool, [new FunctionResultContent(callId, "result")]);

    private static bool IsMessageType(AdditionalPropertiesDictionary? properties, string expectedType) =>
        properties?.TryGetValue("type", out var type) == true
        && string.Equals(type?.ToString(), expectedType, StringComparison.Ordinal);

    private static ResolvedAgentDefinition CreateDefinition(
        ChatHistoryProvider chatHistoryProvider,
        AIContextProvider? compactionProvider = null,
        int? maxOutputTokens = null
    ) =>
        new()
        {
            Id = "test-agent",
            Name = "Test agent",
            ModelId = "test-model",
            CaptureMessageContent = true,
            ChatHistoryProvider = chatHistoryProvider,
            CompactionProvider = compactionProvider,
            MaxOutputTokens = maxOutputTokens,
        };

    private sealed class StopLoopEvaluator : LoopEvaluator
    {
        public override ValueTask<LoopEvaluation> EvaluateAsync(
            LoopContext context,
            CancellationToken cancellationToken = default
        ) => ValueTask.FromResult(LoopEvaluation.Stop());
    }

    private sealed class StaticTextContextProvider : AIContextProvider
    {
        private readonly string _text;

        public StaticTextContextProvider(string text)
        {
            _text = text;
        }

        public List<ChatMessage> ProvidedMessages { get; } = [];

        public override IReadOnlyList<string> StateKeys => [];

        protected override ValueTask<AIContext> ProvideAIContextAsync(
            InvokingContext context,
            CancellationToken cancellationToken = default
        )
        {
            var message = new ChatMessage(ChatRole.User, _text);
            ProvidedMessages.Add(message);
            return ValueTask.FromResult(new AIContext { Messages = [message] });
        }
    }

    private sealed class StubChatClient : IChatClient
    {
        public bool Disposed { get; private set; }

        public void Dispose()
        {
            Disposed = true;
        }

        public object? GetService(Type serviceType, object? serviceKey = null) =>
            serviceType.IsInstanceOfType(this) ? this : null;

        public Task<ChatResponse> GetResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            CancellationToken cancellationToken = default
        ) => Task.FromResult(new ChatResponse([new ChatMessage(ChatRole.Assistant, "ok")]));

        public async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            [EnumeratorCancellation] CancellationToken cancellationToken = default
        )
        {
            await Task.Yield();
            yield return new ChatResponseUpdate(ChatRole.Assistant, "ok");
        }
    }

    private sealed class FunctionCallingStubChatClient : IChatClient
    {
        private readonly int _functionCallCount;
        private readonly int _functionRoundCount;
        private readonly bool _includeEmptyTextContent;

        public FunctionCallingStubChatClient(
            int functionCallCount = 1,
            int functionRoundCount = 1,
            bool includeEmptyTextContent = false
        )
        {
            _functionCallCount = functionCallCount;
            _functionRoundCount = functionRoundCount;
            _includeEmptyTextContent = includeEmptyTextContent;
        }

        public List<List<ChatMessage>> Requests { get; } = [];
        public List<int?> MaxOutputTokens { get; } = [];

        public void Dispose() { }

        public object? GetService(Type serviceType, object? serviceKey = null) =>
            serviceType.IsInstanceOfType(this) ? this : null;

        public Task<ChatResponse> GetResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            CancellationToken cancellationToken = default
        )
        {
            var request = messages.Select(message => message.Clone()).ToList();
            Requests.Add(request);
            MaxOutputTokens.Add(options?.MaxOutputTokens);
            var completedRounds = GetCompletedRounds(request);
            return Task.FromResult(
                completedRounds >= _functionRoundCount
                    ? new ChatResponse(new ChatMessage(ChatRole.Assistant, "done"))
                    : new ChatResponse(CreateFunctionCallMessage(completedRounds + 1))
            );
        }

        public async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            [EnumeratorCancellation] CancellationToken cancellationToken = default
        )
        {
            await Task.Yield();
            var request = messages.Select(message => message.Clone()).ToList();
            Requests.Add(request);
            MaxOutputTokens.Add(options?.MaxOutputTokens);
            var completedRounds = GetCompletedRounds(request);
            if (completedRounds >= _functionRoundCount)
            {
                yield return new ChatResponseUpdate(ChatRole.Assistant, "done");
                yield break;
            }

            yield return new ChatResponseUpdate(
                ChatRole.Assistant,
                CreateFunctionCallMessage(completedRounds + 1).Contents
            );
        }

        private int GetCompletedRounds(IReadOnlyList<ChatMessage> request) =>
            request.SelectMany(message => message.Contents).OfType<FunctionResultContent>().Count()
            / _functionCallCount;

        private ChatMessage CreateFunctionCallMessage(int round)
        {
            var contents = Enumerable
                .Range(1, _functionCallCount)
                .Select(index => new FunctionCallContent(
                    $"web-search-call-{round}-{index}",
                    "web_search",
                    new Dictionary<string, object?>()
                ))
                .Cast<AIContent>()
                .ToList();
            if (_includeEmptyTextContent)
            {
                contents.Insert(0, new TextContent(string.Empty));
            }

            return new ChatMessage(ChatRole.Assistant, contents);
        }
    }

    private sealed class RecordingResponseChatClient : IChatClient
    {
        public List<List<ChatMessage>> Requests { get; } = [];

        public void Dispose() { }

        public object? GetService(Type serviceType, object? serviceKey = null) =>
            serviceType.IsInstanceOfType(this) ? this : null;

        public Task<ChatResponse> GetResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            CancellationToken cancellationToken = default
        )
        {
            Requests.Add(messages.Select(message => message.Clone()).ToList());
            return Task.FromResult(new ChatResponse(new ChatMessage(ChatRole.Assistant, "done")));
        }

        public async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            [EnumeratorCancellation] CancellationToken cancellationToken = default
        )
        {
            await Task.Yield();
            Requests.Add(messages.Select(message => message.Clone()).ToList());
            yield return new ChatResponseUpdate(ChatRole.Assistant, "done");
        }
    }

    private sealed class MutableChatHistoryProvider : ChatHistoryProvider
    {
        public IReadOnlyList<ChatMessage> Messages { get; set; } = [];

        protected override ValueTask<IEnumerable<ChatMessage>> ProvideChatHistoryAsync(
            InvokingContext context,
            CancellationToken cancellationToken = default
        ) => ValueTask.FromResult<IEnumerable<ChatMessage>>(Messages.Select(static message => message.Clone()));
    }

    private sealed class CountingCompactionStrategy : CompactionStrategy
    {
        public CountingCompactionStrategy()
            : base(CompactionTriggers.Always) { }

        public int InvocationCount { get; private set; }

        protected override ValueTask<bool> CompactCoreAsync(
            CompactionMessageIndex index,
            ILogger logger,
            CancellationToken cancellationToken
        )
        {
            InvocationCount++;
            return ValueTask.FromResult(false);
        }
    }

    private sealed class IllegalShellCallChatClient : IChatClient
    {
        public List<string> ExposedToolNames { get; } = [];

        public void Dispose() { }

        public object? GetService(Type serviceType, object? serviceKey = null) =>
            serviceType.IsInstanceOfType(this) ? this : null;

        public Task<ChatResponse> GetResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            CancellationToken cancellationToken = default
        )
        {
            ExposedToolNames.AddRange(options?.Tools?.Select(static tool => tool.Name) ?? []);
            return Task.FromResult(new ChatResponse(CreateResponse(messages)));
        }

        public async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            [EnumeratorCancellation] CancellationToken cancellationToken = default
        )
        {
            await Task.Yield();
            ExposedToolNames.AddRange(options?.Tools?.Select(static tool => tool.Name) ?? []);
            var response = CreateResponse(messages);
            yield return new ChatResponseUpdate(response.Role, response.Contents);
        }

        private static ChatMessage CreateResponse(IEnumerable<ChatMessage> messages) =>
            messages.SelectMany(static message => message.Contents).OfType<FunctionResultContent>().Any()
                ? new ChatMessage(ChatRole.Assistant, "done")
                : new ChatMessage(
                    ChatRole.Assistant,
                    [
                        new FunctionCallContent(
                            "format-call",
                            "run_shell",
                            new Dictionary<string, object?> { ["command"] = "pnpm fmt" }
                        ),
                    ]
                );
    }

    private sealed class DynamicSkillToolsProvider : AIContextProvider
    {
        protected override ValueTask<AIContext> ProvideAIContextAsync(
            InvokingContext context,
            CancellationToken cancellationToken = default
        ) =>
            ValueTask.FromResult(
                new AIContext
                {
                    Tools =
                    [
                        CreateFunction("load_skill"),
                        CreateFunction("read_skill_resource"),
                        CreateFunction("run_skill_script"),
                    ],
                }
            );

        private static AIFunction CreateFunction(string name) =>
            AIFunctionFactory.Create((Func<string>)(() => name), new AIFunctionFactoryOptions { Name = name });
    }

    private sealed class ApprovalShellCallChatClient : IChatClient
    {
        public void Dispose() { }

        public object? GetService(Type serviceType, object? serviceKey = null) =>
            serviceType.IsInstanceOfType(this) ? this : null;

        public Task<ChatResponse> GetResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            CancellationToken cancellationToken = default
        ) => Task.FromResult(new ChatResponse(CreateResponse(messages)));

        public async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            [EnumeratorCancellation] CancellationToken cancellationToken = default
        )
        {
            await Task.Yield();
            var response = CreateResponse(messages);
            yield return new ChatResponseUpdate(response.Role, response.Contents);
        }

        private static ChatMessage CreateResponse(IEnumerable<ChatMessage> messages) =>
            messages.SelectMany(static message => message.Contents).OfType<FunctionResultContent>().Any()
                ? new ChatMessage(ChatRole.Assistant, "done")
                : new ChatMessage(
                    ChatRole.Assistant,
                    [new FunctionCallContent("format-call", "run_shell", new Dictionary<string, object?>())]
                );
    }

    private sealed class TodoFunctionCallingStubChatClient : IChatClient
    {
        public void Dispose() { }

        public object? GetService(Type serviceType, object? serviceKey = null) =>
            serviceType.IsInstanceOfType(this) ? this : null;

        public Task<ChatResponse> GetResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            CancellationToken cancellationToken = default
        ) => Task.FromResult(new ChatResponse(CreateResponse(messages)));

        public async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            [EnumeratorCancellation] CancellationToken cancellationToken = default
        )
        {
            await Task.Yield();
            var response = CreateResponse(messages);
            yield return new ChatResponseUpdate(response.Role, response.Contents);
        }

        private static ChatMessage CreateResponse(IEnumerable<ChatMessage> messages)
        {
            var latestCallId = messages
                .SelectMany(message => message.Contents)
                .OfType<FunctionResultContent>()
                .LastOrDefault()
                ?.CallId;
            return latestCallId switch
            {
                null => CreateFunctionCall(
                    "todo-add-call",
                    "todos_add",
                    new Dictionary<string, object?>
                    {
                        ["todos"] = JsonSerializer.SerializeToElement(
                            new[]
                            {
                                new { title = "First", description = "first item" },
                                new { title = "Second", description = "second item" },
                            }
                        ),
                    }
                ),
                "todo-add-call" => CreateFunctionCall(
                    "todo-complete-call",
                    "todos_complete",
                    new Dictionary<string, object?>
                    {
                        ["items"] = JsonSerializer.SerializeToElement(new[] { new { id = 1, reason = "finished" } }),
                    }
                ),
                "todo-complete-call" => CreateFunctionCall(
                    "todo-remove-call",
                    "todos_remove",
                    new Dictionary<string, object?> { ["ids"] = JsonSerializer.SerializeToElement(new[] { 2 }) }
                ),
                "todo-remove-call" => CreateFunctionCall(
                    "todo-get-remaining-call",
                    "todos_get_remaining",
                    new Dictionary<string, object?>()
                ),
                "todo-get-remaining-call" => CreateFunctionCall(
                    "todo-get-all-call",
                    "todos_get_all",
                    new Dictionary<string, object?>()
                ),
                "todo-get-all-call" => new ChatMessage(ChatRole.Assistant, "done"),
                _ => throw new InvalidOperationException($"Unexpected call ID '{latestCallId}'."),
            };
        }

        private static ChatMessage CreateFunctionCall(
            string callId,
            string name,
            IDictionary<string, object?> arguments
        ) => new(ChatRole.Assistant, [new FunctionCallContent(callId, name, arguments)]);
    }
}
