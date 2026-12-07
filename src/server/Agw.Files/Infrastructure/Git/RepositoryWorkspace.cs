using System.Globalization;
using System.Text.RegularExpressions;
using Agw.Files.Abstracts;
using Agw.Files.Infrastructure.Storage;
using Agw.Shared.Exceptions;

namespace Agw.Files.Infrastructure.Git;

public sealed partial class RepositoryWorkspace : IRepositoryWorkspace
{
    private const long MaxBlobBytes = 2 * 1024 * 1024;
    private static readonly StringComparer PathComparer = OperatingSystem.IsWindows()
        ? StringComparer.OrdinalIgnoreCase
        : StringComparer.Ordinal;
    private readonly FilePathLocks _locks;
    private readonly GitCli _git;
    private readonly GitRefs _refs;

    public RepositoryWorkspace(FilePathLocks locks, GitCli git, GitRefs refs)
    {
        _locks = locks;
        _git = git;
        _refs = refs;
    }

    public async Task<RepositoryWorkspaceState> ReadAsync(string root, CancellationToken ct)
    {
        var single = RepositoryLayout.HasRootRepository(root);
        var names = single
            ? [RepositoryLayout.RootRepositoryName(root)]
            : RepositoryLayout
                .ListDirectories(root)
                .Where(name => RepositoryLayout.IsDirectory(Path.Combine(root, name, ".git")))
                .ToArray();
        var repositories = await Task.WhenAll(names.Select(name => ReadRepositoryAsync(root, name, ct)));
        var defaults = repositories
            .Where(repo => repo.Error == null)
            .ToDictionary(repo => repo.Name, repo => repo.DefaultBranch);
        var features = new List<WorkspaceFeature>();
        foreach (
            var feature in RepositoryLayout.ListDirectories(
                RepositoryLayout.SafePath(root, RepositoryLayout.WorktreesDirectory)
            )
        )
        {
            var entries = (
                single
                    ? names
                    : RepositoryLayout.ListDirectories(Path.Combine(root, RepositoryLayout.WorktreesDirectory, feature))
            ).Select(name => ReadWorktreeAsync(root, feature, name, defaults, ct));
            features.Add(new(feature, await Task.WhenAll(entries)));
        }
        return new(repositories, features.ToArray());
    }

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
            await RequireRemovableWorktreeAsync(worktree, discardChanges, ct);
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
            await RequireRemovableWorktreeAsync(worktree, discardChanges, ct);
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
        await RequireRemovableWorktreeAsync(worktree, discardChanges: false, lease.Token);
        await _git.RunCheckedAsync(main, ["worktree", "remove", "--", worktree], lease.Token);

