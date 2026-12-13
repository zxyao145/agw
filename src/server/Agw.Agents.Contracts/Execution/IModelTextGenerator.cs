namespace Agw.Agents.Contracts.Execution;

public interface IModelTextGenerator
{
    Task<string> GenerateAsync(
        Guid modelProviderId,
        string userPrompt,
        string? instructions = null,
        int? maxOutputTokens = null,
        CancellationToken cancellationToken = default
    );
}
