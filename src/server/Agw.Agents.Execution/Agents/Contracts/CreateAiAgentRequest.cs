using Agw.Agents.Execution.Agents.Composition;
using Agw.Extensions.Contracts;
using Agw.Shared.Data.Entities.Agents;

namespace Agw.Agents.Execution.Agents.Contracts;

public sealed class CreateAiAgentRequest
{
    public Guid? ProjectId { get; init; }

    public AgwPermissionMode? PermissionMode { get; init; }

    public Guid ConversationId { get; init; }

    /// <summary>
    /// external agent session id
    /// </summary>
    public string? ProviderSessionId { get; init; }

    public required Agent Agent { get; init; }

    public IReadOnlyDictionary<string, string>? EnvironmentVariables { get; init; }

    public Func<string, CancellationToken, ValueTask>? OnExternalSessionStartedAsync { get; init; }

    public Func<string, Guid, CancellationToken, ValueTask>? OnExternalTurnStartedAsync { get; init; }

    public bool IsResume { get; init; }

    public string DefaultMode { get; init; } = "execute";

    /// <summary>
    /// 获取是否把人机交互 Tool 包装为可由 durable runtime checkpoint 的 approval 请求。
    /// </summary>
    public bool DeferHumanInteractions { get; init; }

    public BackgroundToolPolicy ToolPolicy { get; init; }

    public IReadOnlyList<ExtensionExecutionPin>? ExtensionPins { get; init; }

    public IReadOnlyList<Guid>? ExtensionIds { get; init; }

    internal ExtensionCapabilitySnapshot? AcceptedExtensionCapabilities { get; init; }

    internal Action<bool>? ReportQuestionCapability { get; init; }
}
