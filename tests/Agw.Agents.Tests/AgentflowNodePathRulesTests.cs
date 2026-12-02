using Agw.Agents.Definitions.Domain.Rules;

namespace Agw.Agents.Tests;

public class AgentflowNodePathRulesTests
{
    [Fact]
    public void NodePath_NodeIdWithSlash_DiffersFromNestedPath()
    {
        var rootAgentflowId = Guid.CreateVersion7();
        var directPath = AgentflowNodePathRules.Append(null, "left/coding");
        var nestedPath = AgentflowNodePathRules.Append(AgentflowNodePathRules.Append(null, "left"), "coding");

        Assert.Equal("left%2Fcoding", directPath);
        Assert.Equal("left/coding", nestedPath);
        Assert.NotEqual(
            AgentflowNodePathRules.SessionKey(rootAgentflowId, directPath),
            AgentflowNodePathRules.SessionKey(rootAgentflowId, nestedPath)
        );
        Assert.NotEqual(
            AgentflowNodePathRules.HistoryScope(rootAgentflowId, directPath),
            AgentflowNodePathRules.HistoryScope(rootAgentflowId, nestedPath)
        );
    }

    [Fact]
    public void NodePath_EncodedSegments_RoundTrip()
    {
        var nodePath = AgentflowNodePathRules.Append(
            AgentflowNodePathRules.Append(AgentflowNodePathRules.Append(null, "a%2Fb"), "x/y"),
            "m.n"
        );

        Assert.Equal(["a%2Fb", "x/y", "m.n"], AgentflowNodePathRules.DecodeSegments(nodePath));
    }

    [Fact]
    public void NodeSessionKey_SameSubflowReferencedTwice_DistinctKeys()
    {
        var rootAgentflowId = Guid.CreateVersion7();
        var leftPath = AgentflowNodePathRules.Append(AgentflowNodePathRules.Append(null, "left"), "coding");
        var rightPath = AgentflowNodePathRules.Append(AgentflowNodePathRules.Append(null, "right"), "coding");

        Assert.NotEqual(
            AgentflowNodePathRules.SessionKey(rootAgentflowId, leftPath),
            AgentflowNodePathRules.SessionKey(rootAgentflowId, rightPath)
        );
    }

    [Fact]
    public void NodeSessionKey_LongPath_FitsColumnLength()
    {
        var rootAgentflowId = Guid.CreateVersion7();
        var nodePath = string.Join(
            '/',
            Enumerable.Range(0, 20).Select(index => new string((char)('a' + index % 26), 30))
        );
        var sessionKey = AgentflowNodePathRules.SessionKey(rootAgentflowId, nodePath);
        var historyScope = AgentflowNodePathRules.HistoryScope(rootAgentflowId, nodePath);

        Assert.Equal(97, sessionKey.Length);
        Assert.Equal(112, historyScope.Length);
        Assert.StartsWith($"agentflow:{rootAgentflowId:N}:node:", historyScope, StringComparison.Ordinal);
    }
}
