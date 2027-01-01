using System.Collections.Concurrent;
using Agw.Files.Abstracts;
using Agw.Files.Abstracts.Dtos;
using Agw.Shared.Utils;
using CliWrap;
using CliWrap.Buffered;
using Microsoft.Extensions.Logging;

namespace Agw.Files.Infrastructure.Git;

public class GitCommandService : IGitCommandService
{
    private const string NotInRepository = "File is not in a git repository";

    /// <summary>
    /// `git rev-parse --verify --quiet` 在对象不存在时的退出码。The exit code of `git rev-parse --verify --quiet` for
    /// a missing object.
    /// </summary>
    private const int MissingObjectExitCode = 1;

    private static readonly ConcurrentDictionary<string, SemaphoreSlim> IndexMutationLocks = new(
        OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal
    );

    private readonly ILogger<GitCommandService> _logger;
    private readonly GitCli _git;

    public GitCommandService(ILogger<GitCommandService> logger)
        : this(logger, new GitCli()) { }

    public GitCommandService(ILogger<GitCommandService> logger, GitCli git)
    {
        _logger = logger;
        _git = git;
    }

    public async Task<GitChangedFiles?> GetChangedFilesAsync(
        string directory,
        CancellationToken cancellationToken = default
    )
    {
        var gitDirectory = FindGitDirectory(directory);
        if (gitDirectory == null)
        {
            return null;
        }

        try
        {
            var result = await RunGitAsync(
                gitDirectory,
                ["--no-optional-locks", "status", "--porcelain"],
                cancellationToken
            );

            if (result.ExitCode != 0)
            {
                return null;
            }

            var fileStatuses = new Dictionary<string, GitFileStatus>(StringComparer.OrdinalIgnoreCase);
            var deletedFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var lines = result.StandardOutput.Split('\n', StringSplitOptions.RemoveEmptyEntries);

            foreach (var line in lines)
            {
                if (line.Length < 3)
                    continue;

                var statusCode = line.Substring(0, 2);
                var filename = line.Substring(3).Trim().Trim('"');
                var fullPath = Path.GetFullPath(Path.Combine(gitDirectory, filename));

                GitFileStatus status;
                if (statusCode == "??")
                {
                    status = new GitFileStatus(null, "untracked");
                }
                else
                {
                    status = new GitFileStatus(MapStatus(statusCode[0]), MapStatus(statusCode[1]));
                }

                if (status.StagedStatus == "deleted" || status.UnstagedStatus == "deleted")
                {
                    deletedFiles.Add(fullPath);
                }

                fileStatuses[fullPath] = status;
            }

            return new GitChangedFiles(fileStatuses, deletedFiles);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Failed to get changed files from git");
            return null;
        }
    }

    public async Task<GitDiffResult> GetDiffAsync(
        string filePath,
        CancellationToken cancellationToken = default,
        GitDiffScope scope = GitDiffScope.All
    )
    {
        var gitDirectory = FindGitDirectory(filePath);
        if (gitDirectory == null)
        {
            return new GitDiffResult(false, string.Empty, NotInRepository);
        }

        string[] diffArguments = scope switch
        {
            GitDiffScope.Staged => ["--cached", "HEAD"],
            GitDiffScope.Unstaged => [],
            _ => ["HEAD"],
        };
        var diffResult = await _git.RunAsync(
            gitDirectory,
            ["--literal-pathspecs", "diff", .. diffArguments, "--", filePath],
            cancellationToken
        );
        if (diffResult.ExitCode != 0 && !string.IsNullOrEmpty(diffResult.StandardError))
        {
            return new GitDiffResult(false, string.Empty, diffResult.StandardError);
        }

        if (!string.IsNullOrWhiteSpace(diffResult.StandardOutput))
        {
            return new GitDiffResult(true, diffResult.StandardOutput, null);
        }

        if (scope == GitDiffScope.Unstaged)
        {
            var untrackedDiff = await GetUntrackedDiffAsync(gitDirectory, filePath, cancellationToken);
            if (untrackedDiff != null)
            {
                return untrackedDiff;
            }
        }

        return new GitDiffResult(true, string.Empty, null);
    }

