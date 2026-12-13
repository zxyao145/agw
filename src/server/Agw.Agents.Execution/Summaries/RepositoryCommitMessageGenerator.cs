using Agw.Files.Abstracts;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Execution.Summaries;

internal sealed class RepositoryCommitMessageGenerator : IRepositoryCommitMessageGenerator
{
    private static readonly string DefaultInstructions = LoadDefaultInstructions();

    private readonly IModelTextGenerator _modelTextGenerator;

    public RepositoryCommitMessageGenerator(IModelTextGenerator modelTextGenerator)
    {
        _modelTextGenerator = modelTextGenerator;
    }

    public async Task<string> GenerateAsync(
        Guid modelProviderId,
        string stagedDiff,
        string? instructions,
        CancellationToken cancellationToken
    )
    {
        var text = await _modelTextGenerator.GenerateAsync(
            modelProviderId,
            stagedDiff,
            string.IsNullOrWhiteSpace(instructions) ? DefaultInstructions : instructions,
            maxOutputTokens: 768,
            cancellationToken: cancellationToken
        );
        return text.Trim();
    }

    private static string LoadDefaultInstructions()
    {
        const string resource = "Agw.Agents.Execution.Summaries.default-commit-instructions.txt";
        using var stream =
            typeof(RepositoryCommitMessageGenerator).Assembly.GetManifestResourceStream(resource)
            ?? throw new AgwException(
                ErrorCodes.CannotCreateInstance,
                $"Embedded resource '{resource}' was not found."
            );
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd().Trim().ReplaceLineEndings("\n");
    }
}
