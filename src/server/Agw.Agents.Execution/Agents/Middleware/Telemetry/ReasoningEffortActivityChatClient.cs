using System.Diagnostics;
using System.Diagnostics.CodeAnalysis;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Shared.Diagnostics;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agents.Middleware.Telemetry;

/// <summary>
/// <para>将思考级别写入当前 chat span。注册在 UseOpenTelemetry 之后，才能访问该 span。</para>
/// <para>Records the reasoning effort on the current chat span. Register after UseOpenTelemetry to access that span.</para>
/// </summary>
internal sealed class ReasoningEffortActivityChatClient : DelegatingChatClient
{
    public ReasoningEffortActivityChatClient(IChatClient innerClient)
        : base(innerClient) { }

    public override Task<ChatResponse> GetResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        CancellationToken cancellationToken = default
    )
    {
        SetReasoningEffort(options);
        return base.GetResponseAsync(messages, options, cancellationToken);
    }

    public override IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        CancellationToken cancellationToken = default
    )
    {
        SetReasoningEffort(options);
        return base.GetStreamingResponseAsync(messages, options, cancellationToken);
    }

    private static void SetReasoningEffort(ChatOptions? options)
    {
        var activity = Activity.Current;
        if (options?.Reasoning?.Effort is { } effort && IsChatSpan(activity))
        {
            activity.SetTag(
                AgwTelemetry.Attributes.RequestReasoningEffort,
                AgentReasoningEffortMapping.ToAttributeValue(effort)
            );
        }
    }

    private static bool IsChatSpan([NotNullWhen(true)] Activity? activity) =>
        activity is not null
        && activity.Source.Name == AgwTelemetry.GenAISourceName
        && activity.GetTagItem(AgwTelemetry.Attributes.OperationName) as string == "chat";
}
