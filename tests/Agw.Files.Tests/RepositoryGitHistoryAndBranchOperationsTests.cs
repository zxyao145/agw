using Agw.Files.Abstracts;
using Agw.Files.Infrastructure.Git;
using Agw.Shared.Exceptions;

namespace Agw.Files.Tests.Infrastructure.Git;

public sealed class RepositoryGitHistoryAndBranchOperationsTests
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;
    public static bool IsUnix => !OperatingSystem.IsWindows();

    [Fact]
    public async Task ListBranchesAsync_DifferentCommitterDates_OrdersEachGroupNewestFirstBeforePaging()
    {
        using var repository = CreateRepository();
        var history = CreateServices().History;
        var name = RepositoryName(repository);
        repository.Git("branch", "alpha");
        repository.Git("update-ref", "refs/remotes/origin/alpha", Head(repository));

        // Git 的提交时间精度为秒。
        // Git stores commit timestamps in whole seconds.
        await Task.Delay(TimeSpan.FromSeconds(1), Token);
        repository.Git("commit", "--allow-empty", "--date=2000-01-01T00:00:00Z", "-m", "Recent commit");
        repository.Git("branch", "zulu");
        repository.Git("update-ref", "refs/remotes/origin/zulu", Head(repository));

        var first = await history.ListBranchesAsync(repository.Path, name, Token, new(Limit: 2));
        var second = await history.ListBranchesAsync(repository.Path, name, Token, new(Skip: 2, Limit: 2));
        var last = await history.ListBranchesAsync(repository.Path, name, Token, new(Skip: 4, Limit: 2));

        Assert.Equal(["main", "zulu"], first.Local.Select(branch => branch.Name));
        Assert.Equal("alpha", Assert.Single(second.Local).Name);
        Assert.Equal("origin/zulu", Assert.Single(second.Remote).Name);
        Assert.Equal("origin/alpha", Assert.Single(last.Remote).Name);
        Assert.False(last.HasMore);
    }

    [Fact]
    public async Task RunLimitedAsync_BlobAtByteLimit_PreservesLineEndingsAndDetectsOverflow()
    {
        using var repository = CreateRepository();
        const string content = "正文\r\nsecond\n\n";
        repository.Write("text.txt", content);
        Commit(repository, "Text with mixed line endings");
        var git = new GitCli();
        string[] arguments = ["cat-file", "blob", "HEAD:text.txt"];
        var size = System.Text.Encoding.UTF8.GetByteCount(content);

        var exact = await git.RunLimitedAsync(repository.Path, arguments, size, new(), Token);
        Assert.True(exact.Result.IsSuccess);
        Assert.False(exact.StandardOutputTruncated);
        Assert.Equal(content, exact.Result.StandardOutput);
        var shortRead = await git.RunLimitedAsync(repository.Path, arguments, size - 1, new(), Token);
        Assert.True(shortRead.StandardOutputTruncated);
        Assert.Equal(content[..^1], shortRead.Result.StandardOutput);
        using var canceled = new CancellationTokenSource();
        canceled.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            git.RunLimitedAsync(repository.Path, arguments, size, new(), canceled.Token)
        );
        var blob = await CreateServices()
            .Workspace.ReadBlobAsync(repository.Path, RepositoryName(repository), Head(repository), "text.txt", Token);
        Assert.Equal(content, blob.Content);
    }

    [Fact]
    public async Task RunLimitedAsync_WaitingForBlobId_CancelsWithoutWaitingForInput()
    {
        using var repo = CreateRepository();
        using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(Token);
        var input = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var read = new GitCli().RunLimitedAsync(
            repo.Path,
            ["cat-file", "--batch=%(objecttype)"],
            1024,
            new GitRunOptions { InputLine = input.Task },
            cancellation.Token
        );
        cancellation.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => read.WaitAsync(TimeSpan.FromSeconds(10), Token));
    }

    [Fact]
    public async Task ReadBlobAsync_CommitObject_ValidatesTypeAndSizeBeforeReadingContent()
    {
        using var repo = CreateRepository();
        var workspace = CreateServices().Workspace;
        var name = RepositoryName(repo);
        const int size = 2 * 1024 * 1024 + 1;
        repo.WriteBytes("large.bin", new byte[size]);
        repo.WriteBytes("binary.bin", [1, 0, 2]);
        Commit(repo, "Binary files");
        var commit = Head(repo);
        var tree = repo.Git("rev-parse", "HEAD^{tree}").Trim();

        var large = await workspace.ReadBlobAsync(repo.Path, name, commit, "large.bin", Token);
        Assert.Equal(new RepositoryBlob(null, size, false, true), large);
        var binary = await workspace.ReadBlobAsync(repo.Path, name, commit, "binary.bin", Token);
        Assert.Equal(new RepositoryBlob(null, 3, true, false), binary);
        var error = await Assert.ThrowsAsync<AgwException>(() =>
            workspace.ReadBlobAsync(repo.Path, name, tree, "README.md", Token)
        );
        Assert.Equal(ErrorCodes.ResourceNotFound.Code, error.Code);
    }

    [Fact]
    public async Task ReadBlobAsync_ReplacedObject_MatchesGitForHistoryAndLinePreview()
    {
        using var repo = CreateRepository();
        var workspace = CreateServices().Workspace;
        var name = RepositoryName(repo);
        repo.Write("replacement", "replacement text\n");
        var original = repo.Git("rev-parse", "HEAD:README.md").Trim();
        var replacement = repo.Git("hash-object", "-w", "replacement").Trim();
        repo.Git("replace", original, replacement);
        repo.Write("README.md", "new working text\n");

        var file = await workspace.ReadBlobAsync(repo.Path, name, Head(repo), "README.md", Token);
        var preview = await workspace.LineDiffAsync(repo.Path, name, "main", "README.md", Token);
        Assert.Equal("replacement text\n", file.Content);
        Assert.Equal(["replacement text\n", "new working text\n"], preview.Lines.Select(line => line.Text));
    }

    [Fact]
    public async Task ResolveAsync_OverlappingBranchNames_UsesExactLocalThenRemote()
    {
        using var repository = CreateRepository();
        var original = Head(repository);
        repository.Git("update-ref", "refs/remotes/origin/main", original);
        repository.Git("branch", "origin/main/child");
        repository.Write("README.md", "local\n");
        Commit(repository, "Advance local branch");
        var refs = new GitRefs(new GitCli());
        var remote = await refs.ResolveAsync(repository.Path, "origin/main", Token);
        Assert.Equal(GitReferenceKind.RemoteBranch, remote.Kind);
        Assert.Equal(original, remote.Commit);

        repository.Git("branch", "-d", "origin/main/child");
        repository.Git("branch", "origin/main");
        var local = await refs.ResolveAsync(repository.Path, "origin/main", Token);
        Assert.Equal(GitReferenceKind.LocalBranch, local.Kind);
        Assert.Equal(Head(repository), local.Commit);
        foreach (var name in new[] { "origin", "origin/*", "main~1", "main^{tree}" })
        {
            var error = await Assert.ThrowsAsync<AgwException>(() => refs.ResolveAsync(repository.Path, name, Token));
            Assert.Equal(ErrorCodes.ResourceNotFound.Code, error.Code);
        }
    }

    [Fact]
    public async Task ListBranchesAsync_MultiplePages_PreservesOrderSelectionAndSearch()
    {
        using var repository = CreateRepository();
        var services = CreateServices();
        var name = RepositoryName(repository);
        var head = Head(repository);
        repository.Git("remote", "add", "origin", repository.Path);
        repository.Git("branch", "alpha");
        for (var index = 0; index < 70; index++)
            repository.Git("update-ref", $"refs/remotes/origin/topic/{index:D2}", head);
        repository.Git("update-ref", "refs/remotes/origin/main", head);
        repository.Git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
        var snapshot = await services.Workspace.ReadSnapshotAsync(repository.Path, name, "origin/topic/69", Token);
        Assert.Equal("origin/topic/69", snapshot.Branch);
        Assert.NotNull(snapshot.Tree);
        var first = Assert.IsType<RepositoryBranchList>(snapshot.Branches);
        Assert.Equal("main", first.DefaultBranch);
        Assert.Equal(["main", "alpha"], first.Local.Select(item => item.Name));
        Assert.Equal(62, first.Remote.Length);
        Assert.True(first.HasMore);
        var last = await services.History.ListBranchesAsync(repository.Path, name, Token, new(Skip: 64, Limit: 9));
        Assert.Empty(last.Local);
        Assert.False(last.HasMore);
        Assert.Equal(
            new[] { "origin/main" }.Concat(Enumerable.Range(0, 70).Select(index => $"origin/topic/{index:D2}")),
            first.Remote.Concat(last.Remote).Select(item => item.Name)
        );

        var filtered = await services.History.ListBranchesAsync(
            repository.Path,
            name,
            Token,
            new(Skip: 8, Limit: 2, RemoteOnly: true, Query: "TOPIC/6")
        );
        Assert.Equal(["origin/topic/68", "origin/topic/69"], filtered.Remote.Select(item => item.Name));
        Assert.False(filtered.HasMore);
        var subject = await services.History.ListBranchesAsync(
            repository.Path,
            name,
            Token,
            new(Limit: 1, RemoteOnly: true, Query: "initial", SearchSubjects: true)
        );
        Assert.Equal("origin/main", Assert.Single(subject.Remote).Name);
        Assert.True(subject.HasMore);
        var missing = await services.History.ListBranchesAsync(
            repository.Path,
            name,
            Token,
            new(Query: "origin/topic/6", Exact: true)
        );
        Assert.Empty(missing.Remote);
        Assert.False(missing.HasMore);
        var created = await services.BranchOperations.CreateBranchAsync(
            repository.Path,
            name,
            "created",
            "origin/topic/69",
            Token
        );
        Assert.True(created.HasMore);
        Assert.Equal(64, created.Local.Length + created.Remote.Length);
        Assert.Contains(created.Local, item => item.Name == "created" && item.Head == head);
    }

    [Theory]
    [InlineData(-1, 1)]
    [InlineData(0, 0)]
    [InlineData(0, 101)]
    public async Task ListBranchesAsync_InvalidPage_RejectsRequest(int skip, int limit)
    {
        using var repository = CreateRepository();
        var error = await Assert.ThrowsAsync<AgwException>(() =>
            CreateServices()
                .History.ListBranchesAsync(repository.Path, RepositoryName(repository), Token, new(skip, limit))
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
    }

    [Theory(SkipUnless = nameof(IsUnix), Skip = "Creating a directory symlink may require privileges on Windows.")]
    [InlineData(false)]
    [InlineData(true)]
    public async Task MergeAsync_ProjectAncestorIsSymbolicLink_UpdatesManagedWorktree(bool createThroughAlias)
    {
        var parent = TestDirectoryHelper.Create("repository-symlinks");
        try
        {
            var physicalParent = Directory.CreateDirectory(Path.Combine(parent, "physical")).FullName;
            var physicalRoot = Directory.CreateDirectory(Path.Combine(physicalParent, "project")).FullName;
            Directory.CreateSymbolicLink(Path.Combine(parent, "alias"), physicalParent);
            using var repository = TempGitRepository.InitializeIn(physicalRoot);
            repository.Git("symbolic-ref", "HEAD", "refs/heads/main");
            repository.Write("README.md", "base\n");
            repository.CommitAll();
            var root = Path.Combine(parent, "alias", "project");
            const string relative = ".worktrees/target";
            var checkout = Path.Combine(createThroughAlias ? root : physicalRoot, relative);
            repository.Git("worktree", "add", "-b", "target", checkout);
            repository.Write("README.md", "incoming\n");
            repository.CommitAll();
            var services = CreateServices();

            var branches = await services.History.ListBranchesAsync(root, "project", Token);
            var update = await services.BranchOperations.MergeAsync(
                root,
                "project",
                "target",
                "main",
                RepositoryFastForward.Only,
                null,
                Token
            );

            var target = Assert.Single(branches.Local, branch => branch.Name == "target");
            Assert.Equal(relative, target.Checkout);
            Assert.False(target.CheckedOutOutsideProject);
            Assert.Equal(Head(repository), update.After);
            Assert.Equal("incoming\n", File.ReadAllText(repository.GetPath($"{relative}/README.md")));
        }
        finally
        {
            TestDirectoryHelper.Delete(parent);
        }
    }

    [Fact]
    public async Task ListBranchesAsync_RemovedWorktreeDirectory_ReportsManagedLocation()
    {
        using var repository = CreateRepository();
        const string relative = ".worktrees/target";
        repository.Git("worktree", "add", "-b", "target", repository.GetPath(relative));
        Directory.Delete(repository.GetPath(relative), recursive: true);

        var branches = await CreateServices()
            .History.ListBranchesAsync(repository.Path, RepositoryName(repository), Token);

        var target = Assert.Single(branches.Local, branch => branch.Name == "target");
        Assert.Equal(relative, target.Checkout);
        Assert.False(target.CheckedOutOutsideProject);
    }

    [Fact]
    public async Task ReadCommitAsync_RenameBinaryAndRoot_ReturnsGitMetadata()
    {
        using var repository = CreateRepository();
        var services = CreateServices();
        var root = repository.Path;
        var initial = Head(repository);
        repository.Git("tag", "-a", "v1", "-m", "Initial release", initial);
        repository.Git("update-ref", "refs/remotes/origin/main", initial);
        repository.Git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

        repository.Write("old.txt", "one\ntwo\nthree\nfour\n");
        Commit(repository, "Add rename source");
        repository.Git("mv", "old.txt", "new.txt");
        repository.Write("new.txt", "one\ntwo\nthree\nchanged\n");
        repository.WriteBytes("binary.bin", [0, 1, 2, 3]);
        Commit(repository, "Rename and add binary");
        var latest = Head(repository);

        var branches = await services.History.ListBranchesAsync(root, RepositoryName(repository), Token);
        Assert.Equal("main", branches.DefaultBranch);
        Assert.Equal("main", Assert.Single(branches.Local).Name);
        Assert.Equal("", branches.Local[0].Checkout);
        Assert.Equal("origin/main", Assert.Single(branches.Remote).Name);

        var firstPage = await services.History.ReadLogAsync(root, RepositoryName(repository), "main", 0, 1, Token);
        Assert.Equal(latest, firstPage.Head);
        Assert.True(firstPage.HasMore);
        Assert.Equal(latest, Assert.Single(firstPage.Commits).Id);
        Assert.Contains(
            firstPage.Commits[0].Refs,
            reference => reference.Name == "main" && reference.Kind == RepositoryRefKind.Local
        );

        var detail = await services.History.ReadCommitAsync(root, RepositoryName(repository), latest, Token);
        var renamed = Assert.Single(detail.Files, file => file.Status == RepositoryCommitFileStatus.Renamed);
        Assert.Equal("new.txt", renamed.Path);
        Assert.Equal("old.txt", renamed.OldPath);
        var binary = Assert.Single(detail.Files, file => file.Path == "binary.bin");
        Assert.Null(binary.Additions);
        Assert.Null(binary.Deletions);
        var patch = await services.History.ReadCommitDiffAsync(
            root,
            RepositoryName(repository),
            latest,
            "new.txt",
            "old.txt",
            Token
        );
        Assert.Contains("rename from old.txt", patch.Patch);
        var wrongSource = await Assert.ThrowsAsync<AgwException>(() =>
            services.History.ReadCommitDiffAsync(
                root,
                RepositoryName(repository),
                latest,
                "new.txt",
                "README.md",
                Token
            )
        );
        Assert.Equal(ErrorCodes.ResourceNotFound.Code, wrongSource.Code);
        var binaryDiff = await services.History.ReadCommitDiffAsync(
            root,
            RepositoryName(repository),
            latest,
            "binary.bin",
            null,
            Token
        );
        Assert.True(binaryDiff.IsBinary);
        Assert.Null(binaryDiff.Patch);

        var rootDetail = await services.History.ReadCommitAsync(root, RepositoryName(repository), initial, Token);
        Assert.Null(rootDetail.Base);
        Assert.Contains(
            rootDetail.Commit.Refs,
            reference => reference.Name == "v1" && reference.Kind == RepositoryRefKind.Tag
        );
        Assert.Equal(RepositoryCommitFileStatus.Added, Assert.Single(rootDetail.Files).Status);
    }

    [Fact]
    public async Task ReadCommitAsync_CommitAndParentMatchFileNames_ReturnsChangedFiles()
    {
        using var repository = CreateRepository();
        var services = CreateServices();
        var parent = Head(repository);
        repository.Write("changed.txt", "contents\n");
        Commit(repository, "Add changed file");
        var commit = Head(repository);
        repository.Write(parent, "Path matches the parent ID.\n");
        repository.Write(commit, "Path matches the commit ID.\n");

        var detail = await services.History.ReadCommitAsync(repository.Path, RepositoryName(repository), commit, Token);

        Assert.Equal(parent, detail.Base);
        var file = Assert.Single(detail.Files);
        Assert.Equal("changed.txt", file.Path);
        Assert.Equal(1, file.Additions);
    }

    [Fact]
    public async Task ListBranchesAsync_TrackingBranches_ReportsAheadBehindGoneAndCheckout()
    {
        using var repository = CreateRepository();
        var services = CreateServices();
        var root = repository.Path;
        var baseCommit = Head(repository);
        repository.Git("remote", "add", "origin", "https://example.invalid/agw.git");
        repository.Git("update-ref", "refs/remotes/origin/main", baseCommit);
        repository.Git("update-ref", "refs/remotes/origin/gone", baseCommit);
        repository.Git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
        repository.Git("branch", "tracking", baseCommit);
        repository.Git("branch", "--set-upstream-to=origin/main", "tracking");
        repository.Git("branch", "gone", baseCommit);
        repository.Git("branch", "--set-upstream-to=origin/gone", "gone");
        repository.Git("branch", "untracked", baseCommit);
        repository.Write("first.txt", "first\n");
        Commit(repository, "First main commit");
        var first = Head(repository);
        repository.Write("second.txt", "second\n");
        Commit(repository, "Second main commit");
        repository.Git("update-ref", "refs/remotes/origin/main", first);
        repository.Git("branch", "--set-upstream-to=origin/main", "main");
        repository.Git("update-ref", "-d", "refs/remotes/origin/gone");

        var branches = await services.History.ListBranchesAsync(root, RepositoryName(repository), Token);

        var main = Assert.Single(branches.Local, branch => branch.Name == "main");
        Assert.Equal(1, main.Ahead);
        Assert.Equal(0, main.Behind);
        Assert.Equal("", main.Checkout);
        Assert.False(main.CheckedOutOutsideProject);
        var tracking = Assert.Single(branches.Local, branch => branch.Name == "tracking");
        Assert.Equal(0, tracking.Ahead);
        Assert.Equal(1, tracking.Behind);
        var gone = Assert.Single(branches.Local, branch => branch.Name == "gone");
        Assert.True(gone.UpstreamGone);
        Assert.Null(gone.Ahead);
        Assert.Null(gone.Behind);
        var untracked = Assert.Single(branches.Local, branch => branch.Name == "untracked");
        Assert.Null(untracked.Upstream);
        Assert.Null(untracked.Ahead);
        Assert.Null(untracked.Behind);
        Assert.False(untracked.UpstreamGone);
        Assert.Equal(["origin/main"], branches.Remote.Select(branch => branch.Name));
    }

    [Fact]
    public async Task CompareAsync_CherryPickedChanges_MarksEquivalentCommitsOnBothSides()
    {
        using var repository = CreateRepository();
        var services = CreateServices();
        var root = repository.Path;
        var mergeBase = Head(repository);
        repository.Git("switch", "-c", "left");
        repository.Write("patch.txt", "same change\n");
        Commit(repository, "Left wording");
        var leftCommit = Head(repository);
        repository.Git("switch", "main");
        repository.Git("switch", "-c", "right");
        repository.Git("cherry-pick", leftCommit);
        repository.Git("commit", "--quiet", "--amend", "-m", "Different wording");

        var compare = await services.History.CompareAsync(root, RepositoryName(repository), "left", "right", Token);

        Assert.Equal(mergeBase, compare.MergeBase?.Id);
        Assert.Equal(1, compare.Left.Count);
        Assert.Equal(1, compare.Right.Count);
        Assert.True(Assert.Single(compare.Left.Commits).Equivalent);
        Assert.True(Assert.Single(compare.Right.Commits).Equivalent);
    }

    [Fact]
    public async Task CompareAsync_UnrelatedHistories_ReturnsNullMergeBase()
    {
        using var repository = CreateRepository();
        var services = CreateServices();
        repository.Git("switch", "--orphan", "unrelated");
        repository.Write("other.txt", "unrelated\n");
        Commit(repository, "Unrelated root");

        var compare = await services.History.CompareAsync(
            repository.Path,
            RepositoryName(repository),
            "main",
            "unrelated",
            Token
        );

        Assert.Null(compare.MergeBase);
        Assert.Equal(1, compare.Left.Count);
        Assert.Equal(1, compare.Right.Count);
    }

    [Fact]
    public async Task ReadLogAsync_DecoratedCommit_MatchesDetailsAndComparison()
    {
        using var repository = CreateRepository();
        repository.Git("branch", "previous");
        repository.Write("text.txt", "change\n");
        Commit(repository, "Decorated commit");
        var head = Head(repository);
        repository.Git("tag", "main", head);
        repository.Git("tag", "-a", "release,one", "-m", "Annotation", head);
        repository.Git("update-ref", "refs/remotes/origin/main", head);
        repository.Git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
        repository.Git("update-ref", "refs/other/internal", head);
        repository.Git("config", "color.ui", "always");
        repository.Git("config", "log.excludeDecoration", "refs/tags/*");
        var history = CreateServices().History;
        var root = repository.Path;
        var name = RepositoryName(repository);
        RepositoryRef[] expected =
        [
            new("main", RepositoryRefKind.Local),
            new("main", RepositoryRefKind.Tag),
            new("origin/main", RepositoryRefKind.Remote),
            new("release,one", RepositoryRefKind.Tag),
        ];

        var page = await history.ReadLogAsync(root, name, "main", 0, 1, Token);
        var detail = await history.ReadCommitAsync(root, name, head, Token);
        var compare = await history.CompareAsync(root, name, "previous", "main", Token);

        Assert.Equal(expected, Assert.Single(page.Commits).Refs);
        Assert.Equal(expected, detail.Commit.Refs);
        Assert.Equal(expected, Assert.Single(compare.Right.Commits).Refs);
    }

    [Fact]
    public async Task ReadLogAsync_PinnedHead_KeepsPagesStableAndRejectsInvalidPagination()
    {
        using var repository = CreateRepository();
        var services = CreateServices();
        var root = repository.Path;
        var first = Head(repository);
        repository.Write("second.txt", "second\n");
        Commit(repository, "Second commit");
        var second = Head(repository);
        repository.Write("third.txt", "third\n");
        Commit(repository, "Third commit");
        var third = Head(repository);
        repository.Write(third, "This path matches a commit ID.\n");

        var pageOne = await services.History.ReadLogAsync(root, RepositoryName(repository), "main", 0, 1, Token);
        repository.Git("update-ref", "refs/heads/main", first, third);
        var pageTwo = await services.History.ReadLogAsync(root, RepositoryName(repository), pageOne.Head, 1, 1, Token);

        Assert.Equal(third, pageOne.Head);
        Assert.Equal(third, pageTwo.Head);
        Assert.Equal(second, Assert.Single(pageTwo.Commits).Id);
        var invalidLimit = await Assert.ThrowsAsync<AgwException>(() =>
            services.History.ReadLogAsync(root, RepositoryName(repository), pageOne.Head, 0, 501, Token)
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, invalidLimit.Code);
        var invalidSkip = await Assert.ThrowsAsync<AgwException>(() =>
            services.History.ReadLogAsync(root, RepositoryName(repository), pageOne.Head, -1, 1, Token)
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, invalidSkip.Code);
    }

    [Fact]
    public async Task ReadCommitDiffAsync_RootTagAndLiteralPath_ReturnsNativePatchAndChecksCommitType()
    {
        using var repo = CreateRepository();
        var history = CreateServices().History;
        var name = RepositoryName(repo);
        repo.Git("tag", "-a", "release", "-m", "Initial release");
        var tag = repo.Git("rev-parse", "release").Trim();
        var first = await history.ReadCommitDiffAsync(repo.Path, name, tag, "README.md", null, Token);
        Assert.Null(first.Base);
        Assert.Equal(repo.Git("diff-tree", "--root", "--no-commit-id", "-p", "HEAD", "--", "README.md"), first.Patch);

        const string path = "文件 [x].txt";
        var parent = Head(repo);
        repo.Write(path, "正文\r\nlast");
        repo.Write("文件 x.txt", "other\n");
        Commit(repo, "Literal paths");
        var diff = await history.ReadCommitDiffAsync(repo.Path, name, Head(repo), path, null, Token);
        Assert.Equal(parent, diff.Base);
        Assert.Equal(repo.Git("--literal-pathspecs", "diff", "HEAD^", "HEAD", "--", path), diff.Patch);
        var tree = repo.Git("rev-parse", "HEAD^{tree}").Trim();
        foreach (var id in new[] { tree, new string('0', 40) })
        {
            var error = await Assert.ThrowsAsync<AgwException>(() =>
                history.ReadCommitDiffAsync(repo.Path, name, id, path, null, Token)
            );
            Assert.Equal(ErrorCodes.ResourceNotFound.Code, error.Code);
        }
        var named = await Assert.ThrowsAsync<AgwException>(() =>
            history.ReadCommitDiffAsync(repo.Path, name, "main", path, null, Token)
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, named.Code);
    }

    [Fact]
    public async Task ReadCommitDiffAsync_PatchAtByteLimit_CountsOnlyOriginalPatchBytes()
    {
        using var repo = CreateRepository();
        var history = CreateServices().History;
        const string path = "limit.txt";
        const int limit = 2 * 1024 * 1024;
        repo.Git("config", "core.abbrev", "12");
        repo.Write(path, "x\n");
        repo.Git("add", "--", path);
        var sample = repo.Git("diff", "--cached", "--", path);
        var size = limit - System.Text.Encoding.UTF8.GetByteCount(sample) + 2;
        var data = new byte[size];
        Array.Fill(data, (byte)'a');
        data[0] = 0xff;
        data[^1] = (byte)'\n';
        repo.WriteBytes(path, data);
        Commit(repo, "Patch at limit");
        var patch = await history.ReadCommitDiffAsync(repo.Path, RepositoryName(repo), Head(repo), path, null, Token);
        Assert.False(patch.TooLarge);
        Assert.Equal(repo.Git("diff", "HEAD^", "HEAD", "--", path), patch.Patch);
    }

    [Fact]
    public async Task ReadCommitDiffAsync_LargeTextPatch_ReturnsTooLargeWithoutPatch()
    {
        using var repository = CreateRepository();
        var services = CreateServices();
        repository.Write("large.txt", new string('x', 2 * 1024 * 1024 + 64));
        Commit(repository, "Add large file");

        var diff = await services.History.ReadCommitDiffAsync(
            repository.Path,
            RepositoryName(repository),
            Head(repository),
            "large.txt",
            null,
            Token
        );

        Assert.False(diff.IsBinary);
        Assert.True(diff.TooLarge);
        Assert.Null(diff.Patch);
    }

    [Fact]
    public async Task ReadCommitDiffAsync_PathMissingFromCommit_ReturnsResourceNotFound()
    {
        using var repository = CreateRepository();
        var services = CreateServices();

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            services.History.ReadCommitDiffAsync(
                repository.Path,
                RepositoryName(repository),
                Head(repository),
                "missing.txt",
                null,
                Token
            )
        );

        Assert.Equal(ErrorCodes.ResourceNotFound.Code, error.Code);
    }

    [Fact]
    public async Task CreateBranchAsync_ValidAndInvalidNames_TracksRemoteAndRejectsInvalidOrDuplicateNames()
    {
        using var repository = CreateRepository();
        var services = CreateServices();
        var root = repository.Path;
        var head = Head(repository);
        repository.Git("remote", "add", "origin", "https://example.invalid/agw.git");
        repository.Git("update-ref", "refs/remotes/origin/upstream", head);

        await services.BranchOperations.CreateBranchAsync(
            root,
            RepositoryName(repository),
            "remote-copy",
            "origin/upstream",
            Token
        );
        Assert.Equal(
            "refs/remotes/origin/upstream",
            repository.Git("for-each-ref", "--format=%(upstream)", "refs/heads/remote-copy").Trim()
        );

        repository.Git("config", "branch.autoSetupMerge", "always");
        await services.BranchOperations.CreateBranchAsync(
            root,
            RepositoryName(repository),
            "local-copy",
            "main",
            Token
        );
        Assert.Equal("", repository.Git("for-each-ref", "--format=%(upstream)", "refs/heads/local-copy").Trim());

        await services.BranchOperations.CreateBranchAsync(root, RepositoryName(repository), "commit-copy", head, Token);
        Assert.Equal("", repository.Git("for-each-ref", "--format=%(upstream)", "refs/heads/commit-copy").Trim());

        repository.Git("switch", "-c", "previous");
        repository.Git("switch", "main");
        var shorthand = await Assert.ThrowsAsync<AgwException>(() =>
            services.BranchOperations.CreateBranchAsync(root, RepositoryName(repository), "@{-1}", "main", Token)
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, shorthand.Code);
        var invalid = await Assert.ThrowsAsync<AgwException>(() =>
            services.BranchOperations.CreateBranchAsync(root, RepositoryName(repository), "bad..name", "main", Token)
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, invalid.Code);
        var leadingDash = await Assert.ThrowsAsync<AgwException>(() =>
            services.BranchOperations.CreateBranchAsync(root, RepositoryName(repository), "-option", "main", Token)
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, leadingDash.Code);
        var duplicate = await Assert.ThrowsAsync<AgwException>(() =>
            services.BranchOperations.CreateBranchAsync(root, RepositoryName(repository), "main", "local-copy", Token)
        );
        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, duplicate.Code);
        Assert.Equal(head, Head(repository));
    }

    [Fact]
    public async Task DeleteBranchAsync_MergedLocalBranch_RemovesOnlyTheLocalRef()
    {
        using var repository = CreateRepository();
        var head = Head(repository);
        repository.Git("branch", "topic/merged");
        repository.Git("update-ref", "refs/remotes/origin/topic/merged", head);

        var branches = await CreateServices()
            .BranchOperations.DeleteBranchAsync(repository.Path, RepositoryName(repository), "topic/merged", Token);

        Assert.Equal("main", Assert.Single(branches.Local).Name);
        Assert.Equal("origin/topic/merged", Assert.Single(branches.Remote).Name);
        Assert.Equal(head, Head(repository));
    }

    [Fact]
    public async Task DeleteBranchAsync_BranchNameWithDifferentCase_PreservesLocalRef()
    {
        using var repository = CreateRepository();
        var operations = CreateServices().BranchOperations;
        var head = Head(repository);
        repository.Git("branch", "topic");

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            operations.DeleteBranchAsync(repository.Path, RepositoryName(repository), "TOPIC", Token)
        );

        Assert.Equal(ErrorCodes.ResourceNotFound.Code, error.Code);
        Assert.Equal(head, repository.Git("rev-parse", "refs/heads/topic").Trim());
    }

    [Fact]
    public async Task DeleteBranchAsync_ProtectedBranches_PreservesDefaultAndWorktreesWithChanges()
    {
        using var repository = CreateRepository();
        var operations = CreateServices().BranchOperations;
        var head = Head(repository);
        repository.Git("update-ref", "refs/remotes/origin/main", head);
        repository.Git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
        repository.Git("switch", "-c", "current", "main");
        var dirtyCheckout = repository.GetPath(".worktrees/checked-out");
        repository.Git("worktree", "add", "-b", "checked-out", dirtyCheckout);
        repository.Write(".worktrees/checked-out/draft.txt", "Uncommitted work");
        repository.Write("draft.txt", "Uncommitted work");

        foreach (var branch in new[] { "main", "checked-out", "current" })
        {
            var error = await Assert.ThrowsAsync<AgwException>(() =>
                operations.DeleteBranchAsync(repository.Path, RepositoryName(repository), branch, Token)
            );

            Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, error.Code);
            Assert.Equal(head, repository.Git("rev-parse", $"refs/heads/{branch}").Trim());
        }
        Assert.Equal("Uncommitted work", File.ReadAllText(Path.Combine(dirtyCheckout, "draft.txt")));
        Assert.Equal("Uncommitted work", File.ReadAllText(repository.GetPath("draft.txt")));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task DeleteBranchAsync_UnmergedLinkedWorktree_RemovesCheckoutAndBranch(bool outsideProject)
    {
        using var repository = CreateRepository();
        using var outside = outsideProject ? TempGitRepository.Create() : null;
        var services = CreateServices();
        var checkout = outside?.GetPath("linked checkout") ?? repository.GetPath(".worktrees/linked checkout");
        var name = RepositoryName(repository);
        repository.Git("worktree", "add", "-b", "topic", checkout);
        repository.Git("-C", checkout, "commit", "--allow-empty", "-m", "Unmerged commit");

        var branches = await services.History.ListBranchesAsync(repository.Path, name, Token);
        var topic = Assert.Single(branches.Local, branch => branch.Name == "topic");
        Assert.Equal(checkout, Path.GetFullPath(Assert.Single(topic.LinkedWorktreePaths)));
        Assert.Equal(outsideProject, topic.CheckedOutOutsideProject);
        var stale = await Assert.ThrowsAsync<AgwException>(() =>
            services.BranchOperations.DeleteBranchAsync(repository.Path, name, "topic", Token, [])
        );
        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, stale.Code);
        Assert.True(Directory.Exists(checkout));

        var updated = await services.BranchOperations.DeleteBranchAsync(
            repository.Path,
            name,
            "topic",
            Token,
            topic.LinkedWorktreePaths
        );
        Assert.Equal("main", Assert.Single(updated.Local).Name);
        Assert.False(Directory.Exists(checkout));
        Assert.DoesNotContain("branch refs/heads/topic", repository.Git("worktree", "list", "--porcelain"));
        Assert.Empty(repository.Git("branch", "--list", "topic").Trim());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task DeleteBranchAsync_UnmergedLocalBranch_DeletesBranchAndLeavesMainCheckedOut(bool checkedOut)
    {
        using var repository = CreateRepository();
        repository.Git("update-ref", "refs/remotes/origin/main", Head(repository));
        repository.Git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
        repository.Git("switch", "-c", "topic");
        repository.Write("unmerged.txt", "Unmerged change\n");
        Commit(repository, "Unmerged commit");
        if (!checkedOut)
            repository.Git("switch", "main");

        var branches = await CreateServices()
            .BranchOperations.DeleteBranchAsync(repository.Path, RepositoryName(repository), "topic", Token, []);

        Assert.Equal("main", Assert.Single(branches.Local).Name);
        Assert.Equal("main", repository.Git("branch", "--show-current").Trim());
        Assert.True(File.Exists(repository.GetPath("README.md")));
        Assert.False(File.Exists(repository.GetPath("unmerged.txt")));
    }

    [Fact]
    public async Task MergeAsync_UncheckedOutTarget_CreatesMergeCommitWithoutChangingCurrentWorktree()
    {
        using var repository = CreateRepository();
        var services = CreateServices();
        var root = repository.Path;
        var baseCommit = Head(repository);
        repository.Git("branch", "target", baseCommit);
        repository.Git("switch", "-c", "source", baseCommit);
        repository.Write("source.txt", "source\n");
        Commit(repository, "Source commit");
        var sourceHead = Head(repository);
        repository.Git("update-ref", "refs/remotes/origin/source", sourceHead);
        repository.Git("switch", "main");

        var update = await services.BranchOperations.MergeAsync(
            root,
            RepositoryName(repository),
            "target",
            "source",
            RepositoryFastForward.Never,
            null,
            Token
        );

        Assert.Equal(baseCommit, update.Before);
        Assert.Equal(update.After, repository.Git("rev-parse", "target").Trim());
        Assert.Single(update.Created);
        Assert.Equal(
            [baseCommit, sourceHead],
            repository
                .Git("show", "-s", "--format=%P", "target")
                .Trim()
                .Split(' ', StringSplitOptions.RemoveEmptyEntries)
        );
        Assert.Equal("main", repository.Git("branch", "--show-current").Trim());
        Assert.Equal(baseCommit, Head(repository));
        Assert.False(File.Exists(repository.GetPath("source.txt")));
        Assert.StartsWith("Merge branch 'source' into target", repository.Git("show", "-s", "--format=%s", "target"));

        var log = await services.History.ReadLogAsync(root, RepositoryName(repository), "target", 0, 2, Token);
        Assert.Equal([baseCommit, sourceHead], log.Commits[0].Parents);
        Assert.Contains(
            log.Commits[1].Refs,
            reference => reference.Name == "origin/source" && reference.Kind == RepositoryRefKind.Remote
        );
        var detail = await services.History.ReadCommitAsync(root, RepositoryName(repository), update.After, Token);
        Assert.Equal(baseCommit, detail.Base);
        Assert.Equal("source.txt", Assert.Single(detail.Files).Path);
        var diff = await services.History.ReadCommitDiffAsync(
            root,
            RepositoryName(repository),
            update.After,
            "source.txt",
            null,
            Token
        );
        Assert.Equal(baseCommit, diff.Base);
        Assert.Equal(repository.Git("diff", baseCommit, update.After, "--", "source.txt"), diff.Patch);
    }

    [Fact]
    public async Task MergeAsync_FastForwardAllowed_FastForwardsAndReportsNoOpWhenCurrent()
    {
        using var repository = CreateRepository();
        var operations = CreateServices().BranchOperations;
        var before = Head(repository);
        repository.Git("branch", "target");
        repository.Write("incoming.txt", "incoming\n");
        Commit(repository, "Advance main");
        var source = Head(repository);

        var update = await operations.MergeAsync(
            repository.Path,
            RepositoryName(repository),
            "target",
            "main",
            RepositoryFastForward.Allow,
            null,
            Token
        );
        var current = await operations.MergeAsync(
            repository.Path,
            RepositoryName(repository),
            "target",
            "main",
            RepositoryFastForward.Allow,
            null,
            Token
        );

        Assert.Equal(before, update.Before);
        Assert.Equal(source, update.After);
        Assert.Empty(update.Created);
        Assert.Equal(source, current.Before);
        Assert.Equal(current.Before, current.After);
        Assert.Empty(current.Created);
    }

    [Fact]
    public async Task RebaseAsync_UpstreamIsBaseOfLinearHistory_PreservesTargetCommit()
    {
        using var repository = CreateRepository();
        var operations = CreateServices().BranchOperations;
        repository.Git("switch", "-c", "target");
        repository.Write("local.txt", "local\n");
        Commit(repository, "Advance target");
        var before = Head(repository);

        var update = await operations.RebaseAsync(repository.Path, RepositoryName(repository), "target", "main", Token);

        Assert.Equal(before, update.Before);
        Assert.Equal(before, update.After);
        Assert.Equal(before, Head(repository));
        Assert.Empty(update.Created);
    }

    [Fact]
    public async Task RebaseAsync_BehindOnly_FastForwardsWithoutCreatingCommits()
    {
        using var repository = CreateRepository();
        var before = Head(repository);
        repository.Git("branch", "target");
        repository.Write("incoming.txt", "incoming\n");
        Commit(repository, "Advance main");
        var main = Head(repository);

        var update = await CreateServices()
            .BranchOperations.RebaseAsync(repository.Path, RepositoryName(repository), "target", "main", Token);

        Assert.Equal(before, update.Before);
        Assert.Equal(main, update.After);
        Assert.Empty(update.Created);
        Assert.Equal(main, repository.Git("rev-parse", "target").Trim());
        Assert.Equal("main", repository.Git("branch", "--show-current").Trim());
    }

    [Fact]
    public async Task RebaseAsync_RemoteUpstream_ReplaysUniqueCommitsInOrderAndDropsEmptyResult()
    {
        using var repository = CreateRepository();
        var services = CreateServices();
        var root = repository.Path;
        var baseCommit = Head(repository);
        repository.Git("switch", "-c", "upstream", baseCommit);
        repository.Write("shared.txt", "same patch\n");
        Commit(repository, "Upstream wording");
        repository.Write("present.txt", "already included\n");
        repository.Write("upstream.txt", "upstream only\n");
        Commit(repository, "Two upstream changes");
        var upstreamHead = Head(repository);
        repository.Git("update-ref", "refs/remotes/origin/upstream", upstreamHead);

        repository.Git("switch", "main");
        repository.Git("switch", "-c", "target", baseCommit);
        repository.Write("shared.txt", "same patch\n");
        Commit(repository, "Different wording");
        repository.Write("present.txt", "already included\n");
        Commit(repository, "Becomes empty on replay");
        repository.Write("first.txt", "first target change\n");
        Commit(repository, "First target change");
        repository.Write("target.txt", "target change\n");
        repository.Git("add", "target.txt");
        repository.Git("commit", "-m", "Unique target change", "-m", "Commit body");
        var before = Head(repository);
        repository.Git("switch", "main");

        var update = await services.BranchOperations.RebaseAsync(
            root,
            RepositoryName(repository),
            "target",
            "origin/upstream",
            Token
        );

        Assert.Equal(before, update.Before);
        Assert.Equal(2, update.Created.Length);
        Assert.Equal(upstreamHead, repository.Git("rev-parse", "target^^").Trim());
        Assert.Equal(update.Created[0], repository.Git("rev-parse", "target^").Trim());
        Assert.Equal("First target change", repository.Git("show", "-s", "--format=%s", "target^").Trim());
        Assert.Equal("already included", repository.Git("show", "target:present.txt").Trim());
        Assert.Equal("same patch", repository.Git("show", "target:shared.txt").Trim());
        Assert.Equal("target change", repository.Git("show", "target:target.txt").Trim());
        Assert.Equal("Agw Tests", repository.Git("show", "-s", "--format=%an", "target").Trim());
        Assert.Equal(
            repository.Git("log", "-1", "--pretty=format:%B", before, "--"),
            repository.Git("log", "-1", "--pretty=format:%B", update.After, "--")
        );
    }

    [Fact]
    public async Task RebaseAsync_TargetContainsMerge_ReplaysLinearCommitsWithoutMerge()
    {
        using var repository = CreateRepository();
        var services = CreateServices();
        var root = repository.Path;
        var baseCommit = Head(repository);
        repository.Git("switch", "-c", "upstream", baseCommit);
        repository.Write("upstream.txt", "upstream\n");
        Commit(repository, "Upstream commit");
        var upstreamHead = Head(repository);
        repository.Git("switch", "main");
        repository.Git("switch", "-c", "target", baseCommit);
        repository.Write("target.txt", "target\n");
        Commit(repository, "Target commit");
        repository.Git("merge", "--no-ff", "--no-edit", "upstream");
        repository.Git("switch", "main");

        var update = await services.BranchOperations.RebaseAsync(
            root,
            RepositoryName(repository),
            "target",
            "upstream",
            Token
        );

        Assert.Single(update.Created);
        Assert.Equal(upstreamHead, repository.Git("rev-parse", "target^").Trim());
        Assert.Equal("upstream", repository.Git("show", "target:upstream.txt").Trim());
        Assert.Equal("target", repository.Git("show", "target:target.txt").Trim());
        Assert.Equal("", repository.Git("rev-list", "--merges", "upstream..target").Trim());
    }

    [Fact]
    public async Task CherryPickAsync_TwoCommits_AppliesInOrderAndPreservesAuthor()
    {
        using var repository = CreateRepository();
        var services = CreateServices();
        var root = repository.Path;
        var baseCommit = Head(repository);
        repository.Git("branch", "target", baseCommit);
        repository.Git("switch", "-c", "source");
        repository.Write("first.txt", "first\n");
        repository.Git("add", ".");
        repository.Git(
            "commit",
            "--quiet",
            "--author",
            "Original Author <author@example.com>",
            "-m",
            "First source commit",
            "-m",
            "Commit body"
        );
        var first = Head(repository);
        repository.Write("second.txt", "second\n");
        Commit(repository, "Second source commit");
        var second = Head(repository);
        repository.Git("switch", "main");

        var update = await services.BranchOperations.CherryPickAsync(
            root,
            RepositoryName(repository),
            "target",
            [first, second],
            Token
        );

        Assert.Equal(baseCommit, update.Before);
        Assert.Equal(2, update.Created.Length);
        Assert.Equal(
            ["Second source commit", "First source commit"],
            repository.Git("log", "--format=%s", "target").Split('\n', StringSplitOptions.RemoveEmptyEntries).Take(2)
        );
        Assert.Equal("Original Author", repository.Git("show", "-s", "--format=%an", "target^").Trim());
        Assert.Equal(
            $"First source commit\n\nCommit body\n\n(cherry picked from commit {first})\n",
            repository.Git("log", "-1", "--pretty=format:%B", update.Created[0], "--")
        );
        Assert.Equal(
            $"Second source commit\n\n(cherry picked from commit {second})\n",
            repository.Git("log", "-1", "--pretty=format:%B", update.Created[1], "--")
        );
        Assert.Equal(
            repository.Git("show", "-s", "--format=%aI", first).Trim(),
            repository.Git("show", "-s", "--format=%aI", "target^").Trim()
        );
        Assert.Equal("first", repository.Git("show", "target:first.txt").Trim());
        Assert.Equal("second", repository.Git("show", "target:second.txt").Trim());
    }

    [Fact]
    public async Task CherryPickAsync_RootCommit_AppliesAgainstEmptyBase()
    {
        using var repository = CreateRepository();
        var services = CreateServices();
        var root = repository.Path;
        var baseCommit = Head(repository);
        repository.Git("branch", "target", baseCommit);
        repository.Git("switch", "--orphan", "root-source");
        repository.Write("root.txt", "root content\n");
        Commit(repository, "Root source commit");
        var rootCommit = Head(repository);
        repository.Git("switch", "main");

        var update = await services.BranchOperations.CherryPickAsync(
            root,
            RepositoryName(repository),
            "target",
            [rootCommit],
            Token
        );

        Assert.Single(update.Created);
        Assert.Equal(baseCommit, repository.Git("rev-parse", "target^").Trim());
        Assert.Equal("base", repository.Git("show", "target:README.md").Trim());
        Assert.Equal("root content", repository.Git("show", "target:root.txt").Trim());
    }

    [Fact]
    public async Task MergeAsync_StagedContentMatchesIncomingTree_FastForwards()
    {
        using var repository = CreateRepository();
        var services = CreateServices();
        var root = repository.Path;
        var baseCommit = Head(repository);
        repository.Git("switch", "-c", "source", baseCommit);
        repository.Write("README.md", "incoming\n");
        Commit(repository, "Incoming update");
        repository.Git("switch", "main");
        repository.Git("branch", "target", baseCommit);
        repository.Git("switch", "target");
        repository.Write("README.md", "incoming\n");
        repository.Git("add", "README.md");

        var update = await services.BranchOperations.MergeAsync(
            root,
            RepositoryName(repository),
            "target",
            "source",
            RepositoryFastForward.Allow,
            null,
            Token
        );

        Assert.Equal(baseCommit, update.Before);
        Assert.Equal(repository.Git("rev-parse", "source").Trim(), Head(repository));
        Assert.Empty(repository.Git("diff", "--cached", "--name-only"));
        Assert.Equal("incoming", repository.Git("show", ":README.md").Trim());
    }

    [Fact]
    public async Task MergeAsync_TargetInFeatureWorktree_PreservesUnrelatedStagedAndUnstagedChanges()
    {
        using var repository = CreateRepository();
        var services = CreateServices();
        var root = repository.Path;
        repository.Write("unstaged.txt", "original\n");
        Commit(repository, "Track unrelated file");
        var baseCommit = Head(repository);
        repository.Git("switch", "-c", "source", baseCommit);
        repository.Write("README.md", "incoming\n");
        Commit(repository, "Incoming update");
        repository.Git("switch", "main");
        const string checkout = ".worktrees/target";
        repository.Git("worktree", "add", "-b", "target", checkout, baseCommit);
        repository.Write($"{checkout}/unrelated.txt", "staged\n");
        repository.Git("-C", checkout, "add", "unrelated.txt");
        repository.Write($"{checkout}/unstaged.txt", "unstaged\n");

        var branches = await services.History.ListBranchesAsync(root, RepositoryName(repository), Token);
        var target = Assert.Single(branches.Local, branch => branch.Name == "target");
        Assert.Equal(checkout, target.Checkout);
        Assert.False(target.CheckedOutOutsideProject);

        var update = await services.BranchOperations.MergeAsync(
            root,
            RepositoryName(repository),
            "target",
            "source",
            RepositoryFastForward.Allow,
            null,
            Token
        );

        Assert.NotEqual(baseCommit, update.After);
        Assert.Equal("target", repository.Git("-C", checkout, "branch", "--show-current").Trim());
        Assert.Equal("incoming\n", File.ReadAllText(repository.GetPath($"{checkout}/README.md")));
        Assert.Equal("unrelated.txt", repository.Git("-C", checkout, "diff", "--cached", "--name-only").Trim());
        Assert.Equal("staged", repository.Git("-C", checkout, "show", ":unrelated.txt").Trim());
        Assert.Equal("unstaged.txt", repository.Git("-C", checkout, "diff", "--name-only").Trim());
        Assert.Equal("unstaged\n", File.ReadAllText(repository.GetPath($"{checkout}/unstaged.txt")));
    }

    [Fact]
    public async Task LineDiffAsync_LargeIndex_PreservesIndexAndRejectsStaleSelection()
    {
        using var repo = CreateRepository();
        var workspace = CreateServices().Workspace;
        var name = RepositoryName(repo);
        const string path = "README.md";
        var original = repo.Git("rev-parse", $":{path}").Trim();
        var entries = string.Concat(Enumerable.Range(0, 36000).Select(i => $"100644 {original}\tfiles/{i:D6}.txt\n"));
        await new GitCli().RunCheckedAsync(
            repo.Path,
            ["update-index", "--index-info"],
            new GitRunOptions { StandardInput = entries },
            Token
        );
        var index = repo.GetPath(".git/index");
        Assert.True(new FileInfo(index).Length > 2 * 1024 * 1024);
        var added = await workspace.LineDiffAsync(repo.Path, name, "main", "files/000010.txt", Token, unstage: true);
        Assert.Equal($"staged::100644 {original}", added.Version);
        Assert.Equal(new RepositoryDiffLine("+", "base\n"), Assert.Single(added.Lines));
        repo.Write(path, "staged\n");
        repo.Git("add", "--", path);
        repo.Write(path, "working\nextra");
        var contents = await File.ReadAllBytesAsync(index, Token);
        var staged = repo.Git("rev-parse", $":{path}").Trim();
        var working = repo.Git("hash-object", "--", path).Trim();

        var preview = await workspace.LineDiffAsync(repo.Path, name, "main", path, Token);
        var reverse = await workspace.LineDiffAsync(repo.Path, name, "main", path, Token, unstage: true);
        Assert.Equal($"100644 {staged}:{working}:100644", preview.Version);
        Assert.Equal($"staged:100644 {original}:100644 {staged}", reverse.Version);
        Assert.Equal(["staged\n", "working\n", "extra"], preview.Lines.Select(line => line.Text));
        Assert.Equal(["base\n", "staged\n"], reverse.Lines.Select(line => line.Text));
        Assert.Equal(contents, await File.ReadAllBytesAsync(index, Token));
        await workspace.StageLinesAsync(repo.Path, name, "main", path, preview.Version, [0, 1], Token);
        Assert.Equal("working\n", repo.Git("show", $":{path}"));
        var stale = await Assert.ThrowsAsync<AgwException>(() =>
            workspace.StageLinesAsync(repo.Path, name, "main", path, reverse.Version, [0, 1], Token, unstage: true)
        );
        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, stale.Code);
    }

    [Fact]
    public async Task LineDiffAsync_LinkedBranchWithDifferentDirectory_UsesItsOwnIndex()
    {
        using var repo = CreateRepository();
        var workspace = CreateServices().Workspace;
        var name = RepositoryName(repo);
        const string branch = "feature/topic";
        const string checkout = ".worktrees/other name";
        const string path = "README.md";
        repo.Git("worktree", "add", "-b", "old", ".worktrees/old");
        Directory.Move(repo.GetPath(".worktrees/old"), repo.GetPath(".worktrees/moved"));
        repo.Git("worktree", "add", "-b", branch, checkout);
        repo.Write($"{checkout}/{path}", "staged\n");
        repo.Git("-C", checkout, "add", "--", path);
        repo.Write($"{checkout}/{path}", "worktree\nextra");
        repo.Write(path, "unrelated\n");

        var preview = await workspace.LineDiffAsync(repo.Path, name, branch, path, Token);
        var reverse = await workspace.LineDiffAsync(repo.Path, name, branch, path, Token, unstage: true);
        Assert.Equal(["staged\n", "worktree\n", "extra"], preview.Lines.Select(line => line.Text));
        Assert.Equal(["base\n", "staged\n"], reverse.Lines.Select(line => line.Text));
        await workspace.StageLinesAsync(repo.Path, name, branch, path, preview.Version, [0, 1], Token);
        Assert.Equal("worktree\n", repo.Git("-C", checkout, "show", $":{path}"));
        Assert.Equal("base\n", repo.Git("show", $":{path}"));
        Assert.Equal("unrelated\n", File.ReadAllText(repo.GetPath(path)));
    }

    [Fact]
    public async Task LineDiffAsync_LinkedOutsideProject_DoesNotReadOrStoreItsWorkingFile()
    {
        using var repo = CreateRepository();
        using var outside = TempGitRepository.Create();
        var workspace = CreateServices().Workspace;
        var name = RepositoryName(repo);
        var checkout = outside.GetPath("external");
        repo.Git("worktree", "add", "-b", "other", checkout);
        outside.Write("external/README.md", "outside the project\n");
        var hash = repo.Git("-C", checkout, "hash-object", "--", "README.md").Trim();
        var error = await Assert.ThrowsAsync<AgwException>(() =>
            workspace.LineDiffAsync(repo.Path, name, "other", "README.md", Token)
        );
        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, error.Code);
        var stored = await new GitCli().RunAsync(repo.Path, ["cat-file", "-e", hash], Token);
        Assert.False(stored.IsSuccess);
    }

    [Fact]
    public async Task LineDiffAsync_ReusedLinkedPath_RejectsADifferentRepositoryOnTheSameBranch()
    {
        using var repo = CreateRepository();
        using var other = CreateRepository();
        var path = repo.GetPath(".worktrees/topic");
        repo.Git("worktree", "add", "-b", "topic", path);
        Directory.Move(path, repo.GetPath(".worktrees/moved"));
        other.Git("worktree", "add", "-b", "topic", path);
        repo.Write(".worktrees/topic/README.md", "from another repository\n");
        var hash = other.Git("-C", path, "hash-object", "--", "README.md").Trim();

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            CreateServices().Workspace.LineDiffAsync(repo.Path, RepositoryName(repo), "topic", "README.md", Token)
        );
        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, error.Code);
        Assert.False((await new GitCli().RunAsync(other.Path, ["cat-file", "-e", hash], Token)).IsSuccess);
    }

    [Fact]
    public async Task LineDiffAsync_ReftableLinkedBranch_FollowsTheCurrentCheckoutAndIndex()
    {
        using var parent = TempGitRepository.Create();
        using var repo = await CreateReftableAsync(parent);
        const string branch = "feature/topic";
        const string first = ".worktrees/one";
        const string next = ".worktrees/other name";
        const string path = "README.md";
        repo.Write(path, "base\n");
        Commit(repo, "Original");
        repo.Git("worktree", "add", "-b", branch, first);
        repo.Git("worktree", "add", "-b", "second", next);
        repo.Write(path, "main\n");
        repo.Write($"{first}/{path}", "first\n");
        var workspace = CreateServices().Workspace;
        var snapshot = await workspace.ReadSnapshotAsync(repo.Path, "nested", branch, Token);
        Assert.Equal(branch, snapshot.Branch);
        var preview = await workspace.LineDiffAsync(repo.Path, "nested", branch, path, Token);
        Assert.Equal(["base\n", "first\n"], preview.Lines.Select(line => line.Text));
        repo.Write($"{first}/{path}", "other\n");
        var refreshed = await workspace.LineDiffAsync(repo.Path, "nested", branch, path, Token);
        Assert.NotEqual(preview.Version, refreshed.Version);
        Assert.Equal(["base\n", "other\n"], refreshed.Lines.Select(line => line.Text));

        repo.Write($"{first}/{path}", "base\n");
        repo.Git("-C", first, "switch", "--orphan", "replacement");
        repo.Git("-C", next, "switch", branch);
        repo.Write($"{first}/{path}", "unrelated\n");
        var unrelated = repo.Git("-C", first, "hash-object", "--", path).Trim();
        repo.Write($"{next}/{path}", "staged\n");
        repo.Git("-C", next, "add", "--", path);
        repo.Write($"{next}/{path}", "second\nextra");
        var moved = await workspace.LineDiffAsync(repo.Path, "nested", branch, path, Token);
        var reverse = await workspace.LineDiffAsync(repo.Path, "nested", branch, path, Token, unstage: true);
        Assert.Equal(["staged\n", "second\n", "extra"], moved.Lines.Select(line => line.Text));
        Assert.Equal(["base\n", "staged\n"], reverse.Lines.Select(line => line.Text));
        var file = await workspace.FileLineDiffAsync(repo.Path, $"{next}/{path}", false, Token);
        var staged = await workspace.FileLineDiffAsync(repo.Path, $"{next}/{path}", true, Token);
        Assert.Equal(("nested", branch, path), (file.Repository, file.Branch, file.Path));
        Assert.Equal(moved.Version, file.Diff.Version);
        Assert.Equal(moved.Lines, file.Diff.Lines);
        Assert.Equal(reverse.Version, staged.Diff.Version);
        Assert.Equal(reverse.Lines, staged.Diff.Lines);
        Assert.False((await new GitCli().RunAsync(repo.Path, ["cat-file", "-e", unrelated], Token)).IsSuccess);

        repo.Git("worktree", "move", next, ".worktrees/moved");
        Directory.CreateDirectory(repo.GetPath(next));
        File.Copy(repo.GetPath(".worktrees/moved/.git"), repo.GetPath($"{next}/.git"));
        repo.Write($"{next}/{path}", "stale copy\n");
        var copy = repo.Git("-C", next, "hash-object", "--", path).Trim();
        var relocated = await workspace.LineDiffAsync(repo.Path, "nested", branch, path, Token);
        Assert.Equal(moved.Version, relocated.Version);
        var stale = await Assert.ThrowsAsync<AgwException>(() =>
            workspace.FileLineDiffAsync(repo.Path, $"{next}/{path}", false, Token)
        );
        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, stale.Code);
        Assert.False((await new GitCli().RunAsync(repo.Path, ["cat-file", "-e", copy], Token)).IsSuccess);
        await workspace.StageLinesAsync(repo.Path, "nested", branch, path, relocated.Version, [0, 1], Token);
        Assert.Equal("second\n", repo.Git("-C", ".worktrees/moved", "show", $":{path}"));
        Assert.Equal("base\n", repo.Git("show", $":{path}"));
        var main = await workspace.LineDiffAsync(repo.Path, "nested", "main", path, Token);
        Assert.Equal(["base\n", "main\n"], main.Lines.Select(line => line.Text));
    }

    [Fact]
    public async Task LineDiffAsync_ReftableMainBranchMovedToWorktree_UsesOnlyTheRegisteredIndex()
    {
        using var parent = TempGitRepository.Create();
        using var repo = await CreateReftableAsync(parent);
        const string path = "README.md";
        const string checkout = ".worktrees/feature";
        repo.Write(path, "base\n");
        Commit(repo, "Original");
        repo.Write(path, "original edit\n");
        var workspace = CreateServices().Workspace;
        await workspace.ReadAsync(repo.Path, Token);
        var initial = await workspace.LineDiffAsync(repo.Path, "nested", "main", path, Token);

        repo.Git("switch", "-c", "new-main");
        repo.Git("worktree", "add", checkout, "main");
        repo.Write($"{checkout}/{path}", "linked edit\n");
        var preview = await workspace.LineDiffAsync(repo.Path, "nested", "main", path, Token);
        Assert.Equal(["base\n", "linked edit\n"], preview.Lines.Select(line => line.Text));
        var error = await Assert.ThrowsAsync<AgwException>(() =>
            workspace.StageLinesAsync(repo.Path, "nested", "main", path, initial.Version, [0, 1], Token)
        );
        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, error.Code);
        Assert.Equal("base\n", repo.Git("-C", checkout, "show", $":{path}"));
        Assert.Equal("base\n", repo.Git("show", $":{path}"));

        repo.Git("-C", checkout, "switch", "--detach");
        var detached = await Assert.ThrowsAsync<AgwException>(() =>
            workspace.FileLineDiffAsync(repo.Path, $"{checkout}/{path}", false, Token)
        );
        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, detached.Code);
        repo.Git("switch", "main");
        var returned = await workspace.LineDiffAsync(repo.Path, "nested", "main", path, Token);
        Assert.Equal(initial.Version, returned.Version);
        Assert.Equal(initial.Lines, returned.Lines);
        var file = await workspace.FileLineDiffAsync(repo.Path, path, false, Token);
        Assert.Equal("main", file.Branch);
        Assert.Equal(initial.Version, file.Diff.Version);
    }

    [Fact]
    public async Task LineDiffAsync_ReftableLinkedPathReusedByAnotherRepository_RejectsUnrelatedContent()
    {
        using var parent = TempGitRepository.Create();
        using var repo = await CreateReftableAsync(parent);
        using var other = CreateRepository();
        const string checkout = ".worktrees/linked";
        repo.Write("README.md", "base\n");
        Commit(repo, "Original");
        repo.Git("worktree", "add", "-b", "topic", checkout);
        repo.Write($"{checkout}/README.md", "own change\n");
        var workspace = CreateServices().Workspace;
        await workspace.LineDiffAsync(repo.Path, "nested", "topic", "README.md", Token);

        Directory.Move(repo.GetPath(checkout), repo.GetPath(".worktrees/old"));
        other.Git("worktree", "add", "-b", "topic", repo.GetPath(checkout));
        repo.Write($"{checkout}/README.md", "foreign change\n");
        var hash = repo.Git("-C", checkout, "hash-object", "--", "README.md").Trim();
        var error = await Assert.ThrowsAsync<AgwException>(() =>
            workspace.LineDiffAsync(repo.Path, "nested", "topic", "README.md", Token)
        );
        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, error.Code);
        Assert.False((await new GitCli().RunAsync(other.Path, ["cat-file", "-e", hash], Token)).IsSuccess);
    }

    private static async Task<TempGitRepository> CreateReftableAsync(TempGitRepository parent)
    {
        var help = await new GitCli().RunAsync(parent.Path, ["init", "-h"], Token);
        Assert.SkipWhen(!GitCli.FailureText(help).Contains("--ref-format"), "Git does not support reftable.");
        var path = Directory.CreateDirectory(parent.GetPath("nested")).FullName;
        var repo = TempGitRepository.InitializeIn(path, "--ref-format=reftable", "--initial-branch=main");
        Assert.Equal("reftable", repo.Git("rev-parse", "--show-ref-format").Trim());
        return repo;
    }

    [Fact]
    public async Task LineDiffAsync_Reftable_ReturnsCleanedContentAndValidatesBlobLimits()
    {
        using var parent = TempGitRepository.Create();
        using var repo = await CreateReftableAsync(parent);
        var workspace = CreateServices().Workspace;
        const string path = "文档 [1].txt";
        repo.Write(".gitattributes", "*.txt text eol=lf\n");
        repo.Write(path, "base\r\ncontext\r\n");
        Commit(repo, "Original");
        repo.Write("new.txt", "first\r\nsecond\r\n");
        var added = await workspace.LineDiffAsync(repo.Path, "nested", "main", "new.txt", Token);
        Assert.Equal(["first\n", "second\n"], added.Lines.Select(line => line.Text));
        Assert.Equal($":{repo.Git("hash-object", "--", "new.txt").Trim()}:100644", added.Version);
        repo.Delete(path);
        var deleted = await workspace.LineDiffAsync(repo.Path, "nested", "main", path, Token);
        Assert.Equal(["-", "-"], deleted.Lines.Select(line => line.Kind));
        Assert.Equal(["base\n", "context\n"], deleted.Lines.Select(line => line.Text));
        repo.Write(path, "staged\r\ncontext\r\n");
        repo.Git("--literal-pathspecs", "add", "--", path);
        repo.Write(path, "working\r\ncontext\r\nlast");
        var preview = await workspace.LineDiffAsync(repo.Path, "nested", "main", path, Token);
        var reverse = await workspace.LineDiffAsync(repo.Path, "nested", "main", path, Token, unstage: true);
        Assert.Equal(["staged\n", "working\n", "context\n", "last"], preview.Lines.Select(line => line.Text));
        Assert.Equal(["base\n", "staged\n", "context\n"], reverse.Lines.Select(line => line.Text));
        Assert.Contains(repo.Git("hash-object", "--", path).Trim(), preview.Version);
        await workspace.StageLinesAsync(repo.Path, "nested", "main", path, preview.Version, [0, 1], Token);
        Assert.Equal("working\ncontext\n", repo.Git("show", $":{path}"));

        const string linked = ".worktrees/linked";
        repo.Git("worktree", "add", "-b", "topic", linked);
        repo.Write($"{linked}/{path}", "linked\r\ncontext\r\n");
        var linkedDiff = await workspace.LineDiffAsync(repo.Path, "nested", "topic", path, Token);
        Assert.Equal(["base\n", "linked\n", "context\n"], linkedDiff.Lines.Select(line => line.Text));
        var missing = await Assert.ThrowsAsync<AgwException>(() =>
            workspace.LineDiffAsync(repo.Path, "nested", "unknown", path, Token)
        );
        Assert.Equal(ErrorCodes.ResourceNotFound.Code, missing.Code);

        repo.Write(path, new string('x', 2 * 1024 * 1024 + 1));
        repo.Git("--literal-pathspecs", "add", "--", path);
        repo.Write(path, "small\n");
        var error = await Assert.ThrowsAsync<AgwException>(() =>
            workspace.LineDiffAsync(repo.Path, "nested", "main", path, Token)
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
    }

    [Fact]
    public async Task LineDiffAsync_Sha256Repository_UsesFullGitObjectNames()
    {
        using var parent = TempGitRepository.Create();
        parent.Git("init", "--quiet", "--object-format=sha256", "nested");
        using var repo = TempGitRepository.InitializeIn(parent.GetPath("nested"));
        repo.Git("symbolic-ref", "HEAD", "refs/heads/main");
        repo.Write("file.txt", "first\n");
        Commit(repo, "First");
        var first = Head(repo);
        repo.Write("file.txt", "second\n");
        Commit(repo, "Second");
        var second = Head(repo);
        Assert.Equal(64, second.Length);
        var services = CreateServices();
        var patch = await services.History.ReadCommitDiffAsync(repo.Path, "nested", second, "file.txt", null, Token);
        Assert.Equal(first, patch.Base);
        Assert.Equal(repo.Git("diff", first, second, "--", "file.txt"), patch.Patch);
        var file = await services.Workspace.ReadBlobAsync(repo.Path, "nested", second, "file.txt", Token);
        Assert.Equal("second\n", file.Content);
        repo.Write("file.txt", "third\n");
        var preview = await services.Workspace.LineDiffAsync(repo.Path, "nested", "main", "file.txt", Token);
        Assert.Contains(repo.Git("hash-object", "--", "file.txt").Trim(), preview.Version);
        await services.Workspace.StageLinesAsync(
            repo.Path,
            "nested",
            "main",
            "file.txt",
            preview.Version,
            [0, 1],
            Token
        );
        Assert.Equal("third\n", repo.Git("show", ":file.txt"));
    }

    [Theory]
    [InlineData("text=auto", "true", false)]
    [InlineData("text=auto", "false", true)]
    [InlineData("-text", "true", false)]
    [InlineData("text eol=crlf", "input", false)]
    [InlineData("ident", "false", false)]
    public async Task LineDiffAsync_WorkingFileAttributes_MatchesGitCleanConversion(
        string attributes,
        string autoCrlf,
        bool existingCrlf
    )
    {
        using var repo = CreateRepository();
        var workspace = CreateServices().Workspace;
        var name = RepositoryName(repo);
        const string path = "input.txt";
        repo.Write(path, existingCrlf ? "base\r\n" : "base\n");
        Commit(repo, "Original text");
        repo.Git("config", "core.autocrlf", autoCrlf);
        repo.Write(".gitattributes", $"*.txt {attributes}\n");
        repo.Write(path, "\uFEFFnew\r\n$Id: abc $\r\nlast");
        var expected = repo.Git("hash-object", "--", path).Trim();
        var preview = await workspace.LineDiffAsync(repo.Path, name, "main", path, Token);
        Assert.Contains(expected, preview.Version);
        await workspace.StageLinesAsync(
            repo.Path,
            name,
            "main",
            path,
            preview.Version,
            Enumerable.Range(0, preview.Lines.Length).ToArray(),
            Token
        );
        Assert.Equal(expected, repo.Git("rev-parse", $":{path}").Trim());
    }

    [Fact]
    public async Task LineDiffAsync_WorkingTreeEncoding_UsesTheUtf8IndexRepresentation()
    {
        using var repo = CreateRepository();
        var workspace = CreateServices().Workspace;
        const string path = "encoded.txt";
        repo.Write(".gitattributes", "*.txt working-tree-encoding=UTF-16LE\n");
        repo.WriteBytes(path, System.Text.Encoding.Unicode.GetBytes("原文\n"));
        Commit(repo, "UTF-16 worktree");
        repo.WriteBytes(path, System.Text.Encoding.Unicode.GetBytes("新内容\n"));

        var preview = await workspace.LineDiffAsync(repo.Path, RepositoryName(repo), "main", path, Token);
        Assert.Equal(["原文\n", "新内容\n"], preview.Lines.Select(line => line.Text));
        Assert.Contains(repo.Git("hash-object", "--", path).Trim(), preview.Version);
    }

    [Fact]
    public async Task StageLinesAsync_LargeReplacement_PreservesRepeatedContextAndUnselectedLines()
    {
        using var repo = CreateRepository();
        var workspace = CreateServices().Workspace;
        const string path = "bulk.txt";
        var name = RepositoryName(repo);
        var original = "context\n" + string.Concat(Enumerable.Repeat("old\n", 5000)) + "context\n";
        var changed = original.Replace("old\n", "new\n", StringComparison.Ordinal);
        repo.Write(path, original);
        Commit(repo, "Repeated lines");
        repo.Write(path, changed);

        var preview = await workspace.LineDiffAsync(repo.Path, name, "main", path, Token);
        Assert.Equal(10002, preview.Lines.Length);
        Assert.Equal(new RepositoryDiffLine(" ", "context\n"), preview.Lines[0]);
        Assert.Equal(new RepositoryDiffLine("-", "old\n"), preview.Lines[9999]);
        Assert.Equal(new RepositoryDiffLine("+", "new\n"), preview.Lines[10000]);
        Assert.Equal(new RepositoryDiffLine(" ", "context\n"), preview.Lines[^1]);
        await workspace.StageLinesAsync(repo.Path, name, "main", path, preview.Version, [9999, 10000], Token);
        Assert.Equal(original[..^"old\ncontext\n".Length] + "new\ncontext\n", repo.Git("show", $":{path}"));
        Assert.Equal(changed, File.ReadAllText(repo.GetPath(path)));
    }

    [Fact]
    public async Task LineDiffAsync_SplitIndex_ReadsTrackedFile()
    {
        using var repo = CreateRepository();
        repo.Git("update-index", "--split-index");
        repo.Write("README.md", "edited\n");
        var diff = await CreateServices()
            .Workspace.LineDiffAsync(repo.Path, RepositoryName(repo), "main", "README.md", Token);
        Assert.Equal(["base\n", "edited\n"], diff.Lines.Select(line => line.Text));
    }

    [Fact]
    public async Task LineDiffAsync_RedirectedWorktree_RejectsReadingTheOtherDirectory()
    {
        using var repo = CreateRepository();
        using var other = TempGitRepository.Create();
        other.Write("README.md", "private\n");
        var services = CreateServices();
        var name = RepositoryName(repo);
        var commit = Head(repo);
        repo.Git("config", "core.worktree", other.Path);
        var preview = await Assert.ThrowsAsync<AgwException>(() =>
            services.Workspace.LineDiffAsync(repo.Path, name, "main", "README.md", Token)
        );
        var patch = await Assert.ThrowsAsync<AgwException>(() =>
            services.History.ReadCommitDiffAsync(repo.Path, name, commit, "README.md", null, Token)
        );
        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, preview.Code);
        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, patch.Code);
    }

    [Fact]
    public async Task LineDiffAsync_OversizedIndexBlob_RejectsBeforeDecoding()
    {
        using var repo = CreateRepository();
        var workspace = CreateServices().Workspace;
        var name = RepositoryName(repo);
        repo.Write("README.md", new string('a', 2 * 1024 * 1024 + 1));
        repo.Git("add", "--", "README.md");
        repo.Write("README.md", "small\n");
        foreach (var unstage in new[] { true, false })
        {
            var error = await Assert.ThrowsAsync<AgwException>(() =>
                workspace.LineDiffAsync(repo.Path, name, "main", "README.md", Token, unstage)
            );
            Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
        }
    }

    [Fact]
    public async Task LineDiffAsync_StagedAndWorkingChanges_ReturnsGitObjectsAndCleanedText()
    {
        using var repo = CreateRepository();
        var workspace = CreateServices().Workspace;
        var name = RepositoryName(repo);
        const string path = "文档 [x].txt";
        repo.Write(".gitattributes", "*.txt text eol=lf\n");
        repo.Write(path, "base\r\ncontext\r\n");
        Commit(repo, "Base with attributes");
        repo.Write(path, "staged\r\ncontext\r\n");
        repo.Git("add", "--", path);
        repo.Write(path, "working\r\ncontext\r\n");
        var head = repo.Git("rev-parse", $"HEAD:{path}").Trim();
        var index = repo.Git("rev-parse", $":{path}").Trim();
        var blob = repo.Git("hash-object", "--", path).Trim();

        var staged = await workspace.LineDiffAsync(repo.Path, name, "main", path, Token, unstage: true);
        var working = await workspace.LineDiffAsync(repo.Path, name, "main", path, Token);
        Assert.Equal($"staged:100644 {head}:100644 {index}", staged.Version);
        Assert.Equal($"100644 {index}:{blob}:100644", working.Version);
        Assert.Equal(["base\n", "staged\n", "context\n"], staged.Lines.Select(line => line.Text));
        Assert.Equal(["staged\n", "working\n", "context\n"], working.Lines.Select(line => line.Text));
        repo.Git("add", "--", path);
        await Assert.ThrowsAsync<AgwException>(() =>
            workspace.StageLinesAsync(repo.Path, name, "main", path, staged.Version, [0, 1], Token, unstage: true)
        );
        Assert.Equal("working\ncontext\n", repo.Git("show", $":{path}"));
    }

    [Theory(SkipUnless = nameof(IsUnix), Skip = "The clean filter uses the Unix tr command.")]
    [InlineData("a [1].txt")]
    [InlineData("a\t[1]\nfile.txt")]
    [InlineData("\"quoted\".txt")]
    public async Task LineDiffAsync_LinkedCheckoutWithCleanFilter_UsesFilteredWorkingContents(string path)
    {
        using var repo = CreateRepository();
        var workspace = CreateServices().Workspace;
        var name = RepositoryName(repo);
        repo.Git("config", "filter.upper.clean", "tr a-z A-Z");
        repo.Write(".gitattributes", "*.txt filter=upper\n");
        repo.Write(path, "original\nsecond\n");
        Commit(repo, "Use clean filter");
        repo.Write(path, "updated\nsecond\n");
        var main = await workspace.LineDiffAsync(repo.Path, name, "main", path, Token);
        Assert.Equal(["ORIGINAL\n", "UPDATED\n", "SECOND\n"], main.Lines.Select(line => line.Text));
        const string checkout = ".worktrees/feature";
        repo.Git("worktree", "add", "-b", "feature", checkout);
        repo.Write($"{checkout}/{path}", "changed\nsecond\n");

        var diff = await workspace.LineDiffAsync(repo.Path, name, "feature", path, Token);
        Assert.Equal(["ORIGINAL\n", "CHANGED\n", "SECOND\n"], diff.Lines.Select(line => line.Text));
        await workspace.StageLinesAsync(repo.Path, name, "feature", path, diff.Version, [0, 1], Token);
        Assert.Equal("CHANGED\nSECOND\n", repo.Git("-C", checkout, "show", $":{path}"));
        Assert.Equal("ORIGINAL\nSECOND\n", repo.Git("show", $":{path}"));
    }

    [Fact]
    public async Task LineDiffAsync_IgnoredUnchangedAndBinaryFiles_RejectsPartialStaging()
    {
        using var repo = CreateRepository();
        var workspace = CreateServices().Workspace;
        var name = RepositoryName(repo);
        repo.Write(".gitignore", "*.ignored\n");
        repo.Write("private.ignored", "secret\n");
        repo.WriteBytes("binary.bin", [1, 0, 2]);
        repo.WriteBytes("invalid.txt", [255, 254, 253]);
        foreach (var path in new[] { "private.ignored", "README.md" })
        {
            var error = await Assert.ThrowsAsync<AgwException>(() =>
                workspace.LineDiffAsync(repo.Path, name, "main", path, Token)
            );
            Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, error.Code);
        }
        foreach (var path in new[] { "binary.bin", "invalid.txt" })
        {
            var error = await Assert.ThrowsAsync<AgwException>(() =>
                workspace.LineDiffAsync(repo.Path, name, "main", path, Token)
            );
            Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
        }
    }

    [Fact]
    public async Task LineDiffAsync_Rename_RejectsSinglePathChangesOnBothSides()
    {
        using var repo = CreateRepository();
        var workspace = CreateServices().Workspace;
        var name = RepositoryName(repo);
        const string source = "README.md";
        const string target = "new [1].md";
        File.Move(repo.GetPath(source), repo.GetPath(target));
        repo.Git("add", "--intent-to-add", "--", target);

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            workspace.LineDiffAsync(repo.Path, name, "main", source, Token)
        );
        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, error.Code);
        await Assert.ThrowsAsync<AgwException>(() =>
            workspace.DiscardChangeAsync(repo.Path, name, "main", source, "deleted", Token)
        );
        Assert.False(File.Exists(repo.GetPath(source)));

        repo.Git("add", "--all");
        foreach (var path in new[] { source, target })
        {
            var staged = await Assert.ThrowsAsync<AgwException>(() =>
                workspace.LineDiffAsync(repo.Path, name, "main", path, Token, unstage: true)
            );
            Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, staged.Code);
        }
    }

    [Fact]
    public async Task StageLinesAsync_UnstageReplacement_KeepsOtherHunksAndWorkingFile()
    {
        using var repo = CreateRepository();
        var workspace = CreateServices().Workspace;
        var name = RepositoryName(repo);
        const string path = "a [1].txt";
        repo.Write(path, "old A\r\nold B\r\ncontext\r\nlast");
        Commit(repo, "Original");
        var head = Head(repo);
        repo.Write(path, "new A\r\nnew B\r\ncontext\r\nchanged");
        repo.Git("add", "--", path);
        var preview = await workspace.LineDiffAsync(repo.Path, name, "main", path, Token, unstage: true);
        repo.Write(path, "separate working change\n");
        await workspace.StageLinesAsync(repo.Path, name, "main", path, preview.Version, [0, 1], Token, unstage: true);
        Assert.Equal("old A\r\nnew B\r\ncontext\r\nchanged", repo.Git("show", $":{path}"));
        await Assert.ThrowsAsync<AgwException>(() =>
            workspace.StageLinesAsync(repo.Path, name, "main", path, preview.Version, [2, 3], Token, unstage: true)
        );
        Assert.Equal("separate working change\n", File.ReadAllText(repo.GetPath(path)));
        Assert.Equal(head, Head(repo));
    }

    [Fact]
    public async Task StageLinesAsync_UnstageAddedAndDeletedFiles_PreservesWorkingTree()
    {
        using var repo = CreateRepository();
        var workspace = CreateServices().Workspace;
        var name = RepositoryName(repo);
        repo.Write("new", "one\ntwo\n");
        repo.Delete("README.md");
        repo.Git("add", "-A");
        async Task Unstage(string path, int line)
        {
            var preview = await workspace.LineDiffAsync(repo.Path, name, "main", path, Token, unstage: true);
            await workspace.StageLinesAsync(
                repo.Path,
                name,
                "main",
                path,
                preview.Version,
                [line],
                Token,
                unstage: true
            );
        }
        await Unstage("new", 1);
        Assert.Equal("one\n", repo.Git("show", ":new"));
        await Unstage("new", 0);
        await Unstage("README.md", 0);
        Assert.Empty(repo.Git("diff", "--cached", "--name-only"));
        Assert.Equal("one\ntwo\n", File.ReadAllText(repo.GetPath("new")));
        Assert.False(File.Exists(repo.GetPath("README.md")));
    }

    [Fact]
    public async Task StageLinesAsync_MixedChanges_PreservesOtherLinesAndRejectsStaleSelection()
    {
        using var repo = CreateRepository();
        var workspace = CreateServices().Workspace;
        var name = RepositoryName(repo);
        const string path = "a [1].txt";
        repo.Write(path, "staged\r\nsecond\r\nlast");
        repo.Git("add", path);
        repo.Write(path, "first\r\nsecond\r\nlast\r\nextra");
        var diff = await workspace.LineDiffAsync(repo.Path, name, "main", path, Token);
        await workspace.StageLinesAsync(repo.Path, name, "main", path, diff.Version, [0, 1], Token);
        Assert.Equal("first\r\nsecond\r\nlast", repo.Git("show", $":{path}"));
        Assert.Equal("first\r\nsecond\r\nlast\r\nextra", File.ReadAllText(repo.GetPath(path)));
        await Assert.ThrowsAsync<AgwException>(() =>
            workspace.StageLinesAsync(repo.Path, name, "main", path, diff.Version, [0], Token)
        );
        await workspace.DiscardChangeAsync(repo.Path, name, "main", path, "modified", Token);
        Assert.Equal("first\r\nsecond\r\nlast", File.ReadAllText(repo.GetPath(path)));
        Assert.Equal(path, repo.Git("diff", "--cached", "--name-only").Trim());
        repo.Write("new", "one\ntwo\n");
        var added = await workspace.LineDiffAsync(repo.Path, name, "main", "new", Token);
        await workspace.StageLinesAsync(repo.Path, name, "main", "new", added.Version, [1], Token);
        Assert.Equal("two\n", repo.Git("show", ":new"));
        repo.Write("other", "keep");
        repo.Write("unused", "discard");
        await workspace.DiscardChangeAsync(repo.Path, name, "main", "unused", "untracked", Token);
        Assert.False(File.Exists(repo.GetPath("unused")));
        Assert.True(File.Exists(repo.GetPath("other")));
    }

    [Fact]
    public async Task StageLinesAsync_FirstOfTwoReplacements_PreservesTheSecondLineInPlace()
    {
        using var repo = CreateRepository();
        var workspace = CreateServices().Workspace;
        var name = RepositoryName(repo);
        const string path = "README.md";
        repo.Write(path, "before\nold A\nold B\nafter\n");
        repo.Git("add", path);
        repo.Write(path, "before\nnew A\nnew B\nafter\n");
        var diff = await workspace.LineDiffAsync(repo.Path, name, "main", path, Token);
        var selection = diff.Lines.Index().Where(item => item.Item.Text.EndsWith(" A\n")).Select(item => item.Index);
        await workspace.StageLinesAsync(repo.Path, name, "main", path, diff.Version, selection.ToArray(), Token);
        Assert.Equal("before\nnew A\nold B\nafter\n", repo.Git("show", ":README.md"));
        Assert.Equal("before\nnew A\nnew B\nafter\n", File.ReadAllText(repo.GetPath(path)));
    }

    [Fact]
    public async Task StageLinesAsync_DeletedAndRecreatedFile_UsesTheUnstagedEntry()
    {
        using var repo = CreateRepository();
        var workspace = CreateServices().Workspace;
        var name = RepositoryName(repo);
        const string path = "README.md";
        repo.Delete(path);
        var deleted = await workspace.LineDiffAsync(repo.Path, name, "main", path, Token);
        await workspace.StageLinesAsync(repo.Path, name, "main", path, deleted.Version, [0], Token);
        Assert.Equal("D  README.md", repo.Git("status", "--short").TrimEnd());
        repo.Write(path, "new\nother\n");
        var added = await workspace.LineDiffAsync(repo.Path, name, "main", path, Token);
        await workspace.StageLinesAsync(repo.Path, name, "main", path, added.Version, [0], Token);
        Assert.Equal("new\n", repo.Git("show", ":README.md"));
        Assert.Equal("new\nother\n", File.ReadAllText(repo.GetPath(path)));
    }

    [Fact]
    public async Task ReadLogAsync_FilterAndBlame_FollowsFileRenames()
    {
        using var repo = CreateRepository();
        var history = CreateServices().History;
        var name = RepositoryName(repo);
        repo.Git("mv", "README.md", "new name");
        Commit(repo, "Rename");
        repo.Write("new name", "base\nneedle\n");
        Commit(repo, "More text\n\nDetailed message");
        var file = await history.ReadLogAsync(repo.Path, name, "main", 0, 5, Token, new(null, null, null, "new name"));
        Assert.Equal(3, file.Commits.Length);
        var matches = await history.ReadLogAsync(
            repo.Path,
            name,
            "main",
            0,
            5,
            Token,
            new("agw tests", "detailed", "needle", "new name")
        );
        Assert.Equal(Head(repo), Assert.Single(matches.Commits).Id);
        var blame = await history.BlameAsync(repo.Path, name, "main", "new name", Token);
        Assert.Contains("Agw Tests", blame);
        Assert.Contains(Head(repo)[..12], blame);
        Assert.Contains("needle", blame);
    }

    [Theory]
    [InlineData("soft", "second", "modified")]
    [InlineData("mixed", "base", "modified")]
    [InlineData("hard", "base", "base")]
    public async Task EditHistoryAsync_Reset_UpdatesRequestedTrees(string mode, string index, string worktree)
    {
        using var repo = CreateRepository();
        var operations = CreateServices().BranchOperations;
        var start = Head(repo);
        repo.Write("README.md", "second");
        Commit(repo, "second");
        repo.Write("README.md", "modified");
        await operations.EditHistoryAsync(
            repo.Path,
            RepositoryName(repo),
            new("main", Head(repo), start, "reset", mode),
            Token
        );
        Assert.Equal(start, Head(repo));
        Assert.Equal(index, repo.Git("show", ":README.md").Trim());
        Assert.Equal(worktree, File.ReadAllText(repo.GetPath("README.md")).Trim());
    }

    [Fact]
    public async Task EditHistoryAsync_ReorderRewordSquashDropAndRevert_UpdatesOnlySelectedBranch()
    {
        using var repo = CreateRepository();
        var operations = CreateServices().BranchOperations;
        var name = RepositoryName(repo);
        var start = Head(repo);
        var ids = new List<string>();
        foreach (var file in new[] { "a", "b", "c", "d", "e" })
        {
            repo.Write(file, file);
            Commit(repo, file);
            ids.Add(Head(repo));
        }
        var update = await operations.EditHistoryAsync(
            repo.Path,
            name,
            new(
                "main",
                Head(repo),
                ids[0],
                "rebase",
                Steps:
                [
                    new(ids[1], "reword", "renamed"),
                    new(ids[0], "squash"),
                    new(ids[2], "fixup"),
                    new(ids[3], "drop"),
                    new(ids[4], "pick"),
                ]
            ),
            Token
        );
        Assert.Equal(2, update.Created.Length);
        Assert.Equal("renamed\n\na", repo.Git("log", "-1", "--format=%B", "HEAD^").Trim());
        Assert.Equal(start, repo.Git("rev-parse", "HEAD~2").Trim());
        Assert.False(File.Exists(repo.GetPath("d")));
        Assert.True(File.Exists(repo.GetPath("c")));
        await operations.EditHistoryAsync(repo.Path, name, new("main", Head(repo), update.Created[0], "drop"), Token);
        Assert.False(File.Exists(repo.GetPath("a")));
        Assert.True(File.Exists(repo.GetPath("e")));
        var previous = Head(repo);
        await operations.EditHistoryAsync(repo.Path, name, new("main", previous, previous, "revert"), Token);
        Assert.False(File.Exists(repo.GetPath("e")));
        Assert.Equal(previous, repo.Git("rev-parse", "HEAD^").Trim());
        await Assert.ThrowsAsync<AgwException>(() =>
            operations.EditHistoryAsync(repo.Path, name, new("main", previous, start, "reset", "hard"), Token)
        );
        Assert.Equal("", repo.Git("status", "--porcelain"));
    }

    [Fact]
    public async Task EditHistoryAsync_IncompleteOrConflictingPlan_PreservesBranchAndWorktree()
    {
        using var repo = CreateRepository();
        var operations = CreateServices().BranchOperations;
        repo.Write("README.md", "second");
        Commit(repo, "second");
        var second = Head(repo);
        repo.Write("README.md", "third");
        Commit(repo, "third");
        var head = Head(repo);
        await Assert.ThrowsAsync<AgwException>(() =>
            operations.EditHistoryAsync(
                repo.Path,
                RepositoryName(repo),
                new("main", head, second, "rebase", Steps: [new(second, "pick")]),
                Token
            )
        );
        await Assert.ThrowsAsync<AgwException>(() =>
            operations.EditHistoryAsync(repo.Path, RepositoryName(repo), new("main", head, second, "drop"), Token)
        );
        Assert.Equal(head, Head(repo));
        Assert.Equal("third", File.ReadAllText(repo.GetPath("README.md")));
    }

    private static TempGitRepository CreateRepository()
    {
        var repository = TempGitRepository.Create();
        repository.Git("symbolic-ref", "HEAD", "refs/heads/main");
        repository.Write("README.md", "base\n");
        Commit(repository, "Initial commit");
        return repository;
    }

    private static void Commit(TempGitRepository repository, string message)
    {
        repository.Git("add", ".");
        repository.Git("commit", "--quiet", "-m", message);
    }

    private static string Head(TempGitRepository repository) => repository.Git("rev-parse", "HEAD").Trim();

    private static string RepositoryName(TempGitRepository repository) => new DirectoryInfo(repository.Path).Name;

    private static RepositoryGitTestServices CreateServices() => new();
}
