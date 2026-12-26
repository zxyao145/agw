using Agw.Files.Abstracts;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Summaries;

internal sealed class RepositoryCommitMessageGenerator : IRepositoryCommitMessageGenerator
{
    private const int CommitMessageMaxOutputTokens = 768;
    private static readonly string DefaultInstructions = LoadDefaultInstructions();

    private readonly IModelResponseGenerator _generator;

    public RepositoryCommitMessageGenerator(IModelResponseGenerator generator)
    {
        _generator = generator;
    }

    public async Task<string> GenerateAsync(
        Guid modelProviderId,
        string stagedDiff,
        string? instructions,
        CancellationToken cancellationToken
    )
    {
        if (string.IsNullOrWhiteSpace(stagedDiff))
            throw new AgwException(ErrorCodes.InvalidParam, "A staged diff is required.");

        var systemPrompt = string.IsNullOrWhiteSpace(instructions) ? DefaultInstructions : instructions;
        var response = await _generator.GenerateAsync(
            modelProviderId,
            [new ChatMessage(ChatRole.System, systemPrompt), new ChatMessage(ChatRole.User, stagedDiff)],
            new ChatOptions
            {
                MaxOutputTokens = CommitMessageMaxOutputTokens,
                Reasoning = new ReasoningOptions { Effort = ReasoningEffort.None },
            },
            cancellationToken
        );
        var text = string.Concat(response.Messages.Select(message => message.Text)).Trim();
        return text.Length == 0
            ? throw new AgwException(ErrorCodes.AgentReturnedNoResult, "The model returned no text.")
            : text;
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
