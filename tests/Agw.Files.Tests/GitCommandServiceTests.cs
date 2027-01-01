using Agw.Files.Abstracts.Dtos;
using Agw.Files.Infrastructure.Git;
using Microsoft.Extensions.Logging.Abstractions;

namespace Agw.Files.Tests;

public class GitCommandServiceTests
{
    [Fact]
    public async Task GetChangedFilesAsync_TrackedFileTimestampChanged_LeavesIndexUnchanged()
    {
        using var repository = TempGitRepository.Create();
        repository.Write("tracked.txt", "base\n");
        repository.CommitAll();
        var tracked = new FileInfo(repository.GetPath("tracked.txt"));
        tracked.LastWriteTimeUtc = tracked.LastWriteTimeUtc.AddMinutes(-1);
        var index = repository.GetPath(".git/index");
        var ct = TestContext.Current.CancellationToken;
        var before = await File.ReadAllBytesAsync(index, ct);

        var service = new GitCommandService(NullLogger<GitCommandService>.Instance);
        var result = await service.GetChangedFilesAsync(repository.Path, ct);

        Assert.Empty(Assert.IsType<GitChangedFiles>(result).FileStatuses);
        Assert.Equal(before, await File.ReadAllBytesAsync(index, ct));
    }

    [Fact]
    public async Task GetChangedFilesAsync_MixedWorkingTree_ReturnsStagedAndUnstagedStatuses()
    {
        using var repository = TempGitRepository.Create();
        repository.Write("staged.txt", "base\n");
        repository.Write("unstaged.txt", "base\n");
        repository.Write("mixed.txt", "base\n");
        repository.CommitAll();

        repository.Write("staged.txt", "staged\n");
        repository.Git("add", "staged.txt");
        repository.Write("unstaged.txt", "unstaged\n");
        repository.Write("mixed.txt", "staged\n");
        repository.Git("add", "mixed.txt");
        repository.Write("mixed.txt", "unstaged\n");
        repository.Write("untracked.txt", "new\n");

        var service = new GitCommandService(NullLogger<GitCommandService>.Instance);
        var result = await service.GetChangedFilesAsync(repository.Path, TestContext.Current.CancellationToken);

        Assert.NotNull(result);
        AssertStatus(result, repository, "staged.txt", "modified", null);
        AssertStatus(result, repository, "unstaged.txt", null, "modified");
        AssertStatus(result, repository, "mixed.txt", "modified", "modified");
        AssertStatus(result, repository, "untracked.txt", null, "untracked");
    }

    [Fact]
    public async Task GetDiffAsync_PartiallyStagedFile_ReturnsRequestedScope()
    {
        using var repository = TempGitRepository.Create();
        repository.Write("mixed.txt", "base\n");
        repository.CommitAll();
        repository.Write("mixed.txt", "base\nstaged\n");
        repository.Git("add", "mixed.txt");
        repository.Write("mixed.txt", "base\nstaged\nunstaged\n");

        var service = new GitCommandService(NullLogger<GitCommandService>.Instance);
        var filePath = repository.GetPath("mixed.txt");
        var staged = await service.GetDiffAsync(filePath, TestContext.Current.CancellationToken, GitDiffScope.Staged);
        var unstaged = await service.GetDiffAsync(
            filePath,
            TestContext.Current.CancellationToken,
            GitDiffScope.Unstaged
        );
        var all = await service.GetDiffAsync(filePath, TestContext.Current.CancellationToken);

        Assert.True(staged.Success);
        Assert.Contains("+staged", staged.Diff, StringComparison.Ordinal);
        Assert.DoesNotContain("+unstaged", staged.Diff, StringComparison.Ordinal);
        Assert.True(unstaged.Success);
        Assert.Contains("+unstaged", unstaged.Diff, StringComparison.Ordinal);
        Assert.DoesNotContain("+staged", unstaged.Diff, StringComparison.Ordinal);
        Assert.True(all.Success);
        Assert.Contains("+staged", all.Diff, StringComparison.Ordinal);
        Assert.Contains("+unstaged", all.Diff, StringComparison.Ordinal);
    }

