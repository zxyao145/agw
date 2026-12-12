using Microsoft.Extensions.AI;

namespace Agw.Integrations.Contracts.Plugins;

/// <summary>
/// 为某类 Native Capability Source 创建绑定到具体 Connection 的 Agent 工具。
/// </summary>
public interface IConnectionNativeCapabilityProvider
{
    /// <summary>
    /// 获取与 <see cref="NativeCapabilitySourceDefinition.Provider"/> 匹配的 Provider Key。
    /// </summary>
    string Provider { get; }

    /// <summary>
    /// 为指定 Connection 和 Project 创建 Native 工具。
    /// </summary>
    /// <param name="context">包含 Connection ID、Project ID、Alias 和 Source 定义的创建上下文。</param>
    /// <param name="cancellationToken">Cancellation token for reading the Connection credentials. 用于取消读取 Connection 凭据。</param>
    /// <returns>
    /// 绑定到该 Connection 的工具集合。每个工具名称都必须以
    /// <c>{Alias}__</c> 为前缀。
    /// </returns>
    ValueTask<IReadOnlyList<AITool>> CreateToolsAsync(
        ConnectionNativeCapabilityContext context,
        CancellationToken cancellationToken
    );
}

public sealed class ConnectionNativeCapabilityContext
{
    public required Guid ConnectionId { get; init; }

    public required Guid ProjectId { get; init; }

    public required string Alias { get; init; }

    public required NativeCapabilitySourceDefinition Source { get; init; }

    /// <summary>读取此 Connection 已声明的凭证字段。Reads a declared credential field on this connection.</summary>
    public required Func<string, CancellationToken, Task<string?>> ReadCredentialAsync { get; init; }
}
