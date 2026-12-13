using Agw.Shared.Exceptions;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Summaries;

internal sealed class ModelResponseGenerator : IModelResponseGenerator
{
    private readonly ISummaryChatClientFactory _chatClientFactory;

    public ModelResponseGenerator(ISummaryChatClientFactory chatClientFactory)
    {
        _chatClientFactory = chatClientFactory;
    }

    public async Task<ChatResponse> GenerateAsync(
        Guid modelProviderId,
        IReadOnlyList<ChatMessage> messages,
        int? maxOutputTokens = null,
        CancellationToken cancellationToken = default
    )
    {
        if (modelProviderId == Guid.Empty || messages.Count == 0)
            throw new AgwException(ErrorCodes.InvalidParam, "A model provider and input are required.");

        using var client =
            await _chatClientFactory.CreateAsync(modelProviderId, cancellationToken)
            ?? throw new AgwException(ErrorCodes.ResourceNotFound, "The selected model provider is unavailable.");

        var response = await client.GetResponseAsync(
            messages,
            new ChatOptions { MaxOutputTokens = maxOutputTokens },
            cancellationToken
        );
        response.ModelId ??= client.GetService<ChatClientMetadata>()?.DefaultModelId;
        return response;
    }
}
