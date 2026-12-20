using System.Runtime.CompilerServices;
using Agw.Agents.Execution.Agents.History;
using Agw.Shared.Exceptions;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Agents.Middleware.History;

/// <summary>
/// 在函数循环内为每次请求建立历史记录，覆盖 SDK 的请求前和响应后回调。
/// Scopes one request inside the function loop, including both SDK history callbacks.
/// </summary>
internal sealed class ModelCallScopeChatClient : DelegatingChatClient
{
    private readonly AgwChatHistoryProvider _history;
    private readonly ILogger _logger;

    internal ModelCallScopeChatClient(IChatClient inner, AgwChatHistoryProvider history, ILogger logger)
        : base(inner)
    {
        _history = history;
        _logger = logger;
    }

    private ModelCallRecording Begin()
    {
        var context = AIAgent.CurrentRunContext;
        if (context?.Session == null)
            throw new AgwException(ErrorCodes.AgentExecutionFailed, "Model history requires an Agent session.");
        return _history.BeginModelCall(context.Agent, context.Session, _logger);
    }

    public override async Task<ChatResponse> GetResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        CancellationToken cancellationToken = default
    )
    {
        var previous = _history.BoundCall;
        var call = Begin();
        try
        {
            _history.BoundCall = call;
            call.ValidateOptions(options);
            var response = await base.GetResponseAsync(messages, options, cancellationToken).ConfigureAwait(false);
            call.Complete();
            return response;
        }
        finally
        {
            _history.BoundCall = previous;
            await CloseAsync(call).ConfigureAwait(false);
        }
    }

    public override async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        [EnumeratorCancellation] CancellationToken cancellationToken = default
    )
    {
        var previous = _history.BoundCall;
        var call = Begin();
        try
        {
            _history.BoundCall = call;
            call.ValidateOptions(options);
            await foreach (
                var update in base.GetStreamingResponseAsync(messages, options, cancellationToken).ConfigureAwait(false)
            )
            {
                // yield 之后，继续枚举和提前释放都需要恢复本次调用。
                // Restore this call on both resumption and early disposal after a yield.
                _history.BoundCall = previous;
                try
                {
                    yield return update;
                }
                finally
                {
                    _history.BoundCall = call;
                }
            }
            call.Complete();
        }
        finally
        {
            _history.BoundCall = previous;
            await CloseAsync(call).ConfigureAwait(false);
        }
    }

    private async ValueTask CloseAsync(ModelCallRecording call)
    {
        try
        {
            await _history.EndModelCallAsync(call).ConfigureAwait(false);
        }
        catch (Exception exception) when (call.State == ModelCallState.Aborted)
        {
            _logger.LogError(exception, "Failed to finish aborted model history.");
        }
    }
}
