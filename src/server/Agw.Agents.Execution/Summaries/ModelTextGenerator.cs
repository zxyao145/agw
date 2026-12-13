using Agw.Shared.Exceptions;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Summaries;

internal sealed class ModelTextGenerator : IModelTextGenerator
{
    private const string DefaultInstructions = "you are a helpful assistant";
    private readonly ISummaryChatClientFactory _chatClientFactory;

    public ModelTextGenerator(ISummaryChatClientFactory chatClientFactory)
    {
        _chatClientFactory = chatClientFactory;
    }

    public async Task<string> GenerateAsync(
        Guid modelProviderId,
        string userPrompt,
        string? instructions = null,
        int? maxOutputTokens = null,
        CancellationToken cancellationToken = default
    )
    {
        if (modelProviderId == Guid.Empty || string.IsNullOrWhiteSpace(userPrompt))
            throw new AgwException(ErrorCodes.InvalidParam, "A model provider and user prompt are required.");

        using var client =
            await _chatClientFactory.CreateAsync(modelProviderId, cancellationToken)
            ?? throw new AgwException(ErrorCodes.ResourceNotFound, "The selected model provider is unavailable.");

        var systemPrompt = string.IsNullOrWhiteSpace(instructions) ? DefaultInstructions : instructions;
        var response = await client.GetResponseAsync(
            [new ChatMessage(ChatRole.System, systemPrompt), new ChatMessage(ChatRole.User, userPrompt)],
            new ChatOptions { MaxOutputTokens = maxOutputTokens },
            cancellationToken
        );
        var text = string.Concat(
            response
                .Messages.SelectMany(message => message.Contents)
                .OfType<TextContent>()
                .Select(content => content.Text)
        );

        return string.IsNullOrWhiteSpace(text)
            ? throw new AgwException(ErrorCodes.AgentReturnedNoResult, "The model returned no text.")
            : text;
    }
}
