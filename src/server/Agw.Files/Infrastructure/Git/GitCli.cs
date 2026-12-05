using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using Agw.Shared.Exceptions;
using CliWrap;
using CliWrap.Buffered;

namespace Agw.Files.Infrastructure.Git;

public sealed partial class GitCli
{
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
        return await CreateCommand(directory, arguments, options).ExecuteBufferedAsync(ct);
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

    private static string[] ProxyArguments(string? proxyUrl)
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
        return ["-c", $"http.proxy={proxyUrl}", "-c", $"remote.origin.proxy={proxyUrl}"];
    }

    private static Command CreateCommand(string directory, IReadOnlyList<string> arguments, GitRunOptions options)
    {
        var environment = new Dictionary<string, string?>();
        if (options.EnvironmentVariables is not null)
            foreach (var (name, value) in options.EnvironmentVariables)
                environment[name] = value;
        environment["GIT_TERMINAL_PROMPT"] = "0";
        environment["GIT_EDITOR"] = "true";

        var command = Cli.Wrap("git")
            .WithWorkingDirectory(directory)
            .WithArguments(
                new[] { "-c", "protocol.file.allow=never", "-c", "protocol.ext.allow=never" }
                    .Concat(ProxyArguments(options.ProxyUrl))
                    .Concat(arguments)
            )
            .WithEnvironmentVariables(environment)
            .WithValidation(CommandResultValidation.None);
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
                Encoding.UTF8.GetString(standardOutput.ToArray()),
                Encoding.UTF8.GetString(standardError.ToArray())
            ),
            truncated
        );
    }

    [GeneratedRegex(@"^git version (?<major>\d+)\.(?<minor>\d+)", RegexOptions.CultureInvariant)]
    private static partial Regex VersionRegex();
}

public sealed record GitLimitedResult(BufferedCommandResult Result, bool StandardOutputTruncated);

public sealed record GitRunOptions
{
    public string? ProxyUrl { get; init; }
    public string? StandardInput { get; init; }
    public IReadOnlyDictionary<string, string?>? EnvironmentVariables { get; init; }
    public ErrorCode? FailureErrorCode { get; init; }
}
