namespace Agw.Files.Abstracts;

public interface IRepositoryCommitMessageGenerator
{
    Task<string> GenerateAsync(Guid modelProviderId, string stagedDiff, CancellationToken cancellationToken);
}
