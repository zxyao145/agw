using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using Agw.Files.Abstracts;
using Agw.Files.Infrastructure.Storage;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.Caching.Memory;

namespace Agw.Files.Infrastructure.Git;

public sealed partial class RepositoryWorkspace : IRepositoryWorkspace, IDisposable
{
    private const long MaxBlobBytes = 2 * 1024 * 1024;
    private const int MaxConcurrentWorktreeReads = 4;

    // 保留文件开头的 BOM，以便逐行暂存时还原原始内容。
    // Preserve a leading BOM so partial staging can reproduce the original bytes.
    private static readonly UTF8Encoding BlobEncoding = new(encoderShouldEmitUTF8Identifier: false);
    private static readonly StringComparer PathComparer = OperatingSystem.IsWindows()
        ? StringComparer.OrdinalIgnoreCase
        : StringComparer.Ordinal;
    private readonly FilePathLocks _locks;
    private readonly GitCli _git;
    private readonly GitRefs _refs;
    private readonly MemoryCache _checkoutHints = new(new MemoryCacheOptions { SizeLimit = 128 });

    public RepositoryWorkspace(FilePathLocks locks, GitCli git, GitRefs refs)
    {
        _locks = locks;
        _git = git;
        _refs = refs;
    }

    public void Dispose() => _checkoutHints.Dispose();

    // 只记录目录，便于提前启动预览查询。每次预览都要通过 Git 核对当前工作树。
    // Remember only where to start preview queries. Git must verify the checkout on every preview.
    private void RememberCheckout(string main, string branch, string worktree)
    {
        if (branch.Length > 0 && _checkoutHints.Get<string>((main, branch)) != worktree)
            _checkoutHints.Set((main, branch), worktree, new MemoryCacheEntryOptions { Size = 1 });
    }

    public async Task<RepositoryWorkspaceState> ReadAsync(string root, CancellationToken ct) =>
        (await ReadWorkspaceAsync(root, null, ct)).State;

    private async Task<(RepositoryWorkspaceState State, RepositoryRead? Selected)> ReadWorkspaceAsync(
        string root,
        (string? Repository, string? Branch)? selection,
        CancellationToken ct
    )
    {
        var single = RepositoryLayout.HasRootRepository(root);
        var names = single
            ? [RepositoryLayout.RootRepositoryName(root)]
            : RepositoryLayout
                .ListDirectories(root)
                .Where(name => RepositoryLayout.IsDirectory(Path.Combine(root, name, ".git")))
                .ToArray();
        var preferred = names.FirstOrDefault(name => name == selection?.Repository) ?? names.FirstOrDefault();
        var reads = await Task.WhenAll(
            names.Select(name => ReadRepositoryAsync(root, name, selection.HasValue && name == preferred, ct))
        );
        var repositories = reads.Select(read => read.Repository).ToArray();
        var available = reads.Where(read => read.Repository.Error is null).ToArray();
        var selected =
            available.FirstOrDefault(read => read.Repository.Name == preferred) ?? available.FirstOrDefault();
        var linked =
            selected?.Repository.Name == selection?.Repository
                ? selected?.Branches?.Local.FirstOrDefault(item =>
                    item.Name == selection?.Branch && item.Checkout is not null
                )
                : null;
        var mains = available.ToDictionary(read => read.Repository.Name, read => read.Repository);
        var (features, changes) = await ReadFeaturesAsync(root, single ? names[0] : null, mains, linked, ct);
        if (selected is not null && changes is not null)
            selected = selected with { Changes = changes };
        return (new(repositories, features), selected);
    }

    private async Task<(WorkspaceFeature[] Features, CheckoutChanges? Changes)> ReadFeaturesAsync(
        string root,
        string? rootRepository,
        IReadOnlyDictionary<string, WorkspaceRepository> mains,
        RepositoryBranch? linked,
        CancellationToken ct
    )
    {
        var directory = RepositoryLayout.SafePath(root, RepositoryLayout.WorktreesDirectory);
        var features = new List<WorkspaceFeature>();
        var entries = new List<(WorkspaceFeature Feature, string Name, int Index)>();
        foreach (var name in RepositoryLayout.ListDirectories(directory))
        {
            var names = rootRepository is null
                ? RepositoryLayout.ListDirectories(Path.Combine(directory, name))
                : [rootRepository];
            var feature = new WorkspaceFeature(name, new FeatureRepository[names.Length]);
            features.Add(feature);
            for (var index = 0; index < names.Length; index++)
                entries.Add((feature, names[index], index));
        }

        // 按目录顺序保留每个位置，限制同时运行的 Git 进程数量。
        // Reserve slots in directory order and bound concurrent Git operations across all features.
        var changes = new CheckoutChanges?[entries.Count];
        var options = new ParallelOptions
        {
            MaxDegreeOfParallelism = MaxConcurrentWorktreeReads,
            CancellationToken = ct,
        };
        await Parallel.ForAsync(
            0,
            entries.Count,
            options,
            async (index, token) =>
            {
                var (feature, name, slot) = entries[index];
                (feature.Repositories[slot], changes[index]) = await ReadWorktreeAsync(
                    root,
                    feature.Name,
                    name,
                    mains,
                    linked,
                    token
                );
            }
        );
        return (features.ToArray(), changes.FirstOrDefault(item => item is not null));
    }