    public async Task<GitBlobResult> ReadBlobAsync(
        string filePath,
        GitBlobSource source,
        CancellationToken cancellationToken = default
    )
    {
        var gitDirectory = FindGitDirectory(filePath);
        if (gitDirectory == null)
        {
            return new GitBlobResult(false, null, NotInRepository);
        }

        // 相对路径以 FindGitDirectory 的结果为基准，与 ResetFileAsync 相同。The relative path is based on
        // FindGitDirectory, as in ResetFileAsync.
        var relativePath = Path.GetRelativePath(gitDirectory, filePath).Replace("\\", "/");
        var objectName = source == GitBlobSource.Head ? $"HEAD:{relativePath}" : $":0:{relativePath}";
        // cat-file 在一次查询中区分缺失和空文件，-z 允许路径包含换行。
        // One cat-file query distinguishes missing and empty files. With -z, paths can contain newlines.
        var result = await _git.RunAsync(
            gitDirectory,
            ["cat-file", "-z", "--batch=%(objecttype)"],
            new GitRunOptions { StandardInput = objectName + "\0" },
            cancellationToken
        );
        if (!result.IsSuccess)
            return new GitBlobResult(false, null, result.StandardError);
        var output = result.StandardOutput;
        if (output == $"{objectName} missing\n")
            return new GitBlobResult(true, null, null);
        const string header = "blob\n";
        return output.StartsWith(header, StringComparison.Ordinal) && output.EndsWith('\n')
            ? new GitBlobResult(true, output[header.Length..^1], null)
            : new GitBlobResult(false, null, "Expected a Git blob.");
    }

    private static string? MapStatus(char statusCode) =>
        statusCode switch
        {
            ' ' => null,
            'A' => "added",
            'D' => "deleted",
            '?' => "untracked",
            _ => "modified",
        };

