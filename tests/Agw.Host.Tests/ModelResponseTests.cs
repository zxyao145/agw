using System.Security.Claims;
using System.Text.Json;
using Agw.Agents.Contracts.Execution;
using Agw.Auth.Contracts;
using Agw.Files.Abstracts;
using Agw.Providers.Application;
using Agw.Providers.Contracts;
using Agw.Providers.Contracts.Manager;
using Agw.Providers.Controllers;
using Agw.Shared.Exceptions;
using Agw.Tests;
using Bens.Results;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Agw.Host.Tests;

public sealed class ModelResponseTests
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        AllowOutOfOrderMetadataProperties = true,
    };

    private const string Png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

    public static bool OllamaEnabled => IsolatedTestConnections.OllamaModel is not null;

    [Fact]
    public async Task ResolveModelProviderIdAsync_ProviderAndName_RequireOneOwnedBinding()
    {
        var token = TestContext.Current.CancellationToken;
        using var user = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], "Test"))
        );
        await using var host = await ModuleCompositionTestHost.CreateAsync();
        await using var scope = host.Services.CreateAsyncScope();
        var services = scope.ServiceProvider;
        var providers = services.GetRequiredService<IProviderAppService>();
        var relations = services.GetRequiredService<IModelProviderAppService>();
        var provider = await providers.CreateAsync(
            new ProviderCreateRequest(
                "Local",
                ProviderType.OllamaNative,
                null,
                "http://127.0.0.1:11434",
                [],
                ["alpha", "beta"]
            ),
            token
        );
        var binding = Assert.Single(
            await relations.ListAsync(providerId: provider.Id),
            item => item.Model!.Name == "alpha"
        );
        Assert.Equal(binding.Id, await relations.ResolveModelProviderIdAsync(provider.Id, "alpha", token));

        async Task<int> FailureCode(Guid providerId, string model)
        {
            var error = await Assert.ThrowsAsync<AgwException>(() =>
                relations.ResolveModelProviderIdAsync(providerId, model, token)
            );
            return error.Code;
        }

        Assert.Equal(ErrorCodes.InvalidParam.Code, await FailureCode(Guid.Empty, "alpha"));
        Assert.Equal(ErrorCodes.InvalidParam.Code, await FailureCode(provider.Id, " "));
        Assert.Equal(ErrorCodes.ResourceNotFound.Code, await FailureCode(provider.Id, "missing"));
        Assert.Equal(ErrorCodes.ResourceNotFound.Code, await FailureCode(Guid.CreateVersion7(), "alpha"));
        using (
            UserInfoUtil.Push(
                new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "other")], "Test"))
            )
        )
        {
            Assert.Equal(ErrorCodes.ResourceNotFound.Code, await FailureCode(provider.Id, "alpha"));
        }

        await relations.CreateAsync(new ModelProviderCreateRequest(binding.ModelId, provider.Id, 0, 0, 0, 0, 0), token);
        Assert.Equal(ErrorCodes.InvalidParam.Code, await FailureCode(provider.Id, "alpha"));
    }

    [Fact(SkipUnless = nameof(OllamaEnabled), Skip = "Set Model in .scratch/ollama-tests.json for local Ollama.")]
    public async Task GenerateAsync_LocalOllama_ReturnsStructuredResponseAndPlainCommitMessage()
    {
        var token = TestContext.Current.CancellationToken;
        var identity = new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], "Test");
        using var user = UserInfoUtil.Push(new ClaimsPrincipal(identity));
        await using var host = await ModuleCompositionTestHost.CreateAsync();
        await using var scope = host.Services.CreateAsyncScope();
        var services = scope.ServiceProvider;
        var model = IsolatedTestConnections.OllamaModel!;
        var provider = await services
            .GetRequiredService<IProviderAppService>()
            .CreateAsync(
                new ProviderCreateRequest(
                    "Ollama",
                    ProviderType.OllamaNative,
                    null,
                    "http://127.0.0.1:11434",
                    [],
                    [model]
                ),
                token
            );
        var relations = services.GetRequiredService<IModelProviderAppService>();
        var id = Assert.Single(await relations.ListAsync(providerId: provider.Id)).Id;
        var request = new ModelResponseRequest
        {
            ProviderId = provider.Id,
            Model = model,
            Input = [new ModelInputMessage { Role = "user", Content = [new ModelInputText("Say hello.")] }],
        };

        var result = await new ModelProvidersController(relations).CreateResponseAsync(
            request,
            services.GetRequiredService<IModelResponseGenerator>(),
            token
        );
        var response = Assert.IsAssignableFrom<IApiResult<ModelResponse>>(result).Data;
        Assert.NotNull(response);
        Assert.Equal(model, response.Model);
        Assert.Contains(response.Output, item => item is ModelOutputMessage { Content.Count: > 0 });

        const string diff = """
            diff --git a/README.md b/README.md
            --- a/README.md
            +++ b/README.md
            @@ -1 +1 @@
            -Helo
            +Hello
            """;
        var commit = await services
            .GetRequiredService<IRepositoryCommitMessageGenerator>()
            .GenerateAsync(id, diff, null, token);
        Assert.False(string.IsNullOrWhiteSpace(commit));
        Assert.Equal(commit.Trim(), commit);
    }

    [Fact]
    public void ToChatMessages_TextInput_PreservesInstructionsAndWhitespace()
    {
        var request = ReadRequest("\"  hello  \"");

        var messages = request.ToChatMessages();

        Assert.Equal(2, messages.Count);
        Assert.Equal(ChatRole.System, messages[0].Role);
        Assert.Equal("Translate", messages[0].Text);
        Assert.Equal(ChatRole.User, messages[1].Role);
        Assert.Equal("  hello  ", messages[1].Text);
        Assert.Equal(128, request.MaxOutputTokens);
    }

    [Fact]
    public void ToChatMessages_MixedInput_PreservesRolesAndContentOrder()
    {
        var request = ReadRequest(
            $$"""
            [
              { "role": "assistant", "content": "Hello" },
              { "type": "message", "role": "user", "content": [
                { "text": "Describe", "type": "input_text" },
                { "type": "input_image", "image_url": "https://example.com/photo" },
                { "type": "input_image", "image_url": "data:image/png;base64,{{Png}}" }
              ] }
            ]
            """
        );

        var messages = request.ToChatMessages();

        Assert.Equal([ChatRole.System, ChatRole.Assistant, ChatRole.User], messages.Select(message => message.Role));
        Assert.Equal("Hello", messages[1].Text);
        Assert.Collection(
            messages[2].Contents,
            part => Assert.Equal("Describe", Assert.IsType<TextContent>(part).Text),
            part => Assert.Equal("https://example.com/photo", Assert.IsType<UriContent>(part).Uri.AbsoluteUri),
            part => Assert.Equal(Convert.FromBase64String(Png), Assert.IsType<DataContent>(part).Data.ToArray())
        );
    }

    [Theory]
    [InlineData("\" \"")]
    [InlineData("[]")]
    [InlineData("[null]")]
    [InlineData("""[{"role":"tool","content":"Hello"}]""")]
    [InlineData("""[{"role":"user","content":[]}]""")]
    [InlineData("""[{"role":"user","content":[null]}]""")]
    [InlineData("""[{"role":"user","content":[{"type":"input_text","text":" "}]}]""")]
    [InlineData("""[{"role":"user","content":[{"type":"input_image","image_url":"file:///image.png"}]}]""")]
    [InlineData("""[{"role":"user","content":[{"type":"input_image","image_url":"data:image/png;base64,!"}]}]""")]
    public void ToChatMessages_InvalidInput_RejectsRequest(string input)
    {
        var request = ReadRequest(input);
        var error = Assert.Throws<AgwException>(() => request.ToChatMessages());
        Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
    }

    [Fact]
    public void ReadRequest_MissingContentType_RejectsRequest()
    {
        const string input = """[{"role":"user","content":[{"text":"hello"}]}]""";
        var error = Assert.Throws<AgwException>(() => ReadRequest(input));
        Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
    }

    [Fact]
    public void FromChatResponse_MixedOutput_SerializesOrderedItemsAndUsage()
    {
        var image = new DataContent(Convert.FromBase64String(Png), "image/png");
        var message = new ChatMessage(
            ChatRole.Assistant,
            [
                new TextReasoningContent("private"),
                new TextContent("one"),
                new TextContent("two"),
                image,
                new TextContent("three"),
            ]
        )
        {
            MessageId = "msg_1",
        };
        var response = new ChatResponse(message)
        {
            ResponseId = "resp_1",
            ModelId = "model-a",
            Usage = new UsageDetails
            {
                InputTokenCount = 2,
                OutputTokenCount = 3,
                TotalTokenCount = 5,
            },
        };

        var data = JsonSerializer.SerializeToElement(ModelResponse.FromChatResponse(response), Json);

        Assert.Equal("response", data.GetProperty("object").GetString());
        Assert.Equal("resp_1", data.GetProperty("id").GetString());
        Assert.Equal("model-a", data.GetProperty("model").GetString());
        Assert.Equal("completed", data.GetProperty("status").GetString());
        Assert.Equal(5, data.GetProperty("usage").GetProperty("total_tokens").GetInt64());
        var output = data.GetProperty("output");
        Assert.Equal(3, output.GetArrayLength());
        Assert.Equal("msg_1", output[0].GetProperty("id").GetString());
        Assert.Equal("message", output[0].GetProperty("type").GetString());
        Assert.Equal("assistant", output[0].GetProperty("role").GetString());
        var content = output[0].GetProperty("content");
        Assert.Equal("output_text", content[0].GetProperty("type").GetString());
        Assert.Equal(["one", "two"], content.EnumerateArray().Select(part => part.GetProperty("text").GetString()));
        Assert.Equal("image_generation_call", output[1].GetProperty("type").GetString());
        Assert.Equal(Png, output[1].GetProperty("result").GetString());
        Assert.Equal("three", output[2].GetProperty("content")[0].GetProperty("text").GetString());
        Assert.NotEqual("msg_1", output[2].GetProperty("id").GetString());
    }

    [Fact]
    public void FromChatResponse_TokenLimit_ReportsPartialOutput()
    {
        var response = new ChatResponse(new ChatMessage(ChatRole.Assistant, "partial"))
        {
            FinishReason = ChatFinishReason.Length,
        };

        var data = ModelResponse.FromChatResponse(response);

        Assert.Equal("incomplete", data.Status);
        Assert.Equal("max_output_tokens", data.IncompleteDetails?.Reason);
        Assert.Equal("incomplete", Assert.Single(data.Output).Status);
        Assert.Null(data.Usage);
    }

    [Fact]
    public void FromChatResponse_ImageToolResult_ReturnsImageWithoutRequiringText()
    {
        var toolResult = new ImageGenerationToolResultContent("ig_1")
        {
            Outputs = [new DataContent(Convert.FromBase64String(Png), "image/png")],
        };
        var response = new ChatResponse(new ChatMessage(ChatRole.Tool, [toolResult]));

        var data = ModelResponse.FromChatResponse(response);

        var image = Assert.IsType<ModelImageGenerationCall>(Assert.Single(data.Output));
        Assert.Equal("ig_1", image.Id);
        Assert.Equal(Png, Convert.ToBase64String(image.Result.Span));
    }

    [Fact]
    public void FromChatResponse_NoVisibleOutput_RejectsEmptyResponse()
    {
        var message = new ChatMessage(ChatRole.Assistant, [new TextReasoningContent("private"), new TextContent(" ")]);
        var error = Assert.Throws<AgwException>(() => ModelResponse.FromChatResponse(new ChatResponse(message)));
        Assert.Equal(ErrorCodes.AgentReturnedNoResult.Code, error.Code);
    }

    private static ModelResponseRequest ReadRequest(string input) =>
        JsonSerializer.Deserialize<ModelResponseRequest>(
            $$"""
            {
              "provider_id": "{{Guid.CreateVersion7()}}",
              "model": "test-model",
              "instructions": "Translate",
              "input": {{input}},
              "max_output_tokens": 128
            }
            """,
            Json
        )!;
}
