using System.Text.Json;
using Agw.Agents.Execution.Agents.Middleware.ModelInput;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Providers.Contracts;
using Agw.Shared.Data.Entities.Agents;
using Anthropic;
using Anthropic.Core;
using Anthropic.Exceptions;
using Anthropic.Models.Messages;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Tests;

public sealed class AnthropicThinkingChatClientTests
{
    [Theory]
    [InlineData(ReasoningEffort.Low, "low", false)]
    [InlineData(ReasoningEffort.Low, "low", true)]
    [InlineData(ReasoningEffort.Medium, "medium", false)]
    [InlineData(ReasoningEffort.Medium, "medium", true)]
    [InlineData(ReasoningEffort.High, "high", false)]
    [InlineData(ReasoningEffort.High, "high", true)]
    [InlineData(ReasoningEffort.ExtraHigh, "xhigh", false)]
    [InlineData(ReasoningEffort.ExtraHigh, "xhigh", true)]
    public async Task GetResponse_ReasoningEffort_WritesAdaptiveThinkingAndEffort(
        ReasoningEffort effort,
        string expectedEffort,
        bool streaming
    )
    {
        var body = await CaptureRequestAsync(
            new ChatOptions { Reasoning = new ReasoningOptions { Effort = effort } },
            streaming
        );

        Assert.Equal("adaptive", body.GetProperty("thinking").GetProperty("type").GetString());
        Assert.Equal(expectedEffort, body.GetProperty("output_config").GetProperty("effort").GetString());
        Assert.Equal("ephemeral", body.GetProperty("cache_control").GetProperty("type").GetString());
    }

    [Fact]
    public async Task GetResponse_ReasoningEffortNone_WritesDisabledThinkingWithoutEffort()
    {
        var body = await CaptureRequestAsync(
            new ChatOptions { Reasoning = new ReasoningOptions { Effort = ReasoningEffort.None } },
            streaming: false
        );

        Assert.Equal("disabled", body.GetProperty("thinking").GetProperty("type").GetString());
        Assert.False(body.TryGetProperty("output_config", out _));
    }

    [Fact]
    public async Task GetResponse_WithoutReasoning_SendsNoThinkingFields()
    {
        var body = await CaptureRequestAsync(new ChatOptions(), streaming: false);

        Assert.False(body.TryGetProperty("thinking", out _));
        Assert.False(body.TryGetProperty("output_config", out _));
    }

    [Fact]
    public async Task GetResponse_ReasoningEffortWithResponseFormat_KeepsFormatAndEffort()
    {
        var agent = new Agent
        {
            Name = "schema-agent",
            ResponseSchema = """{"type":"object","properties":{"answer":{"type":"string"}},"required":[]}""",
        };
        var body = await CaptureRequestAsync(
            new ChatOptions
            {
                Reasoning = new ReasoningOptions { Effort = ReasoningEffort.High },
                ResponseFormat = AgentResponseSchemaFormat.Create(agent, ProviderType.Anthropic),
            },
            streaming: false
        );

        var outputConfig = body.GetProperty("output_config");
        Assert.Equal("high", outputConfig.GetProperty("effort").GetString());
        Assert.Equal("json_schema", outputConfig.GetProperty("format").GetProperty("type").GetString());
    }

    [Fact]
    public async Task GetResponse_RawThinkingSupplied_KeepsRawThinking()
    {
        var body = await CaptureRequestAsync(
            new ChatOptions
            {
                Reasoning = new ReasoningOptions { Effort = ReasoningEffort.High },
                RawRepresentationFactory = _ => new MessageCreateParams
                {
                    MaxTokens = 2048,
                    Messages = [],
                    Model = "raw-model",
                    Thinking = new ThinkingConfigEnabled { BudgetTokens = 2048 },
                },
            },
            streaming: false
        );

        Assert.Equal("raw-model", body.GetProperty("model").GetString());
        Assert.Equal("enabled", body.GetProperty("thinking").GetProperty("type").GetString());
        Assert.Equal(2048, body.GetProperty("thinking").GetProperty("budget_tokens").GetInt32());
        Assert.False(body.TryGetProperty("output_config", out _));
    }

    private static async Task<JsonElement> CaptureRequestAsync(ChatOptions? options, bool streaming)
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var server = await AnthropicPromptCachingTests.LocalAnthropicServer.StartAsync(cancellationToken);
        await using var services = new ServiceCollection().AddHttpClient().BuildServiceProvider();
        var endpoint = $"{server.Address}/gateway/anthropic";
        var sdkClient = new AnthropicClient(
            new ClientOptions
            {
                ApiKey = "local-test-key",
                BaseUrl = endpoint,
                HttpClient = services.GetRequiredService<IHttpClientFactory>().CreateClient(),
            }
        );
        using var client = AnthropicPromptCachingChatClient.Create(sdkClient, "test-model");

        var exception = await Record.ExceptionAsync(async () =>
        {
            if (streaming)
            {
                await client
                    .GetStreamingResponseAsync([new(ChatRole.User, "question")], options, cancellationToken)
                    .ToChatResponseAsync(cancellationToken: cancellationToken);
            }
            else
            {
                await client.GetResponseAsync([new(ChatRole.User, "question")], options, cancellationToken);
            }
        });

        Assert.IsType<AnthropicBadRequestException>(exception);
        using var request = await server.Request;
        return request.RootElement.Clone();
    }
}
