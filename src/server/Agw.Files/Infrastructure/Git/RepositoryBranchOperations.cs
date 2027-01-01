using Agw.Files.Abstracts;
using Agw.Files.Infrastructure.Storage;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.Logging;

namespace Agw.Files.Infrastructure.Git;

/// <summary>创建或更新分支。Creates or updates branches in place.</summary>
public sealed partial class RepositoryBranchOperations : IRepositoryBranchOperations
{
    private const int MaxCherryPickCommits = 200;
    private static readonly Version MinimumGitVersion = new(2, 40);
    private readonly GitCli _git;
    private readonly GitRefs _refs;
    private readonly IRepositoryHistory _history;
    private readonly FilePathLocks _locks;
    private readonly ILogger<RepositoryBranchOperations> _logger;

    public RepositoryBranchOperations(
        GitCli git,
        GitRefs refs,
        IRepositoryHistory history,
        FilePathLocks locks,
        ILogger<RepositoryBranchOperations> logger
    )
    {
        _git = git;
        _refs = refs;
        _history = history;
        _locks = locks;
        _logger = logger;
    }

    public async Task<RepositoryBranchList> CreateBranchAsync(
        string root,
        string repository,
        string name,
        string startPoint,
        CancellationToken ct
    )
    {
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, lease.Token);
        await _refs.ValidateBranchNameAsync(main, name, lease.Token);
        if (await _refs.ExistsAsync(main, $"{GitRefs.LocalReferencePrefix}{name}", lease.Token))
            throw new AgwException(ErrorCodes.RepositoryStateConflict, $"Branch {name} already exists.");
        var start = await _refs.ResolveAsync(main, startPoint, lease.Token);
        var track = start.Kind == GitReferenceKind.RemoteBranch ? "--track" : "--no-track";
        await _git.RunCheckedAsync(main, ["branch", track, name, start.FullName], lease.Token);
        return await _history.ListBranchesAsync(root, repository, lease.Token);
    }

    public async Task<RepositoryBranchList> DeleteBranchAsync(
        string root,
        string repository,
        string name,
        CancellationToken ct,
        IReadOnlyList<string>? expectedWorktreePaths = null
    )
    {
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, lease.Token);
        await _refs.ValidateBranchNameAsync(main, name, lease.Token);
        var fullName = $"{GitRefs.LocalReferencePrefix}{name}";
        if (!await _refs.BranchExistsAsync(main, fullName, lease.Token))
            throw new AgwException(ErrorCodes.ResourceNotFound, $"Branch not found: {name}.");
        var defaultBranch = await _refs.DefaultBranchAsync(main, lease.Token);
        if (name == defaultBranch)
            throw new AgwException(ErrorCodes.RepositoryStateConflict, $"Cannot delete default branch {name}.");

        var mainPath = PhysicalPaths.ResolveContent(main);
        var checkouts = (await _refs.ListBranchCheckoutsAsync(main, lease.Token))
            .Where(checkout => checkout.Branch == name)
            .ToArray();
        var switchToDefault = checkouts.Any(checkout => RepositoryLayout.IsSamePath(checkout.Path, mainPath));
        var worktrees = checkouts.Where(checkout => !RepositoryLayout.IsSamePath(checkout.Path, mainPath)).ToArray();
        if (worktrees.Any(checkout => checkout.IsMainWorktree))
            throw new AgwException(
                ErrorCodes.RepositoryStateConflict,
                $"Branch {name} is checked out at the repository's main directory outside this project."
            );
        if (
            expectedWorktreePaths is not null
            && !worktrees
                .Select(checkout => checkout.Path)
                .ToHashSet(StringComparer.Ordinal)
                .SetEquals(expectedWorktreePaths)
        )
            throw new AgwException(
                ErrorCodes.RepositoryStateConflict,
                $"The worktrees for {name} changed. Review the branch and try again."
            );

        if (switchToDefault)
            await RepositoryLayout.RequireCleanAsync(_git, main, lease.Token);
        foreach (var worktree in worktrees)
        {
            if (
                !RepositoryLayout.IsDirectory(worktree.Path)
                || !File.Exists(RepositoryLayout.SafePath(worktree.Path, ".git"))
            )
                throw new AgwException(ErrorCodes.RepositoryStateConflict, $"No linked worktree at {worktree.Path}.");
            await RepositoryLayout.RequireSameRepositoryAsync(_git, main, worktree.Path, lease.Token);
            await RepositoryLayout.RequireRemovableWorktreeAsync(
                _git,
                worktree.Path,
                discardChanges: false,
                lease.Token
            );
        }

        if (switchToDefault)
            await _git.RunCheckedAsync(main, ["switch", "--no-guess", "--", defaultBranch], lease.Token);
        foreach (var worktree in worktrees)
            await RepositoryLayout.RemoveWorktreeDirectoryAsync(_git, root, main, worktree.Path, lease.Token);
        await _git.RunCheckedAsync(main, ["branch", "-D", "--", name], lease.Token);
        return await _history.ListBranchesAsync(root, repository, lease.Token);
    }

    public async Task<RepositoryBranchList> FetchAsync(
        string root,
        string repository,
        string? proxyUrl,
        CancellationToken ct,
        string? remoteBranch = null,
        string? remote = null
    )
    {
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, lease.Token);
        var remotes = await _refs.RemotesAsync(main, lease.Token);
        string[] arguments;
        if (remoteBranch is not null)
        {
            remote = RemoteForBranch(remotes, remoteBranch);
            var branch = remoteBranch[(remote.Length + 1)..];
            await _refs.ValidateBranchNameAsync(main, branch, lease.Token);
            arguments = ["fetch", "--", remote, $"+refs/heads/{branch}:refs/remotes/{remoteBranch}"];
        }
        else
        {
            remote = RequireRemote(remotes, remote);
            arguments = ["fetch", "--prune", "--", remote];
        }
        await _git.RunCheckedAsync(main, arguments, RemoteOptions(remote, proxyUrl), lease.Token);
        return await _history.ListBranchesAsync(root, repository, lease.Token);
    }

    public async Task<RepositoryBranchList> PushAsync(
        string root,
        string repository,
        string branch,
        string? proxyUrl,
        CancellationToken ct,
        string? forceWithLease = null,
        string? remote = null,
        string? destination = null
    )
    {
        if (forceWithLease is { Length: > 0 } && !GitRefs.IsCommitId(forceWithLease))
            throw new AgwException(ErrorCodes.InvalidParam, "Force Push requires a full remote commit ID.");
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, lease.Token);
        await _refs.ValidateBranchNameAsync(main, branch, lease.Token);
        var local = await _refs.ResolveLocalBranchAsync(main, branch, lease.Token);
        var upstream = await _refs.ReadUpstreamAsync(main, local.FullName, lease.Token);
        remote = RequireRemote(await _refs.RemotesAsync(main, lease.Token), remote);
        destination ??= branch;
        await _refs.ValidateBranchNameAsync(main, destination, lease.Token);
        var remoteRef = $"{GitRefs.LocalReferencePrefix}{destination}";
        // 仅推送选中的分支，保留已有的上游。Push only the selected branch and preserve existing tracking.
        var arguments = new List<string> { "push", "--no-follow-tags", "--recurse-submodules=no" };
        if (forceWithLease is not null)
            arguments.Add($"--force-with-lease={remoteRef}:{forceWithLease}");
        if (upstream.Length == 0)
            arguments.Add("--set-upstream");
        arguments.AddRange(["--", remote, $"{local.FullName}:{remoteRef}"]);
        await _git.RunCheckedAsync(main, arguments, RemoteOptions(remote, proxyUrl), lease.Token);
        return await _history.ListBranchesAsync(root, repository, lease.Token);
    }

    public async Task<RepositoryBranchUpdate> MergeAsync(
        string root,
        string repository,
        string target,
        string source,
        RepositoryFastForward fastForward,
        string? message,
        CancellationToken ct
    )
    {
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, lease.Token);
        var targetRef = await _refs.ResolveLocalBranchAsync(main, target, lease.Token);
        var sourceRef = await _refs.ResolveAsync(main, source, lease.Token);
        var old = targetRef.Commit;
        if (await IsAncestorAsync(main, sourceRef.Commit, old, lease.Token))
            return Update(targetRef.Name, old, old, []);

        if (
            await IsAncestorAsync(main, old, sourceRef.Commit, lease.Token)
            && fastForward != RepositoryFastForward.Never
        )
            return await ApplyBranchAsync(
                root,
                main,
                repository,
                Update(target, old, sourceRef.Commit, []),
                "merge",
                lease
            );

        if (fastForward == RepositoryFastForward.Only)
            throw new AgwException(
                ErrorCodes.RepositoryStateConflict,
                $"{targetRef.Name} and {sourceRef.Name} have diverged. Merge or rebase instead."
            );

        await _git.RequireVersionAsync(MinimumGitVersion, lease.Token);
        var mergeTree = await ComputeMergeTreeAsync(
            main,
            old,
            sourceRef.Commit,
            targetRef.Name,
            sourceRef.Name,
            lease.Token
        );
        var mergeMessage = message ?? DefaultMergeMessage(targetRef.Name, sourceRef);
        if (!mergeMessage.EndsWith('\n'))
            mergeMessage += "\n";
        var commit = await CommitTreeAsync(main, mergeTree, [old, sourceRef.Commit], mergeMessage, null, lease.Token);
        return await ApplyBranchAsync(root, main, repository, Update(target, old, commit, [commit]), "merge", lease);
    }

    public async Task<RepositoryBranchUpdate> RebaseAsync(
        string root,
        string repository,
        string target,
        string upstream,
        CancellationToken ct
    )
    {
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, lease.Token);
        var targetRef = await _refs.ResolveLocalBranchAsync(main, target, lease.Token);
        var upstreamRef = await _refs.ResolveAsync(main, upstream, lease.Token);
        var old = targetRef.Commit;
        if (await IsAncestorAsync(main, old, upstreamRef.Commit, lease.Token))
            return await ApplyBranchAsync(
                root,
                main,
                repository,
                Update(target, old, upstreamRef.Commit, []),
                "rebase",
                lease
            );

        if (await IsAncestorAsync(main, upstreamRef.Commit, old, lease.Token))
        {
            var merges = await _git.RunCheckedAsync(
                main,
                ["rev-list", "--merges", $"{upstreamRef.Commit}..{old}", "--"],
                lease.Token
            );
            if (merges.Length == 0)
                return Update(targetRef.Name, old, old, []);
        }

        var replay = await ReadRebaseCommitsAsync(main, upstreamRef.Commit, old, lease.Token);
        var (tip, created) = await ReplayCommitsAsync(
            main,
            replay,
            target,
            upstreamRef,
            upstreamRef.Commit,
            lease.Token
        );
        return await ApplyBranchAsync(root, main, repository, Update(target, old, tip, created), "rebase", lease);
    }

    private async Task<RepositoryCommit[]> ReadRebaseCommitsAsync(
        string main,
        string upstream,
        string current,
        CancellationToken ct
    )
    {
        await _git.RequireVersionAsync(MinimumGitVersion, ct);
        var replayOutput = await _git.RunCheckedAsync(
            main,
            [
                "rev-list",
                "--topo-order",
                "--reverse",
                "--right-only",
                "--cherry-pick",
                "--no-merges",
                $"{upstream}...{current}",
                "--",
            ],
            ct
        );
        var replay = replayOutput.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        var commits = new List<RepositoryCommit>(replay.Length);
        foreach (var commit in replay)
            commits.Add(await _refs.ReadCommitRecordAsync(main, commit, ct));
        return commits.ToArray();
    }

    public async Task<RepositoryBranchUpdate> CherryPickAsync(
        string root,
        string repository,
        string target,
        IReadOnlyList<string> commits,
        CancellationToken ct
    )
    {
        if (commits.Count is < 1 or > MaxCherryPickCommits)
            throw new AgwException(ErrorCodes.InvalidParam, $"Select between 1 and {MaxCherryPickCommits} commits.");
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, lease.Token);
        var targetRef = await _refs.ResolveLocalBranchAsync(main, target, lease.Token);
        var sources = await ReadCherryPickCommitsAsync(main, commits, lease.Token);
        await _git.RequireVersionAsync(MinimumGitVersion, lease.Token);
        var old = targetRef.Commit;
        var (tip, created) = await ReplayCommitsAsync(main, sources, target, null, old, lease.Token);
        return await ApplyBranchAsync(root, main, repository, Update(target, old, tip, created), "cherry-pick", lease);
    }

    private async Task<RepositoryCommit[]> ReadCherryPickCommitsAsync(
        string main,
        IReadOnlyList<string> commits,
        CancellationToken ct
    )
    {
        var sources = new List<RepositoryCommit>(commits.Count);
        foreach (var commitText in commits)
        {
            var resolved = await _refs.ResolveAsync(main, commitText, ct);
            if (resolved.Kind != GitReferenceKind.Commit)
                throw new AgwException(ErrorCodes.InvalidParam, "Cherry-pick requires complete commit object names.");
            var source = await _refs.ReadCommitRecordAsync(main, resolved.Commit, ct);
            if (source.Parents.Length > 1)
                throw new AgwException(
                    ErrorCodes.InvalidParam,
                    $"Merge commits cannot be cherry-picked: {ShortId(source.Id)}."
                );
            sources.Add(source);
        }
        return sources.ToArray();
    }

    private async Task<(string Tip, string[] Created)> ReplayCommitsAsync(
        string main,
        IReadOnlyList<RepositoryCommit> commits,
        string target,
        GitReference? upstream,
        string tip,
        CancellationToken ct
    )
    {
        var created = new List<string>();
        string? emptyBase = null;
        foreach (var source in commits)
        {
            var parent = source.Parents.FirstOrDefault() ?? (emptyBase ??= await CreateEmptyBaseCommitAsync(main, ct));
            var tree = await ComputeReplayTreeAsync(main, parent, tip, source, target, upstream?.Name, ct);
            if (await TreesEqualAsync(main, tree, tip, ct))
            {
                if (upstream is not null)
                    continue;
                throw new AgwException(
                    ErrorCodes.RepositoryStateConflict,
                    $"{ShortId(source.Id)} {source.Subject} is already applied to {target}. Nothing was changed."
                );
            }
            var author = await ReadCommitAuthorAsync(main, source.Id, ct);
            var message = await _refs.ReadCommitMessageAsync(main, source.Id, ct);
            if (upstream is null)
                message = $"{message.TrimEnd('\r', '\n')}\n\n(cherry picked from commit {source.Id})\n";
            tip = await CommitTreeAsync(main, tree, [tip], message, author, ct);
            created.Add(tip);
        }
        return (tip, created.ToArray());
    }

    private async Task<RepositoryBranchUpdate> ApplyBranchAsync(
        string root,
        string main,
        string repository,
        RepositoryBranchUpdate update,
        string operation,
        FilePathLease lease
    )
    {
        lease.ThrowIfLost();
        if (update.Before == update.After)
            return update;
        var checkout = await _refs.ReadCheckoutAsync(root, main, update.Branch, lease.Token);
        if (checkout?.CheckedOutOutsideProject == true)
            throw new AgwException(
                ErrorCodes.RepositoryStateConflict,
                $"Branch {update.Branch} is checked out outside the Project."
            );
        if (checkout?.RelativePath is { } relative)
            await ApplyInWorktreeAsync(root, main, relative, update, lease.Token);
        else
            await MoveBranchAsync(main, update, lease.Token);
        _logger.LogInformation(
            "Updated branch {Branch} of {Repository} by {Operation} from {Before} to {After}",
            update.Branch,
            repository,
            operation,
            update.Before,
            update.After
        );
        return update;
    }

    private async Task RequireHeadAsync(string worktree, string branch, string expected, CancellationToken ct)
    {
        var head = (await _git.RunCheckedAsync(worktree, ["rev-parse", "--verify", "HEAD"], ct)).Trim();
        var symbolicHead = await _git.RunAsync(worktree, ["symbolic-ref", "--quiet", "HEAD"], ct);
        if (
            head != expected
            || !symbolicHead.IsSuccess
            || symbolicHead.StandardOutput.Trim() != $"{GitRefs.LocalReferencePrefix}{branch}"
        )
            throw Moved(branch);
    }

    private async Task ApplyInWorktreeAsync(
        string root,
        string main,
        string relative,
        RepositoryBranchUpdate update,
        CancellationToken ct
    )
    {
        var worktree = RepositoryLayout.RequireCheckoutPath(root, relative);
        await RepositoryLayout.RequireSameRepositoryAsync(_git, main, worktree, ct);
        await RequireHeadAsync(worktree, update.Branch, update.Before, ct);

        ct.ThrowIfCancellationRequested();
        var hookPath = OperatingSystem.IsWindows() ? "NUL" : "/dev/null";
        // 文件更新开始后必须完成。Let Git finish once it starts updating the worktree.
        var result = await _git.RunAsync(
            worktree,
            [
                "-c",
                $"core.hooksPath={hookPath}",
                "switch",
                "--no-guess",
                "--no-recurse-submodules",
                "--no-overwrite-ignore",
                "-C",
                update.Branch,
                update.After,
            ],
            CancellationToken.None
        );
        if (!result.IsSuccess)
            throw new AgwException(
                ErrorCodes.RepositoryStateConflict,
                $"Cannot update {update.Branch} in {worktree}. {GitCli.FailureText(result)}"
            );
    }

    private async Task MoveBranchAsync(string main, RepositoryBranchUpdate update, CancellationToken ct)
    {
        var fullName = $"{GitRefs.LocalReferencePrefix}{update.Branch}";
        var current = await _git.RunCheckedAsync(main, ["rev-parse", "--verify", fullName], ct);
        if (current.Trim() != update.Before)
            throw Moved(update.Branch);
        ct.ThrowIfCancellationRequested();
        // 引用更新开始后必须完成。Let Git finish once it starts updating the branch ref.
        await _git.RunCheckedAsync(main, ["branch", "-f", update.Branch, update.After], CancellationToken.None);
    }

    private async Task<string> ComputeMergeTreeAsync(
        string main,
        string left,
        string right,
        string target,
        string source,
        CancellationToken ct
    )
    {
        var result = await _git.RunAsync(
            main,
            ["merge-tree", "--write-tree", "--name-only", "-z", "--no-messages", left, right],
            ct
        );
        if (result.ExitCode == 0)
            return ParseTreeId(result.StandardOutput);
        if (result.ExitCode == 1)
            throw MergeConflict(source, target, ParseConflictPaths(result.StandardOutput));
        throw GitCli.CommandFailure("merge-tree", result);
    }

    private async Task<string> ComputeReplayTreeAsync(
        string main,
        string baseCommit,
        string tip,
        RepositoryCommit source,
        string target,
        string? upstream,
        CancellationToken ct,
        string? revertParent = null
    )
    {
        var result = await _git.RunAsync(
            main,
            [
                "merge-tree",
                "--write-tree",
                "--name-only",
                "-z",
                "--no-messages",
                "--merge-base",
                baseCommit,
                tip,
                revertParent ?? source.Id,
            ],
            ct
        );
        if (result.ExitCode == 0)
            return ParseTreeId(result.StandardOutput);
        if (result.ExitCode == 1)
        {
            var paths = PathList(ParseConflictPaths(result.StandardOutput));
            var commit = $"{ShortId(source.Id)} {source.Subject}";
            var message =
                revertParent is not null ? $"Reverting {commit} on {target} conflicts in: {paths}."
                : upstream is not null ? $"Rebasing {target} onto {upstream} stopped at {commit}: conflicts in {paths}."
                : $"Cherry-picking {commit} onto {target} conflicts in: {paths}.";
            throw new AgwException(ErrorCodes.RepositoryMergeConflict, $"{message} Nothing was changed.");
        }
        throw GitCli.CommandFailure("merge-tree", result);
    }

    private async Task<string> CommitTreeAsync(
        string main,
        string tree,
        IReadOnlyList<string> parents,
        string message,
        CommitAuthor? author,
        CancellationToken ct
    )
    {
        var arguments = new List<string> { "commit-tree", tree };
        foreach (var parent in parents)
        {
            arguments.Add("-p");
            arguments.Add(parent);
        }
        if (await ShouldSignCommitAsync(main, ct))
            arguments.Add("-S");
        arguments.Add("-F");
        arguments.Add("-");
        IReadOnlyDictionary<string, string?>? environment = author is null
            ? null
            : new Dictionary<string, string?>
            {
                ["GIT_AUTHOR_NAME"] = author.Name,
                ["GIT_AUTHOR_EMAIL"] = author.Email,
                ["GIT_AUTHOR_DATE"] = author.Date,
            };
        return (
            await _git.RunCheckedAsync(
                main,
                arguments,
                new GitRunOptions { StandardInput = message, EnvironmentVariables = environment },
                ct
            )
        ).Trim();
    }

    private async Task<bool> ShouldSignCommitAsync(string main, CancellationToken ct)
    {
        var result = await _git.RunAsync(
            main,
            ["config", "--type=bool", "--default", "false", "--get", "commit.gpgSign"],
            ct
        );
        if (!result.IsSuccess)
            throw GitCli.CommandFailure("config", result);
        return bool.Parse(result.StandardOutput.Trim());
    }

    private async Task<CommitAuthor> ReadCommitAuthorAsync(string main, string commit, CancellationToken ct)
    {
        var output = await _git.RunCheckedAsync(
            main,
            ["log", "--no-show-signature", "-1", "--format=%an%x00%ae%x00%ad", "--date=raw", commit, "--"],
            ct
        );
        var fields = output.TrimEnd('\r', '\n').Split('\0');
        return new CommitAuthor
        {
            Name = fields[0],
            Email = fields[1],
            Date = fields[2],
        };
    }

    private async Task<string> CreateEmptyBaseCommitAsync(string main, CancellationToken ct)
    {
        var emptyTree = (
            await _git.RunCheckedAsync(
                main,
                ["hash-object", "-w", "-t", "tree", "--stdin"],
                new GitRunOptions { StandardInput = "" },
                ct
            )
        ).Trim();
        return (await _git.RunCheckedAsync(main, ["commit-tree", emptyTree, "-m", "empty base"], ct)).Trim();
    }

    private async Task<bool> TreesEqualAsync(string main, string tree, string commit, CancellationToken ct)
    {
        var tipTree = (await _git.RunCheckedAsync(main, ["rev-parse", "--verify", $"{commit}^{{tree}}"], ct)).Trim();
        return tipTree.Equals(tree, StringComparison.Ordinal);
    }

    private async Task<bool> IsAncestorAsync(string main, string ancestor, string descendant, CancellationToken ct)
    {
        var result = await _git.RunAsync(main, ["merge-base", "--is-ancestor", ancestor, descendant], ct);
        if (result.ExitCode == 0)
            return true;
        if (result.ExitCode == 1)
            return false;
        throw GitCli.CommandFailure("merge-base", result);
    }

    private static RepositoryBranchUpdate Update(string branch, string before, string after, string[] created) =>
        new()
        {
            Branch = branch,
            Before = before,
            After = after,
            Created = created,
        };

    private static string ParseTreeId(string output)
    {
        var separator = output.IndexOfAny(['\n', '\0']);
        var tree = separator < 0 ? output : output[..separator];
        return tree.Trim();
    }

    private static string[] ParseConflictPaths(string output)
    {
        var separator = output.IndexOfAny(['\n', '\0']);
        if (separator < 0)
            return [];
        return output[(separator + 1)..]
            .Split('\0', StringSplitOptions.RemoveEmptyEntries)
            .Select(path => path.Trim('\r', '\n'))
            .Where(path => path.Length > 0)
            .ToArray();
    }

    private static string DefaultMergeMessage(string target, GitReference source) =>
        source.Kind switch
        {
            GitReferenceKind.LocalBranch => $"Merge branch '{source.Name}' into {target}",
            GitReferenceKind.RemoteBranch => $"Merge remote-tracking branch '{source.Name}' into {target}",
            _ => $"Merge commit '{ShortId(source.Commit)}' into {target}",
        };

    private static string PathList(string[] paths) =>
        paths.Length == 0 ? "the changed files" : string.Join(", ", paths);

    private static string ShortId(string commit) => commit[..Math.Min(12, commit.Length)];

    private static AgwException Moved(string branch) =>
        new(
            ErrorCodes.RepositoryStateConflict,
            $"Branch {branch} changed while the operation was running. Reload and try again."
        );

    private static AgwException MergeConflict(string source, string target, string[] paths) =>
        new(
            ErrorCodes.RepositoryMergeConflict,
            $"Merging {source} into {target} conflicts in: {PathList(paths)}. Nothing was changed."
        );

    private sealed record CommitAuthor
    {
        public required string Name { get; init; }
        public required string Email { get; init; }
        public required string Date { get; init; }
    }
}