    public async Task<RepositorySnapshot> ReadSnapshotAsync(
        string root,
        string? repository,
        string? branch,
        CancellationToken ct
    )
    {
        var (state, read) = await ReadWorkspaceAsync(root, (repository, branch), ct);
        if (read is null)
            return new(state, null, null, null, null, []);

        var selected = read.Repository;
        var main = RepositoryLayout.RequireCheckoutPath(root, selected.Path);
        var branches = read.Branches ?? await RepositoryHistory.ReadBranchesAsync(_git, _refs, root, main, ct);
        var all = branches.Local.Concat(branches.Remote);
        var requested = selected.Name == repository ? branch : null;
        var target = all.FirstOrDefault(item => item.Name == requested);
        if (target is null && branches.HasMore && !string.IsNullOrEmpty(requested))
        {
            var match = await RepositoryHistory.ReadBranchesAsync(
                _git,
                _refs,
                root,
                main,
                ct,
                new(Query: requested, Exact: true)
            );
            target = match.Local.FirstOrDefault() ?? match.Remote.FirstOrDefault();
        }
        target ??=
            all.FirstOrDefault(item => item.Name == selected.Branch)
            ?? all.FirstOrDefault(item => item.Name == selected.DefaultBranch)
            ?? all.FirstOrDefault();
        if (target is null)
            return new(state, selected.Name, null, branches, null, []);

        RepositoryChange[] changes = [];
        if (target.Checkout is { } relative)
        {
            var worktree = RepositoryLayout.RequireCheckoutPath(root, relative);
            if (read.Changes?.Checkout == relative)
                changes = read.Changes.Files;
            else
            {
                if (!RepositoryLayout.IsSamePath(main, worktree))
                    await RepositoryLayout.RequireSameRepositoryAsync(_git, main, worktree, ct);
                changes = (await ReadWorktreeChangesAsync(worktree, ct)).Select(item => item.Change).ToArray();
                RememberCheckout(main, target.Name, worktree);
            }
        }
        var tree = await ReadTreeAsync(root, main, target.Checkout, target.Head, "", ct);
        return new(state, selected.Name, target.Name, branches, tree, changes);
    }

    public IAsyncEnumerable<string> WatchAsync(string root, TimeProvider time, CancellationToken ct) =>
        RepositoryWatcher.WatchAsync(_git, root, time, ct);

    public async Task CloneAsync(
        string root,
        string url,
        string? name,
        CancellationToken ct,
        string? proxyUrl = null,
        bool intoRoot = false
    )
    {
        var derived = ValidateUrl(url);
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        if (RepositoryLayout.HasRootRepository(root))
            throw Conflict("The project root already contains a repository.");
        if (intoRoot)
        {
            if (!string.IsNullOrWhiteSpace(name))
                throw Invalid("A directory name cannot be used when cloning into the project root.");
            await CloneIntoRootAsync(root, url, proxyUrl, ct);
            return;
        }
        name = string.IsNullOrWhiteSpace(name) ? derived : name.Trim();
        RepositoryLayout.ValidateName(name);
        var destination = RepositoryLayout.SafePath(root, name);
        if (Directory.Exists(destination) || File.Exists(destination))
            throw Conflict($"{name} already exists in the project.");
        try
        {
            await _git.RunCheckedAsync(
                root,
                ["clone", "--", url, destination],
                new GitRunOptions { FailureErrorCode = ErrorCodes.GitRemoteOperationFailed, ProxyUrl = proxyUrl },
                ct
            );
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            DeletePartialClone(destination);
            throw;
        }
    }

    private async Task CloneIntoRootAsync(string root, string url, string? proxyUrl, CancellationToken ct)
    {
        if (Directory.EnumerateFileSystemEntries(root).Any())
            throw Conflict("Cloning into the project root requires an empty directory.");
        var staging = RepositoryLayout.SafePath(root, $".agw-clone-{Guid.NewGuid():N}");
        try
        {
            await _git.RunCheckedAsync(
                root,
                ["clone", "--", url, staging],
                new GitRunOptions { FailureErrorCode = ErrorCodes.GitRemoteOperationFailed, ProxyUrl = proxyUrl },
                ct
            );
            ct.ThrowIfCancellationRequested();
            if (Directory.EnumerateFileSystemEntries(root).Any(entry => !PathComparer.Equals(entry, staging)))
                throw Conflict("The project root changed while the repository was being cloned.");
        }
        catch
        {
            DeletePartialClone(staging);
            throw;
        }
        PublishRootClone(root, staging);
    }

