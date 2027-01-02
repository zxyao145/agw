using Agw.Files.Abstracts;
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
