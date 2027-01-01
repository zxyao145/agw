using System.Text.RegularExpressions;
using Agw.Files.Infrastructure.Storage;
using Agw.Shared.Exceptions;

namespace Agw.Files.Infrastructure.Git;

public static partial class RepositoryLayout
{
    public const string WorktreesDirectory = ".worktrees";

    private static readonly StringComparison PathComparison = OperatingSystem.IsWindows()
        ? StringComparison.OrdinalIgnoreCase
        : StringComparison.Ordinal;

    public static string SafePath(string root, string relative)
    {
        var path = Path.GetFullPath(root);
        if (relative.Length == 0)
            return path;
        foreach (var part in relative.Split('/'))
        {
            if (part is "" or "." or ".." || part.Contains('\\') || Path.IsPathRooted(part))
                throw new AgwException(ErrorCodes.InvalidParam, "Invalid workspace path.");
            path = Path.Combine(path, part);
            if (IsReparsePoint(path))
                throw new AgwException(
                    ErrorCodes.InvalidParam,
                    "Repository workspace paths must not contain symbolic links."
                );
        }
        return path;
    }

    public static bool HasRootRepository(string root) =>
        Directory.Exists(Path.Combine(root, ".git")) || File.Exists(Path.Combine(root, ".git"));

    public static string RootRepositoryName(string root) => new DirectoryInfo(root).Name;

    public static string MainRelativePath(string root, string name)
    {
        if (HasRootRepository(root))
        {
            if (name != RootRepositoryName(root))
                throw new AgwException(ErrorCodes.ResourceNotFound, $"No root checkout named {name}.");
            return "";
        }
        ValidateName(name);
        return name;
    }

    public static string WorktreeRelativePath(string root, string feature, string name)
    {
        ValidateName(feature);
        return MainRelativePath(root, name).Length == 0
            ? $"{WorktreesDirectory}/{feature}"
            : $"{WorktreesDirectory}/{feature}/{name}";
    }

    public static async Task<string> MainPathAsync(GitCli git, string root, string name, CancellationToken ct)
    {
        var path = MainPath(root, name);
        await RequireWorktreeRootAsync(git, path, ct);
        return path;
    }

    internal static string MainPath(string root, string name)
    {
        var relative = MainRelativePath(root, name);
        var path = SafePath(root, relative);
        var gitDirectory = SafePath(path, ".git");
        if (!IsDirectory(gitDirectory) && !(relative.Length == 0 && File.Exists(gitDirectory)))
            throw new AgwException(ErrorCodes.ResourceNotFound, $"No root checkout named {name}.");
        return path;
    }

    internal static async Task<string?> ResolveMainRevisionAsync(
        GitCli git,
        string main,
        string? commit,
        CancellationToken ct
    )
    {
        string[] revision = commit is null ? ["--symbolic-full-name", "HEAD"] : [$"{commit}^{{commit}}"];
        var result = await git.RunAsync(main, ["rev-parse", "--show-toplevel", "--verify", "--quiet", .. revision], ct);
        if (!result.IsSuccess && result.ExitCode != 1)
            throw GitCli.CommandFailure("rev-parse", result);
        // 从末尾读取 ref，保留路径中的换行。Read the ref from the end to preserve newlines in paths.
        var output = result.StandardOutput.TrimEnd('\r', '\n');
        var separator = result.IsSuccess ? output.LastIndexOf('\n') : -1;
        RequireWorktreeRoot(main, separator < 0 ? output : output[..separator].TrimEnd('\r'));
        return separator < 0 ? null : output[(separator + 1)..];
    }

    public static async Task<string> WorktreePathAsync(
        GitCli git,
        string root,
        string feature,
        string name,
        CancellationToken ct
    )
    {
        var main = await MainPathAsync(git, root, name, ct);
        return await WorktreePathAsync(git, root, feature, name, main, ct);
    }

    internal static async Task<string> WorktreePathAsync(
        GitCli git,
        string root,
        string feature,
        string name,
        string main,
        CancellationToken ct
    )
    {
        var path = SafePath(root, WorktreeRelativePath(root, feature, name));
        if (!File.Exists(SafePath(path, ".git")))
            throw new AgwException(ErrorCodes.ResourceNotFound, $"No worktree for {name} in feature {feature}.");
        await RequireSameRepositoryAsync(git, main, path, ct);
        return path;
    }

