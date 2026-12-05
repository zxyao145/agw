using System.Text.Json;
using Agw.Agents.Contracts.Messages;
using Agw.Agents.Execution.Diagnostics;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Tests;

public sealed class GenAIMessageSerializerTests
{
    [Fact]
    public void Serialize_TextToolCallAndResult_WritesGenAIParts()
    {
        var json = GenAIMessageSerializer.Serialize([
            new ChatMessage(ChatRole.User, "hello"),
            new ChatMessage(
                ChatRole.Assistant,
                [new FunctionCallContent("call-1", "lookup", new Dictionary<string, object?> { ["id"] = 1 })]
            ),
            new ChatMessage(ChatRole.Tool, [new FunctionResultContent("call-1", "found")]),
        ]);

        using var document = JsonDocument.Parse(json);
        var messages = document.RootElement.EnumerateArray().ToArray();
        Assert.Equal("user", messages[0].GetProperty("role").GetString());
        var text = messages[0].GetProperty("parts")[0];
        Assert.Equal("text", text.GetProperty("type").GetString());
        Assert.Equal("hello", text.GetProperty("content").GetString());
        var call = messages[1].GetProperty("parts")[0];
        Assert.Equal("tool_call", call.GetProperty("type").GetString());
        Assert.Equal("call-1", call.GetProperty("id").GetString());
        Assert.Equal("lookup", call.GetProperty("name").GetString());
        Assert.Equal(1, call.GetProperty("arguments").GetProperty("id").GetInt32());
        Assert.Equal("tool", messages[2].GetProperty("role").GetString());
        var result = messages[2].GetProperty("parts")[0];
        Assert.Equal("tool_call_response", result.GetProperty("type").GetString());
        Assert.Equal("call-1", result.GetProperty("id").GetString());
        Assert.Equal("found", result.GetProperty("response").GetString());
    }

    [Fact]
    public void Serialize_ReasoningAndUnknownContent_WritesReasoningAndTypeName()
    {
        var json = GenAIMessageSerializer.Serialize([
            new ChatMessage(
                ChatRole.Assistant,
                [new TextReasoningContent("thinking"), new UsageContent(new UsageDetails { InputTokenCount = 3 })]
            ),
        ]);

        using var document = JsonDocument.Parse(json);
        var parts = document.RootElement[0].GetProperty("parts");
        Assert.Equal("reasoning", parts[0].GetProperty("type").GetString());
        Assert.Equal("thinking", parts[0].GetProperty("content").GetString());
        Assert.Equal(nameof(UsageContent), parts[1].GetProperty("type").GetString());
        Assert.Single(parts[1].EnumerateObject());
    }

    [Fact]
    public void Serialize_UserInputWithDataContent_WritesNameAndMediaTypeOnly()
    {
        var bytes = new byte[] { 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a };
        var input = new AgwUserInput
        {
            Contents =
            [
                new AgwTextContent { Content = "see image" },
                new AgwDataContent(bytes, "image/png") { Name = "a.png" },
            ],
        };

        var json = GenAIMessageSerializer.Serialize(input);

        using var document = JsonDocument.Parse(json);
        var message = Assert.Single(document.RootElement.EnumerateArray());
        Assert.Equal("user", message.GetProperty("role").GetString());
        var parts = message.GetProperty("parts");
        Assert.Equal("see image", parts[0].GetProperty("content").GetString());
        var file = parts[1];
        Assert.Equal(["type", "name", "media_type"], file.EnumerateObject().Select(property => property.Name));
        Assert.Equal("file", file.GetProperty("type").GetString());
        Assert.Equal("a.png", file.GetProperty("name").GetString());
        Assert.Equal("image/png", file.GetProperty("media_type").GetString());
        Assert.DoesNotContain(Convert.ToBase64String(bytes), json);
    }
}
