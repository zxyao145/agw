using Microsoft.Extensions.AI;

namespace Agw.Agents.Contracts.Execution;

public interface IModelResponseGenerator
{
    Task<ChatResponse> GenerateAsync(
        Guid modelProviderId,
        IReadOnlyList<ChatMessage> messages,
        ChatOptions? options = null,
        CancellationToken cancellationToken = default
    );
}