    public static async Task RequireSameRepositoryAsync(GitCli git, string main, string worktree, CancellationToken ct)
    {
        if (main.Equals(worktree, PathComparison))
        {
            await RequireWorktreeRootAsync(git, worktree, ct);
            return;
        }
        string[] arguments = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
        var root = RequireWorktreeRootAsync(git, worktree, ct);
        var linkedDirectory = RunGitAsync(git, worktree, arguments, ct);
        var mainDirectory = RunGitAsync(git, main, arguments, ct);
        await Task.WhenAll(root, linkedDirectory, mainDirectory);
        var common = await linkedDirectory;
        var mainCommon = await mainDirectory;
        var commonPath = PhysicalPaths.ResolveContent(Path.GetFullPath(common));
        if (!commonPath.Equals(PhysicalPaths.ResolveContent(Path.GetFullPath(mainCommon)), PathComparison))
            throw new AgwException(
                ErrorCodes.RepositoryStateConflict,
                $"The worktree at {worktree} does not belong to the root checkout at {main}."
            );
    }

    internal static async Task<string?> ReadLinkedBranchAsync(
        GitCli git,
        string main,
        string worktree,
        CancellationToken ct
    )
    {
        var result = await git.RunAsync(
            worktree,
            [
                "rev-parse",
                "--path-format=absolute",
                "--show-toplevel",
                "--git-common-dir",
                "--verify",
                "--quiet",
                "--symbolic-full-name",
                "HEAD",
            ],
            ct
        );
        if (result.ExitCode == 1)
            return null;
        if (!result.IsSuccess)
            throw GitCli.CommandFailure("rev-parse", result);
        var checkout = result.StandardOutput.TrimEnd('\r', '\n');
        // 核对完整路径，路径本身可能含有换行。Match the full paths, which may contain newlines.
        var root = PhysicalPaths.ResolveContent(worktree);
        var common = PhysicalPaths.ResolveContent(Path.Combine(main, ".git"));
        var paths = $"{root}\n{common}\n".Replace(Path.DirectorySeparatorChar, '/');
        if (!checkout.StartsWith(paths, PathComparison))
            return null;
        var reference = checkout[paths.Length..];
        return reference.StartsWith(GitRefs.LocalReferencePrefix, StringComparison.Ordinal)
            ? reference[GitRefs.LocalReferencePrefix.Length..]
            : null;
    }

    public static async Task RequireWorktreeRootAsync(GitCli git, string path, CancellationToken ct)
    {
        var topLevel = await RunGitAsync(git, path, ["rev-parse", "--show-toplevel"], ct);
        RequireWorktreeRoot(path, topLevel);
    }

    internal static void RequireWorktreeRoot(string path, string topLevel)
    {
        if (!Path.GetFullPath(topLevel).Equals(PhysicalPaths.ResolveContent(Path.GetFullPath(path)), PathComparison))
            throw new AgwException(
                ErrorCodes.RepositoryStateConflict,
                "Repository root does not match its managed path."
            );
    }

    public static string RequireCheckoutPath(string root, string relative)
    {
        var path = SafePath(root, relative);
        if (!Directory.Exists(path))
            throw new AgwException(ErrorCodes.RepositoryStateConflict, $"The checkout directory is missing: {path}.");
        return path;
    }

    public static Task<FilePathLease> AcquireWorktreesLockAsync(
        FilePathLocks locks,
        string root,
        CancellationToken ct
    ) => locks.AcquireEntryAsync(SafePath(root, WorktreesDirectory), ct);

