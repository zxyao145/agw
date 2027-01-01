using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.RegularExpressions;
using Agw.Shared.Exceptions;
using CliWrap;
using CliWrap.Buffered;
using ProcessKit;

namespace Agw.Files.Infrastructure.Git;

public sealed partial class GitCli
{
    private static readonly Lazy<Task<BufferedCommandResult>> MacGitLocation = new(() =>
        Task.Run(() => RunMacCommandAsync(new ProcessKit.Command("/usr/bin/which").Arg("git"), CancellationToken.None))
    );
    private static readonly Lazy<Task<string>> MacGit = new(ResolveMacGitAsync);
    private readonly SemaphoreSlim _versionLock = new(1, 1);
    private Version? _version;

    public Task<BufferedCommandResult> RunAsync(
        string directory,
        IReadOnlyList<string> arguments,
        CancellationToken ct
    ) => RunAsync(directory, arguments, new GitRunOptions(), ct);

    public async Task<BufferedCommandResult> RunAsync(
        string directory,
        IReadOnlyList<string> arguments,
        GitRunOptions options,
        CancellationToken ct
    )
    {
        // 在 macOS 上使用 posix_spawn 启动本地 Git 命令。
        // Launch local Git commands with posix_spawn on macOS.
        if (
            OperatingSystem.IsMacOS()
            && arguments
                is ["rev-parse" or "for-each-ref" or "rev-list" or "ls-tree" or "show-ref" or "merge-base", ..]
                    or ["log" or "diff-tree" or "cat-file" or "hash-object" or "check-attr", ..]
                    or ["--work-tree=.", "hash-object", "-w", "--stdin-paths"]
                    or ["--literal-pathspecs", "log" or "diff" or "diff-tree" or "ls-tree" or "ls-files", ..]
                    or ["--literal-pathspecs", "--no-optional-locks", "status", ..]
                    or ["--no-optional-locks", "status", ..]
                    or ["worktree", "list", ..]
                    or ["symbolic-ref", "--quiet", ..]
                    or ["config", "--default", "normal", "--get", "status.showUntrackedFiles"]
                    or ["branch", "--show-current"]
                    or ["remote"]
        )
            return (await RunMacGitAsync(directory, arguments, options, null, ct)).Result;
        return await CreateCommand(directory, arguments, options).ExecuteBufferedAsync(ct);
    }

    private static async Task<GitLimitedResult> RunMacGitAsync(
        string directory,
        IReadOnlyList<string> arguments,
        GitRunOptions options,
        int? limit,
        CancellationToken ct
    )
    {
        ct.ThrowIfCancellationRequested();
        var command = new ProcessKit.Command(await MacGit.Value.WaitAsync(ct))
            .Args(GitArguments(arguments, options))
            .CurrentDir(directory);
        foreach (var (name, value) in GitEnvironment(options))
            command = value is null ? command.EnvRemove(name) : command.Env(name, value);
        if (options.InputLine is { } line)
            command = command.Stdin(Stdin.FromAsyncLines(InputLinesAsync(line, ct)));
        else if (options.StandardInput is { } input)
            command = command.Stdin(Stdin.FromString(input));
        // stdout 保留原始换行和 NUL。多读一个字节，单独判断 stdout 是否超限。
        // Preserve line endings and NULs. One extra byte detects stdout overflow independently of stderr.
        if (limit is < int.MaxValue)
            command = command.OutputBuffer(
                OutputBufferPolicy.Unbounded.WithMaxBytes(limit.Value + 1).WithOverflow(OverflowMode.DropNewest)
            );
        var start = DateTimeOffset.UtcNow;
        var result = await command.OutputBytesAsync(ct);
        ct.ThrowIfCancellationRequested();
        var output = result.GetValueOrThrow();
        var length = Math.Min(output.Stdout.Length, limit ?? int.MaxValue);
        var stdout = Encoding.UTF8.GetString(output.Stdout, 0, length);
        return new(
            new(output.Code?.Value ?? -1, start, DateTimeOffset.UtcNow, stdout, output.Stderr),
            length < output.Stdout.Length,
            length
        );
    }

    // 启动时只查询 PATH，首次 Git 请求会等待同一个任务。
    // Only look up Git on PATH at startup. The first Git request awaits this same task.
    internal static void PrepareMacLauncher() => _ = MacGitLocation.Value;

