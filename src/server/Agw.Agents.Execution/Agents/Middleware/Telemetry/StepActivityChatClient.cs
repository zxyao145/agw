using System.Diagnostics;
using System.Runtime.CompilerServices;
using Agw.Agents.Execution.Context;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agents.Middleware.Telemetry;

/// <summary>
/// 位于 OpenTelemetryChatClient 的外层：调用模型前把 Activity.Current 设为当前 Step span，chat span 因此成为 Step span 的子 span。
/// Sits just outside OpenTelemetryChatClient: before calling the model it makes the current step span Activity.Current, so the chat span becomes its child.
/// </summary>
/// <remarks>
/// 异步方法与异步迭代器里的 Activity.Current 修改不会传回调用方。OpenTelemetryChatClient 在第一次 MoveNextAsync 时创建 span。
/// Changes to Activity.Current inside an async method or iterator do not flow back to the caller. OpenTelemetryChatClient creates its span on the first MoveNextAsync.
/// </remarks>
internal sealed class StepActivityChatClient : DelegatingChatClient
{
    public StepActivityChatClient(IChatClient innerClient)
        : base(innerClient) { }

    public override async Task<ChatResponse> GetResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        CancellationToken cancellationToken = default
    )
    {
        EnterStep();
        return await base.GetResponseAsync(messages, options, cancellationToken).ConfigureAwait(false);
    }

    public override async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        [EnumeratorCancellation] CancellationToken cancellationToken = default
    )
    {
        EnterStep();
        await foreach (
            var update in base.GetStreamingResponseAsync(messages, options, cancellationToken).ConfigureAwait(false)
        )
        {
            yield return update;
        }
    }

    private static void EnterStep()
    {
        if (ExecutionScope.Current is { } scope && scope.Telemetry.EnsureStep(scope.StepIndex) is { } step)
            Activity.Current = step;
    }
}