    private async Task<GitDiffResult?> GetUntrackedDiffAsync(
        string gitDirectory,
        string filePath,
        CancellationToken cancellationToken
    )
    {
        var untrackedResult = await _git.RunAsync(
            gitDirectory,
            ["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "--", filePath],
            cancellationToken
        );
        if (untrackedResult.ExitCode != 0 || string.IsNullOrWhiteSpace(untrackedResult.StandardOutput))
        {
            return null;
        }

        var diffResult = await _git.RunAsync(
            gitDirectory,
            ["--literal-pathspecs", "diff", "--no-index", "--", "-", filePath],
            new GitRunOptions { StandardInput = "" },
            cancellationToken
        );
        return diffResult.ExitCode is 0 or 1
            ? new GitDiffResult(true, diffResult.StandardOutput, null)
            : new GitDiffResult(false, string.Empty, diffResult.StandardError);
    }

    public async Task<GitResetResult> ResetFileAsync(string filePath, CancellationToken cancellationToken = default)
    {
        var gitDirectory = FindGitDirectory(filePath);
        if (gitDirectory == null)
        {
            return new GitResetResult(false, "File is not in a git repository", null, true);
        }

        var relativePath = Path.GetRelativePath(gitDirectory, filePath).Replace("\\", "/");
        var statusResult = await RunGitAsync(
            gitDirectory,
            ["status", "--porcelain", "--", relativePath],
            cancellationToken
        );
        if (statusResult.ExitCode != 0)
        {
            return new GitResetResult(false, "Failed to check git status", statusResult.StandardError, true);
        }

        if (string.IsNullOrWhiteSpace(statusResult.StandardOutput))
        {
            return new GitResetResult(false, "File has no modifications to reset", null, true);
        }

        // 未跟踪或新暂存的文件在 HEAD 中没有可恢复的版本。An untracked or newly staged file has no HEAD version
        // to restore.
        var headResult = await RunGitAsync(
            gitDirectory,
            ["rev-parse", "--verify", "--quiet", $"HEAD:{relativePath}"],
            cancellationToken
        );
        if (headResult.ExitCode == MissingObjectExitCode)
        {
            return new GitResetResult(false, "File does not exist in HEAD", null, true);
        }

        if (headResult.ExitCode != 0)
        {
            return new GitResetResult(false, "Failed to check HEAD", headResult.StandardError, false);
        }

        var resetResult = await RunGitAsync(gitDirectory, ["checkout", "HEAD", "--", relativePath], cancellationToken);
        if (resetResult.ExitCode != 0)
        {
            return new GitResetResult(false, "Git reset failed", resetResult.StandardError, false);
        }

        return new GitResetResult(true, "File reset successfully", null, false);
    }

    public async Task<GitIndexResult> SetStagedAsync(
        string path,
        bool staged,
        CancellationToken cancellationToken = default
    )
    {
        var gitDirectory = FindGitDirectory(path);
        if (gitDirectory == null)
        {
            return new GitIndexResult(false, "Path is not in a git repository", null, true);
        }

        var indexMutationLock = IndexMutationLocks.GetOrAdd(
            Path.GetFullPath(gitDirectory),
            static _ => new SemaphoreSlim(1, 1)
        );
        await indexMutationLock.WaitAsync(cancellationToken);
        try
        {
            var relativePath = Path.GetRelativePath(gitDirectory, path).Replace("\\", "/");
            var statusResult = await RunGitAsync(
                gitDirectory,
                ["status", "--porcelain", "--", relativePath],
                cancellationToken
            );
            if (statusResult.ExitCode != 0)
            {
                return new GitIndexResult(false, "Failed to check git status", statusResult.StandardError, false);
            }

            if (string.IsNullOrWhiteSpace(statusResult.StandardOutput))
            {
                return new GitIndexResult(
                    false,
                    staged ? "Path has no changes to stage" : "Path has no staged changes to unstage",
                    null,
                    true
                );
            }

            if (!staged && !HasStagedChanges(statusResult.StandardOutput))
            {
                return new GitIndexResult(false, "Path has no staged changes to unstage", null, true);
            }

            IReadOnlyCollection<string> arguments = staged
                ? ["add", "--", relativePath]
                : ["restore", "--staged", "--", relativePath];
            var result = await RunGitAsync(gitDirectory, arguments, cancellationToken);
            if (result.ExitCode != 0)
            {
                return new GitIndexResult(
                    false,
                    staged ? "Failed to stage changes" : "Failed to unstage changes",
                    result.StandardError,
                    IsPathspecError(result.StandardError)
                );
            }

            return new GitIndexResult(
                true,
                staged ? "Changes staged successfully" : "Changes unstaged successfully",
                null,
                false
            );
        }
        finally
        {
            indexMutationLock.Release();
        }
    }

    private static bool HasStagedChanges(string porcelainOutput)
    {
        return porcelainOutput
            .Split('\n', StringSplitOptions.RemoveEmptyEntries)
            .Any(line => line.Length >= 2 && line[0] is not ' ' and not '?');
    }

    private static bool IsPathspecError(string standardError)
    {
        return standardError.Contains("pathspec", StringComparison.OrdinalIgnoreCase)
            && standardError.Contains("did not match", StringComparison.OrdinalIgnoreCase);
    }

    public async Task<GitCloneResult> CloneRepositoryAsync(
        string gitAddress,
        string workingDirectory,
        CancellationToken cancellationToken = default
    )
    {
        var dirFullInfo = PathUtil.ExpandTilde(workingDirectory);
        if (!Directory.Exists(dirFullInfo))
        {
            Directory.CreateDirectory(dirFullInfo);
        }

        var result = await RunGitAsync(dirFullInfo, ["clone", gitAddress, "."], cancellationToken);
        if (result.ExitCode != 0)
        {
            return new GitCloneResult(false, result.StandardError, result.StandardOutput, result.StandardError);
        }

        return new GitCloneResult(true, null, result.StandardOutput, result.StandardError);
    }

    private static async Task<BufferedCommandResult> RunGitAsync(
        string workingDirectory,
        IReadOnlyCollection<string> arguments,
        CancellationToken cancellationToken
    )
    {
        return await Cli.Wrap("git")
            .WithArguments(arguments)
            .WithWorkingDirectory(workingDirectory)
            .WithValidation(CommandResultValidation.None)
            .ExecuteBufferedAsync(cancellationToken);
    }

    internal static string? FindGitDirectory(string filePath, string? root = null)
    {
        string? directory = Directory.Exists(filePath) ? filePath : Path.GetDirectoryName(filePath);

        while (directory != null)
        {
            var gitPath = Path.Combine(directory, ".git");
            if (Directory.Exists(gitPath) || File.Exists(gitPath))
            {
                return directory;
            }

            if (root is not null && RepositoryLayout.IsSamePath(directory, root))
                return null;
            directory = Directory.GetParent(directory)?.FullName;
        }

        return null;
    }
}
