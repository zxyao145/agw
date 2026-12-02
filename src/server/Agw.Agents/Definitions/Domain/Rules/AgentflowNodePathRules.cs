using System.Security.Cryptography;
using System.Text;

namespace Agw.Agents.Definitions.Domain.Rules;

/// <summary>
/// Builds unique paths for nodes in nested Agentflows.
/// 为嵌套 Agentflow 节点生成唯一路径。
/// </summary>
public static class AgentflowNodePathRules
{
    public static string EncodeSegment(string segment)
    {
        ArgumentException.ThrowIfNullOrEmpty(segment);
        return segment.Replace("%", "%25", StringComparison.Ordinal).Replace("/", "%2F", StringComparison.Ordinal);
    }

    public static IReadOnlyList<string> DecodeSegments(string nodePath)
    {
        ArgumentException.ThrowIfNullOrEmpty(nodePath);
        return nodePath.Split('/').Select(DecodeSegment).ToArray();
    }

    public static string Append(string? parentNodePath, string segment)
    {
        var encodedSegment = EncodeSegment(segment);
        return string.IsNullOrEmpty(parentNodePath) ? encodedSegment : $"{parentNodePath}/{encodedSegment}";
    }

    public static string MemberSegment(string blockNodeId, string memberId)
    {
        ArgumentException.ThrowIfNullOrEmpty(blockNodeId);
        ArgumentException.ThrowIfNullOrEmpty(memberId);
        return $"{blockNodeId}.{memberId}";
    }

    public static string SessionKey(Guid rootAgentflowId, string nodePath) =>
        $"{rootAgentflowId:N}:{HashNodePath(nodePath)}";

    public static string HistoryScope(Guid rootAgentflowId, string nodePath) =>
        $"agentflow:{rootAgentflowId:N}:node:{HashNodePath(nodePath)}";

    private static string HashNodePath(string nodePath)
    {
        ArgumentException.ThrowIfNullOrEmpty(nodePath);
        return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(nodePath)));
    }

    private static string DecodeSegment(string segment) =>
        segment.Replace("%2F", "/", StringComparison.Ordinal).Replace("%25", "%", StringComparison.Ordinal);
}
