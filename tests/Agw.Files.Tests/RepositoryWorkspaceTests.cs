using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using Agw.Files.Abstracts;
using Agw.Files.Infrastructure.Git;
using Agw.Shared.Exceptions;
using CliWrap;
using CliWrap.Buffered;

namespace Agw.Files.Tests;

public sealed class RepositoryWorkspaceTests : IClassFixture<RepositoryWorkspaceTests.RepositoryWorkspaceClassFixture>
{
    private const string Feature = "261127-add-extensions";

    private readonly RepositoryWorkspaceClassFixture _classFixture;

    public RepositoryWorkspaceTests(RepositoryWorkspaceClassFixture classFixture)
    {
        _classFixture = classFixture;
    }

    private Task<WorkspaceFixture> CreateFixtureAsync() => WorkspaceFixture.CreateAsync(_classFixture);

    public static bool IsUnix => !OperatingSystem.IsWindows();

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    [Theory]
    [InlineData("git version 2.50.1 (Apple Git-155)", 2, 50)]
    [InlineData("git version 2.47.1.windows.2", 2, 47)]
    public void ParseVersion_VersionText_ParsesMajorAndMinor(string text, int major, int minor)
    {
        Assert.Equal(new Version(major, minor), GitCli.ParseVersion(text));
    }

    [Fact]
    public async Task ReadSnapshotAsync_ProjectRoot_ReturnsMatchingCheckoutAndChanges()
    {
        using var fixture = await CreateFixtureAsync();
        var empty = await fixture.Service.ReadSnapshotAsync(fixture.Root, null, null, Token);
        Assert.Null(empty.Repository);
        Assert.Empty(empty.Changes);

        await fixture.CloneRootAsync();
        await File.WriteAllTextAsync(Path.Combine(fixture.Root, "new.txt"), "local", Token);
        var snapshot = await fixture.Service.ReadSnapshotAsync(fixture.Root, "missing", "old", Token);
        Assert.Equal("project", snapshot.Repository);
        Assert.Equal("trunk", snapshot.Branch);
        Assert.Equal("", snapshot.Tree!.Checkout);
        Assert.Contains(snapshot.Tree.Entries, entry => entry.Name == "new.txt");
        Assert.Equal("new.txt", Assert.Single(snapshot.Changes).Path);
        Assert.True(Assert.Single(snapshot.State.Repositories).Dirty);
        Assert.Equal("trunk", snapshot.Branches!.DefaultBranch);

        var remote = await fixture.Service.ReadSnapshotAsync(fixture.Root, "project", "origin/trunk", Token);
        Assert.Null(remote.Tree!.Checkout);
        Assert.Equal("README.md", Assert.Single(remote.Tree.Entries).Name);
        Assert.Empty(remote.Changes);
    }

    [Fact]
    public async Task ReadSnapshotAsync_ExternalGitChanges_MatchesSeparateReadsOnEveryRefresh()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.CloneAsync("beta");
        var main = Path.Combine(fixture.Root, "beta");
        var first = await fixture.Service.ReadSnapshotAsync(fixture.Root, "beta", null, Token);
        Assert.Empty(first.Changes);

        await WorkspaceFixture.GitAsync(main, "commit", "--allow-empty", "-m", "ahead");
        await WorkspaceFixture.GitAsync(main, "mv", "README.md", "renamed file.md");
        await File.AppendAllTextAsync(Path.Combine(main, "renamed file.md"), "unstaged", Token);
        Directory.CreateDirectory(Path.Combine(main, "new directory"));
        await File.WriteAllTextAsync(Path.Combine(main, "new directory", "local file.txt"), "untracked", Token);