    [Fact]
    public async Task GetDiffAsync_UntrackedFile_ReturnsDiffAgainstEmptyFile()
    {
        using var repository = TempGitRepository.Create();
        repository.Write("tracked.txt", "base\n");
        repository.CommitAll();
        repository.Write("untracked.txt", "new content\n");

        var service = new GitCommandService(NullLogger<GitCommandService>.Instance);
        var result = await service.GetDiffAsync(
            repository.GetPath("untracked.txt"),
            TestContext.Current.CancellationToken,
            GitDiffScope.Unstaged
        );

        Assert.True(result.Success);
        Assert.Contains("+new content", result.Diff, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ReadBlobAsync_PartiallyStagedFile_ReturnsHeadAndIndexText()
    {
        using var repository = TempGitRepository.Create();
        repository.Write("mixed.txt", "base\n");
        repository.CommitAll();
        repository.Write("mixed.txt", "base\nstaged\n");
        repository.Git("add", "mixed.txt");
        repository.Write("mixed.txt", "base\nstaged\nunstaged\n");

        var service = new GitCommandService(NullLogger<GitCommandService>.Instance);
        var filePath = repository.GetPath("mixed.txt");
        var head = await service.ReadBlobAsync(filePath, GitBlobSource.Head, TestContext.Current.CancellationToken);
        var index = await service.ReadBlobAsync(filePath, GitBlobSource.Index, TestContext.Current.CancellationToken);

        Assert.Equal(new GitBlobResult(true, "base\n", null), head);
        Assert.Equal(new GitBlobResult(true, "base\nstaged\n", null), index);
    }

    [Fact]
    public async Task ReadBlobAsync_LiteralPathWithEmptyAndMixedEolContent_PreservesExactBytes()
    {
        using var repository = TempGitRepository.Create();
        const string path = "文档 [x].txt";
        const string text = "\uFEFFheader\r\n\nlast";
        repository.Write(path, "");
        repository.Write("文档 x.txt", "unrelated\n");
        repository.CommitAll();
        repository.Write(path, text);
        repository.Write("文档 x.txt", "other file\n");
        repository.Git("add", ".");
        var service = new GitCommandService(NullLogger<GitCommandService>.Instance);
        var file = repository.GetPath(path);
        var ct = TestContext.Current.CancellationToken;

        Assert.Equal(new GitBlobResult(true, "", null), await service.ReadBlobAsync(file, GitBlobSource.Head, ct));
        Assert.Equal(new GitBlobResult(true, text, null), await service.ReadBlobAsync(file, GitBlobSource.Index, ct));
        var diff = await service.GetDiffAsync(file, ct, GitDiffScope.Staged);
        Assert.True(diff.Success);
        Assert.Contains("+last", diff.Diff, StringComparison.Ordinal);
        Assert.DoesNotContain("other file", diff.Diff, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ReadBlobAsync_UntrackedFile_ReturnsNullContent()
    {
        using var repository = TempGitRepository.Create();
        repository.Write("tracked.txt", "base\n");
        repository.CommitAll();
        repository.Write("untracked.txt", "new\n");

        var service = new GitCommandService(NullLogger<GitCommandService>.Instance);
        var filePath = repository.GetPath("untracked.txt");

        Assert.Equal(
            new GitBlobResult(true, null, null),
            await service.ReadBlobAsync(filePath, GitBlobSource.Head, TestContext.Current.CancellationToken)
        );
        Assert.Equal(
            new GitBlobResult(true, null, null),
            await service.ReadBlobAsync(filePath, GitBlobSource.Index, TestContext.Current.CancellationToken)
        );
    }

    [Fact]
    public async Task ReadBlobAsync_StagedNewFile_ReturnsNullHeadContentAndIndexText()
    {
        using var repository = TempGitRepository.Create();
        repository.Write("tracked.txt", "base\n");
        repository.CommitAll();
        repository.Write("added.txt", "added\n");
        repository.Git("add", "added.txt");

        var service = new GitCommandService(NullLogger<GitCommandService>.Instance);
        var filePath = repository.GetPath("added.txt");

        Assert.Equal(
            new GitBlobResult(true, null, null),
            await service.ReadBlobAsync(filePath, GitBlobSource.Head, TestContext.Current.CancellationToken)
        );
        Assert.Equal(
            new GitBlobResult(true, "added\n", null),
            await service.ReadBlobAsync(filePath, GitBlobSource.Index, TestContext.Current.CancellationToken)
        );
    }

    [Fact]
    public async Task ReadBlobAsync_RepositoryWithoutCommits_ReturnsNullHeadContent()
    {
        using var repository = TempGitRepository.Create();
        repository.Write("first.txt", "first\n");
        repository.Git("add", "first.txt");

        var service = new GitCommandService(NullLogger<GitCommandService>.Instance);
        var result = await service.ReadBlobAsync(
            repository.GetPath("first.txt"),
            GitBlobSource.Head,
            TestContext.Current.CancellationToken
        );

        Assert.Equal(new GitBlobResult(true, null, null), result);
    }

    [Fact]
    public async Task ReadBlobAsync_FileOutsideRepository_ReturnsFailure()
    {
        var service = new GitCommandService(NullLogger<GitCommandService>.Instance);
        var outside = Path.Combine(Path.GetPathRoot(AppContext.BaseDirectory)!, "agw-not-a-repository.txt");

        var result = await service.ReadBlobAsync(outside, GitBlobSource.Head, TestContext.Current.CancellationToken);

        Assert.Equal(new GitBlobResult(false, null, "File is not in a git repository"), result);
    }

    [Fact]
    public async Task SetStagedAsync_File_MovesChangesBetweenIndexAndWorkingTree()
    {
        using var repository = TempGitRepository.Create();
        repository.Write("changed.txt", "base\n");
        repository.CommitAll();
        repository.Write("changed.txt", "changed\n");
        var service = new GitCommandService(NullLogger<GitCommandService>.Instance);
        var filePath = repository.GetPath("changed.txt");

        var stageResult = await service.SetStagedAsync(filePath, staged: true, TestContext.Current.CancellationToken);
        var stagedFiles = await service.GetChangedFilesAsync(repository.Path, TestContext.Current.CancellationToken);

        Assert.True(stageResult.Success, $"{stageResult.Message}: {stageResult.Error}");
        Assert.NotNull(stagedFiles);
        AssertStatus(stagedFiles, repository, "changed.txt", "modified", null);

        var unstageResult = await service.SetStagedAsync(
            filePath,
            staged: false,
            TestContext.Current.CancellationToken
        );
        var unstagedFiles = await service.GetChangedFilesAsync(repository.Path, TestContext.Current.CancellationToken);

        Assert.True(unstageResult.Success);
        Assert.NotNull(unstagedFiles);
        AssertStatus(unstagedFiles, repository, "changed.txt", null, "modified");
    }

    [Theory]
    [InlineData("src/first.txt", "src/second.txt")]
    [InlineData("./src/first.txt", "./src/second.txt")]
    public async Task SetStagedAsync_Directory_MovesAllDescendantChanges(string firstPath, string secondPath)
    {
        using var repository = TempGitRepository.Create();
        Directory.CreateDirectory(repository.GetPath("src"));
        repository.Write(firstPath, "base\n");
        repository.Write(secondPath, "base\n");
        repository.CommitAll();
        repository.Write(firstPath, "first change\n");
        repository.Write(secondPath, "second change\n");
        var service = new GitCommandService(NullLogger<GitCommandService>.Instance);

        var result = await service.SetStagedAsync(
            repository.GetPath("src"),
            staged: true,
            TestContext.Current.CancellationToken
        );
        var changedFiles = await service.GetChangedFilesAsync(repository.Path, TestContext.Current.CancellationToken);

        Assert.True(result.Success, $"{result.Message}: {result.Error}");
        Assert.NotNull(changedFiles);
        AssertStatus(changedFiles, repository, firstPath, "modified", null);
        AssertStatus(changedFiles, repository, secondPath, "modified", null);

        var unstageResult = await service.SetStagedAsync(
            repository.GetPath("src"),
            staged: false,
            TestContext.Current.CancellationToken
        );
        var unstagedFiles = await service.GetChangedFilesAsync(repository.Path, TestContext.Current.CancellationToken);

        Assert.True(unstageResult.Success, $"{unstageResult.Message}: {unstageResult.Error}");
        Assert.NotNull(unstagedFiles);
        AssertStatus(unstagedFiles, repository, firstPath, null, "modified");
        AssertStatus(unstagedFiles, repository, secondPath, null, "modified");
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task SetStagedAsync_MissingPath_ReturnsClientError(bool staged)
    {
        using var repository = TempGitRepository.Create();
        repository.Write("tracked.txt", "content\n");
        repository.CommitAll();
        var service = new GitCommandService(NullLogger<GitCommandService>.Instance);

        var result = await service.SetStagedAsync(
            repository.GetPath("missing.txt"),
            staged,
            TestContext.Current.CancellationToken
        );

        Assert.False(result.Success);
        Assert.True(result.IsClientError);
        Assert.Null(result.Error);
    }

    [Fact]
    public async Task SetStagedAsync_IndexLockFailure_RemainsServerError()
    {
        using var repository = TempGitRepository.Create();
        repository.Write("changed.txt", "base\n");
        repository.CommitAll();
        repository.Write("changed.txt", "changed\n");
        await File.WriteAllTextAsync(
            repository.GetPath(".git/index.lock"),
            "locked",
            TestContext.Current.CancellationToken
        );
        var service = new GitCommandService(NullLogger<GitCommandService>.Instance);

        var result = await service.SetStagedAsync(
            repository.GetPath("changed.txt"),
            staged: true,
            TestContext.Current.CancellationToken
        );

        Assert.False(result.Success);
        Assert.False(result.IsClientError);
        Assert.Contains("index.lock", result.Error, StringComparison.OrdinalIgnoreCase);
    }

    [Theory]
    [InlineData("staged-and-unstaged")]
    [InlineData("removed-from-index")]
    public async Task ResetFileAsync_FileInHead_RestoresHeadContent(string state)
    {
        using var repository = TempGitRepository.Create();
        repository.Write("tracked.txt", "base\n");
        repository.CommitAll();
        if (state == "staged-and-unstaged")
        {
            repository.Write("tracked.txt", "staged\n");
            repository.Git("add", "tracked.txt");
            repository.Write("tracked.txt", "unstaged\n");
        }
        else
        {
            repository.Git("rm", "--cached", "--quiet", "tracked.txt");
        }

        var service = new GitCommandService(NullLogger<GitCommandService>.Instance);

        var result = await service.ResetFileAsync(
            repository.GetPath("tracked.txt"),
            TestContext.Current.CancellationToken
        );
        var changedFiles = await service.GetChangedFilesAsync(repository.Path, TestContext.Current.CancellationToken);

        Assert.Equal(new GitResetResult(true, "File reset successfully", null, false), result);
        Assert.Equal(
            "base\n",
            await File.ReadAllTextAsync(repository.GetPath("tracked.txt"), TestContext.Current.CancellationToken)
        );
        Assert.NotNull(changedFiles);
        Assert.Empty(changedFiles.FileStatuses);
    }

    [Theory]
    [InlineData("untracked")]
    [InlineData("staged")]
    [InlineData("staged-then-changed")]
    public async Task ResetFileAsync_FileNotInHead_ReturnsClientErrorAndKeepsFile(string state)
    {
        using var repository = TempGitRepository.Create();
        repository.Write("tracked.txt", "base\n");
        repository.CommitAll();
        repository.Write("new.txt", "new\n");
        if (state != "untracked")
        {
            repository.Git("add", "new.txt");
        }

        if (state == "staged-then-changed")
        {
            repository.Write("new.txt", "new\nchanged\n");
        }

        var filePath = repository.GetPath("new.txt");
        var content = await File.ReadAllTextAsync(filePath, TestContext.Current.CancellationToken);
        var service = new GitCommandService(NullLogger<GitCommandService>.Instance);

        var result = await service.ResetFileAsync(filePath, TestContext.Current.CancellationToken);

        Assert.Equal(new GitResetResult(false, "File does not exist in HEAD", null, true), result);
        Assert.Equal(content, await File.ReadAllTextAsync(filePath, TestContext.Current.CancellationToken));
    }

    [Fact]
    public async Task ResetFileAsync_RepositoryWithoutCommits_ReturnsClientError()
    {
        using var repository = TempGitRepository.Create();
        repository.Write("first.txt", "first\n");
        repository.Git("add", "first.txt");
        var service = new GitCommandService(NullLogger<GitCommandService>.Instance);

        var result = await service.ResetFileAsync(
            repository.GetPath("first.txt"),
            TestContext.Current.CancellationToken
        );

        Assert.Equal(new GitResetResult(false, "File does not exist in HEAD", null, true), result);
    }

    private static void AssertStatus(
        GitChangedFiles changedFiles,
        TempGitRepository repository,
        string relativePath,
        string? stagedStatus,
        string? unstagedStatus
    )
    {
        var status = changedFiles.FileStatuses[Path.GetFullPath(repository.GetPath(relativePath))];
        Assert.Equal(stagedStatus, status.StagedStatus);
        Assert.Equal(unstagedStatus, status.UnstagedStatus);
    }
}
