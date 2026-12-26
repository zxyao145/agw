using Agw.Agents.Execution.Context;
using Agw.Shared.Tooling;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agents.Middleware.ModelInput;

internal sealed class ToolOrderingChatClient : DelegatingChatClient
{
    public ToolOrderingChatClient(IChatClient innerClient)
        : base(innerClient) { }

    public override Task<ChatResponse> GetResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        CancellationToken cancellationToken = default
    ) => base.GetResponseAsync(messages, Order(options), cancellationToken);

    public override IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        CancellationToken cancellationToken = default
    ) => base.GetStreamingResponseAsync(messages, Order(options), cancellationToken);

    private static ChatOptions? Order(ChatOptions? options)
    {
        if (options?.Tools is not { Count: > 0 } tools)
            return options;

        var unattended = ExecutionScope.Current?.IsUnattended == true;
        if (tools.Count == 1 && !unattended)
            return options;

        var visible = unattended ? tools.Where(static tool => tool.Name != ToolDefinitionNames.AskUserQuestion) : tools;
        var ordered = options.Clone();
        ordered.Tools = visible.OrderBy(static tool => tool.Name, StringComparer.Ordinal).ToArray();
        return ordered;
    }
}