        var snapshot = await fixture.Service.ReadSnapshotAsync(fixture.Root, "beta", "trunk", Token);
        Assert.Equal("beta", snapshot.Repository);
        Assert.Equal(1, snapshot.State.Repositories.Single(repo => repo.Name == "beta").Ahead);
        Assert.Equal((await fixture.ReadAsync()).Repositories, snapshot.State.Repositories);
        Assert.Equivalent(await fixture.History.ListBranchesAsync(fixture.Root, "beta", Token), snapshot.Branches);
        Assert.Equal(await fixture.Service.ListChangesAsync(fixture.Root, "beta", "trunk", Token), snapshot.Changes);
        Assert.Equivalent(await fixture.Service.ListTreeAsync(fixture.Root, "beta", "trunk", "", Token), snapshot.Tree);
    }

    [Fact]
    public async Task ReadSnapshotAsync_DetachedHeadAndMissingOrigin_MatchesWorkspaceSelection()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.CloneAsync("beta");
        var main = Path.Combine(fixture.Root, "alpha");
        await WorkspaceFixture.GitAsync(main, "switch", "--detach");
        var detached = await fixture.Service.ReadSnapshotAsync(fixture.Root, "alpha", null, Token);
        Assert.Equal("", detached.State.Repositories[0].Branch);
        Assert.Equal("trunk", detached.Branch);
        Assert.Null(detached.Tree!.Checkout);

        await WorkspaceFixture.GitAsync(main, "remote", "remove", "origin");
        var other = await fixture.Service.ReadSnapshotAsync(fixture.Root, "alpha", "origin/trunk", Token);
        Assert.Equal((await fixture.ReadAsync()).Repositories, other.State.Repositories);
        Assert.Equal("beta", other.Repository);
        Assert.Equal("trunk", other.Branch);
        Assert.Equal("beta", other.Tree!.Checkout);
    }

    [Fact]
    public async Task ReadSnapshotAsync_SelectedFeature_UsesLinkedCheckout()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token);
        await File.WriteAllTextAsync(Path.Combine(fixture.Worktree(Feature, "alpha"), "feature.txt"), "local", Token);
        var snapshot = await fixture.Service.ReadSnapshotAsync(fixture.Root, "alpha", Feature, Token);
        Assert.Equal($".worktrees/{Feature}/alpha", snapshot.Tree!.Checkout);
        Assert.Equal("feature.txt", Assert.Single(snapshot.Changes).Path);
        Assert.Contains(snapshot.Tree.Entries, entry => entry.Name == "feature.txt");
        Assert.True(Assert.Single(Assert.Single(snapshot.State.Features).Repositories).Dirty);

        await WorkspaceFixture.GitAsync(
            fixture.Worktree(Feature, "alpha"),
            "config",
            "status.showUntrackedFiles",
            "no"
        );
        var hidden = await fixture.Service.ReadSnapshotAsync(fixture.Root, "alpha", Feature, Token);
        Assert.False(Assert.Single(Assert.Single(hidden.State.Features).Repositories).Dirty);
        Assert.Equal(snapshot.Changes, hidden.Changes);
        Assert.Equivalent(await fixture.ReadAsync(), hidden.State);
    }

    [Fact]
    public async Task ReadSnapshotAsync_MultipleFeatures_KeepsDirectoryOrderAndSelectedChanges()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.CloneAsync("beta");
        await fixture.Service.CreateFeatureAsync(fixture.Root, "topic-b", ["beta", "alpha"], false, Token);
        await fixture.Service.CreateFeatureAsync(fixture.Root, "topic-a", ["alpha"], false, Token);
        Directory.CreateDirectory(fixture.Worktree("topic-c", "missing"));
        await File.WriteAllTextAsync(Path.Combine(fixture.Worktree("topic-b", "alpha"), "other.txt"), "other", Token);
        await File.WriteAllTextAsync(Path.Combine(fixture.Worktree("topic-b", "beta"), "target.txt"), "target", Token);

        var snapshot = await fixture.Service.ReadSnapshotAsync(fixture.Root, "beta", "topic-b", Token);

        Assert.Equal(["topic-a", "topic-b", "topic-c"], snapshot.State.Features.Select(item => item.Name));
        Assert.Equal(["alpha", "beta"], snapshot.State.Features[1].Repositories.Select(item => item.Name));
        Assert.NotNull(Assert.Single(snapshot.State.Features[2].Repositories).Error);
        Assert.Equal("target.txt", Assert.Single(snapshot.Changes).Path);
        Assert.Equal(".worktrees/topic-b/beta", snapshot.Tree!.Checkout);
    }

    [Fact]
    public async Task WatchAsync_ExternalChanges_NotifiesAndStopsOnCancellation()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneRootAsync();
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(Token);
        stop.CancelAfter(TimeSpan.FromSeconds(15));
        await using var events = fixture
            .Service.WatchAsync(fixture.Root, TimeProvider.System, stop.Token)
            .GetAsyncEnumerator(stop.Token);
        Assert.True(await events.MoveNextAsync());
        Assert.Equal("ready", events.Current);
        var pack = Path.Combine(fixture.Root, ".git", "objects", "pack");
        for (var i = 0; i < 300; i++)
            File.WriteAllText(Path.Combine(pack, $"temp-{i}"), "");
        await File.WriteAllTextAsync(Path.Combine(fixture.Root, "new.txt"), "new", Token);
        Assert.True(await events.MoveNextAsync());
        Assert.Equal("files", events.Current);
        await WorkspaceFixture.GitAsync(fixture.Root, "branch", "other");
        while (await events.MoveNextAsync() && events.Current == "files")
            stop.Token.ThrowIfCancellationRequested();
        Assert.Equal("refs", events.Current);
        await stop.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => events.MoveNextAsync().AsTask());
    }

    [Fact]
    public async Task ReadAsync_ProjectRootRepository_DiscoversSingleCheckout()
    {
        using var fixture = await CreateFixtureAsync();
        File.Delete(Path.Combine(fixture.Root, ".gitignore"));
        await WorkspaceFixture.GitAsync(fixture.Root, "clone", "--", fixture.Url, ".");
        await WorkspaceFixture.GitAsync(fixture.Root, "clone", "--", fixture.Url, "nested");

        var repository = Assert.Single((await fixture.ReadAsync()).Repositories);

        Assert.Equal("project", repository.Name);
        Assert.Equal("", repository.Path);
        Assert.Equal("trunk", repository.DefaultBranch);
        Assert.Null(repository.Error);
    }

    [Fact]
    public async Task CreateFeatureAsync_ProjectRootRepository_CreatesFlatWorktreeAndMerges()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneRootAsync();
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["project"], false, Token);
        var worktree = Path.Combine(fixture.Root, ".worktrees", Feature);
        Assert.True(File.Exists(Path.Combine(worktree, ".git")));
        var feature = Assert.Single((await fixture.ReadAsync()).Features);
        Assert.Equal($".worktrees/{Feature}", Assert.Single(feature.Repositories).Path);
        Assert.Equal(
            $".worktrees/{Feature}",
            (await fixture.Service.ListTreeAsync(fixture.Root, "project", Feature, "", Token)).Checkout
        );
        Assert.True(Assert.Single((await fixture.ReadAsync()).Repositories).Dirty);
        await WorkspaceFixture.GitAsync(fixture.Root, "add", ".gitignore");
        await WorkspaceFixture.GitAsync(fixture.Root, "commit", "-m", "Ignore feature worktrees");
        await File.WriteAllTextAsync(Path.Combine(worktree, "feature.txt"), "feature content", Token);
        await WorkspaceFixture.GitAsync(worktree, "add", ".");
        await WorkspaceFixture.GitAsync(worktree, "commit", "-m", "Add feature");
        await fixture.Service.SwitchBranchAsync(fixture.Root, Feature, "project", "alternate", true, Token);

        await fixture.BranchOperations.MergeAsync(
            fixture.Root,
            "project",
            "trunk",
            Feature,
            RepositoryFastForward.Never,
            null,
            Token
        );

        Assert.Equal("feature content", await File.ReadAllTextAsync(Path.Combine(fixture.Root, "feature.txt"), Token));
        var parents = await WorkspaceFixture.GitAsync(fixture.Root, "show", "-s", "--format=%P", "HEAD");
        Assert.Equal(2, parents.Split(' ', StringSplitOptions.RemoveEmptyEntries).Length);
        Assert.Equal(
            "alternate",
            Assert.Single(Assert.Single((await fixture.ReadAsync()).Features).Repositories).Branch
        );
    }

    [Fact]
    public async Task ListTreeAsync_ProjectRootRepository_UsesRootCheckoutAndReadsCommittedBranches()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneRootAsync();
        Directory.CreateDirectory(Path.Combine(fixture.Root, "src"));
        await File.WriteAllTextAsync(Path.Combine(fixture.Root, "src", "new.txt"), "local", Token);
        var tree = await fixture.Service.ListTreeAsync(fixture.Root, "project", "trunk", "", Token);
        Assert.Equal("", tree.Checkout);
        Assert.DoesNotContain(tree.Entries, entry => entry.Name == ".git");
        var children = await fixture.Service.ListTreeAsync(fixture.Root, "project", "trunk", "src", Token);
        Assert.Equal("src/new.txt", Assert.Single(children.Entries).Path);
        var change = Assert.Single(await fixture.Service.ListChangesAsync(fixture.Root, "project", "trunk", Token));
        Assert.Equal("src/new.txt", change.Path);
        var committed = await fixture.Service.ListTreeAsync(fixture.Root, "project", "origin/trunk", "", Token);
        Assert.Null(committed.Checkout);
        Assert.DoesNotContain(committed.Entries, entry => entry.Name == "src");
        var blob = await fixture.Service.ReadBlobAsync(fixture.Root, "project", "origin/trunk", "README.md", Token);
        Assert.Equal("base\n", blob.Content);
        await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.ListTreeAsync(fixture.Root, "project", "trunk", "../seed", Token)
        );
    }

    [Fact]
    public async Task CloneAsync_IntoRoot_CreatesRootCheckout()
    {
        using var fixture = await CreateFixtureAsync();
        File.Delete(Path.Combine(fixture.Root, ".gitignore"));

        await fixture.Service.CloneAsync(fixture.Root, fixture.Url, null, Token, intoRoot: true);

        var repository = Assert.Single((await fixture.ReadAsync()).Repositories);
        Assert.Equal("project", repository.Name);
        Assert.Equal("", repository.Path);
        Assert.Null(repository.Error);
        Assert.True(Directory.Exists(Path.Combine(fixture.Root, ".git")));
        Assert.Equal("base", (await File.ReadAllTextAsync(Path.Combine(fixture.Root, "README.md"), Token)).TrimEnd());
        Assert.Empty(Directory.EnumerateDirectories(fixture.Root, ".agw-clone-*"));
    }

    [Fact]
    public async Task PublishRootClone_PublicationCollision_PreservesRepositoryAndUserFilesForRecovery()
    {
        using var fixture = await CreateFixtureAsync();
        var staging = await fixture.CloneRootStagingAsync();
        var collision = Directory.CreateDirectory(Path.Combine(fixture.Root, "20-conflict")).FullName;
        await File.WriteAllTextAsync(Path.Combine(collision, "user.txt"), "concurrent collision", Token);
        await File.WriteAllTextAsync(Path.Combine(fixture.Root, "user.txt"), "concurrent file", Token);

        var failure = Assert.Throws<AgwException>(() => RepositoryWorkspace.PublishRootClone(fixture.Root, staging));

        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, failure.Code);
        Assert.IsAssignableFrom<IOException>(failure.InnerException);
        Assert.Contains(staging, failure.Message);
        Assert.Contains(fixture.Root, failure.Message);
        Assert.True(Directory.Exists(Path.Combine(staging, ".git")));
        Assert.False(Directory.Exists(Path.Combine(fixture.Root, ".git")));
        await WorkspaceFixture.GitAsync(staging, "fsck", "--full");
        Assert.Equal(
            "published directory",
            await WorkspaceFixture.GitAsync(staging, "show", "HEAD:10-published/seed.txt")
        );
        Assert.Equal(
            "published directory",
            await File.ReadAllTextAsync(Path.Combine(fixture.Root, "10-published", "seed.txt"), Token)
        );
        Assert.Equal(
            "published file",
            await File.ReadAllTextAsync(Path.Combine(fixture.Root, "11-published.txt"), Token)
        );
        Assert.Equal("concurrent collision", await File.ReadAllTextAsync(Path.Combine(collision, "user.txt"), Token));
        Assert.Equal("concurrent file", await File.ReadAllTextAsync(Path.Combine(fixture.Root, "user.txt"), Token));
        Assert.Equal("base", (await File.ReadAllTextAsync(Path.Combine(staging, "README.md"), Token)).TrimEnd());
        Assert.Equal(
            "unpublished directory",
            await File.ReadAllTextAsync(Path.Combine(staging, "20-conflict", "seed.txt"), Token)
        );

        File.Delete(Path.Combine(collision, "user.txt"));
        Directory.Delete(collision);
        RepositoryWorkspace.PublishRootClone(fixture.Root, staging);

        Assert.False(Directory.Exists(staging));
        Assert.True(Directory.Exists(Path.Combine(fixture.Root, ".git")));
        await WorkspaceFixture.GitAsync(fixture.Root, "fsck", "--full");
        await WorkspaceFixture.GitAsync(fixture.Root, "diff", "--exit-code", "HEAD");
        Assert.Equal("concurrent file", await File.ReadAllTextAsync(Path.Combine(fixture.Root, "user.txt"), Token));
    }

    [Fact]
    public async Task CloneAsync_NonemptyRoot_RejectsWithoutChangingFiles()
    {
        using var fixture = await CreateFixtureAsync();

        var failure = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.CloneAsync(fixture.Root, fixture.Url, null, Token, intoRoot: true)
        );

        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, failure.Code);
        Assert.Equal("existing-rule\n", await File.ReadAllTextAsync(Path.Combine(fixture.Root, ".gitignore"), Token));
        Assert.Single(Directory.EnumerateFileSystemEntries(fixture.Root));
    }

    [Fact]
    public async Task CloneAsync_IntoRootWithName_RejectsBeforeCloning()
    {
        using var fixture = await CreateFixtureAsync();
        File.Delete(Path.Combine(fixture.Root, ".gitignore"));
        var failure = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.CloneAsync(fixture.Root, fixture.Url, "alpha", Token, intoRoot: true)
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, failure.Code);
        Assert.Empty(Directory.EnumerateFileSystemEntries(fixture.Root));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task CloneAsync_ExistingRootRepository_RejectsAdditionalClone(bool intoRoot)
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneRootAsync();
        var before = await File.ReadAllBytesAsync(Path.Combine(fixture.Root, "README.md"), Token);
        var failure = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.CloneAsync(fixture.Root, fixture.Url, null, Token, intoRoot: intoRoot)
        );
        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, failure.Code);
        Assert.False(Directory.Exists(Path.Combine(fixture.Root, "seed")));
        Assert.Equal(before, await File.ReadAllBytesAsync(Path.Combine(fixture.Root, "README.md"), Token));
    }

    [Fact]
    public async Task MergeAsync_ProjectRootRepository_FastForwardsAndRestoresDefaultBranch()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneRootAsync();
        await WorkspaceFixture.GitAsync(fixture.Root, "switch", "-c", "alternate");
        await File.WriteAllTextAsync(Path.Combine(fixture.Seed, "README.md"), "remote update", Token);
        await WorkspaceFixture.GitAsync(fixture.Seed, "commit", "-am", "Update remote");

        await fixture.BranchOperations.FetchAsync(fixture.Root, "project", null, Token);
        await fixture.BranchOperations.MergeAsync(
            fixture.Root,
            "project",
            "trunk",
            "origin/trunk",
            RepositoryFastForward.Only,
            null,
            Token
        );
        Assert.Equal("alternate", await WorkspaceFixture.GitAsync(fixture.Root, "branch", "--show-current"));
        await fixture.Service.RestoreDefaultBranchAsync(fixture.Root, "project", Token);

        Assert.Equal("remote update", await File.ReadAllTextAsync(Path.Combine(fixture.Root, "README.md"), Token));
        Assert.Equal("trunk", Assert.Single((await fixture.ReadAsync()).Repositories).Branch);
    }

    [Fact]
    public async Task DeleteFeatureAsync_ProjectRootRepository_ProtectsChangesAndRemovesCleanWorktree()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneRootAsync();
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["project"], false, Token);
        var worktree = Path.Combine(fixture.Root, ".worktrees", Feature);
        await File.WriteAllTextAsync(Path.Combine(worktree, "README.md"), "feature update", Token);
        await Assert.ThrowsAsync<AgwException>(() => fixture.Service.DeleteFeatureAsync(fixture.Root, Feature, Token));
        Assert.True(Directory.Exists(worktree));
        await WorkspaceFixture.GitAsync(worktree, "commit", "-am", "Update feature");

        await fixture.Service.DeleteFeatureAsync(fixture.Root, Feature, Token);

        Assert.False(Directory.Exists(worktree));
        Assert.Empty((await fixture.ReadAsync()).Features);
        Assert.Equal("base", (await File.ReadAllTextAsync(Path.Combine(fixture.Root, "README.md"), Token)).TrimEnd());
        Assert.Equal("feature update", await WorkspaceFixture.GitAsync(fixture.Root, "show", $"{Feature}:README.md"));
    }

    [Fact]
    public async Task DeleteFeatureAsync_ProjectRootDetachedWorktreeWithDiscardChanges_RemovesWorktreeAndKeepsBranch()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneRootAsync();
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["project"], false, Token);
        var worktree = Path.Combine(fixture.Root, ".worktrees", Feature);
        await WorkspaceFixture.GitAsync(worktree, "switch", "--detach");
        await File.WriteAllTextAsync(Path.Combine(worktree, "README.md"), "uncommitted update", Token);
        await File.WriteAllTextAsync(Path.Combine(worktree, "untracked.txt"), "untracked content", Token);
        var before = Assert.Single(Assert.Single((await fixture.ReadAsync()).Features).Repositories);
        Assert.Equal("", before.Branch);
        Assert.True(before.Dirty);

        await fixture.Service.DeleteFeatureAsync(fixture.Root, Feature, Token, discardChanges: true);

        Assert.False(Directory.Exists(worktree));
        Assert.Empty((await fixture.ReadAsync()).Features);
        Assert.DoesNotContain(
            $".worktrees/{Feature}",
            await WorkspaceFixture.GitAsync(fixture.Root, "worktree", "list", "--porcelain")
        );
        var branches = await fixture.History.ListBranchesAsync(fixture.Root, "project", Token);
        Assert.Contains(branches.Local, branch => branch.Name == Feature);
    }

    [Fact]
    public async Task CreateFeatureAsync_LinkedProjectRootWithSpaces_ValidatesCommonDirectory()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneRootAsync();
        var root = Path.Combine(Path.GetDirectoryName(fixture.Root)!, "linked project");
        await WorkspaceFixture.GitAsync(fixture.Root, "worktree", "add", "-b", "linked", root);
        var repository = Assert.Single((await fixture.Service.ReadAsync(root, Token)).Repositories);
        Assert.Equal("linked project", repository.Name);
        Assert.Equal("", repository.Path);
        Assert.Null(repository.Error);

        await fixture.Service.CreateFeatureAsync(root, Feature, [repository.Name], false, Token);

        var worktree = Assert.Single(
            Assert.Single((await fixture.Service.ReadAsync(root, Token)).Features).Repositories
        );
        Assert.Equal($".worktrees/{Feature}", worktree.Path);
        Assert.Null(worktree.Error);
        await fixture.Service.DeleteFeatureAsync(root, Feature, Token);
        Assert.True(File.Exists(Path.Combine(root, ".git")));
    }

    [Fact]
    public async Task SwitchBranchAsync_ForeignFlatWorktree_RejectsRepositoryMismatch()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneRootAsync();
        var worktree = Path.Combine(fixture.Root, ".worktrees", Feature);
        await WorkspaceFixture.GitAsync(fixture.Seed, "worktree", "add", "-b", Feature, worktree);
        var state = await fixture.ReadAsync();
        Assert.NotNull(Assert.Single(Assert.Single(state.Features).Repositories).Error);

        var failure = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.SwitchBranchAsync(fixture.Root, Feature, "project", "other", true, Token)
        );

        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, failure.Code);
        Assert.Equal(Feature, await WorkspaceFixture.GitAsync(worktree, "branch", "--show-current"));
    }

    [Fact]
    public async Task CreateFeatureAsync_TwoRepositories_CreatesWorktreesSwitchesAndMergesWithTwoParents()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.CloneAsync("beta");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha", "beta"], false, Token);
        var state = await fixture.ReadAsync();
        Assert.Equal(2, state.Repositories.Length);
        Assert.All(state.Repositories, repo => Assert.Equal("trunk", repo.DefaultBranch));
        var feature = Assert.Single(state.Features);
        Assert.Equal(Feature, feature.Name);
        Assert.All(feature.Repositories, repo => Assert.Equal(Feature, repo.Branch));
        var worktree = fixture.Worktree(Feature, "alpha");
        await File.WriteAllTextAsync(Path.Combine(worktree, "feature.txt"), "feature content", Token);
        await WorkspaceFixture.GitAsync(worktree, "add", ".");
        await WorkspaceFixture.GitAsync(worktree, "commit", "-m", "Add feature");
        await fixture.Service.SwitchBranchAsync(fixture.Root, Feature, "alpha", "other-feature", true, Token);
        state = await fixture.ReadAsync();
        Assert.Equal("other-feature", state.Features[0].Repositories[0].Branch);
        Assert.Equal(1, state.Features[0].Repositories[0].Ahead);
        await fixture.BranchOperations.MergeAsync(
            fixture.Root,
            "alpha",
            "trunk",
            Feature,
            RepositoryFastForward.Never,
            null,
            Token
        );
        var main = Path.Combine(fixture.Root, "alpha");
        Assert.Equal("feature content", await File.ReadAllTextAsync(Path.Combine(main, "feature.txt"), Token));
        var parents = await WorkspaceFixture.GitAsync(main, "show", "-s", "--format=%P", "HEAD");
        Assert.Equal(2, parents.Split(' ', StringSplitOptions.RemoveEmptyEntries).Length);
        Assert.Equal("trunk", await WorkspaceFixture.GitAsync(main, "branch", "--show-current"));
        Assert.False(File.Exists(Path.Combine(fixture.Root, "beta", "feature.txt")));
        var ignore = await File.ReadAllTextAsync(Path.Combine(fixture.Root, ".gitignore"), Token);
        Assert.Contains("existing-rule", ignore);
        Assert.Contains("/.worktrees/", ignore);
        Assert.DoesNotContain(".agw", ignore);
        await fixture.CloneAsync("docs");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["docs"], true, Token);
        Assert.Equal(3, (await fixture.ReadAsync()).Features[0].Repositories.Length);
    }

    [Fact]
    public async Task ReadAsync_ManualLayout_DiscoversRepositoriesAndReportsUnmanagedWorktrees()
    {
        using var fixture = await CreateFixtureAsync();
        await WorkspaceFixture.GitAsync(fixture.Root, "clone", "--", fixture.Url, "manual");
        Directory.CreateDirectory(Path.Combine(fixture.Root, "notes"));
        Directory.CreateDirectory(Path.Combine(fixture.Root, ".worktrees", Feature, "missing"));
        var state = await fixture.ReadAsync();
        var repo = Assert.Single(state.Repositories);
        Assert.Equal("manual", repo.Name);
        Assert.Equal("trunk", repo.DefaultBranch);
        Assert.Equal(0, repo.Behind);
        Assert.Null(repo.Error);
        var entry = Assert.Single(Assert.Single(state.Features).Repositories);
        Assert.Equal("missing", entry.Name);
        Assert.NotNull(entry.Error);
    }

    [Fact]
    public async Task CloneAsync_NameOmitted_DerivesNameFromUrl()
    {
        using var fixture = await CreateFixtureAsync();
        await WorkspaceFixture.GitAsync(fixture.Seed, "clone", "--bare", "--", ".", "../module-alpha.git");
        await fixture.Service.CloneAsync(fixture.Root, fixture.Url.Replace("/seed", "/module-alpha.git"), null, Token);
        Assert.Equal("module-alpha", Assert.Single((await fixture.ReadAsync()).Repositories).Name);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task CloneAsync_CanceledWaitingForRemote_RemovesPartialDirectoryAndAllowsRetry(bool intoRoot)
    {
        using var fixture = await CreateFixtureAsync();
        if (intoRoot)
            File.Delete(Path.Combine(fixture.Root, ".gitignore"));

        using var stalledRemote = new TcpListener(IPAddress.Loopback, 0);
        stalledRemote.Start();
        var remotePort = ((IPEndPoint)stalledRemote.LocalEndpoint).Port;
        using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(Token);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(Token);
        timeout.CancelAfter(TimeSpan.FromSeconds(30));
        var destination = Path.Combine(fixture.Root, "alpha");
        var clone = fixture.Service.CloneAsync(
            fixture.Root,
            $"git://127.0.0.1:{remotePort}/seed",
            intoRoot ? null : "alpha",
            cancellation.Token,
            intoRoot: intoRoot
        );
        try
        {
            using var connection = await stalledRemote.AcceptTcpClientAsync(timeout.Token);
            Assert.Equal(1, await connection.GetStream().ReadAsync(new byte[1], timeout.Token));
            var partialDirectory = Assert.Single(Directory.EnumerateDirectories(fixture.Root));
            Assert.True(Directory.Exists(Path.Combine(partialDirectory, ".git")));
            if (intoRoot)
                await File.WriteAllTextAsync(Path.Combine(fixture.Root, "keep.txt"), "concurrent file", Token);

            await cancellation.CancelAsync();
            var canceled = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                clone.WaitAsync(timeout.Token)
            );
            Assert.Equal(cancellation.Token, canceled.CancellationToken);
        }
        finally
        {
            if (!clone.IsCompleted)
                await cancellation.CancelAsync();
        }

        Assert.False(Directory.Exists(destination));
        if (intoRoot)
        {
            Assert.True(Directory.Exists(fixture.Root));
            Assert.Equal("concurrent file", await File.ReadAllTextAsync(Path.Combine(fixture.Root, "keep.txt"), Token));
            Assert.Single(Directory.EnumerateFileSystemEntries(fixture.Root));
            File.Delete(Path.Combine(fixture.Root, "keep.txt"));
        }
        await fixture.Service.CloneAsync(
            fixture.Root,
            fixture.Url,
            intoRoot ? null : "alpha",
            Token,
            intoRoot: intoRoot
        );
        Assert.Equal(intoRoot ? "project" : "alpha", Assert.Single((await fixture.ReadAsync()).Repositories).Name);
    }

    [Fact]
    public async Task ReadAsync_RootOffDefaultBranch_ReportsStateAndRestoreSwitchesBack()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token);
        var main = Path.Combine(fixture.Root, "alpha");
        await WorkspaceFixture.GitAsync(main, "switch", "-c", "outside-change");
        var repo = Assert.Single((await fixture.ReadAsync()).Repositories);
        Assert.Equal("outside-change", repo.Branch);
        Assert.Equal("trunk", repo.DefaultBranch);
        var readme = Path.Combine(main, "README.md");
        await File.WriteAllTextAsync(readme, "local changes", Token);
        await fixture.Service.RestoreDefaultBranchAsync(fixture.Root, "alpha", Token);
        Assert.Equal("local changes", await File.ReadAllTextAsync(readme, Token));
        Assert.Equal("trunk", await WorkspaceFixture.GitAsync(main, "branch", "--show-current"));
    }

    [Fact]
    public async Task SwitchBranchAsync_UntrackedFile_CreatesBranchAndKeepsFile()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token);
        var worktree = fixture.Worktree(Feature, "alpha");
        await File.WriteAllTextAsync(Path.Combine(worktree, "local.txt"), "uncommitted", Token);

        await fixture.Service.SwitchBranchAsync(fixture.Root, Feature, "alpha", "new", true, Token);

        Assert.Equal("new", await WorkspaceFixture.GitAsync(worktree, "branch", "--show-current"));
        Assert.Equal("uncommitted", await File.ReadAllTextAsync(Path.Combine(worktree, "local.txt"), Token));
        Assert.True(Assert.Single(Assert.Single((await fixture.ReadAsync()).Features).Repositories).Dirty);
    }

    [Fact]
    public async Task DeleteFeatureAsync_TwoRepositories_RemovesDirectoriesAndRegistrationsAndPreservesBranches()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.CloneAsync("beta");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha", "beta"], false, Token);
        const string otherFeature = "261127-other";
        await fixture.Service.CreateFeatureAsync(fixture.Root, otherFeature, ["alpha"], false, Token);
        var worktree = fixture.Worktree(Feature, "alpha");
        await File.WriteAllTextAsync(Path.Combine(worktree, "feature.txt"), "committed content", Token);
        await WorkspaceFixture.GitAsync(worktree, "add", ".");
        await WorkspaceFixture.GitAsync(worktree, "commit", "-m", "Feature content");
        var commit = await WorkspaceFixture.GitAsync(worktree, "rev-parse", "HEAD");
        var registrations = new List<string>();
        foreach (var name in new[] { "alpha", "beta" })
            registrations.Add(
                await WorkspaceFixture.GitAsync(fixture.Worktree(Feature, name), "rev-parse", "--absolute-git-dir")
            );

        await fixture.Service.DeleteFeatureAsync(fixture.Root, Feature, Token);

        Assert.False(Directory.Exists(Path.Combine(fixture.Root, ".worktrees", Feature)));
        Assert.All(registrations, path => Assert.False(Directory.Exists(path)));
        var state = await fixture.ReadAsync();
        Assert.Equal(otherFeature, Assert.Single(state.Features).Name);
        Assert.True(Directory.Exists(fixture.Worktree(otherFeature, "alpha")));
        Assert.Equal(
            commit,
            await WorkspaceFixture.GitAsync(Path.Combine(fixture.Root, "alpha"), "rev-parse", Feature)
        );
        foreach (var name in new[] { "alpha", "beta" })
        {
            var main = Path.Combine(fixture.Root, name);
            var branches = await fixture.History.ListBranchesAsync(fixture.Root, name, Token);
            Assert.Contains(branches.Local, branch => branch.Name == Feature);
            Assert.DoesNotContain(
                $"branch refs/heads/{Feature}\n",
                await WorkspaceFixture.GitAsync(main, "worktree", "list", "--porcelain")
            );
            Assert.Equal("trunk", await WorkspaceFixture.GitAsync(main, "branch", "--show-current"));
        }
    }

    [Fact]
    public async Task RemoveWorktreeAsync_MultiRepositoryFeature_RemovesOnlyTheSelectedWorktree()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.CloneAsync("beta");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha", "beta"], false, Token);
        var alpha = fixture.Worktree(Feature, "alpha");
        var beta = fixture.Worktree(Feature, "beta");
        var commit = await WorkspaceFixture.GitAsync(alpha, "rev-parse", "HEAD");

        await fixture.Service.RemoveWorktreeAsync(fixture.Root, "alpha", $".worktrees/{Feature}/alpha", Token);

        Assert.False(Directory.Exists(alpha));
        Assert.True(Directory.Exists(beta));
        var feature = Assert.Single((await fixture.ReadAsync()).Features);
        Assert.Equal("beta", Assert.Single(feature.Repositories).Name);
        var local = Assert.Single(
            (await fixture.History.ListBranchesAsync(fixture.Root, "alpha", Token)).Local,
            branch => branch.Name == Feature
        );
        Assert.Equal(commit, local.Head);
        Assert.Null(local.Checkout);

        await fixture.Service.RemoveWorktreeAsync(fixture.Root, "beta", $".worktrees/{Feature}/beta", Token);

        Assert.Empty((await fixture.ReadAsync()).Features);
    }

    [Fact]
    public async Task RemoveWorktreeAsync_MainCheckoutWrongRepositoryAndDirtyWorktree_PreservesFiles()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.CloneAsync("beta");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["beta"], false, Token);
        var relative = $".worktrees/{Feature}/beta";
        var draft = Path.Combine(fixture.Worktree(Feature, "beta"), "draft.txt");
        await File.WriteAllTextAsync(draft, "uncommitted", Token);

        foreach (var (repository, checkout) in new[] { ("alpha", "alpha"), ("alpha", relative), ("beta", relative) })
        {
            var exception = await Assert.ThrowsAsync<AgwException>(() =>
                fixture.Service.RemoveWorktreeAsync(fixture.Root, repository, checkout, Token)
            );
            Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, exception.Code);
        }

        Assert.True(Directory.Exists(Path.Combine(fixture.Root, "alpha", ".git")));
        Assert.Equal("uncommitted", await File.ReadAllTextAsync(draft, Token));
    }

    [Theory]
    [InlineData("README.md")]
    [InlineData("untracked.txt")]
    public async Task DeleteFeatureAsync_OneDirtyWorktree_RejectsBeforeRemovingAnyWorktree(string fileName)
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.CloneAsync("beta");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha", "beta"], false, Token);
        var worktree = fixture.Worktree(Feature, "beta");
        await WorkspaceFixture.GitAsync(worktree, "config", "status.showUntrackedFiles", "no");
        await File.WriteAllTextAsync(Path.Combine(worktree, fileName), "uncommitted content", Token);

        var failure = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.DeleteFeatureAsync(fixture.Root, Feature, Token)
        );

        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, failure.Code);
        Assert.True(Directory.Exists(fixture.Worktree(Feature, "alpha")));
        Assert.Equal("uncommitted content", await File.ReadAllTextAsync(Path.Combine(worktree, fileName), Token));
        Assert.Equal(2, Assert.Single((await fixture.ReadAsync()).Features).Repositories.Length);
    }

    [Fact]
    public async Task DeleteFeatureAsync_OneLockedWorktree_RejectsBeforeRemovingAnyWorktree()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.CloneAsync("beta");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha", "beta"], false, Token);
        var main = Path.Combine(fixture.Root, "beta");
        var worktree = fixture.Worktree(Feature, "beta");
        await WorkspaceFixture.GitAsync(main, "worktree", "lock", "--reason", "Keep worktree", "--", worktree);

        var failure = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.DeleteFeatureAsync(fixture.Root, Feature, Token)
        );

        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, failure.Code);
        Assert.True(Directory.Exists(fixture.Worktree(Feature, "alpha")));
        Assert.True(Directory.Exists(worktree));
        await WorkspaceFixture.GitAsync(main, "worktree", "unlock", "--", worktree);
        await fixture.Service.DeleteFeatureAsync(fixture.Root, Feature, Token);
        Assert.Empty((await fixture.ReadAsync()).Features);
    }

    [Theory]
    [InlineData("README.md")]
    [InlineData("untracked.txt")]
    public async Task DeleteFeatureAsync_DiscardChanges_RemovesEveryWorktreeIncludingDirtyOnes(string fileName)
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.CloneAsync("beta");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha", "beta"], false, Token);
        var worktree = fixture.Worktree(Feature, "beta");
        await File.WriteAllTextAsync(Path.Combine(worktree, fileName), "uncommitted content", Token);

        await fixture.Service.DeleteFeatureAsync(fixture.Root, Feature, Token, discardChanges: true);

        Assert.False(Directory.Exists(Path.Combine(fixture.Root, ".worktrees", Feature)));
        Assert.Empty((await fixture.ReadAsync()).Features);
    }

    [Fact]
    public async Task DeleteFeatureAsync_DiscardChangesWithLockedWorktree_RejectsBeforeRemovingAnyWorktree()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.CloneAsync("beta");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha", "beta"], false, Token);
        var worktree = fixture.Worktree(Feature, "beta");
        await WorkspaceFixture.GitAsync(
            Path.Combine(fixture.Root, "beta"),
            "worktree",
            "lock",
            "--reason",
            "Keep worktree",
            "--",
            worktree
        );
        var file = Path.Combine(worktree, "untracked.txt");
        await File.WriteAllTextAsync(file, "uncommitted content", Token);

        var failure = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.DeleteFeatureAsync(fixture.Root, Feature, Token, discardChanges: true)
        );

        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, failure.Code);
        Assert.True(Directory.Exists(fixture.Worktree(Feature, "alpha")));
        Assert.Equal("uncommitted content", await File.ReadAllTextAsync(file, Token));
    }

    [Fact]
    public async Task DeleteFeatureAsync_FileOutsideWorktrees_RejectsBeforeRemovingAnyWorktree()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token);
        var file = Path.Combine(fixture.Root, ".worktrees", Feature, "notes.txt");
        await File.WriteAllTextAsync(file, "feature notes", Token);

        var failure = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.DeleteFeatureAsync(fixture.Root, Feature, Token)
        );

        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, failure.Code);
        Assert.Equal("feature notes", await File.ReadAllTextAsync(file, Token));
        Assert.True(Directory.Exists(fixture.Worktree(Feature, "alpha")));
    }

    [Fact]
    public async Task DeleteFeatureAsync_EmptyFeature_RemovesFeatureDirectory()
    {
        using var fixture = await CreateFixtureAsync();
        var path = Path.Combine(fixture.Root, ".worktrees", Feature);
        Directory.CreateDirectory(path);

        await fixture.Service.DeleteFeatureAsync(fixture.Root, Feature, Token);

        Assert.False(Directory.Exists(path));
        Assert.Empty((await fixture.ReadAsync()).Features);
    }

    [Fact]
    public async Task DeleteFeatureAsync_IgnoredArtifacts_RemovesWorktreeDirectory()
    {
        using var fixture = await CreateFixtureAsync();
        await File.WriteAllTextAsync(Path.Combine(fixture.Seed, ".gitignore"), "build/\n", Token);
        await WorkspaceFixture.GitAsync(fixture.Seed, "add", ".gitignore");
        await WorkspaceFixture.GitAsync(fixture.Seed, "commit", "-m", "Ignore build artifacts");
        await fixture.CloneAsync("alpha");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token);
        var artifacts = Path.Combine(fixture.Worktree(Feature, "alpha"), "build");
        Directory.CreateDirectory(artifacts);
        await File.WriteAllTextAsync(Path.Combine(artifacts, "generated.txt"), "generated content", Token);

        await fixture.Service.DeleteFeatureAsync(fixture.Root, Feature, Token);

        Assert.False(Directory.Exists(Path.Combine(fixture.Root, ".worktrees", Feature)));
    }

    [Fact]
    public async Task DeleteFeatureAsync_WorktreeFromAnotherRepository_RejectsBeforeRemovingAnyWorktree()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.CloneAsync("beta");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token);
        await WorkspaceFixture.GitAsync(
            Path.Combine(fixture.Root, "alpha"),
            "worktree",
            "add",
            "-b",
            "other-branch",
            "--",
            fixture.Worktree(Feature, "beta")
        );

        var failure = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.DeleteFeatureAsync(fixture.Root, Feature, Token)
        );

        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, failure.Code);
        Assert.True(Directory.Exists(fixture.Worktree(Feature, "alpha")));
        Assert.True(Directory.Exists(fixture.Worktree(Feature, "beta")));
    }

    [Fact]
    public async Task DeleteFeatureAsync_UninitializedSubmodule_RemovesWorktree()
    {
        using var fixture = await CreateFixtureAsync();
        await WorkspaceFixture.GitAsync(fixture.Seed, "submodule", "add", "--", fixture.Url, "module");
        await WorkspaceFixture.GitAsync(fixture.Seed, "commit", "-am", "Add submodule");
        await fixture.CloneAsync("alpha");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token);

        await fixture.Service.DeleteFeatureAsync(fixture.Root, Feature, Token);

        Assert.False(Directory.Exists(fixture.Worktree(Feature, "alpha")));
        Assert.Empty((await fixture.ReadAsync()).Features);
    }

    [Fact]
    public async Task DeleteFeatureAsync_InitializedSubmodule_RejectsBeforeRemovingAnyWorktree()
    {
        using var fixture = await CreateFixtureAsync();
        await WorkspaceFixture.GitAsync(fixture.Seed, "submodule", "add", "--", fixture.Url, "module");
        await WorkspaceFixture.GitAsync(fixture.Seed, "commit", "-am", "Add submodule");
        await fixture.CloneAsync("alpha");
        await fixture.CloneAsync("beta");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha", "beta"], false, Token);
        var worktree = fixture.Worktree(Feature, "beta");
        await WorkspaceFixture.GitAsync(worktree, "submodule", "update", "--init");

        var failure = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.DeleteFeatureAsync(fixture.Root, Feature, Token)
        );

        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, failure.Code);
        Assert.Contains("Deinitialize submodules", failure.Message);
        Assert.True(Directory.Exists(fixture.Worktree(Feature, "alpha")));
        Assert.True(File.Exists(Path.Combine(worktree, "module", "README.md")));
    }

    [Theory]
    [InlineData("missing", 404_0007)]
    [InlineData("../alpha", 400_0001)]
    public async Task DeleteFeatureAsync_InvalidFeature_RejectsWithoutChangingRepositories(string feature, int code)
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");

        var failure = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.DeleteFeatureAsync(fixture.Root, feature, Token)
        );

        Assert.Equal(code, failure.Code);
        Assert.True(File.Exists(Path.Combine(fixture.Root, "alpha", "README.md")));
    }

    [Fact(SkipUnless = nameof(IsUnix), Skip = "Symbolic link creation requires Unix in this test.")]
    public async Task DeleteFeatureAsync_FeatureSymlink_RejectsWithoutRemovingTarget()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token);
        var path = Path.Combine(fixture.Root, ".worktrees", Feature);
        var moved = Path.Combine(Path.GetDirectoryName(fixture.Root)!, "outside-feature");
        Directory.Move(path, moved);
        Directory.CreateSymbolicLink(path, moved);

        var failure = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.DeleteFeatureAsync(fixture.Root, Feature, Token)
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, failure.Code);
        Assert.True(File.Exists(Path.Combine(moved, "alpha", "README.md")));
    }

    [Fact]
    public async Task CreateFeatureAsync_InvalidOrDuplicateTargets_DoesNotCreatePartialFeature()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.CloneAsync(fixture.Root, fixture.Url, "../escape", Token)
        );
        await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.CloneAsync(fixture.Root, fixture.Root, "local", Token)
        );
        await Assert.ThrowsAsync<AgwException>(() => fixture.CloneAsync("alpha"));
        var missing = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha", "missing"], false, Token)
        );
        Assert.Equal(ErrorCodes.ResourceNotFound.Code, missing.Code);
        Assert.False(Directory.Exists(Path.Combine(fixture.Root, ".worktrees")));
        var unknown = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], true, Token)
        );
        Assert.Equal(ErrorCodes.ResourceNotFound.Code, unknown.Code);
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token);
        var duplicate = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token)
        );
        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, duplicate.Code);
        Assert.Equal(
            "trunk",
            await WorkspaceFixture.GitAsync(Path.Combine(fixture.Root, "alpha"), "branch", "--show-current")
        );
    }

    [Fact]
    public async Task MergeAsync_RemoteAdvanced_FastForwardsDefaultBranch()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await File.WriteAllTextAsync(Path.Combine(fixture.Seed, "README.md"), "remote change\n", Token);
        await WorkspaceFixture.GitAsync(fixture.Seed, "commit", "-am", "Remote change");
        await fixture.BranchOperations.FetchAsync(fixture.Root, "alpha", null, Token);
        await fixture.BranchOperations.MergeAsync(
            fixture.Root,
            "alpha",
            "trunk",
            "origin/trunk",
            RepositoryFastForward.Only,
            null,
            Token
        );
        Assert.Contains(
            "remote change",
            await File.ReadAllTextAsync(Path.Combine(fixture.Root, "alpha", "README.md"), Token)
        );
        var repo = Assert.Single((await fixture.ReadAsync()).Repositories);
        Assert.Equal(0, repo.Behind);
        Assert.Equal(0, repo.Ahead);
    }

    [Fact]
    public async Task EditReferenceAsync_SecondRemote_ManagesBranchesTrackingAndTags()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneForPushAsync("alpha");
        var main = Path.Combine(fixture.Root, "alpha");
        var ops = fixture.BranchOperations;
        Task Edit(RepositoryRefEdit edit) => ops.EditReferenceAsync(fixture.Root, "alpha", edit, Token);
        await Edit(new("add-remote", "backup", fixture.Url));
        await Edit(new("rename-remote", "backup", "team"));
        await ops.FetchAsync(fixture.Root, "alpha", null, Token, remote: "team");
        await Edit(new("rename-branch", "trunk", "local"));
        await Edit(new("set-upstream", "local", "team/trunk"));
        Assert.Equal("team/trunk", await WorkspaceFixture.GitAsync(main, "rev-parse", "--abbrev-ref", "@{u}"));
        await Edit(new("set-upstream", "local"));
        var head = await WorkspaceFixture.GitAsync(main, "rev-parse", "HEAD");
        await ops.PushAsync(fixture.Root, "alpha", "local", null, Token, remote: "team", destination: "topic");
        await Edit(new("create-tag", "v1", head));
        await Edit(new("push-tag", "v1", Remote: "team"));
        await Edit(new("delete-tag", "v1"));
        Assert.Empty(await WorkspaceFixture.GitAsync(main, "tag", "--list"));
        Assert.Equal(head, await WorkspaceFixture.GitAsync(fixture.Seed, "rev-parse", "refs/tags/v1"));
        await Assert.ThrowsAsync<AgwException>(() =>
            Edit(new("delete-remote-branch", "team/topic", new string('0', 40)))
        );
        await Edit(new("delete-remote-branch", "team/topic", head));
        Assert.Empty(await WorkspaceFixture.GitAsync(fixture.Seed, "branch", "--list", "topic"));
        await Edit(new("remove-remote", "team"));
        Assert.Equal("origin", await WorkspaceFixture.GitAsync(main, "remote"));
    }

    [Fact]
    public async Task PushAsync_SelectedBranch_PublishesAndTracksOnlyThatBranch()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneForPushAsync("alpha");
        var main = Path.Combine(fixture.Root, "alpha");
        await WorkspaceFixture.GitAsync(main, "branch", "other");
        await WorkspaceFixture.GitAsync(main, "switch", "-c", "feature/topic");
        await WorkspaceFixture.GitAsync(main, "commit", "--allow-empty", "-m", "First change");
        await WorkspaceFixture.GitAsync(main, "switch", "trunk");

        var branches = await fixture.BranchOperations.PushAsync(fixture.Root, "alpha", "feature/topic", null, Token);
        var local = branches.Local.Single(branch => branch.Name == "feature/topic");
        Assert.Equal("origin/feature/topic", local.Upstream);
        Assert.Equal(0, local.Ahead);
        Assert.Equal(local.Head, branches.Remote.Single(branch => branch.Name == local.Upstream).Head);
        Assert.Equal(local.Head, await WorkspaceFixture.GitAsync(fixture.Seed, "rev-parse", "feature/topic"));
        Assert.Equal("trunk", await WorkspaceFixture.GitAsync(main, "branch", "--show-current"));
        Assert.Empty(await WorkspaceFixture.GitAsync(fixture.Seed, "branch", "--list", "other"));

        await WorkspaceFixture.GitAsync(main, "switch", "feature/topic");
        await WorkspaceFixture.GitAsync(main, "branch", "--set-upstream-to=origin/trunk");
        await WorkspaceFixture.GitAsync(main, "commit", "--allow-empty", "-m", "Second change");
        branches = await fixture.BranchOperations.PushAsync(fixture.Root, "alpha", "feature/topic", null, Token);
        Assert.Equal("origin/trunk", branches.Local.Single(branch => branch.Name == "feature/topic").Upstream);
        Assert.Equal(
            await WorkspaceFixture.GitAsync(main, "rev-parse", "HEAD"),
            await WorkspaceFixture.GitAsync(fixture.Seed, "rev-parse", "feature/topic")
        );
    }

    [Fact]
    public async Task PushAsync_DivergedBranch_LeavesRemoteUnchanged()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneForPushAsync("alpha");
        await WorkspaceFixture.GitAsync(fixture.Seed, "switch", "-c", "topic");
        await WorkspaceFixture.GitAsync(fixture.Seed, "commit", "--allow-empty", "-m", "Remote change");
        var remote = await WorkspaceFixture.GitAsync(fixture.Seed, "rev-parse", "HEAD");
        await WorkspaceFixture.GitAsync(fixture.Seed, "switch", "trunk");
        await WorkspaceFixture.GitAsync(Path.Combine(fixture.Root, "alpha"), "branch", "topic");

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.BranchOperations.PushAsync(fixture.Root, "alpha", "topic", null, Token)
        );
        Assert.Equal(ErrorCodes.GitRemoteOperationFailed.Code, error.Code);
        Assert.Equal(remote, await WorkspaceFixture.GitAsync(fixture.Seed, "rev-parse", "topic"));
    }

    [Fact]
    public async Task PushAsync_ForceWithLease_RequiresTheConfirmedRemoteCommitEvenAfterFetch()
    {
        using var fixture = await CreateFixtureAsync();
        await WorkspaceFixture.GitAsync(fixture.Seed, "branch", "topic");
        await fixture.CloneForPushAsync("alpha");
        var main = Path.Combine(fixture.Root, "alpha");
        await WorkspaceFixture.GitAsync(main, "branch", "topic");
        var confirmed = await WorkspaceFixture.GitAsync(main, "rev-parse", "origin/topic");

        await WorkspaceFixture.GitAsync(fixture.Seed, "switch", "topic");
        await WorkspaceFixture.GitAsync(fixture.Seed, "commit", "--allow-empty", "-m", "Remote change");
        var updated = await WorkspaceFixture.GitAsync(fixture.Seed, "rev-parse", "HEAD");
        await WorkspaceFixture.GitAsync(fixture.Seed, "switch", "trunk");
        await fixture.BranchOperations.FetchAsync(fixture.Root, "alpha", null, Token);

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.BranchOperations.PushAsync(fixture.Root, "alpha", "topic", null, Token, confirmed)
        );
        Assert.Equal(ErrorCodes.GitRemoteOperationFailed.Code, error.Code);
        Assert.Equal(updated, await WorkspaceFixture.GitAsync(fixture.Seed, "rev-parse", "topic"));

        var branches = await fixture.BranchOperations.PushAsync(fixture.Root, "alpha", "topic", null, Token, updated);
        Assert.Equal(confirmed, await WorkspaceFixture.GitAsync(fixture.Seed, "rev-parse", "topic"));
        Assert.Equal(confirmed, branches.Remote.Single(branch => branch.Name == "origin/topic").Head);
    }

    [Fact]
    public async Task PushAsync_ForceWithLeaseUsingNamedRef_RejectsBeforePush()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        var error = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.BranchOperations.PushAsync(fixture.Root, "alpha", "trunk", null, Token, "origin/trunk")
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
    }

    [Theory]
    [InlineData("--force")]
    [InlineData("trunk:other")]
    [InlineData("origin/trunk")]
    public async Task PushAsync_InvalidOrRemoteBranch_RejectsBeforePush(string branch)
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        var error = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.BranchOperations.PushAsync(fixture.Root, "alpha", branch, null, Token)
        );
        Assert.Equal(
            branch == "origin/trunk" ? ErrorCodes.ResourceNotFound.Code : ErrorCodes.InvalidParam.Code,
            error.Code
        );
    }

    [Fact]
    public async Task FetchAsync_SelectedBranchDeleted_RejectsStaleTrackingRef()
    {
        using var fixture = await CreateFixtureAsync();
        await WorkspaceFixture.GitAsync(fixture.Seed, "branch", "topic/obsolete");
        await fixture.CloneAsync("alpha");
        await WorkspaceFixture.GitAsync(fixture.Seed, "branch", "-D", "topic/obsolete");

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.BranchOperations.FetchAsync(fixture.Root, "alpha", null, Token, "origin/topic/obsolete")
        );

        Assert.Equal(ErrorCodes.GitRemoteOperationFailed.Code, error.Code);
    }

    [Theory]
    [InlineData("unknown/trunk")]
    [InlineData("origin/trunk:refs/heads/main")]
    public async Task FetchAsync_InvalidRemoteBranch_RejectsBeforeFetch(string remoteBranch)
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        var error = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.BranchOperations.FetchAsync(fixture.Root, "alpha", null, Token, remoteBranch)
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
    }

    [Fact]
    public async Task FetchAsync_RemoteBranchDeleted_PrunesRemoteTrackingRef()
    {
        using var fixture = await CreateFixtureAsync();
        await WorkspaceFixture.GitAsync(fixture.Seed, "branch", "obsolete");
        await fixture.CloneAsync("alpha");
        var branches = await fixture.BranchOperations.FetchAsync(fixture.Root, "alpha", null, Token);
        Assert.Contains(branches.Remote, branch => branch.Name == "origin/obsolete");
        await WorkspaceFixture.GitAsync(fixture.Seed, "branch", "-D", "obsolete");

        branches = await fixture.BranchOperations.FetchAsync(fixture.Root, "alpha", null, Token);

        Assert.DoesNotContain(branches.Remote, branch => branch.Name == "origin/obsolete");
        Assert.Contains(branches.Remote, branch => branch.Name == "origin/trunk");
    }

    [Fact]
    public async Task FetchAsync_HttpProxyConfigured_TransfersThroughProxyWithoutPersistingGitSettings()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await WorkspaceFixture.GitAsync(fixture.Seed, "update-server-info");
        await using var proxy = await RepositoryProxyServer.StartAsync(fixture.Seed, Token);
        await WorkspaceFixture.GitAsync(
            Path.Combine(fixture.Root, "alpha"),
            "remote",
            "set-url",
            "origin",
            RepositoryProxyServer.RepositoryUrl
        );
        await File.WriteAllTextAsync(Path.Combine(fixture.Seed, "README.md"), "proxied change\n", Token);
        await WorkspaceFixture.GitAsync(fixture.Seed, "commit", "-am", "Remote change");
        await WorkspaceFixture.GitAsync(fixture.Seed, "update-server-info");
        await fixture.BranchOperations.FetchAsync(fixture.Root, "alpha", proxy.ProxyUrl, Token);
        await fixture.BranchOperations.MergeAsync(
            fixture.Root,
            "alpha",
            "trunk",
            "origin/trunk",
            RepositoryFastForward.Only,
            null,
            Token
        );

        Assert.True(proxy.Requests > 0);
        Assert.Equal(
            "proxied change",
            (await File.ReadAllTextAsync(Path.Combine(fixture.Root, "alpha", "README.md"), Token)).TrimEnd()
        );
        Assert.DoesNotContain(
            "proxy",
            await File.ReadAllTextAsync(Path.Combine(fixture.Root, "alpha", ".git", "config"), Token)
        );
    }

    [Theory]
    [InlineData("ftp://127.0.0.1:7890")]
    [InlineData("127.0.0.1:7890")]
    [InlineData("http://")]
    public async Task CloneAsync_InvalidProxy_RejectsBeforeCreatingDirectory(string proxyUrl)
    {
        using var fixture = await CreateFixtureAsync();

        var exception = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.CloneAsync(fixture.Root, fixture.Url, "alpha", Token, proxyUrl)
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, exception.Code);
        Assert.False(Directory.Exists(Path.Combine(fixture.Root, "alpha")));
    }

    [Fact]
    public async Task CreateFeatureAsync_UnicodeName_CreatesBranchAndWorktree()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("docs");
        await fixture.Service.CreateFeatureAsync(fixture.Root, "261128-新增扩展", ["docs"], false, Token);
        var feature = Assert.Single((await fixture.ReadAsync()).Features);
        Assert.Equal("261128-新增扩展", feature.Name);
        Assert.Equal("261128-新增扩展", Assert.Single(feature.Repositories).Branch);
    }

    [Fact]
    public async Task ListTreeAsync_CheckedOutAndCommittedBranches_ListsDiskOrCommitEntries()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token);
        var worktree = fixture.Worktree(Feature, "alpha");
        Directory.CreateDirectory(Path.Combine(worktree, "src"));
        await File.WriteAllTextAsync(Path.Combine(worktree, "src", "feature.txt"), "committed", Token);
        await WorkspaceFixture.GitAsync(worktree, "add", ".");
        await WorkspaceFixture.GitAsync(worktree, "commit", "-m", "Add feature");
        var commit = await WorkspaceFixture.GitAsync(worktree, "rev-parse", "HEAD");
        await File.WriteAllTextAsync(Path.Combine(worktree, "notes.txt"), "untracked", Token);

        var checkedOut = await fixture.Service.ListTreeAsync(fixture.Root, "alpha", Feature, "", Token);
        Assert.Equal($".worktrees/{Feature}/alpha", checkedOut.Checkout);
        Assert.Equal(
            [("src", true), ("notes.txt", false), ("README.md", false)],
            checkedOut.Entries.Select(entry => (entry.Name, entry.IsDirectory))
        );
        Assert.Equal(
            "alpha",
            (await fixture.Service.ListTreeAsync(fixture.Root, "alpha", "trunk", "", Token)).Checkout
        );

        File.Delete(Path.Combine(worktree, "notes.txt"));
        await fixture.Service.SwitchBranchAsync(fixture.Root, Feature, "alpha", "side", true, Token);
        var committed = await fixture.Service.ListTreeAsync(fixture.Root, "alpha", Feature, "src", Token);
        Assert.Null(committed.Checkout);
        Assert.Equal("src/feature.txt", Assert.Single(committed.Entries).Path);
        var commitTree = await fixture.Service.ListTreeAsync(fixture.Root, "alpha", commit, "src", Token);
        Assert.Null(commitTree.Checkout);
        Assert.Equal("src/feature.txt", Assert.Single(commitTree.Entries).Path);
        var remote = await fixture.Service.ListTreeAsync(fixture.Root, "alpha", "origin/trunk", "", Token);
        Assert.Null(remote.Checkout);
        Assert.Equal("README.md", Assert.Single(remote.Entries).Name);
        var blob = await fixture.Service.ReadBlobAsync(fixture.Root, "alpha", Feature, "src/feature.txt", Token);
        Assert.Equal("committed", blob.Content);
        Assert.False(blob.IsBinary);
        Assert.Equal(
            "committed",
            (await fixture.Service.ReadBlobAsync(fixture.Root, "alpha", commit, "src/feature.txt", Token)).Content
        );

        var missing = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.ReadBlobAsync(fixture.Root, "alpha", Feature, "missing.txt", Token)
        );
        Assert.Equal(ErrorCodes.ResourceNotFound.Code, missing.Code);
        var escape = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.ListTreeAsync(fixture.Root, "alpha", "trunk", "../beta", Token)
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, escape.Code);
        var unknown = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.ListTreeAsync(fixture.Root, "alpha", "no-such-branch", "", Token)
        );
        Assert.Equal(ErrorCodes.ResourceNotFound.Code, unknown.Code);
    }

    [Fact]
    public async Task ListChangesAsync_CheckedOutBranch_ReportsUncommittedChanges()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token);
        var worktree = fixture.Worktree(Feature, "alpha");
        await File.WriteAllTextAsync(Path.Combine(worktree, "README.md"), "staged", Token);
        await WorkspaceFixture.GitAsync(worktree, "add", "README.md");
        await File.WriteAllTextAsync(Path.Combine(worktree, "README.md"), "unstaged too", Token);
        Directory.CreateDirectory(Path.Combine(worktree, "docs"));
        await File.WriteAllTextAsync(Path.Combine(worktree, "docs", "new.md"), "new", Token);
        var changes = await fixture.Service.ListChangesAsync(fixture.Root, "alpha", Feature, Token);
        Assert.Equal(
            [
                new RepositoryChange("README.md", "modified", "modified", "modified"),
                new("docs/new.md", "untracked", null, "untracked"),
            ],
            changes
        );
        Assert.Empty(await fixture.Service.ListChangesAsync(fixture.Root, "alpha", "trunk", Token));
        Assert.Empty(await fixture.Service.ListChangesAsync(fixture.Root, "alpha", "origin/trunk", Token));
        var branches = await fixture.History.ListBranchesAsync(fixture.Root, "alpha", Token);
        Assert.Equal(["origin/trunk"], branches.Remote.Select(branch => branch.Name));
    }

    [Fact]
    public async Task SetChangesStagedAsync_FileDirectoryAndGroup_UpdateOnlyTheSelectedIndexPaths()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token);
        var worktree = fixture.Worktree(Feature, "alpha");
        await File.WriteAllTextAsync(Path.Combine(worktree, "README.md"), "Index version", Token);
        await WorkspaceFixture.GitAsync(worktree, "add", "README.md");
        await File.WriteAllTextAsync(Path.Combine(worktree, "README.md"), "Working version", Token);
        Directory.CreateDirectory(Path.Combine(worktree, "docs"));
        await File.WriteAllTextAsync(Path.Combine(worktree, "docs/file[1].md"), "literal path", Token);
        await File.WriteAllTextAsync(Path.Combine(worktree, "docs/file1.md"), "similar path", Token);

        var changes = await fixture.Service.SetChangesStagedAsync(
            fixture.Root,
            "alpha",
            Feature,
            "docs/file[1].md",
            staged: true,
            directory: false,
            Token
        );
        Assert.Equal("added", Assert.Single(changes, item => item.Path == "docs/file[1].md").StagedStatus);
        Assert.Null(Assert.Single(changes, item => item.Path == "docs/file1.md").StagedStatus);

        changes = await fixture.Service.SetChangesStagedAsync(
            fixture.Root,
            "alpha",
            Feature,
            "docs",
            staged: true,
            directory: true,
            Token
        );
        Assert.Equal("added", Assert.Single(changes, item => item.Path == "docs/file1.md").StagedStatus);
        Assert.Equal("Index version", await WorkspaceFixture.GitAsync(worktree, "show", ":README.md"));

        changes = await fixture.Service.SetChangesStagedAsync(
            fixture.Root,
            "alpha",
            Feature,
            "docs",
            staged: false,
            directory: true,
            Token
        );
        Assert.Equal("README.md", Assert.Single(changes, item => item.StagedStatus is not null).Path);

        changes = await fixture.Service.SetChangesStagedAsync(
            fixture.Root,
            "alpha",
            Feature,
            null,
            staged: true,
            directory: false,
            Token
        );
        Assert.All(changes, item => Assert.Null(item.UnstagedStatus));
        Assert.Equal(3, changes.Length);

        changes = await fixture.Service.SetChangesStagedAsync(
            fixture.Root,
            "alpha",
            Feature,
            null,
            staged: false,
            directory: false,
            Token
        );
        Assert.All(changes, item => Assert.Null(item.StagedStatus));
        Assert.Equal("Working version", await File.ReadAllTextAsync(Path.Combine(worktree, "README.md"), Token));
        Assert.Equal("similar path", await File.ReadAllTextAsync(Path.Combine(worktree, "docs/file1.md"), Token));
        Assert.Empty(await WorkspaceFixture.GitAsync(Path.Combine(fixture.Root, "alpha"), "status", "--porcelain"));
    }

    [Fact]
    public async Task GetChangeTargetAsync_FeatureChanges_ResolvesCheckoutAndHeadAvailability()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token);
        var worktree = fixture.Worktree(Feature, "alpha");
        var checkout = $".worktrees/{Feature}/alpha";
        Directory.CreateDirectory(Path.Combine(worktree, "src/lib"));
        await File.WriteAllTextAsync(Path.Combine(worktree, "src/lib/new.md"), "new", Token);
        File.Delete(Path.Combine(worktree, "README.md"));

        async Task<RepositoryChangeTarget> Target(string path, bool directory = false) =>
            await fixture.Service.GetChangeTargetAsync(fixture.Root, "alpha", Feature, path, directory, Token);

        Assert.Equal(new RepositoryChangeTarget(checkout, false, true), await Target("README.md"));
        Assert.Equal(new RepositoryChangeTarget(checkout, true, false), await Target("src/lib/new.md"));
        Assert.Equal(new RepositoryChangeTarget(checkout, true, false), await Target("src/lib", true));
        await Assert.ThrowsAsync<AgwException>(() => Target("src/li", true));
        await Assert.ThrowsAsync<AgwException>(() => Target("src/lib"));
        await Assert.ThrowsAsync<AgwException>(() => Target("../README.md"));
    }

    [Fact]
    public async Task ResetChangeAsync_PartiallyStagedLiteralPath_RestoresOnlyThatFile()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        var main = Path.Combine(fixture.Root, "alpha");
        var target = Path.Combine(main, "file[1].md");
        var other = Path.Combine(main, "file1.md");
        await File.WriteAllTextAsync(target, "original", Token);
        await File.WriteAllTextAsync(other, "other", Token);
        await WorkspaceFixture.GitAsync(main, "add", ".");
        await WorkspaceFixture.GitAsync(main, "commit", "-m", "Add files");
        await File.WriteAllTextAsync(target, "staged", Token);
        await File.WriteAllTextAsync(other, "keep", Token);
        await WorkspaceFixture.GitAsync(main, "add", ".");
        await File.WriteAllTextAsync(target, "unstaged", Token);

        var changes = await fixture.Service.ResetChangeAsync(fixture.Root, "alpha", "trunk", "file[1].md", Token);

        Assert.Equal("original", await File.ReadAllTextAsync(target, Token));
        Assert.Equal("original", await WorkspaceFixture.GitAsync(main, "show", ":file[1].md"));
        Assert.Equal("file1.md", Assert.Single(changes).Path);
        Assert.Equal("keep", await WorkspaceFixture.GitAsync(main, "show", ":file1.md"));
        Assert.Equal("keep", await File.ReadAllTextAsync(other, Token));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ResetChangeAsync_DeletedInFeatureWorktree_RestoresHead(bool staged)
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token);
        var worktree = fixture.Worktree(Feature, "alpha");
        var file = Path.Combine(worktree, "README.md");
        File.Delete(file);
        if (staged)
            await WorkspaceFixture.GitAsync(worktree, "add", "--", "README.md");

        var changes = await fixture.Service.ResetChangeAsync(fixture.Root, "alpha", Feature, "README.md", Token);

        Assert.Empty(changes);
        Assert.Equal("base", (await File.ReadAllTextAsync(file, Token)).TrimEnd());
        Assert.Equal("base", await WorkspaceFixture.GitAsync(worktree, "show", ":README.md"));
    }

    [Fact]
    public async Task ResetChangeAsync_InvalidOrMissingHeadPath_PreservesFiles()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        var main = Path.Combine(fixture.Root, "alpha");
        Directory.CreateDirectory(Path.Combine(main, "docs"));
        var file = Path.Combine(main, "docs/new.md");
        await File.WriteAllTextAsync(file, "keep", Token);
        foreach (var path in new[] { "docs/new.md", "docs", "../README.md", "README.md" })
            await Assert.ThrowsAsync<AgwException>(() =>
                fixture.Service.ResetChangeAsync(fixture.Root, "alpha", "trunk", path, Token)
            );
        await WorkspaceFixture.GitAsync(main, "add", "docs/new.md");
        await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.ResetChangeAsync(fixture.Root, "alpha", "trunk", "docs/new.md", Token)
        );
        Assert.Equal("keep", await WorkspaceFixture.GitAsync(main, "show", ":docs/new.md"));
        Assert.Equal("keep", await File.ReadAllTextAsync(file, Token));
    }

    [Fact]
    public async Task SetChangesStagedAsync_StagedRename_UnstagesBothPathsAndKeepsTheWorkingFile()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        var main = Path.Combine(fixture.Root, "alpha");
        await WorkspaceFixture.GitAsync(main, "mv", "README.md", "GUIDE.md");
        await File.WriteAllTextAsync(Path.Combine(main, "other.md"), "Separate change", Token);
        await WorkspaceFixture.GitAsync(main, "add", "other.md");

        var changes = await fixture.Service.SetChangesStagedAsync(
            fixture.Root,
            "alpha",
            "trunk",
            "GUIDE.md",
            staged: false,
            directory: false,
            Token
        );

        Assert.Equal("other.md", Assert.Single(changes, item => item.StagedStatus is not null).Path);
        Assert.Equal("base", await WorkspaceFixture.GitAsync(main, "show", ":README.md"));
        Assert.True(File.Exists(Path.Combine(main, "GUIDE.md")));
        Assert.False(File.Exists(Path.Combine(main, "README.md")));
    }

    [Fact]
    public async Task SetChangesStagedAsync_CheckoutOutsideProject_RejectsChangesToItsIndex()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        var main = Path.Combine(fixture.Root, "alpha");
        var external = Path.Combine(Path.GetDirectoryName(fixture.Root)!, "external-checkout");
        await WorkspaceFixture.GitAsync(main, "worktree", "add", "-b", "outside", external);
        await File.WriteAllTextAsync(Path.Combine(external, "README.md"), "Working version", Token);

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.SetChangesStagedAsync(
                fixture.Root,
                "alpha",
                "outside",
                null,
                staged: true,
                directory: false,
                Token
            )
        );

        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, error.Code);
        Assert.Empty(await WorkspaceFixture.GitAsync(external, "diff", "--cached", "--name-only"));
        Assert.Equal("Working version", await File.ReadAllTextAsync(Path.Combine(external, "README.md"), Token));
    }

    [Fact]
    public async Task CommitChangesAsync_StagedAndUnstagedVersions_UsesTheIndexOfTheFeatureWorktree()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token);
        var worktree = fixture.Worktree(Feature, "alpha");
        var file = Path.Combine(worktree, "README.md");
        await File.WriteAllTextAsync(file, "Staged version\n", Token);
        await WorkspaceFixture.GitAsync(worktree, "add", "README.md");
        await File.WriteAllTextAsync(file, "Working version\n", Token);
        await File.WriteAllTextAsync(Path.Combine(worktree, "untracked.txt"), "Untracked version\n", Token);

        var diff = await fixture.Service.ReadStagedDiffAsync(fixture.Root, "alpha", Feature, Token);
        Assert.Contains("+Staged version", diff);
        Assert.DoesNotContain("Working version", diff);
        Assert.DoesNotContain("untracked.txt", diff);

        const string message = "# Update README\n\nDescribe the staged edit";
        await fixture.Service.CommitChangesAsync(
            fixture.Root,
            "alpha",
            Feature,
            message,
            amend: false,
            noVerify: false,
            Token
        );
        Assert.Equal(message, await WorkspaceFixture.GitAsync(worktree, "log", "-1", "--format=%B"));
        Assert.Equal("Staged version", await WorkspaceFixture.GitAsync(worktree, "show", "HEAD:README.md"));
        Assert.Equal("base", await WorkspaceFixture.GitAsync(worktree, "show", "trunk:README.md"));
        Assert.Equal("Working version\n", await File.ReadAllTextAsync(file, Token));
        Assert.Empty(await WorkspaceFixture.GitAsync(worktree, "diff", "--cached", "--name-only"));

        var head = await WorkspaceFixture.GitAsync(worktree, "rev-parse", "HEAD");
        var failure = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.CommitChangesAsync(
                fixture.Root,
                "alpha",
                Feature,
                "No staged changes",
                amend: false,
                noVerify: false,
                Token
            )
        );
        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, failure.Code);
        Assert.Equal(head, await WorkspaceFixture.GitAsync(worktree, "rev-parse", "HEAD"));
    }

    [Fact]
    public async Task CheckoutAsync_LocalAndRemoteBranches_SwitchesProjectCheckoutAndTracksRemote()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        var main = Path.Combine(fixture.Root, "alpha");
        await WorkspaceFixture.GitAsync(main, "branch", "local");
        await WorkspaceFixture.GitAsync(fixture.Seed, "branch", "remote/topic");
        await WorkspaceFixture.GitAsync(main, "fetch", "origin");

        await fixture.Service.CheckoutAsync(fixture.Root, "alpha", "local", remote: false, Token);
        Assert.Equal("local", await WorkspaceFixture.GitAsync(main, "branch", "--show-current"));
        await fixture.Service.CheckoutAsync(fixture.Root, "alpha", "origin/remote/topic", remote: true, Token);
        Assert.Equal("remote/topic", await WorkspaceFixture.GitAsync(main, "branch", "--show-current"));
        Assert.Equal(
            "refs/remotes/origin/remote/topic",
            await WorkspaceFixture.GitAsync(main, "rev-parse", "--symbolic-full-name", "@{upstream}")
        );
        await fixture.Service.CheckoutAsync(fixture.Root, "alpha", "local", remote: false, Token);
        await fixture.Service.CheckoutAsync(fixture.Root, "alpha", "origin/remote/topic", remote: true, Token);
        Assert.Equal("remote/topic", await WorkspaceFixture.GitAsync(main, "branch", "--show-current"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task CheckoutAsync_NonConflictingChanges_PreservesIndexAndWorkingTree(bool remote)
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneRootAsync();
        var root = fixture.Root;
        if (remote)
        {
            await WorkspaceFixture.GitAsync(fixture.Seed, "switch", "-c", "target");
            await File.WriteAllTextAsync(Path.Combine(fixture.Seed, "other.txt"), "remote", Token);
            await WorkspaceFixture.GitAsync(fixture.Seed, "add", "other.txt");
            await WorkspaceFixture.GitAsync(fixture.Seed, "commit", "-m", "Add unrelated file");
            await WorkspaceFixture.GitAsync(root, "fetch", "origin");
        }
        else
            await WorkspaceFixture.GitAsync(root, "branch", "target");

        var readme = Path.Combine(root, "README.md");
        await File.WriteAllTextAsync(readme, "staged", Token);
        await WorkspaceFixture.GitAsync(root, "add", "README.md");
        await File.WriteAllTextAsync(readme, "unstaged", Token);
        await File.WriteAllTextAsync(Path.Combine(root, "draft.txt"), "untracked", Token);

        await fixture.Service.CheckoutAsync(root, "project", remote ? "origin/target" : "target", remote, Token);

        Assert.Equal("target", await WorkspaceFixture.GitAsync(root, "branch", "--show-current"));
        Assert.Equal("staged", await WorkspaceFixture.GitAsync(root, "show", ":README.md"));
        Assert.Equal("unstaged", await File.ReadAllTextAsync(readme, Token));
        Assert.Equal("untracked", await File.ReadAllTextAsync(Path.Combine(root, "draft.txt"), Token));
        if (remote)
            Assert.Equal("remote", await File.ReadAllTextAsync(Path.Combine(root, "other.txt"), Token));
    }

    [Theory]
    [InlineData("README.md")]
    [InlineData("draft.txt")]
    public async Task CheckoutAsync_WouldOverwriteFile_ReportsPathAndPreservesBranchAndFile(string fileName)
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneRootAsync();
        var root = fixture.Root;
        var path = Path.Combine(root, fileName);
        await WorkspaceFixture.GitAsync(root, "switch", "-c", "target");
        await File.WriteAllTextAsync(path, "target", Token);
        await WorkspaceFixture.GitAsync(root, "add", fileName);
        await WorkspaceFixture.GitAsync(root, "commit", "-m", "Change target file");
        await WorkspaceFixture.GitAsync(root, "switch", "trunk");
        await File.WriteAllTextAsync(path, "local", Token);

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.CheckoutAsync(root, "project", "target", remote: false, Token)
        );

        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, error.Code);
        Assert.Contains(fileName, error.Message);
        Assert.Equal("trunk", await WorkspaceFixture.GitAsync(root, "branch", "--show-current"));
        Assert.Equal("local", await File.ReadAllTextAsync(path, Token));
    }

    [Fact]
    public async Task CheckoutAsync_BranchInOtherWorktree_ReportsPathAndKeepsCurrentBranch()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        await fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token);
        var error = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.CheckoutAsync(fixture.Root, "alpha", Feature, remote: false, Token)
        );
        Assert.Equal(ErrorCodes.RepositoryStateConflict.Code, error.Code);
        Assert.Contains(
            Path.DirectorySeparatorChar == '\\'
                ? fixture.Worktree(Feature, "alpha").Replace('\\', '/')
                : fixture.Worktree(Feature, "alpha"),
            error.Message
        );
        Assert.Equal("trunk", Assert.Single((await fixture.ReadAsync()).Repositories).Branch);
    }

    [Fact(SkipUnless = nameof(IsUnix), Skip = "Symbolic link creation requires Unix in this test.")]
    public async Task ReadAsync_RepositoryReplacedWithSymlink_IgnoresLinkAndRejectsOperations()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        var main = Path.Combine(fixture.Root, "alpha");
        var moved = Path.Combine(fixture.Root, "moved");
        Directory.Move(main, moved);
        Directory.CreateSymbolicLink(main, moved);
        Assert.Equal(["moved"], (await fixture.ReadAsync()).Repositories.Select(repo => repo.Name));
        var exception = await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.RestoreDefaultBranchAsync(fixture.Root, "alpha", Token)
        );
        Assert.Contains("symbolic links", exception.Message);
    }

    [Fact(SkipUnless = nameof(IsUnix), Skip = "Symbolic link creation requires Unix in this test.")]
    public async Task CreateFeatureAsync_DanglingIgnoreSymlink_RejectsBeforeWritingOutsideWorkspace()
    {
        using var fixture = await CreateFixtureAsync();
        await fixture.CloneAsync("alpha");
        var ignore = Path.Combine(fixture.Root, ".gitignore");
        File.Delete(ignore);
        var outside = Path.Combine(Path.GetDirectoryName(fixture.Root)!, "outside-ignore");
        File.CreateSymbolicLink(ignore, outside);
        await Assert.ThrowsAsync<AgwException>(() =>
            fixture.Service.CreateFeatureAsync(fixture.Root, Feature, ["alpha"], false, Token)
        );
        Assert.False(File.Exists(outside));
        Assert.False(Directory.Exists(fixture.Worktree(Feature, "alpha")));
    }

    private sealed class WorkspaceFixture : IDisposable
    {
        private readonly string _directory;

        public string Root => Path.Combine(_directory, "project");
        public string Seed => Path.Combine(_directory, "seed");
        public string Url { get; }
        public RepositoryWorkspace Service { get; }
        public RepositoryHistory History { get; }
        public RepositoryBranchOperations BranchOperations { get; }

        private WorkspaceFixture(string directory, string url)
        {
            _directory = directory;
            Url = url;
            var services = new RepositoryGitTestServices();
            Service = services.Workspace;
            History = services.History;
            BranchOperations = services.BranchOperations;
        }

        public static async Task<WorkspaceFixture> CreateAsync(RepositoryWorkspaceClassFixture classFixture)
        {
            var caseId = Guid.CreateVersion7().ToString("N");
            var fixture = new WorkspaceFixture(
                Path.Combine(classFixture.ExportRoot, caseId),
                classFixture.UrlFor(caseId)
            );
            try
            {
                Directory.CreateDirectory(fixture.Root);
                await File.WriteAllTextAsync(Path.Combine(fixture.Root, ".gitignore"), "existing-rule\n", Token);
                CopyDirectory(classFixture.PristineSeed, fixture.Seed);
                return fixture;
            }
            catch
            {
                fixture.Dispose();
                throw;
            }
        }

        public async Task CloneAsync(string name)
        {
            await Service.CloneAsync(Root, Url, name, Token);
            await GitAsync(Path.Combine(Root, name), "config", "user.name", "Agw Tests");
            await GitAsync(Path.Combine(Root, name), "config", "user.email", "tests@agw.local");
        }

        public async Task CloneForPushAsync(string name)
        {
            await GitAsync(Seed, "config", "daemon.receivepack", "true");
            await CloneAsync(name);
            // Git for Windows 通过 git:// 推送时可能在等待 sideband 数据时阻塞。
            // Git for Windows can hang waiting for sideband data during a git:// push (git-for-windows/git#907).
            if (OperatingSystem.IsWindows())
                await GitAsync(Path.Combine(Root, name), "config", "--local", "sendpack.sideband", "false");
        }

        public async Task CloneRootAsync()
        {
            File.Delete(Path.Combine(Root, ".gitignore"));
            await GitAsync(Root, "clone", "--", Url, ".");
            await GitAsync(Root, "config", "user.name", "Agw Tests");
            await GitAsync(Root, "config", "user.email", "tests@agw.local");
        }

        public async Task<string> CloneRootStagingAsync()
        {
            File.Delete(Path.Combine(Root, ".gitignore"));
            Directory.CreateDirectory(Path.Combine(Seed, "10-published"));
            await File.WriteAllTextAsync(Path.Combine(Seed, "10-published", "seed.txt"), "published directory", Token);
            await File.WriteAllTextAsync(Path.Combine(Seed, "11-published.txt"), "published file", Token);
            Directory.CreateDirectory(Path.Combine(Seed, "20-conflict"));
            await File.WriteAllTextAsync(Path.Combine(Seed, "20-conflict", "seed.txt"), "unpublished directory", Token);
            await GitAsync(Seed, "add", ".");
            await GitAsync(Seed, "commit", "-m", "Add publication entries");
            var staging = Path.Combine(Root, ".agw-clone-publication");
            await GitAsync(Root, "clone", "--", Url, staging);
            return staging;
        }

        public Task<RepositoryWorkspaceState> ReadAsync() => Service.ReadAsync(Root, Token);

        public string Worktree(string feature, string name) => Path.Combine(Root, ".worktrees", feature, name);

        private static void CopyDirectory(string source, string destination)
        {
            Directory.CreateDirectory(destination);
            foreach (var file in Directory.EnumerateFiles(source))
            {
                File.Copy(file, Path.Combine(destination, Path.GetFileName(file)));
            }
            foreach (var directory in Directory.EnumerateDirectories(source))
            {
                CopyDirectory(directory, Path.Combine(destination, Path.GetFileName(directory)));
            }
        }

        public static async Task<string> GitAsync(string directory, params string[] arguments)
        {
            var result = await Cli.Wrap("git")
                .WithWorkingDirectory(directory)
                .WithArguments(
                    new[]
                    {
                        "-c",
                        "user.name=Agw Tests",
                        "-c",
                        "user.email=tests@agw.local",
                        "-c",
                        "commit.gpgsign=false",
                    }.Concat(arguments)
                )
                .ExecuteBufferedAsync(Token);
            return result.StandardOutput.Trim();
        }

        public void Dispose()
        {
            TestDirectoryHelper.Delete(_directory);
        }
    }

    public sealed class RepositoryWorkspaceClassFixture : IAsyncLifetime
    {
        private readonly string _directory = TestDirectoryHelper.Create("repository-workspaces");
        private Process? _daemon;
        private int _port;
        private bool _disposed;

        public string ExportRoot => _directory;
        public string PristineSeed => Path.Combine(_directory, "pristine-seed");

        public async ValueTask InitializeAsync()
        {
            try
            {
                Directory.CreateDirectory(PristineSeed);
                await WorkspaceFixture.GitAsync(PristineSeed, "init", "-b", "trunk");
                await File.WriteAllTextAsync(Path.Combine(PristineSeed, "README.md"), "base\n", Token);
                await WorkspaceFixture.GitAsync(PristineSeed, "add", ".");
                await WorkspaceFixture.GitAsync(PristineSeed, "commit", "-m", "Initial");
                var listener = new TcpListener(IPAddress.Loopback, 0);
                listener.Start();
                _port = ((IPEndPoint)listener.LocalEndpoint).Port;
                listener.Stop();
                var start = new ProcessStartInfo("git") { UseShellExecute = false };
                foreach (
                    var argument in new[]
                    {
                        "daemon",
                        "--reuseaddr",
                        "--export-all",
                        "--listen=127.0.0.1",
                        $"--port={_port}",
                        $"--base-path={ExportRoot}",
                        ExportRoot,
                    }
                )
                    start.ArgumentList.Add(argument);
                _daemon = Process.Start(start)!;
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(Token);
                timeout.CancelAfter(TimeSpan.FromSeconds(10));
                while (true)
                {
                    try
                    {
                        using var client = new TcpClient();
                        await client.ConnectAsync(IPAddress.Loopback, _port, timeout.Token);
                        break;
                    }
                    catch (SocketException)
                    {
                        await Task.Delay(25, timeout.Token);
                    }
                }
            }
            catch
            {
                await DisposeAsync();
                throw;
            }
        }

        public string UrlFor(string caseId) => $"git://127.0.0.1:{_port}/{caseId}/seed";

        public ValueTask DisposeAsync()
        {
            if (_disposed)
            {
                return ValueTask.CompletedTask;
            }
            _disposed = true;
            if (_daemon is { HasExited: false })
            {
                _daemon.Kill(true);
                _daemon.WaitForExit();
            }
            _daemon?.Dispose();
            TestDirectoryHelper.Delete(_directory);
            return ValueTask.CompletedTask;
        }
    }
}
