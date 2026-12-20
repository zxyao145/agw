using System.Runtime.CompilerServices;
using Agw.Agents.Execution.Agents.History;
using Agw.Shared.Exceptions;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agents.Middleware.History;

/// <summary>
/// 所有本地历史请求在进入模型客户端之前都必须完成历史准备，并且只推进一次 Step。
/// Every local-history request must finish preparation and advance the Step once before dispatch.
/// </summary>
internal sealed class ModelCallDispatchChatClient : DelegatingChatClient
{
    private readonly AgwChatHistoryProvider _history;

    internal ModelCallDispatchChatClient(IChatClient inner, AgwChatHistoryProvider history)
        : base(inner) => _history = history;

    public override Task<ChatResponse> GetResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        CancellationToken cancellationToken = default
    )
    {
        Start(cancellationToken);
        return base.GetResponseAsync(messages, options, cancellationToken);
    }

    public override async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        [EnumeratorCancellation] CancellationToken cancellationToken = default
    )
    {
        Start(cancellationToken);
        await foreach (
            var update in base.GetStreamingResponseAsync(messages, options, cancellationToken).ConfigureAwait(false)
        )
            yield return update;
    }

    private void Start(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var session =
            LocalHistoryCompactionScopeChatClient.GetOriginalSession(AIAgent.CurrentRunContext?.Session)
            ?? throw new AgwException(ErrorCodes.AgentExecutionFailed, "Model dispatch requires an Agent session.");
        _history.RequirePreparedCall(session).Start();
    }
}
