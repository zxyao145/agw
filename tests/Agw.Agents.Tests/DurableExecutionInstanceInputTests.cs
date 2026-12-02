using System.Text.Json;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Shared.Exceptions;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Tests;

public sealed class DurableExecutionInstanceInputTests
{
    [Fact]
    public void Matches_ReplayedMessagesWithNewIdsAndTimestamps_ComparesMessageContent()
    {
        var original = DurableExecutionInstanceInput.Create(
            [
                new ChatMessage(ChatRole.User, "original")
                {
                    MessageId = "initial",
                    CreatedAt = DateTimeOffset.UnixEpoch,
                },
            ],
            null
        );
        var replay = DurableExecutionInstanceInput.Create(
            [
                new ChatMessage(ChatRole.User, "original")
                {
                    MessageId = "replay",
                    CreatedAt = DateTimeOffset.UnixEpoch.AddMinutes(1),
                },
            ],
            null
        );
        var different = DurableExecutionInstanceInput.Create([new ChatMessage(ChatRole.User, "different")], null);

        Assert.True(original.Matches(replay));
        Assert.False(original.Matches(different));
    }

    [Fact]
    public void CreateHostOptions_SavedHandoffTool_RestoresInstructionsAndDeclaration()
    {
        const string instructions = "Hand off to the reviewer after drafting.";
        const string toolName = "handoff_to_reviewer";
        const string description = "Send the draft to the reviewer.";
        using var schema = JsonDocument.Parse(
            """{"type":"object","properties":{"draft":{"type":"string"}},"required":["draft"]}"""
        );
        var options = new ChatClientAgentRunOptions(
            new ChatOptions
            {
                Instructions = instructions,
                Tools = [AIFunctionFactory.CreateDeclaration(toolName, description, schema.RootElement)],
            }
        );
        var original = DurableExecutionInstanceInput.Create([], options);
        var restored = DurableExecutionJson.DeserializeRequired<DurableExecutionInstanceInput>(
            DurableExecutionJson.Serialize(original),
            "node input"
        );

        var hostOptions = Assert.IsType<ChatClientAgentRunOptions>(restored.CreateHostOptions()).ChatOptions;
        Assert.Equal(instructions, hostOptions.Instructions);
        var tool = Assert.IsAssignableFrom<AIFunctionDeclaration>(Assert.Single(hostOptions.Tools!));
        Assert.IsNotAssignableFrom<AIFunction>(tool);
        Assert.Equal(toolName, tool.Name);
        Assert.Equal(description, tool.Description);
        Assert.Equal(schema.RootElement.GetRawText(), tool.JsonSchema.GetRawText());
    }

    [Fact]
    public void Create_CallableHostTool_ThrowsExecutionError()
    {
        var options = new ChatClientAgentRunOptions(
            new ChatOptions { Tools = [AIFunctionFactory.Create(() => "draft", name: "handoff_to_reviewer")] }
        );

        var error = Assert.Throws<AgwException>(() => DurableExecutionInstanceInput.Create([], options));

        Assert.Equal(ErrorCodes.AgentExecutionFailed.Code, error.Code);
    }
}
