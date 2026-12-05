using Agw.Agents.Execution.Agents.ExternalAgents.A2A;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Agents.Turns;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Tests;

public sealed class AgentRuntimeModeTests
{
    [Theory]
    [InlineData("plan")]
    [InlineData("execute")]
    public void CreateModeStatusMessage_CreatesHiddenPersistedSnapshot(string mode)
    {
        var message = AgentRuntimeFactory.CreateModeStatusMessage(mode);

        Assert.Equal(ChatRole.System, message.Role);
        Assert.Equal("tools", message.AuthorName);
        Assert.False(string.IsNullOrWhiteSpace(message.MessageId));
        Assert.Equal(string.Empty, Assert.IsType<TextContent>(Assert.Single(message.Contents)).Text);
        Assert.NotNull(message.AdditionalProperties);
        Assert.Equal(AgwMessageTypes.ToolModeStatus, message.AdditionalProperties["type"]);
        Assert.Equal(mode, message.AdditionalProperties["mode"]);
        Assert.Equal("control", message.AdditionalProperties["presentation"]);
    }

    [Fact]
    public async Task AgentExecutionRunner_CreateModeStatusMessageAsync_UsesCurrentSessionMode()
    {
        using var provider = new AgentModeProvider(new AgentModeProviderOptions { DefaultMode = "execute" });
        var session = new A2ARemoteAgentSession();
        await provider.SetModeAsync(session, "plan", TestContext.Current.CancellationToken);
        var agentId = Guid.CreateVersion7();
        var agentflowId = Guid.CreateVersion7();

        var message = await AgentExecutionRunner.CreateModeStatusMessageAsync(
            provider,
            session,
            agentId,
            agentflowId,
            "flow/coder",
            TestContext.Current.CancellationToken
        );

        Assert.Equal("mode-status", message.AdditionalProperties!["type"]);
        Assert.Equal(agentId.ToString("D"), message.AdditionalProperties["agentId"]);
        Assert.Equal(agentflowId.ToString("D"), message.AdditionalProperties["agentflowId"]);
        Assert.Equal("flow/coder", message.AdditionalProperties["nodePath"]);
        Assert.Equal("plan", message.AdditionalProperties["mode"]);
        Assert.Equal(false, message.AdditionalProperties["pending"]);
    }
}