    public static bool IsDirectory(string path) =>
        Directory.Exists(path) && !File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint);

    internal static bool IsSamePath(string left, string right) =>
        Path.GetFullPath(left).Equals(Path.GetFullPath(right), PathComparison);

    internal static async Task RequireCleanAsync(GitCli git, string path, CancellationToken ct)
    {
        var changes = await git.RunCheckedAsync(
            path,
            ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"],
            ct
        );
        if (changes.Length > 0)
            throw new AgwException(
                ErrorCodes.RepositoryStateConflict,
                $"Commit or stash local changes before continuing: {path}."
            );
        await RequireNoOperationInProgressAsync(git, path, ct);
    }

    internal static async Task RequireNoOperationInProgressAsync(GitCli git, string path, CancellationToken ct)
    {
        foreach (
            var marker in new[] { "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply" }
        )
            if (await HasGitPathAsync(git, path, marker, ct))
                throw new AgwException(
                    ErrorCodes.RepositoryStateConflict,
                    $"Finish the current Git operation before continuing: {path}."
                );
    }

    internal static async Task RequireRemovableWorktreeAsync(
        GitCli git,
        string worktree,
        bool discardChanges,
        CancellationToken ct
    )
    {
        if (!discardChanges)
            await RequireCleanAsync(git, worktree, ct);
        if (await HasGitPathAsync(git, worktree, "locked", ct))
            throw new AgwException(
                ErrorCodes.RepositoryStateConflict,
                $"Unlock this worktree before removing it: {worktree}."
            );
        var submodules = await git.RunCheckedAsync(
            worktree,
            ["submodule", "foreach", "--quiet", "echo initialized"],
            ct
        );
        if (submodules.Trim().Length > 0)
            throw new AgwException(
                ErrorCodes.RepositoryStateConflict,
                $"Deinitialize submodules before deleting this worktree: {worktree}."
            );
    }

    internal static async Task RemoveWorktreeDirectoryAsync(
        GitCli git,
        string root,
        string main,
        string worktree,
        CancellationToken ct
    )
    {
        await git.RunCheckedAsync(main, ["worktree", "remove", "--", worktree], ct);
        var parent = Path.GetDirectoryName(worktree)!;
        var features = Path.Combine(PhysicalPaths.ResolveContent(root), WorktreesDirectory);
        if (
            Path.GetDirectoryName(parent) is { } ancestor
            && IsSamePath(ancestor, features)
            && Directory.Exists(parent)
            && !Directory.EnumerateFileSystemEntries(parent).Any()
        )
            Directory.Delete(parent);
    }

    public static string[] ListDirectories(string path) =>
        !Directory.Exists(path)
            ? []
            : new DirectoryInfo(path)
                .EnumerateDirectories()
                .Where(item => !item.Attributes.HasFlag(FileAttributes.ReparsePoint) && !item.Name.StartsWith('.'))
                .Select(item => item.Name)
                .Order(StringComparer.Ordinal)
                .ToArray();

    public static void ValidateName(string name)
    {
        if (!ValidName().IsMatch(name) || name.EndsWith('.') || name.Contains(".."))
            throw new AgwException(
                ErrorCodes.InvalidParam,
                "Use a name of 1–100 letters, digits, dots, underscores or hyphens, starting with a letter or digit."
            );
    }

    public static string? ProjectRelative(string root, string absolutePath)
    {
        var projectRoot = PhysicalPaths.ResolveEntry(Path.TrimEndingDirectorySeparator(Path.GetFullPath(root)));
        var path = Path.GetFullPath(absolutePath);
        var relative = Path.GetRelativePath(projectRoot, path);
        var separator = Path.DirectorySeparatorChar;
        if (
            Path.IsPathRooted(relative)
            || relative.Equals("..", PathComparison)
            || relative.StartsWith($"..{separator}", PathComparison)
            || relative.StartsWith($"..{Path.AltDirectorySeparatorChar}", PathComparison)
        )
            return null;

        if (!Path.GetFullPath(relative, projectRoot).Equals(path, PathComparison))
            return null;
        if (relative == ".")
            relative = "";
        var current = projectRoot;
        if (IsReparsePoint(current))
            return null;

        foreach (
            var part in relative.Split(
                [Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar],
                StringSplitOptions.RemoveEmptyEntries
            )
        )
        {
            current = Path.Combine(current, part);
            if (IsReparsePoint(current))
                return null;
        }
        return relative.Replace(Path.DirectorySeparatorChar, '/').Replace(Path.AltDirectorySeparatorChar, '/');
    }

    private static bool IsReparsePoint(string path)
    {
        var attributes = new DirectoryInfo(path).Attributes;
        return attributes != (FileAttributes)(-1) && attributes.HasFlag(FileAttributes.ReparsePoint);
    }

    public static async Task<bool> HasGitPathAsync(GitCli git, string path, string name, CancellationToken ct)
    {
        var fullPath = Path.GetFullPath(await RunGitAsync(git, path, ["rev-parse", "--git-path", name], ct), path);
        return File.Exists(fullPath) || Directory.Exists(fullPath);
    }

    private static async Task<string> RunGitAsync(
        GitCli git,
        string directory,
        IReadOnlyList<string> arguments,
        CancellationToken ct
    ) => (await git.RunCheckedAsync(directory, arguments, ct)).TrimEnd('\r', '\n');

    [GeneratedRegex(@"^[\p{L}\p{N}][\p{L}\p{N}._-]{0,99}$")]
    private static partial Regex ValidName();
}