        var parent = Path.GetDirectoryName(worktree)!;
        var features = Path.Combine(Path.GetFullPath(root), RepositoryLayout.WorktreesDirectory);
        if (
            PathComparer.Equals(Path.GetDirectoryName(parent), features)
            && Directory.Exists(parent)
            && !Directory.EnumerateFileSystemEntries(parent).Any()
        )
            Directory.Delete(parent);
    }

    private async Task RequireRemovableWorktreeAsync(string worktree, bool discardChanges, CancellationToken ct)
    {
        if (!discardChanges)
        {
            await RequireCleanAsync(worktree, ct);
            var changes = await _git.RunCheckedAsync(
                worktree,
                [
                    "--no-optional-locks",
                    "status",
                    "--porcelain=v1",
                    "--untracked-files=all",
                    "--ignore-submodules=none",
                ],
                ct
            );
            if (changes.Length > 0)
                throw Conflict($"Commit or stash local changes before deleting this worktree: {worktree}.");
        }
        if (await RepositoryLayout.HasGitPathAsync(_git, worktree, "locked", ct))
            throw Conflict($"Unlock this worktree before removing it: {worktree}.");
        var submodules = (
            await _git.RunCheckedAsync(worktree, ["submodule", "foreach", "--quiet", "echo initialized"], ct)
        ).Trim();
        if (submodules.Length > 0)
            throw Conflict($"Deinitialize submodules before deleting this worktree: {worktree}.");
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
        await RequireCleanAsync(worktree, ct);
        await _git.RunCheckedAsync(
            worktree,
            ["check-ref-format", "--branch", branch],
            new GitRunOptions { FailureErrorCode = ErrorCodes.InvalidParam },
            ct
        );
        await _git.RunCheckedAsync(worktree, createBranch ? ["switch", "-c", branch] : ["switch", branch], ct);
    }

    public async Task RestoreDefaultBranchAsync(string root, string repository, CancellationToken ct)
    {
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, ct);
        await RequireCleanAsync(main, ct);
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
        var segments = SplitRelativePath(path);
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, ct);
        var resolved = await _refs.ResolveAsync(main, reference, ct);
        var checkout =
            resolved.Kind == GitReferenceKind.LocalBranch
                ? await _refs.ReadCheckoutAsync(root, main, resolved.Name, ct)
                : null;
        if (checkout is { RelativePath: not null, CheckedOutOutsideProject: false })
        {
            var directory = RepositoryLayout.SafePath(
                RepositoryLayout.SafePath(root, checkout.RelativePath),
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
            return new(checkout.RelativePath, Sort(entries));
        }
        var result = await _git.RunCheckedAsync(
            main,
            segments.Length == 0
                ? ["ls-tree", "-z", resolved.Commit]
                : ["--literal-pathspecs", "ls-tree", "-z", resolved.Commit, "--", $"{string.Join('/', segments)}/"],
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
        if (resolved.Kind != GitReferenceKind.LocalBranch)
            return [];
        var checkout = await _refs.ReadCheckoutAsync(root, main, resolved.Name, ct);
        if (checkout is not { RelativePath: not null, CheckedOutOutsideProject: false })
            return [];
        var worktree = RepositoryLayout.RequireCheckoutPath(root, checkout.RelativePath);
        await RepositoryLayout.RequireSameRepositoryAsync(_git, main, worktree, ct);
        var output = await _git.RunCheckedAsync(
            worktree,
            ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
            ct
        );
        var tokens = output.Split('\0', StringSplitOptions.RemoveEmptyEntries);
        var changes = new List<RepositoryChange>();
        for (var index = 0; index < tokens.Length; index++)
        {
            var code = tokens[index][..2];
            changes.Add(new(tokens[index][3..], ChangeStatus(code)));
            // 重命名与复制的下一项是原路径。The next token of a rename or copy is the original path.
            if (code[0] is 'R' or 'C')
                index++;
        }
        return changes.OrderBy(change => change.Path, StringComparer.Ordinal).ToArray();
    }

    public async Task<RepositoryBlob> ReadBlobAsync(
        string root,
        string repository,
        string reference,
        string path,
        CancellationToken ct
    )
    {
        if (SplitRelativePath(path).Length == 0)
            throw Invalid("A file path is required.");
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, ct);
        var resolved = await _refs.ResolveAsync(main, reference, ct);
        var objectName = $"{resolved.Commit}:{path}";
        var type = await _git.RunAsync(main, ["cat-file", "-t", objectName], ct);
        if (!type.IsSuccess || type.StandardOutput.Trim() != "blob")
            throw new AgwException(ErrorCodes.ResourceNotFound, $"File not found: {path}.");
        var size = long.Parse(
            (await _git.RunCheckedAsync(main, ["cat-file", "-s", objectName], ct)).Trim(),
            CultureInfo.InvariantCulture
        );
        if (size > MaxBlobBytes)
            return new(null, size, false, true);
        var content = (await _git.RunAsync(main, ["cat-file", "blob", objectName], ct)).StandardOutput;
        return content.AsSpan(0, Math.Min(content.Length, 8000)).Contains('\0')
            ? new(null, size, true, false)
            : new(content, size, false, false);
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

    private async Task<WorkspaceRepository> ReadRepositoryAsync(string root, string name, CancellationToken ct)
    {
        var relative = RepositoryLayout.HasRootRepository(root) ? "" : name;
        try
        {
            var path = await RepositoryLayout.MainPathAsync(_git, root, name, ct);
            var status = await StatusAsync(path, ct);
            return new()
            {
                Name = name,
                Path = relative,
                DefaultBranch = await _refs.DefaultBranchAsync(path, ct),
                Branch = status.Branch,
                Dirty = status.Dirty,
                Ahead = status.Ahead,
                Behind = status.Behind,
            };
        }
        catch (AgwException exception)
        {
            return new()
            {
                Name = name,
                Path = relative,
                Error = exception.Message,
            };
        }
    }

    private async Task<FeatureRepository> ReadWorktreeAsync(
        string root,
        string feature,
        string name,
        IReadOnlyDictionary<string, string> defaults,
        CancellationToken ct
    )
    {
        var relative = RepositoryLayout.HasRootRepository(root)
            ? $"{RepositoryLayout.WorktreesDirectory}/{feature}"
            : $"{RepositoryLayout.WorktreesDirectory}/{feature}/{name}";
        try
        {
            if (!defaults.TryGetValue(name, out var defaultBranch))
                throw new AgwException(ErrorCodes.ResourceNotFound, $"No readable root checkout named {name}.");
            var path = await RepositoryLayout.WorktreePathAsync(_git, root, feature, name, ct);
            var status = await StatusAsync(path, ct);
            var counts = (
                await _git.RunCheckedAsync(
                    path,
                    ["rev-list", "--left-right", "--count", $"{GitRefs.LocalReferencePrefix}{defaultBranch}...HEAD"],
                    ct
                )
            ).Split('\t');
            return new()
            {
                Name = name,
                Path = relative,
                Branch = status.Branch,
                Dirty = status.Dirty,
                Behind = int.Parse(counts[0], CultureInfo.InvariantCulture),
                Ahead = int.Parse(counts[1], CultureInfo.InvariantCulture),
            };
        }
        catch (AgwException exception)
        {
            return new()
            {
                Name = name,
                Path = relative,
                Error = exception.Message,
            };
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

    private async Task RequireCleanAsync(string path, CancellationToken ct)
    {
        if ((await StatusAsync(path, ct)).Dirty)
            throw Conflict($"Commit or stash local changes before continuing: {path}.");
        foreach (
            var marker in new[] { "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply" }
        )
            if (await RepositoryLayout.HasGitPathAsync(_git, path, marker, ct))
                throw Conflict($"Finish the current Git operation before continuing: {path}.");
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
    private static string ValidateUrl(string url)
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