    private static async Task<string> ResolveMacGitAsync()
    {
        // 只解析 Apple 启动器，保留 PATH 中优先的自定义 Git。
        // Resolve only the Apple launcher, preserving custom Git installations earlier on PATH.
        var which = await MacGitLocation.Value;
        if (which.StandardOutput.TrimEnd('\r', '\n') != "/usr/bin/git")
            return "git";
        var xcrun = await RunMacCommandAsync(
            new ProcessKit.Command("/usr/bin/xcrun").Args(["--find", "git"]),
            CancellationToken.None
        );
        if (!xcrun.IsSuccess)
            throw new AgwException(
                ErrorCodes.RepositoryStateConflict,
                $"xcrun --find git failed: {FailureText(xcrun)}"
            );
        return xcrun.StandardOutput.TrimEnd('\r', '\n');
    }

    private static async Task<BufferedCommandResult> RunMacCommandAsync(
        ProcessKit.Command command,
        CancellationToken ct
    )
    {
        var start = DateTimeOffset.UtcNow;
        var result = await command.OutputStringAsync(ct);
        ct.ThrowIfCancellationRequested();
        var output = result.GetValueOrThrow();
        return new(output.Code?.Value ?? -1, start, DateTimeOffset.UtcNow, output.Stdout, output.Stderr);
    }

    public Task<string> RunCheckedAsync(string directory, IReadOnlyList<string> arguments, CancellationToken ct) =>
        RunCheckedAsync(directory, arguments, new GitRunOptions(), ct);

    public async Task<string> RunCheckedAsync(
        string directory,
        IReadOnlyList<string> arguments,
        GitRunOptions options,
        CancellationToken ct
    )
    {
        var result = await RunAsync(directory, arguments, options, ct);
        if (!result.IsSuccess)
        {
            var command =
                arguments.FirstOrDefault(argument => !argument.StartsWith('-')) ?? string.Join(' ', arguments);
            throw CommandFailure(command, result, options.FailureErrorCode);
        }
        return result.StandardOutput;
    }

    internal static string FailureText(BufferedCommandResult result) =>
        $"{result.StandardError.Trim()} {result.StandardOutput.Trim()}".Trim();

    internal static AgwException CommandFailure(string command, BufferedCommandResult result, ErrorCode? code = null) =>
        new(code ?? ErrorCodes.RepositoryStateConflict, $"git {command} failed: {FailureText(result)}".TrimEnd());

    public async Task RequireVersionAsync(Version minimum, CancellationToken ct)
    {
        await _versionLock.WaitAsync(ct);
        Version version;
        try
        {
            _version ??= ParseVersion((await RunCheckedAsync(Environment.CurrentDirectory, ["--version"], ct)).Trim());
            version = _version;
        }
        finally
        {
            _versionLock.Release();
        }

        if (version < minimum)
            throw new AgwException(ErrorCodes.GitVersionUnsupported);
    }

    public static Version ParseVersion(string text)
    {
        var match = VersionRegex().Match(text);
        if (!match.Success)
            throw new AgwException(ErrorCodes.RepositoryStateConflict, "Could not read the Git version.");
        return new Version(
            int.Parse(match.Groups["major"].Value, CultureInfo.InvariantCulture),
            int.Parse(match.Groups["minor"].Value, CultureInfo.InvariantCulture)
        );
    }

    private static string[] ProxyArguments(string? proxyUrl, string remote)
    {
        if (string.IsNullOrWhiteSpace(proxyUrl))
            return [];
        proxyUrl = proxyUrl.Trim();
        if (
            proxyUrl.Any(char.IsControl)
            || !Uri.TryCreate(proxyUrl, UriKind.Absolute, out var uri)
            || uri.Host.Length == 0
            || uri.Query.Length > 0
            || uri.Fragment.Length > 0
            || uri.Scheme is not ("http" or "https" or "socks4" or "socks4a" or "socks5" or "socks5h")
        )
            throw new AgwException(
                ErrorCodes.InvalidParam,
                "Use an HTTP, HTTPS or SOCKS proxy URL with a host and optional port."
            );
        return ["-c", $"http.proxy={proxyUrl}", "-c", $"remote.{remote}.proxy={proxyUrl}"];
    }

