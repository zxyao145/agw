using Agw.Shared.Exceptions;
using Anthropic.Models.Messages;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agents.Middleware.ModelInput;

/// <summary>
/// <para>把 ChatOptions.Reasoning 转换为 Anthropic Messages 的 thinking 与 output_config.effort。</para>
/// <para>Converts ChatOptions.Reasoning into Anthropic Messages thinking and output_config.effort.</para>
/// </summary>
internal sealed class AnthropicThinkingChatClient : DelegatingChatClient
{
    public AnthropicThinkingChatClient(IChatClient innerClient)
        : base(innerClient) { }

    public override Task<ChatResponse> GetResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        CancellationToken cancellationToken = default
    ) => base.GetResponseAsync(messages, WithThinking(options), cancellationToken);

    public override IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        CancellationToken cancellationToken = default
    ) => base.GetStreamingResponseAsync(messages, WithThinking(options), cancellationToken);

    private static ChatOptions? WithThinking(ChatOptions? options)
    {
        if (options?.Reasoning?.Effort is not { } effort)
        {
            return options;
        }

        var requestOptions = options.Clone();
        var rawRepresentationFactory =
            requestOptions.RawRepresentationFactory
            ?? throw new AgwException(
                ErrorCodes.AgentExecutionFailed,
                "AnthropicPromptCachingChatClient must create MessageCreateParams."
            );
        requestOptions.RawRepresentationFactory = client =>
        {
            var messageParams = (MessageCreateParams)rawRepresentationFactory(client)!;
            // 优先使用调用方设置的 thinking 或 effort。
            // Give caller-supplied thinking or effort precedence.
            if (messageParams.Thinking is not null || messageParams.OutputConfig?.Effort is not null)
            {
                return messageParams;
            }

            return effort == ReasoningEffort.None
                ? messageParams with
                {
                    Thinking = new ThinkingConfigDisabled(),
                }
                : messageParams with
                {
                    Thinking = new ThinkingConfigAdaptive(),
                    OutputConfig = (messageParams.OutputConfig ?? new OutputConfig()) with
                    {
                        Effort = ToEffort(effort),
                    },
                };
        };
        // 清空 Reasoning 跳过 SDK 的默认映射，保留上面确定的请求参数。
        // Clear Reasoning to skip the SDK's default mapping and preserve the parameters set above.
        requestOptions.Reasoning = null;
        return requestOptions;
    }

    private static Effort ToEffort(ReasoningEffort effort) =>
        effort switch
        {
            ReasoningEffort.Low => Effort.Low,
            ReasoningEffort.Medium => Effort.Medium,
            ReasoningEffort.High => Effort.High,
            ReasoningEffort.ExtraHigh => Effort.Xhigh,
            _ => throw new AgwException(ErrorCodes.InvalidParam, "reasoningEffort is not supported."),
        };
}
