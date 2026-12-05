namespace Agw.Files.Tests;

public sealed class TempGitRepositoryTests
{
    [Fact]
    public void Dispose_ReadOnlyGitObject_RemovesRepository()
    {
        using var repository = TempGitRepository.Create();
        const string fileName = "tracked.txt";
        repository.Write(fileName, "content\n");
        var objectId = repository.Git("hash-object", "-w", fileName).Trim();
        var objectPath = repository.GetPath(Path.Combine(".git", "objects", objectId[..2], objectId[2..]));

        File.SetAttributes(objectPath, File.GetAttributes(objectPath) | FileAttributes.ReadOnly);
        Assert.True((File.GetAttributes(objectPath) & FileAttributes.ReadOnly) != 0);
        var repositoryPath = repository.Path;

        repository.Dispose();

        Assert.False(Directory.Exists(repositoryPath));
    }
}
