using Agw.Files.Abstracts;
using Agw.Files.Infrastructure.Git;
using Agw.Shared.Exceptions;

namespace Agw.Files.Tests.Infrastructure.Git;

public sealed class RepositoryBranchOperationConflictTests
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task MergeAsync_ConflictingChanges_LeavesTargetAndCheckoutsUnchanged(bool checkoutTarget)
    {
        using var repository = CreateRepository();
        repository.Git("branch", "target");
        Commit(repository, "main contents", "Main change");
        repository.Git("switch", "target");
        Commit(repository, "target contents", "Target change");
        var target = Revision(repository, "target");
        if (!checkoutTarget)
            repository.Git("switch", "main");
        var head = Revision(repository, "HEAD");
        var index = repository.Git("ls-files", "--stage");
        var contents = File.ReadAllText(repository.GetPath("README.md"));

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            CreateOperations()
                .MergeAsync(
                    repository.Path,
                    Name(repository),
                    "target",
                    "main",
                    RepositoryFastForward.Allow,
                    null,
                    Token
                )
        );

        Assert.Equal(ErrorCodes.RepositoryMergeConflict.Code, error.Code);
        Assert.Contains("README.md", error.Message);
        Assert.Equal(target, Revision(repository, "target"));
        Assert.Equal(head, Revision(repository, "HEAD"));
        Assert.Equal(index, repository.Git("ls-files", "--stage"));
        Assert.Equal(contents, File.ReadAllText(repository.GetPath("README.md")));
        Assert.False(File.Exists(repository.GetPath(".git/MERGE_HEAD")));
    }

    [Fact]
    public async Task MergeAsync_DivergedBranchesWithFastForwardOnly_RejectsWithoutChanges()
    {
        using var repository = CreateRepository();
        repository.Git("branch", "target");
        Commit(repository, "source contents", "Source change");
        repository.Git("switch", "target");
        Commit(repository, "local contents", "Local change");
        var target = Revision(repository, "target");

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            CreateOperations()
                .MergeAsync(
                    repository.Path,
                    Name(repository),
                    "target",
                    "main",
                    RepositoryFastForward.Only,
                    null,
                    Token
                )
        );

        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, error.Code);
        Assert.Contains("diverged", error.Message);
        Assert.Equal(target, Revision(repository, "HEAD"));
        Assert.Empty(repository.Git("status", "--porcelain"));
    }

    [Fact]
    public async Task MergeAsync_IncomingFileWouldOverwriteIgnoredFile_PreservesWorktree()
    {
        using var repository = CreateRepository();
        repository.Write(".gitignore", "local.txt\n");
        repository.CommitAll();
        repository.Git("switch", "-c", "target");
        var target = Revision(repository, "target");
        repository.Git("switch", "main");
        repository.Write("local.txt", "incoming\n");
        repository.Git("add", "-f", "local.txt");
        repository.Git("commit", "-m", "Track local file");
        repository.Git("switch", "target");
        repository.Write("local.txt", "local data\n");

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            CreateOperations()
                .MergeAsync(
                    repository.Path,
                    Name(repository),
                    "target",
                    "main",
                    RepositoryFastForward.Only,
                    null,
                    Token
                )
        );

        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, error.Code);
        Assert.Contains("local.txt", error.Message);
        Assert.Equal(target, Revision(repository, "HEAD"));
        Assert.Equal("local data\n", File.ReadAllText(repository.GetPath("local.txt")));
    }

    [Fact]
    public async Task MergeAsync_OverlappingTrackedLocalChanges_PreservesWorktreeAndIndex()
    {
        using var repository = CreateRepository();
        repository.Git("branch", "target");
        Commit(repository, "incoming contents", "Incoming change");
        repository.Git("switch", "target");
        var target = Revision(repository, "target");
        repository.Write("README.md", "local data\n");
        var index = repository.Git("ls-files", "--stage");

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            CreateOperations()
                .MergeAsync(
                    repository.Path,
                    Name(repository),
                    "target",
                    "main",
                    RepositoryFastForward.Only,
                    null,
                    Token
                )
        );

        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, error.Code);
        Assert.Contains("README.md", error.Message);
        Assert.Equal(target, Revision(repository, "HEAD"));
        Assert.Equal(index, repository.Git("ls-files", "--stage"));
        Assert.Equal("local data\n", File.ReadAllText(repository.GetPath("README.md")));
    }

    [Fact]
    public async Task MergeAsync_TargetCheckedOutOutsideProject_RejectsWithoutChangingEitherCheckout()
    {
        using var repository = CreateRepository();
        var outside = TestDirectoryHelper.Create("external-worktree");
        try
        {
            repository.Git("worktree", "add", "-b", "target", outside);
            var target = Revision(repository, "target");
            Commit(repository, "incoming contents", "Incoming change");

            var operations = new RepositoryGitTestServices();
            var branches = await operations.History.ListBranchesAsync(repository.Path, Name(repository), Token);
            var branch = Assert.Single(branches.Local, branch => branch.Name == "target");
            Assert.True(branch.CheckedOutOutsideProject);
            Assert.Null(branch.Checkout);

            var error = await Assert.ThrowsAsync<AgwException>(() =>
                operations.BranchOperations.MergeAsync(
                    repository.Path,
                    Name(repository),
                    "target",
                    "main",
                    RepositoryFastForward.Only,
                    null,
                    Token
                )
            );

            Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, error.Code);
            Assert.Contains("outside the Project", error.Message);
            Assert.Equal(target, Revision(repository, "target"));
            Assert.Equal("base\n", File.ReadAllText(Path.Combine(outside, "README.md")));
            Assert.Equal("incoming contents\n", File.ReadAllText(repository.GetPath("README.md")));
        }
        finally
        {
            TestDirectoryHelper.Delete(outside);
        }
    }

    [Fact]
    public async Task CherryPickAsync_SecondCommitConflicts_LeavesFirstCommitUnapplied()
    {
        using var repository = CreateRepository();
        repository.Git("switch", "-c", "source");
        repository.Write("source.txt", "source contents\n");
        repository.CommitAll();
        var first = Revision(repository, "source");
        Commit(repository, "source change", "Source update");
        var second = Revision(repository, "source");
        repository.Git("switch", "main");
        Commit(repository, "target change", "Target update");
        var target = Revision(repository, "main");

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            CreateOperations().CherryPickAsync(repository.Path, Name(repository), "main", [first, second], Token)
        );

        Assert.Equal(ErrorCodes.RepositoryMergeConflict.Code, error.Code);
        Assert.Contains(second[..12], error.Message);
        Assert.Equal(target, Revision(repository, "main"));
        Assert.False(File.Exists(repository.GetPath("source.txt")));
        Assert.False(File.Exists(repository.GetPath(".git/CHERRY_PICK_HEAD")));
        Assert.Empty(repository.Git("status", "--porcelain"));
    }

    [Fact]
    public async Task CherryPickAsync_MergeCommitAfterConflictingCommit_RejectsInvalidParam()
    {
        using var repository = CreateRepository();
        repository.Git("switch", "-c", "source");
        Commit(repository, "source contents", "Source change");
        var source = Revision(repository, "source");
        repository.Git("switch", "main");
        repository.Git("merge", "--no-ff", "-m", "Merge source", "source");
        var merge = Revision(repository, "main");
        repository.Git("switch", "-c", "target", $"{merge}^1");
        Commit(repository, "local contents", "Local change");
        var target = Revision(repository, "target");

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            CreateOperations().CherryPickAsync(repository.Path, Name(repository), "target", [source, merge], Token)
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
        Assert.Contains(merge[..12], error.Message);
        Assert.Equal(target, Revision(repository, "HEAD"));
        Assert.Empty(repository.Git("status", "--porcelain"));
    }

    [Fact]
    public async Task CherryPickAsync_AlreadyApplied_RejectsWithoutChanges()
    {
        using var repository = CreateRepository();
        Commit(repository, "applied contents", "Already applied");
        var commit = Revision(repository, "main");

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            CreateOperations().CherryPickAsync(repository.Path, Name(repository), "main", [commit], Token)
        );

        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, error.Code);
        Assert.Contains("already applied", error.Message);
        Assert.Equal(commit, Revision(repository, "HEAD"));
        Assert.Empty(repository.Git("status", "--porcelain"));
    }

    [Fact]
    public async Task RebaseAsync_Conflict_LeavesBranchUnchanged()
    {
        using var repository = CreateRepository();
        repository.Git("branch", "target");
        Commit(repository, "upstream contents", "Upstream change");
        repository.Git("switch", "target");
        Commit(repository, "local contents", "Local change");
        var target = Revision(repository, "target");

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            CreateOperations().RebaseAsync(repository.Path, Name(repository), "target", "main", Token)
        );

        Assert.Equal(ErrorCodes.RepositoryMergeConflict.Code, error.Code);
        Assert.Contains("README.md", error.Message);
        Assert.Contains(target[..7], error.Message);
        Assert.Contains("Local change", error.Message);
        Assert.Equal(target, Revision(repository, "HEAD"));
        Assert.False(Directory.Exists(repository.GetPath(".git/rebase-merge")));
        Assert.Empty(repository.Git("status", "--porcelain"));
    }

    [Theory]
    [InlineData("rebase", ".git/rebase-merge")]
    [InlineData("cherry-pick", ".git/CHERRY_PICK_HEAD")]
    public async Task MergeAsync_WorktreeOperationInProgress_PreservesOperationAndBranch(
        string operation,
        string marker
    )
    {
        using var repository = CreateRepository();
        repository.Git("switch", "-c", "target");
        Commit(repository, "target contents", "Target change");
        var target = Revision(repository, "target");
        repository.Git("switch", "-c", "forward");
        repository.Write("forward.txt", "incoming\n");
        repository.CommitAll();
        repository.Git("switch", "main");
        Commit(repository, "main contents", "Main change");
        repository.Git("switch", "target");
        string[] arguments = operation == "rebase" ? [operation, "--merge", "main"] : [operation, "main"];
        var pending = await new GitCli().RunAsync(repository.Path, arguments, Token);
        Assert.Equal(1, pending.ExitCode);
        var markerPath = repository.GetPath(marker);
        Assert.True(Path.Exists(markerPath));
        var index = repository.Git("ls-files", "--stage");

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            CreateOperations()
                .MergeAsync(
                    repository.Path,
                    Name(repository),
                    "target",
                    "forward",
                    RepositoryFastForward.Only,
                    null,
                    Token
                )
        );

        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, error.Code);
        Assert.Equal(target, Revision(repository, "target"));
        Assert.Equal(index, repository.Git("ls-files", "--stage"));
        Assert.True(Path.Exists(markerPath));
        Assert.False(File.Exists(repository.GetPath("forward.txt")));
    }

    public static bool IsUnix => !OperatingSystem.IsWindows();

    [Fact(SkipUnless = nameof(IsUnix), Skip = "The program path uses a Unix executable.")]
    public async Task MergeAsync_CommitSigningFails_LeavesTargetUnchanged()
    {
        using var repository = CreateRepository();
        repository.Git("branch", "target");
        var target = Revision(repository, "target");
        Commit(repository, "incoming contents", "Incoming change");
        repository.Git("config", "commit.gpgSign", "true");
        repository.Git("config", "gpg.program", "/usr/bin/false");
        repository.Git("config", "gpg.format", "openpgp");

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            CreateOperations()
                .MergeAsync(
                    repository.Path,
                    Name(repository),
                    "target",
                    "main",
                    RepositoryFastForward.Never,
                    null,
                    Token
                )
        );

        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, error.Code);
        Assert.Contains("sign", error.Message, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(target, Revision(repository, "target"));
        Assert.Equal("main", repository.Git("branch", "--show-current").Trim());
    }

    private static TempGitRepository CreateRepository()
    {
        var repository = TempGitRepository.Create();
        repository.Git("symbolic-ref", "HEAD", "refs/heads/main");
        Commit(repository, "base", "Initial commit");
        return repository;
    }

    private static void Commit(TempGitRepository repository, string contents, string subject)
    {
        repository.Write("README.md", contents + "\n");
        repository.Git("add", "README.md");
        repository.Git("commit", "-m", subject);
    }

    private static string Name(TempGitRepository repository) => Path.GetFileName(repository.Path);

    private static string Revision(TempGitRepository repository, string reference) =>
        repository.Git("rev-parse", reference).Trim();

    private static RepositoryBranchOperations CreateOperations() => new RepositoryGitTestServices().BranchOperations;
}
