using System.ClientModel;
using System.Text.Json;
using Agw.Agents.Execution.Agents.Composition;
using Agw.Agents.Execution.Agents.History;
using Agw.Agents.Execution.Agents.Middleware.ModelInput;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Agents.Tools;
using Agw.Tools.Impl.ToolBlocks.Mode;
using Agw.Tools.Runtime;
using Microsoft.Agents.AI;
using Microsoft.Agents.AI.Compaction;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging.Abstractions;
using OpenAI;
using OpenAI.Responses;

#pragma warning disable SCME0001 // OpenAI 的自定义 JSON 字段使用 JsonPatch。OpenAI's custom JSON fields use JsonPatch.
#pragma warning disable OPENAI001

namespace Agw.Agents.Tests;

public sealed class AgentProviderPromptPipelineTests
{
    [Theory]
    [InlineData(true, "resp_previous", null)]
    [InlineData(false, "resp_previous", null)]
    [InlineData(true, "_agent_local_chat_history", "_agent_local_chat_history")]
    public async Task Responses_RestoredPlanSession_WritesAttachmentBeforeModelRequest(
        bool streaming,
        string savedId,
        string? expectedId
    )
    {
        using var owner = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        var history = fixture.CreateProvider();
        using var mode = new AgentModeProvider(new AgentModeProviderOptions { DefaultMode = "execute" });
        await using var capabilities = AgwAgentTestHost.Capabilities(
            new ToolContribution { ContextAttachmentSources = { new PlanModeAttachmentSource(mode) } }
        );
        var openAi = new OpenAIClient(
            new ApiKeyCredential("local-test"),
            new OpenAIClientOptions { Endpoint = new Uri("http://127.0.0.1:0/") }
        );
        var client = AgentRuntimeFactory.WithLocalResponsesHistory(
            openAi.GetResponsesClient().AsIChatClient("gpt-6.2-sol")
        );
        var agent = HistoryTestFixture.Record(
            client.AsAgwAgent(
                CreateDefinition(history, "gpt-6.2-sol"),
                capabilities,
                NullLoggerFactory.Instance,
                fixture.Services
            ),
            history
        );
        var token = TestContext.Current.CancellationToken;
        var original = await agent.GetService<ChatClientAgent>()!.CreateSessionAsync(savedId, token);
        fixture.SessionState.InitializeSessionState(original, HistoryTestFixture.ContextId, fixture.ProjectId);
        await mode.SetModeAsync(original, "plan", token);
        var snapshot = await agent.SerializeSessionAsync(original, cancellationToken: token);
        var session = await agent.DeserializeSessionAsync(snapshot, cancellationToken: token);
        Assert.Equal("plan", await mode.GetModeAsync(session, token));

        // 在 SDK 构造请求时取消，验证此前的历史写入。
        // Cancel during SDK request construction to check earlier history writes.
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(token);
        var rawOptions = new CreateResponseOptions { StoredOutputEnabled = true };
        var options = new ChatClientAgentRunOptions(
            new ChatOptions
            {
                RawRepresentationFactory = _ =>
                {
                    stop.Cancel();
                    return rawOptions;
                },
            }
        );
        var input = new ChatMessage(ChatRole.User, "continue") { MessageId = Guid.CreateVersion7().ToString("D") };
        await using (var turn = fixture.BeginTurn())
        {
            await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
            {
                if (streaming)
                {
                    await foreach (var _ in agent.RunStreamingAsync([input], session, options, stop.Token)) { }
                }
                else
                    await agent.RunAsync([input], session, options, stop.Token);
            });
            Assert.True(stop.IsCancellationRequested);
            Assert.False(rawOptions.StoredOutputEnabled);
            Assert.Equal(1, turn.Scope.StepIndex);
        }
        Assert.Equal(expectedId, session.GetService<ChatClientAgentSession>()!.ConversationId);
        var messages = await fixture.ReadMessagesAsync();
        Assert.Single(messages, message => message.MessageId == input.MessageId);
        Assert.Single(
            messages,
            message => ContextAttachmentHistory.GetAttachmentType(message) == ContextAttachmentTypes.PlanMode
        );
    }

    [Fact]
    public async Task Responses_FirstLocalHistoryRequest_PromotesDefaultSystemInstructionsThroughMaf()
    {
        using var owner = HistoryTestFixture.EnterUser();
        await using var historyFixture = await HistoryTestFixture.CreateAsync();
        await using var model = new OpenAiResponsesReasoningChatClientTests.ClientFixture("https://api.openai.com/v1");
        var history = historyFixture.CreateProvider();
        var definition = CreateDefinition(history, "gpt-6.2-sol");
        var stableInstructions = AgentRuntimeFactoryUtil.BuildInstructions(definition.SystemPrompt);
        var client = OpenAiResponsesPromptCachingChatClient.Create(
            AgentRuntimeFactory.WithLocalResponsesHistory(model.Client),
            new Uri("https://api.openai.com/v1"),
            definition.ModelId,
            stableInstructions
        );
        await using var capabilities = CreateCapabilities();
        var innerAgent = client.AsAgwAgent(
            definition,
            capabilities,
            NullLoggerFactory.Instance,
            historyFixture.Services
        );
        var agent = HistoryTestFixture.Record(innerAgent, history);
        var agentOptions = agent.GetService<ChatClientAgentOptions>()!;
        Assert.True(agentOptions.ThrowOnChatHistoryProviderConflict);
        Assert.False(agentOptions.ClearOnChatHistoryProviderConflict);
        var session = await historyFixture.CreateSessionAsync(agent);

        await using (historyFixture.BeginTurn())
        {
            await using var updates = agent
                .RunStreamingAsync(
                    [new(ChatRole.User, "question")],
                    session,
                    cancellationToken: TestContext.Current.CancellationToken
                )
                .GetAsyncEnumerator(TestContext.Current.CancellationToken);
            Assert.True(await updates.MoveNextAsync());
        }

        var payload = Assert.Single(model.Handler.Requests);
        Assert.False(payload.GetProperty("store").GetBoolean());
        Assert.Equal("developer", payload.GetProperty("input")[0].GetProperty("role").GetString());
        Assert.Equal(
            stableInstructions,
            payload.GetProperty("input")[0].GetProperty("content")[0].GetProperty("text").GetString()
        );
        Assert.False(payload.TryGetProperty("instructions", out _));
    }

    [Fact]
    public async Task ChatCompletions_FirstLocalHistoryRequest_SortsToolsAndSerializesStableKeyThroughMaf()
    {
        const string endpoint = "https://api.openai.com/v1";
        using var owner = HistoryTestFixture.EnterUser();
        await using var historyFixture = await HistoryTestFixture.CreateAsync();
        await using var model = new OpenAiReasoningChatClientTests.ClientFixture(
            endpoint,
            AgentRuntimeFactoryUtil.BuildInstructions(null)
        );
        model.Handler.CompleteAfterTools = true;
        var history = historyFixture.CreateProvider();
        var definition = CreateDefinition(history, "gpt-5.5");
        await using var capabilities = CreateCapabilities(
            AIFunctionFactory.Create((Func<string>)(() => "zeta"), "zeta"),
            AIFunctionFactory.Create((Func<string>)(() => "lookup"), "lookup")
        );
        var innerAgent = model.Client.AsAgwAgent(
            definition,
            capabilities,
            NullLoggerFactory.Instance,
            historyFixture.Services
        );
        var agent = HistoryTestFixture.Record(innerAgent, history);
        var session = await historyFixture.CreateSessionAsync(agent);

        await using (historyFixture.BeginTurn())
        {
            await agent.RunAsync(
                [new(ChatRole.User, "question")],
                session,
                cancellationToken: TestContext.Current.CancellationToken
            );
        }

        Assert.Equal(2, model.Handler.Requests.Count);
        var firstPayload = model.Handler.Requests[0];
        Assert.Equal("system", firstPayload.GetProperty("messages")[0].GetProperty("role").GetString());
        Assert.Equal(
            "You are a helpful agent.",
            firstPayload.GetProperty("messages")[0].GetProperty("content").GetString()
        );
        Assert.Equal(
            new[] { "lookup", "zeta" },
            firstPayload
                .GetProperty("tools")
                .EnumerateArray()
                .Select(tool => tool.GetProperty("function").GetProperty("name").GetString())
        );
        Assert.False(string.IsNullOrEmpty(firstPayload.GetProperty("prompt_cache_key").GetString()));
        Assert.Equal(
            firstPayload.GetProperty("prompt_cache_key").GetString(),
            model.Handler.Requests[1].GetProperty("prompt_cache_key").GetString()
        );
    }

    [Theory]
    [InlineData(ReasoningEffort.None, "none", "https://api.openai.com/v1")]
    [InlineData(ReasoningEffort.None, "none", "https://api.deepseek.com/v1")]
    [InlineData(ReasoningEffort.Low, "low", "https://api.openai.com/v1")]
    [InlineData(ReasoningEffort.Low, "low", "https://api.deepseek.com/v1")]
    [InlineData(ReasoningEffort.Medium, "medium", "https://api.openai.com/v1")]
    [InlineData(ReasoningEffort.Medium, "medium", "https://api.deepseek.com/v1")]
    [InlineData(ReasoningEffort.High, "high", "https://api.openai.com/v1")]
    [InlineData(ReasoningEffort.High, "high", "https://api.deepseek.com/v1")]
    [InlineData(ReasoningEffort.ExtraHigh, "xhigh", "https://api.openai.com/v1")]
    [InlineData(ReasoningEffort.ExtraHigh, "xhigh", "https://api.deepseek.com/v1")]
    public async Task ChatCompletions_ReasoningEffort_SendsReasoningEffort(
        ReasoningEffort effort,
        string expectedEffort,
        string endpoint
    )
    {
        var requests = await RunChatCompletionsAsync(endpoint, effort);

        Assert.Equal(2, requests.Length);
        foreach (var request in requests)
        {
            Assert.Equal(expectedEffort, request.GetProperty("reasoning_effort").GetString());
        }
    }

    [Fact]
    public async Task ChatCompletions_WithoutReasoningEffort_OmitsReasoningEffort()
    {
        var requests = await RunChatCompletionsAsync("https://api.openai.com/v1", null);

        Assert.Equal(2, requests.Length);
        Assert.All(requests, request => Assert.False(request.TryGetProperty("reasoning_effort", out _)));
    }

    [Theory]
    [InlineData(ReasoningEffort.None, "none")]
    [InlineData(ReasoningEffort.Low, "low")]
    [InlineData(ReasoningEffort.Medium, "medium")]
    [InlineData(ReasoningEffort.High, "high")]
    [InlineData(ReasoningEffort.ExtraHigh, "xhigh")]
    public async Task Responses_ReasoningEffort_SendsReasoningEffort(ReasoningEffort effort, string expectedEffort)
    {
        var requests = await RunResponsesAsync(effort);

        Assert.Equal(2, requests.Length);
        foreach (var request in requests)
        {
            var reasoning = request.GetProperty("reasoning");
            Assert.Equal(expectedEffort, reasoning.GetProperty("effort").GetString());
            Assert.False(reasoning.TryGetProperty("summary", out _));
        }
    }

    [Fact]
    public async Task Responses_WithoutReasoningEffort_OmitsReasoningEffort()
    {
        var requests = await RunResponsesAsync(null);

        Assert.Equal(2, requests.Length);
        Assert.All(requests, request => Assert.False(request.TryGetProperty("reasoning", out _)));
    }

    private static async Task<JsonElement[]> RunChatCompletionsAsync(string endpoint, ReasoningEffort? effort)
    {
        using var owner = HistoryTestFixture.EnterUser();
        await using var historyFixture = await HistoryTestFixture.CreateAsync();
        var history = historyFixture.CreateProvider();
        var definition = CreateDefinition(history, "gpt-5.5", effort);
        await using var model = new OpenAiReasoningChatClientTests.ClientFixture(
            endpoint,
            AgentRuntimeFactoryUtil.BuildInstructions(definition.SystemPrompt),
            definition.ModelId
        );
        model.Handler.CompleteAfterTools = true;
        await RunAgentWithToolsAsync(historyFixture, history, definition, model.Client);

        return model.Handler.Requests.ToArray();
    }

    private static async Task<JsonElement[]> RunResponsesAsync(ReasoningEffort? effort)
    {
        const string endpoint = "https://api.openai.com/v1";
        using var owner = HistoryTestFixture.EnterUser();
        await using var historyFixture = await HistoryTestFixture.CreateAsync();
        var history = historyFixture.CreateProvider();
        var definition = CreateDefinition(history, "gpt-6.2-sol", effort);
        await using var model = new OpenAiResponsesReasoningChatClientTests.ClientFixture(endpoint, definition.ModelId);
        model.Handler.CompleteAfterTools = true;
        var client = OpenAiResponsesPromptCachingChatClient.Create(
            AgentRuntimeFactory.WithLocalResponsesHistory(model.Client),
            new Uri(endpoint),
            definition.ModelId,
            AgentRuntimeFactoryUtil.BuildInstructions(definition.SystemPrompt)
        );
        await RunAgentWithToolsAsync(historyFixture, history, definition, client);

        Assert.All(
            model.Handler.Requests,
            request =>
            {
                Assert.False(request.GetProperty("store").GetBoolean());
                Assert.False(request.TryGetProperty("previous_response_id", out _));
            }
        );
        return model.Handler.Requests.ToArray();
    }

    private static async Task RunAgentWithToolsAsync(
        HistoryTestFixture historyFixture,
        AgwChatHistoryProvider history,
        ResolvedAgentDefinition definition,
        IChatClient client
    )
    {
        await using var capabilities = CreateCapabilities(AIFunctionFactory.Create(() => "tool result", "lookup"));
        var innerAgent = client.AsAgwAgent(
            definition,
            capabilities,
            NullLoggerFactory.Instance,
            historyFixture.Services
        );
        var agent = HistoryTestFixture.Record(innerAgent, history);
        var session = await historyFixture.CreateSessionAsync(agent);

        await using (var turn = historyFixture.BeginTurn())
        {
            await agent.RunAsync(
                [new(ChatRole.User, "question")],
                session,
                cancellationToken: TestContext.Current.CancellationToken
            );
            Assert.Equal(2, turn.Scope.StepIndex);
        }
    }

    private static ResolvedAgentDefinition CreateDefinition(
        AgwChatHistoryProvider history,
        string modelId,
        ReasoningEffort? effort = null
    ) =>
        new()
        {
            Id = "test-agent",
            Name = "Test Agent",
            ModelId = modelId,
            ReasoningEffort = effort,
            SystemPrompt = null,
            CaptureMessageContent = true,
            ChatHistoryProvider = history,
            CompactionProvider = new CompactionProvider(
                new ContextWindowCompactionStrategy(100_000, 10_000),
                stateKey: "prompt-pipeline"
            ),
        };

    private static AgentCapabilityComposition CreateCapabilities(params AITool[] tools) =>
        AgwAgentTestHost.Capabilities(tools: tools);
}