    internal static void PublishRootClone(string root, string staging)
    {
        try
        {
            // .git 最后移动，供未完成的发布恢复使用。Move .git last so an incomplete publication can be recovered.
            var entries = new DirectoryInfo(staging)
                .GetFileSystemInfos()
                .OrderBy(entry => PathComparer.Equals(entry.Name, ".git"))
                .ThenBy(entry => entry.Name, StringComparer.Ordinal)
                .ToArray();
            foreach (var entry in entries)
            {
                var destination = Path.Combine(root, entry.Name);
                if (entry is DirectoryInfo directory)
                    directory.MoveTo(destination);
                else
                    ((FileInfo)entry).MoveTo(destination);
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            throw new AgwException(
                ErrorCodes.RepositoryStateConflict,
                $"Clone publication into '{root}' failed. "
                    + $"Git metadata and remaining files are in '{staging}'; moved files remain in the project root. "
                    + "Resolve the filesystem error and move the remaining entries into the project root, with .git last.",
                exception
            );
        }
        Directory.Delete(staging);
    }

    private static void DeletePartialClone(string destination)
    {
        if (!Directory.Exists(destination))
            return;
        var options = new EnumerationOptions
        {
            RecurseSubdirectories = true,
            AttributesToSkip = FileAttributes.ReparsePoint,
            IgnoreInaccessible = false,
        };
        foreach (var file in Directory.EnumerateFiles(destination, "*", options))
        {
            var attributes = File.GetAttributes(file);
            if ((attributes & FileAttributes.ReadOnly) != 0)
                File.SetAttributes(file, attributes & ~FileAttributes.ReadOnly);
        }
        Directory.Delete(destination, recursive: true);
    }

    public async Task CreateFeatureAsync(
        string root,
        string feature,
        IReadOnlyList<string> repositories,
        bool addToExisting,
        CancellationToken ct
    )
    {
        RepositoryLayout.ValidateName(feature);
        var names = repositories.Distinct(StringComparer.Ordinal).ToArray();
        if (names.Length == 0)
            throw Invalid("Select at least one repository.");
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var exists = Directory.Exists(
            RepositoryLayout.SafePath(root, $"{RepositoryLayout.WorktreesDirectory}/{feature}")
        );
        if (exists && !addToExisting)
            throw Conflict($"Feature {feature} already exists.");
        if (!exists && addToExisting)
            throw new AgwException(ErrorCodes.ResourceNotFound, $"Feature {feature} was not found.");
        // 先检查全部目标，再创建任何 worktree。Validate all targets before creating any worktree.
        var targets = new List<(string Main, string Target, string DefaultBranch)>();
        foreach (var name in names)
        {
            var main = await RepositoryLayout.MainPathAsync(_git, root, name, ct);
            await _git.RunCheckedAsync(
                main,
                ["check-ref-format", "--branch", feature],
                new GitRunOptions { FailureErrorCode = ErrorCodes.InvalidParam },
                ct
            );
            var target = RepositoryLayout.SafePath(root, RepositoryLayout.WorktreeRelativePath(root, feature, name));
            if (Directory.Exists(target) || File.Exists(target))
                throw Conflict($"Worktree already exists: {name}.");
            if (await _refs.ExistsAsync(main, $"{GitRefs.LocalReferencePrefix}{feature}", ct))
                throw Conflict($"Branch {feature} already exists in {name}.");
            targets.Add((main, target, await _refs.DefaultBranchAsync(main, ct)));
        }
        await EnsureIgnoreAsync(root, ct);
        foreach (var (main, target, defaultBranch) in targets)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            await _git.RunCheckedAsync(main, ["worktree", "add", "-b", feature, "--", target, defaultBranch], ct);
        }
    }

    public async Task DeleteFeatureAsync(string root, string feature, CancellationToken ct, bool discardChanges = false)
    {
        RepositoryLayout.ValidateName(feature);
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var directory = RepositoryLayout.SafePath(root, $"{RepositoryLayout.WorktreesDirectory}/{feature}");
        if (!Directory.Exists(directory))
            throw new AgwException(ErrorCodes.ResourceNotFound, $"Feature {feature} was not found.");
        // --force 让 Git 删除有未提交改动的 worktree。--force lets Git remove a worktree with uncommitted changes.
        string[] Remove(string worktree) =>
            discardChanges ? ["worktree", "remove", "--force", "--", worktree] : ["worktree", "remove", "--", worktree];
        if (RepositoryLayout.HasRootRepository(root))
        {
            var name = RepositoryLayout.RootRepositoryName(root);
            var main = await RepositoryLayout.MainPathAsync(_git, root, name, ct);
            var worktree = await RepositoryLayout.WorktreePathAsync(_git, root, feature, name, ct);
            await RepositoryLayout.RequireRemovableWorktreeAsync(_git, worktree, discardChanges, ct);
            await _git.RunCheckedAsync(main, Remove(worktree), ct);
            return;
        }
        var targets = new List<(string Main, string Worktree)>();
        // 删除前检查全部 worktrees。Check every worktree before removing any.
        foreach (var entry in Directory.EnumerateFileSystemEntries(directory).Order(StringComparer.Ordinal))
        {
            var name = Path.GetFileName(entry);
            var target = RepositoryLayout.SafePath(root, $"{RepositoryLayout.WorktreesDirectory}/{feature}/{name}");
            if (!Directory.Exists(target))
                throw Conflict($"Move files outside the worktrees before deleting feature {feature}: {name}.");
            var main = await RepositoryLayout.MainPathAsync(_git, root, name, ct);
            var worktree = await RepositoryLayout.WorktreePathAsync(_git, root, feature, name, ct);
            await RepositoryLayout.RequireRemovableWorktreeAsync(_git, worktree, discardChanges, ct);
            targets.Add((main, worktree));
        }
        foreach (var (main, worktree) in targets)
            await _git.RunCheckedAsync(main, Remove(worktree), ct);
        Directory.Delete(directory);
    }