    private static string[] GitArguments(IReadOnlyList<string> arguments, GitRunOptions options) =>
        [
            "-c",
            "protocol.file.allow=never",
            "-c",
            "protocol.ext.allow=never",
            .. ProxyArguments(options.ProxyUrl, options.Remote),
            .. arguments,
        ];

    private static Dictionary<string, string?> GitEnvironment(GitRunOptions options)
    {
        var environment = new Dictionary<string, string?>();
        if (options.EnvironmentVariables is not null)
            foreach (var (name, value) in options.EnvironmentVariables)
                environment[name] = value;
        environment["GIT_TERMINAL_PROMPT"] = "0";
        environment["GIT_EDITOR"] = "true";
        return environment;
    }

    private static async IAsyncEnumerable<string> InputLinesAsync(
        Task<string?> input,
        [EnumeratorCancellation] CancellationToken ct
    )
    {
        if (await input.WaitAsync(ct) is { } line)
            yield return line;
    }

    private static CliWrap.Command CreateCommand(
        string directory,
        IReadOnlyList<string> arguments,
        GitRunOptions options
    )
    {
        var command = Cli.Wrap("git")
            .WithWorkingDirectory(directory)
            .WithArguments(GitArguments(arguments, options))
            .WithEnvironmentVariables(GitEnvironment(options))
            .WithValidation(CommandResultValidation.None);
        if (options.InputLine is { } input)
            return command.WithStandardInputPipe(
                PipeSource.Create(
                    async (stream, ct) =>
                    {
                        await foreach (var line in InputLinesAsync(input, ct))
                            await stream.WriteAsync(Encoding.UTF8.GetBytes(line + "\n"), ct);
                    }
                )
            );
        return options.StandardInput is null
            ? command
            : command.WithStandardInputPipe(PipeSource.FromString(options.StandardInput));
    }

    public async Task<GitLimitedResult> RunLimitedAsync(
        string directory,
        IReadOnlyList<string> arguments,
        int maxStandardOutputBytes,
        GitRunOptions options,
        CancellationToken ct
    )
    {
        ArgumentOutOfRangeException.ThrowIfNegative(maxStandardOutputBytes);
        if (OperatingSystem.IsMacOS())
            return await RunMacGitAsync(directory, arguments, options, maxStandardOutputBytes, ct);
        using var standardOutput = new MemoryStream();
        using var standardError = new MemoryStream();
        var truncated = false;
        var result = await CreateCommand(directory, arguments, options)
            .WithStandardOutputPipe(
                PipeTarget.Create(
                    async (source, token) =>
                    {
                        var buffer = new byte[16 * 1024];
                        int read;
                        while ((read = await source.ReadAsync(buffer, token)) > 0)
                        {
                            var count = Math.Min(maxStandardOutputBytes - (int)standardOutput.Length, read);
                            standardOutput.Write(buffer, 0, count);
                            truncated |= count < read;
                        }
                    }
                )
            )
            .WithStandardErrorPipe(PipeTarget.ToStream(standardError))
            .ExecuteAsync(ct);
        return new GitLimitedResult(
            new BufferedCommandResult(
                result.ExitCode,
                result.StartTime,
                result.ExitTime,
                Encoding.UTF8.GetString(standardOutput.GetBuffer(), 0, (int)standardOutput.Length),
                Encoding.UTF8.GetString(standardError.GetBuffer(), 0, (int)standardError.Length)
            ),
            truncated,
            (int)standardOutput.Length
        );
    }

    [GeneratedRegex(@"^git version (?<major>\d+)\.(?<minor>\d+)", RegexOptions.CultureInvariant)]
    private static partial Regex VersionRegex();
}

public sealed record GitLimitedResult(
    BufferedCommandResult Result,
    bool StandardOutputTruncated,
    int StandardOutputBytes
);

public sealed record GitRunOptions
{
    public string Remote { get; init; } = "origin";
    public string? ProxyUrl { get; init; }
    public string? StandardInput { get; init; }
    internal Task<string?>? InputLine { get; init; }
    public IReadOnlyDictionary<string, string?>? EnvironmentVariables { get; init; }
    public ErrorCode? FailureErrorCode { get; init; }
}