    public async Task RemoveWorktreeAsync(string root, string repository, string checkout, CancellationToken ct)
    {
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, lease.Token);
        var worktree = RepositoryLayout.SafePath(root, checkout);
        if (checkout.Length == 0 || PathComparer.Equals(worktree, main))
            throw Conflict("Cannot remove the main checkout.");
        if (!File.Exists(RepositoryLayout.SafePath(worktree, ".git")))
            throw new AgwException(ErrorCodes.ResourceNotFound, $"No linked worktree at {checkout}.");
        await RepositoryLayout.RequireSameRepositoryAsync(_git, main, worktree, lease.Token);
        await RepositoryLayout.RequireRemovableWorktreeAsync(_git, worktree, discardChanges: false, lease.Token);
        await RepositoryLayout.RemoveWorktreeDirectoryAsync(_git, root, main, worktree, lease.Token);
    }

    public async Task SwitchBranchAsync(
        string root,
        string feature,
        string repository,
        string branch,
        bool createBranch,
        CancellationToken ct
    )
    {
        if (string.IsNullOrWhiteSpace(branch) || branch.StartsWith('-'))
            throw Invalid("A valid branch name is required.");
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var worktree = await RepositoryLayout.WorktreePathAsync(_git, root, feature, repository, ct);
        await RepositoryLayout.RequireNoOperationInProgressAsync(_git, worktree, ct);
        await _git.RunCheckedAsync(
            worktree,
            ["check-ref-format", "--branch", branch],
            new GitRunOptions { FailureErrorCode = ErrorCodes.InvalidParam },
            ct
        );
        await _git.RunCheckedAsync(worktree, createBranch ? ["switch", "-c", branch] : ["switch", branch], ct);
    }

    public async Task CheckoutAsync(string root, string repository, string name, bool remote, CancellationToken ct)
    {
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, lease.Token);
        await _refs.ValidateBranchNameAsync(main, name, lease.Token);
        var branch = name;
        var remoteRef = $"{GitRefs.RemoteReferencePrefix}{name}";
        if (remote)
        {
            var separator = name.IndexOf('/');
            if (separator < 1 || name.EndsWith("/HEAD", StringComparison.Ordinal))
                throw Invalid("A remote-tracking branch name is required.");
            if (!await _refs.BranchExistsAsync(main, remoteRef, lease.Token))
                throw new AgwException(ErrorCodes.ResourceNotFound, $"Branch not found: {name}.");
            branch = name[(separator + 1)..];
            await _refs.ValidateBranchNameAsync(main, branch, lease.Token);
        }

        var fullName = $"{GitRefs.LocalReferencePrefix}{branch}";
        if (!await _refs.BranchExistsAsync(main, fullName, lease.Token))
        {
            if (!remote)
                throw new AgwException(ErrorCodes.ResourceNotFound, $"Branch not found: {name}.");
            await RepositoryLayout.RequireNoOperationInProgressAsync(_git, main, lease.Token);
            await _git.RunCheckedAsync(main, ["switch", "--track", "-c", branch, "--", remoteRef], lease.Token);
            return;
        }
        if (remote && await _refs.ReadUpstreamAsync(main, fullName, lease.Token) != remoteRef)
            throw Conflict($"Local branch {branch} already exists with a different tracking configuration.");

        var checkouts = (await _refs.ListBranchCheckoutsAsync(main, lease.Token))
            .Where(checkout => checkout.Branch == branch)
            .ToArray();
        var mainPath = PhysicalPaths.ResolveContent(main);
        if (checkouts.Any(checkout => RepositoryLayout.IsSamePath(checkout.Path, mainPath)))
            return;
        if (checkouts.Length > 0)
            throw Conflict($"Branch {branch} is already checked out at {checkouts[0].Path}.");

        await RepositoryLayout.RequireNoOperationInProgressAsync(_git, main, lease.Token);
        await _git.RunCheckedAsync(main, ["switch", "--no-guess", "--", branch], lease.Token);
    }

    public async Task RestoreDefaultBranchAsync(string root, string repository, CancellationToken ct)
    {
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, ct);
        await RepositoryLayout.RequireNoOperationInProgressAsync(_git, main, ct);
        await _git.RunCheckedAsync(main, ["switch", await _refs.DefaultBranchAsync(main, ct)], ct);
    }

    public async Task<RepositoryTree> ListTreeAsync(
        string root,
        string repository,
        string reference,
        string path,
        CancellationToken ct
    )
    {
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, ct);
        var resolved = await _refs.ResolveAsync(main, reference, ct);
        var checkout = resolved.WorktreePath is { } worktree ? RepositoryLayout.ProjectRelative(root, worktree) : null;
        return await ReadTreeAsync(root, main, checkout, resolved.Commit, path, ct);
    }

    private async Task<RepositoryTree> ReadTreeAsync(
        string root,
        string main,
        string? checkout,
        string commit,
        string path,
        CancellationToken ct
    )
    {
        var segments = SplitRelativePath(path);
        if (checkout is not null)
        {
            var directory = RepositoryLayout.SafePath(
                RepositoryLayout.SafePath(root, checkout),
                string.Join('/', segments)
            );
            if (!Directory.Exists(directory))
                throw new AgwException(ErrorCodes.ResourceNotFound, $"Directory not found: {path}.");
            var entries = new DirectoryInfo(directory)
                .EnumerateFileSystemInfos()
                .Where(item => segments.Length > 0 || item.Name != ".git")
                .Select(item => new RepositoryTreeEntry(
                    item.Name,
                    string.Join('/', [.. segments, item.Name]),
                    item is DirectoryInfo && !item.Attributes.HasFlag(FileAttributes.ReparsePoint)
                ));
            return new(checkout, Sort(entries));
        }
        var result = await _git.RunCheckedAsync(
            main,
            segments.Length == 0
                ? ["ls-tree", "-z", commit]
                : ["--literal-pathspecs", "ls-tree", "-z", commit, "--", $"{string.Join('/', segments)}/"],
            new GitRunOptions { FailureErrorCode = ErrorCodes.RepositoryStateConflict },
            ct
        );
        var items = result
            .Split('\0', StringSplitOptions.RemoveEmptyEntries)
            .Select(line =>
            {
                var tab = line.IndexOf('\t');
                var fullPath = line[(tab + 1)..];
                return new RepositoryTreeEntry(fullPath.Split('/')[^1], fullPath, line.Split(' ')[1] == "tree");
            })
            .ToArray();
        if (items.Length == 0 && segments.Length > 0)
            throw new AgwException(ErrorCodes.ResourceNotFound, $"Directory not found: {path}.");
        return new(null, Sort(items));
    }

    public async Task<RepositoryChange[]> ListChangesAsync(
        string root,
        string repository,
        string reference,
        CancellationToken ct
    )
    {
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, ct);
        var resolved = await _refs.ResolveAsync(main, reference, ct);
        var worktree = await FindProjectCheckoutAsync(root, main, resolved, ct);
        return worktree is null
            ? []
            : (await ReadWorktreeChangesAsync(worktree, ct)).Select(item => item.Change).ToArray();
    }

    public async Task<RepositoryChange[]> SetChangesStagedAsync(
        string root,
        string repository,
        string branch,
        string? path,
        bool staged,
        bool directory,
        CancellationToken ct
    )
    {
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var (worktree, branchName) = await RequireBranchCheckoutAsync(root, repository, branch, lease.Token);

        var changes = await ReadWorktreeChangesAsync(worktree, lease.Token);
        var prefix = directory && path is not null ? $"{path}/" : null;
        var paths = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in changes)
        {
            if (
                path is not null
                && item.Change.Path != path
                && (prefix is null || !item.Change.Path.StartsWith(prefix, StringComparison.Ordinal))
            )
                continue;
            var status = staged ? item.Change.UnstagedStatus : item.Change.StagedStatus;
            if (status is null)
                continue;
            paths.Add(item.Change.Path);
            var renameFrom = staged ? item.UnstagedRenameFrom : item.StagedRenameFrom;
            if (renameFrom is not null)
                paths.Add(renameFrom);
        }

        if (paths.Count > 0)
        {
            await RequireCurrentBranchAsync(worktree, branchName, lease.Token);
            string[] command = staged ? ["add", "--all"] : ["restore", "--staged"];
            await _git.RunCheckedAsync(
                worktree,
                ["--literal-pathspecs", .. command, "--pathspec-from-file=-", "--pathspec-file-nul"],
                new GitRunOptions { StandardInput = string.Join('\0', paths) + '\0' },
                lease.Token
            );
            changes = await ReadWorktreeChangesAsync(worktree, lease.Token);
        }

        return changes.Select(item => item.Change).ToArray();
    }

    public async Task<RepositoryChangeTarget> GetChangeTargetAsync(
        string root,
        string repository,
        string branch,
        string path,
        bool directory,
        CancellationToken ct
    )
    {
        var (worktree, _) = await RequireBranchCheckoutAsync(root, repository, branch, ct);
        return await ReadChangeTargetAsync(root, worktree, path, directory, ct);
    }

    private async Task<RepositoryChangeTarget> ReadChangeTargetAsync(
        string root,
        string worktree,
        string path,
        bool directory,
        CancellationToken ct
    )
    {
        if (path.Length == 0 || path.Contains('\0'))
            throw Invalid("A change path is required.");
        var entry = RepositoryLayout.SafePath(worktree, path);
        var checkout = RepositoryLayout.ProjectRelative(root, worktree) ?? throw Invalid("Invalid checkout.");
        var changes = await ReadWorktreeChangesAsync(worktree, ct);
        if (directory)
        {
            if (!changes.Any(item => item.Change.Path.StartsWith(path + "/", StringComparison.Ordinal)))
                throw Conflict("The directory no longer contains changes.");
            return new(checkout, Directory.Exists(entry), false);
        }
        if (!changes.Any(item => item.Change.Path == path) || Directory.Exists(entry))
            throw Conflict("The changed file is no longer available.");

        var head = await _git.RunCheckedAsync(
            worktree,
            ["cat-file", "-z", "--batch-check=%(objecttype)"],
            new GitRunOptions { StandardInput = $"HEAD:{path}\0" },
            ct
        );
        return new(checkout, File.Exists(entry), head.TrimEnd() == "blob");
    }

    public async Task<RepositoryChange[]> ResetChangeAsync(
        string root,
        string repository,
        string branch,
        string path,
        CancellationToken ct
    )
    {
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var (worktree, branchName) = await RequireBranchCheckoutAsync(root, repository, branch, lease.Token);
        var target = await ReadChangeTargetAsync(root, worktree, path, false, lease.Token);
        if (!target.CanReset)
            throw Conflict("The file has no version in HEAD.");
        await RequireCurrentBranchAsync(worktree, branchName, lease.Token);
        await _git.RunCheckedAsync(
            worktree,
            ["--literal-pathspecs", "restore", "--source=HEAD", "--staged", "--worktree", "--", path],
            lease.Token
        );
        return (await ReadWorktreeChangesAsync(worktree, lease.Token)).Select(item => item.Change).ToArray();
    }

    public async Task CommitChangesAsync(
        string root,
        string repository,
        string branch,
        string message,
        bool amend,
        bool noVerify,
        CancellationToken ct
    )
    {
        var commitMessage = message.Trim();
        if (commitMessage.Contains('\0') || (!amend && commitMessage.Length == 0))
            throw Invalid("Enter a valid commit message.");

        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var (worktree, branchName) = await RequireBranchCheckoutAsync(root, repository, branch, lease.Token);
        if (!amend)
        {
            var changes = await ReadWorktreeChangesAsync(worktree, lease.Token);
            if (!changes.Any(item => item.Change.StagedStatus is not null))
                throw Conflict("Stage changes before committing.");
        }

        var arguments = new List<string> { "commit", "--quiet", "--cleanup=verbatim" };
        if (amend)
            arguments.Add("--amend");
        if (noVerify)
            arguments.Add("--no-verify");
        var useExistingMessage = commitMessage.Length == 0;
        arguments.Add(useExistingMessage ? "--no-edit" : "--file=-");

        await RequireCurrentBranchAsync(worktree, branchName, lease.Token);
        await _git.RunCheckedAsync(
            worktree,
            arguments,
            new GitRunOptions { StandardInput = useExistingMessage ? null : commitMessage + "\n" },
            lease.Token
        );
    }

    public async Task<string> ReadStagedDiffAsync(string root, string repository, string branch, CancellationToken ct)
    {
        const int maxDiffBytes = 32 * 1024;
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var (worktree, branchName) = await RequireBranchCheckoutAsync(root, repository, branch, lease.Token);
        await RequireCurrentBranchAsync(worktree, branchName, lease.Token);
        var diff = await _git.RunLimitedAsync(
            worktree,
            [
                "diff",
                "--cached",
                "--stat",
                "--patch",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                "--submodule=short",
            ],
            maxDiffBytes,
            new GitRunOptions(),
            lease.Token
        );
        if (!diff.Result.IsSuccess)
            throw GitCli.CommandFailure("diff", diff.Result);
        if (string.IsNullOrWhiteSpace(diff.Result.StandardOutput))
            throw Conflict("Stage changes before generating a commit message.");
        return diff.StandardOutputTruncated
            ? diff.Result.StandardOutput + "\n[Staged diff truncated]"
            : diff.Result.StandardOutput;
    }

    private Task<(string Worktree, string Branch)> RequireBranchCheckoutAsync(
        string root,
        string repository,
        string branch,
        CancellationToken ct
    ) => ResolveCheckoutAsync(root, RepositoryLayout.MainPath(root, repository), branch, null, ct);

    private async Task<(string Worktree, string Branch)> ResolveCheckoutAsync(
        string root,
        string main,
        string? branch,
        LibGit2Sharp.Repository? objects,
        CancellationToken ct
    )
    {
        string? current;
        if (objects is null)
            current = await RepositoryLayout.ResolveMainRevisionAsync(_git, main, null, ct);
        else
        {
            RequireNativeRoot(main, objects);
            current = objects.Info.IsHeadUnborn ? null : objects.Head.CanonicalName;
        }
        if (branch is null)
        {
            if (current is null || !current.StartsWith(GitRefs.LocalReferencePrefix, StringComparison.Ordinal))
                throw Conflict("No checked-out branch for this file.");
            branch = current[GitRefs.LocalReferencePrefix.Length..];
        }
        if (
            current == GitRefs.LocalReferencePrefix + branch
            && !branch.StartsWith('-')
            && RepositoryLayout.ProjectRelative(root, main) is { } relative
        )
            return (RepositoryLayout.RequireCheckoutPath(root, relative), branch);
        var resolved = await _refs.ResolveLocalBranchAsync(main, branch, ct);
        var worktree =
            await FindProjectCheckoutAsync(root, main, resolved, ct)
            ?? throw Conflict($"Branch {branch} is not checked out within the Project.");
        return (worktree, resolved.Name);
    }

    private async Task RequireCurrentBranchAsync(string worktree, string branch, CancellationToken ct)
    {
        var currentBranch = await _git.RunCheckedAsync(worktree, ["branch", "--show-current"], ct);
        if (currentBranch.TrimEnd('\r', '\n') != branch)
            throw Conflict($"The checkout for {branch} changed. Refresh the branch and try again.");
    }

    private async Task<string?> FindProjectCheckoutAsync(
        string root,
        string main,
        GitReference branch,
        CancellationToken ct
    )
    {
        if (branch.WorktreePath is not { } path || RepositoryLayout.ProjectRelative(root, path) is not { } relative)
            return null;
        var worktree = RepositoryLayout.RequireCheckoutPath(root, relative);
        if (!RepositoryLayout.IsSamePath(main, worktree))
            await RepositoryLayout.RequireSameRepositoryAsync(_git, main, worktree, ct);
        RememberCheckout(main, branch.Name, worktree);
        return worktree;
    }

    private async Task<WorktreeChange[]> ReadWorktreeChangesAsync(string worktree, CancellationToken ct)
    {
        var output = await _git.RunCheckedAsync(
            worktree,
            ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
            ct
        );
        var tokens = output.Split('\0', StringSplitOptions.RemoveEmptyEntries);
        var changes = new List<WorktreeChange>();
        for (var index = 0; index < tokens.Length; index++)
        {
            var code = tokens[index][..2];
            var status = ChangeStatus(code);
            var path = tokens[index][3..];
            // 重命名与复制的下一项是原路径。The next token of a rename or copy is the original path.
            var originalPath = code.Contains('R') || code.Contains('C') ? tokens[++index] : null;
            var change = status is "untracked" or "conflicted"
                ? new RepositoryChange(path, status, null, status)
                : new RepositoryChange(path, status, ChangeColumnStatus(code[0]), ChangeColumnStatus(code[1]));
            changes.Add(new(change, code[0] == 'R' ? originalPath : null, code[1] == 'R' ? originalPath : null));
        }
        return changes.OrderBy(item => item.Change.Path, StringComparer.Ordinal).ToArray();
    }

    private sealed record WorktreeChange(RepositoryChange Change, string? StagedRenameFrom, string? UnstagedRenameFrom);

    public async Task<RepositoryBlob> ReadBlobAsync(
        string root,
        string repository,
        string reference,
        string path,
        CancellationToken ct
    )
    {
        if (path.Contains('\0') || SplitRelativePath(path).Length == 0)
            throw Invalid("A file path is required.");
        ct.ThrowIfCancellationRequested();
        var main = RepositoryLayout.MainPath(root, repository);
        using var objects = OpenObjectDatabase(main);
        if (objects is null)
            await RepositoryLayout.RequireWorktreeRootAsync(_git, main, ct);
        else
            RequireNativeRoot(main, objects);
        // cat-file 同时验证提交类型、文件大小和 blob ID。
        // Let cat-file verify the commit type and return the size and ID of the same blob.
        var commit = GitRefs.IsCommitId(reference)
            ? $"{reference}^{{commit}}"
            : (await _refs.ResolveAsync(main, reference, ct)).Commit;
        var metadata = await _git.RunCheckedAsync(
            main,
            ["cat-file", "-z", "--batch-check=%(objecttype) %(objectsize) %(objectname)"],
            new GitRunOptions { StandardInput = $"{commit}:{path}\0" },
            ct
        );
        if (metadata.TrimEnd('\r', '\n').Split(' ', 3) is not ["blob", var bytes, var blob])
            throw new AgwException(ErrorCodes.ResourceNotFound, $"File not found: {path}.");
        var size = long.Parse(bytes, CultureInfo.InvariantCulture);
        if (size > MaxBlobBytes)
            return new(null, size, false, true);
        var content =
            objects is null || objects.Refs[$"refs/replace/{blob}"] is not null
                ? await _git.RunCheckedAsync(main, ["cat-file", "blob", blob], ct)
                : ReadBlobContent(objects, new LibGit2Sharp.ObjectId(blob));
        return content.AsSpan(0, Math.Min(content.Length, 8000)).Contains('\0')
            ? new(null, size, true, false)
            : new(content, size, false, false);
    }

    private static LibGit2Sharp.Repository? OpenObjectDatabase(string worktree)
    {
        // libgit2 读取普通 SHA-1 仓库，扩展格式和关联工作树由系统 Git 处理。
        // Use libgit2 for ordinary SHA-1 repositories. System Git handles extended formats and linked worktrees.
        var configPath = Path.Combine(worktree, ".git", "config");
        if (!File.Exists(configPath))
            return null;
        using var config = LibGit2Sharp.Configuration.BuildFrom(configPath);
        return
            config.Get<int>("core.repositoryformatversion")?.Value == 0
            && config.Get<bool>("core.bare")?.Value == false
            && config.Get<string>("core.worktree") is null
            ? new LibGit2Sharp.Repository(worktree)
            : null;
    }

    private static void RequireNativeRoot(string worktree, LibGit2Sharp.Repository objects) =>
        RepositoryLayout.RequireWorktreeRoot(
            worktree,
            Path.TrimEndingDirectorySeparator(objects.Info.WorkingDirectory)
        );

    private static string ReadBlobContent(LibGit2Sharp.Repository objects, LibGit2Sharp.ObjectId id)
    {
        if (objects.Lookup(id, LibGit2Sharp.ObjectType.Blob) is not LibGit2Sharp.Blob entry)
            throw Conflict("The file or index changed. Reopen the diff to review it.");
        return entry.GetContentText(BlobEncoding);
    }

    private static string[] SplitRelativePath(string path)
    {
        var segments = path.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (segments.Any(part => part is "." or ".." || part.Contains('\\')) || path.StartsWith('/'))
            throw Invalid("Invalid repository path.");
        return segments;
    }

    private static RepositoryTreeEntry[] Sort(IEnumerable<RepositoryTreeEntry> entries) =>
        entries
            .OrderByDescending(entry => entry.IsDirectory)
            .ThenBy(entry => entry.Name, StringComparer.OrdinalIgnoreCase)
            .ThenBy(entry => entry.Name, StringComparer.Ordinal)
            .ToArray();

    private static string ChangeStatus(string code) =>
        code switch
        {
            "??" => "untracked",
            "DD" or "AA" => "conflicted",
            _ when code.Contains('U') => "conflicted",
            _ when code.Contains('D') => "deleted",
            _ when code.Contains('R') => "renamed",
            _ when code.Contains('A') => "added",
            _ => "modified",
        };

    private static string? ChangeColumnStatus(char status) =>
        status switch
        {
            ' ' => null,
            'A' => "added",
            'D' => "deleted",
            'R' => "renamed",
            _ => "modified",
        };

    private sealed record CheckoutChanges(string Checkout, RepositoryChange[] Files, bool Dirty);

    private async Task<CheckoutChanges> ReadCheckoutChangesAsync(string path, string relative, CancellationToken ct)
    {
        var files = (await ReadWorktreeChangesAsync(path, ct)).Select(item => item.Change).ToArray();
        var dirty = files.Length > 0;
        // 文件列表始终包含未跟踪文件，工作区状态遵循 Git 配置。
        // Always list untracked files, but respect Git's setting for the workspace dirty flag.
        if (dirty && files.All(file => file.Status == "untracked"))
        {
            var mode = await _git.RunCheckedAsync(
                path,
                ["config", "--default", "normal", "--get", "status.showUntrackedFiles"],
                ct
            );
            dirty = mode.Trim() != "no";
        }
        return new(relative, files, dirty);
    }

    private sealed record RepositoryRead(
        WorkspaceRepository Repository,
        RepositoryBranchList? Branches = null,
        CheckoutChanges? Changes = null
    );

    private async Task<RepositoryRead> ReadRepositoryAsync(
        string root,
        string name,
        bool snapshot,
        CancellationToken ct
    )
    {
        var relative = RepositoryLayout.HasRootRepository(root) ? "" : name;
        try
        {
            var path = await RepositoryLayout.MainPathAsync(_git, root, name, ct);
            RepositoryBranchList? branches = null;
            CheckoutChanges? changes = null;
            string defaultBranch;
            Status status;
            if (snapshot)
            {
                var changesTask = ReadCheckoutChangesAsync(path, relative, ct);
                var branchesTask = RepositoryHistory.ReadBranchesAsync(_git, _refs, root, path, ct);
                await Task.WhenAll(changesTask, branchesTask);
                branches = await branchesTask;
                defaultBranch = branches.DefaultBranch;
                changes = await changesTask;
                // 分支列表已包含上游计数。HEAD 未指向现有分支时由 Git 报告状态。
                // Branches include upstream counts. Ask Git for status on detached or unborn HEAD.
                var current = branches.Local.FirstOrDefault(branch => branch.Checkout == relative);
                status = current is null
                    ? await StatusAsync(path, ct)
                    : new(current.Name, changes.Dirty, current.Ahead, current.Behind);
            }
            else
            {
                var statusTask = StatusAsync(path, ct);
                var defaultTask = _refs.DefaultBranchAsync(path, ct);
                await Task.WhenAll(statusTask, defaultTask);
                status = await statusTask;
                defaultBranch = await defaultTask;
            }
            RememberCheckout(path, status.Branch, path);
            return new(
                new()
                {
                    Name = name,
                    Path = relative,
                    DefaultBranch = defaultBranch,
                    Branch = status.Branch,
                    Dirty = status.Dirty,
                    Ahead = status.Ahead,
                    Behind = status.Behind,
                },
                branches,
                changes
            );
        }
        catch (AgwException exception)
        {
            return new(
                new()
                {
                    Name = name,
                    Path = relative,
                    Error = exception.Message,
                }
            );
        }
    }

    private async Task<(FeatureRepository Repository, CheckoutChanges? Changes)> ReadWorktreeAsync(
        string root,
        string feature,
        string name,
        IReadOnlyDictionary<string, WorkspaceRepository> mains,
        RepositoryBranch? selected,
        CancellationToken ct
    )
    {
        var relative = RepositoryLayout.HasRootRepository(root)
            ? $"{RepositoryLayout.WorktreesDirectory}/{feature}"
            : $"{RepositoryLayout.WorktreesDirectory}/{feature}/{name}";
        try
        {
            if (!mains.TryGetValue(name, out var repository))
                throw new AgwException(ErrorCodes.ResourceNotFound, $"No readable root checkout named {name}.");
            var main = RepositoryLayout.RequireCheckoutPath(root, repository.Path);
            var path = await RepositoryLayout.WorktreePathAsync(_git, root, feature, name, main, ct);
            var countsTask = _git.RunCheckedAsync(
                path,
                [
                    "rev-list",
                    "--left-right",
                    "--count",
                    $"{GitRefs.LocalReferencePrefix}{repository.DefaultBranch}...HEAD",
                ],
                ct
            );
            CheckoutChanges? changes = null;
            Status status;
            if (selected?.Checkout == relative)
            {
                var changesTask = ReadCheckoutChangesAsync(path, relative, ct);
                await Task.WhenAll(changesTask, countsTask);
                changes = await changesTask;
                status = new(selected.Name, changes.Dirty, null, null);
            }
            else
            {
                var statusTask = StatusAsync(path, ct);
                await Task.WhenAll(statusTask, countsTask);
                status = await statusTask;
            }
            var counts = (await countsTask).Split('\t');
            RememberCheckout(main, status.Branch, path);
            return (
                new()
                {
                    Name = name,
                    Path = relative,
                    Branch = status.Branch,
                    Dirty = status.Dirty,
                    Behind = int.Parse(counts[0], CultureInfo.InvariantCulture),
                    Ahead = int.Parse(counts[1], CultureInfo.InvariantCulture),
                },
                changes
            );
        }
        catch (AgwException exception)
        {
            return (
                new()
                {
                    Name = name,
                    Path = relative,
                    Error = exception.Message,
                },
                null
            );
        }
    }

    private async Task<Status> StatusAsync(string path, CancellationToken ct)
    {
        var lines = (
            await _git.RunCheckedAsync(path, ["--no-optional-locks", "status", "--porcelain=v2", "--branch"], ct)
        ).Split('\n', StringSplitOptions.RemoveEmptyEntries);
        var head = lines.FirstOrDefault(line => line.StartsWith("# branch.head ", StringComparison.Ordinal))?[14..];
        var counts = lines
            .FirstOrDefault(line => line.StartsWith("# branch.ab ", StringComparison.Ordinal))
            ?[12..].Split(' ');
        return new(
            head is null or "(detached)" ? "" : head,
            lines.Any(line => !line.StartsWith('#')),
            counts == null ? null : int.Parse(counts[0][1..], CultureInfo.InvariantCulture),
            counts == null ? null : int.Parse(counts[1][1..], CultureInfo.InvariantCulture)
        );
    }

    private static async Task EnsureIgnoreAsync(string root, CancellationToken ct)
    {
        var path = RepositoryLayout.SafePath(root, ".gitignore");
        var text = File.Exists(path) ? await File.ReadAllTextAsync(path, ct) : "";
        const string rule = "/.worktrees/";
        if (!text.Split('\n').Any(line => line.TrimEnd('\r') == rule))
            await File.AppendAllTextAsync(
                path,
                (text.Length > 0 && !text.EndsWith('\n') ? "\n" : "") + rule + "\n",
                ct
            );
    }

    /// <summary>
    /// 只接受远程 URL，返回从中推导的仓库名。Accepts only remote URLs and returns the repository name derived from it.
    /// </summary>
    internal static string ValidateUrl(string url)
    {
        url = url.Trim();
        string path;
        // 禁止本地路径及 Git 外部传输，保留远程仓库的标准认证。Reject local paths and Git external transports; keep normal remote authentication.
        if (Uri.TryCreate(url, UriKind.Absolute, out var uri) && uri.Scheme is "https" or "ssh" or "git")
        {
            if (!string.IsNullOrEmpty(uri.Fragment) || (uri.Scheme == "https" && !string.IsNullOrEmpty(uri.UserInfo)))
                throw Invalid("Remove credentials and fragments from the repository URL.");
            path = uri.AbsolutePath;
        }
        else if (ScpLikeUrl().Match(url) is { Success: true } match)
            path = match.Groups["path"].Value;
        else
            throw Invalid("Use an HTTPS, SSH (ssh:// or user@host:path) or Git repository URL.");
        var name = path.TrimEnd('/').Split('/')[^1];
        return name.EndsWith(".git", StringComparison.OrdinalIgnoreCase) ? name[..^4] : name;
    }

    private static AgwException Invalid(string message) => new(ErrorCodes.InvalidParam, message);

    private static AgwException Conflict(string message) => new(ErrorCodes.RepositoryStateConflict, message);

    [GeneratedRegex(@"^[A-Za-z0-9._-]+@[A-Za-z0-9][A-Za-z0-9.-]*:(?<path>[A-Za-z0-9._~][A-Za-z0-9._~/-]*)$")]
    private static partial Regex ScpLikeUrl();

    private sealed record Status(string Branch, bool Dirty, int? Ahead, int? Behind);
}
