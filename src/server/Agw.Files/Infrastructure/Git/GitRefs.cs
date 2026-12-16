using System.Globalization;
using Agw.Files.Abstracts;
using Agw.Shared.Exceptions;

namespace Agw.Files.Infrastructure.Git;

public enum GitReferenceKind
{
    LocalBranch,
    RemoteBranch,
    Commit,
}

public sealed record GitReference
{
    public required string Name { get; init; }
    public required string FullName { get; init; }
    public required GitReferenceKind Kind { get; init; }
    public required string Commit { get; init; }
}

public sealed record RepositoryCheckout(string? RelativePath, bool CheckedOutOutsideProject);

internal sealed record GitBranchCheckout(string Branch, string Path, bool IsMainWorktree);

public sealed record GitCommitRead(RepositoryCommit Commit, string Mark);

public sealed class GitRefs
{
    internal const string LocalReferencePrefix = "refs/heads/";
    internal const string RemoteReferencePrefix = "refs/remotes/";
    private const string TagReferencePrefix = "refs/tags/";

    private readonly GitCli _git;

    public GitRefs(GitCli git) => _git = git;

    public async Task<GitReference> ResolveAsync(string main, string reference, CancellationToken ct)
    {
        ValidateReference(reference);
        if (IsCommitId(reference))
        {
            var result = await _git.RunAsync(main, ["rev-parse", "--verify", "--quiet", $"{reference}^{{commit}}"], ct);
            if (!result.IsSuccess)
                throw NotFound(reference);
            var commit = result.StandardOutput.Trim();
            return new GitReference
            {
                Name = reference,
                FullName = commit,
                Kind = GitReferenceKind.Commit,
                Commit = commit,
            };
        }

        foreach (
            var (fullName, kind) in new[]
            {
                ($"{LocalReferencePrefix}{reference}", GitReferenceKind.LocalBranch),
                ($"{RemoteReferencePrefix}{reference}", GitReferenceKind.RemoteBranch),
            }
        )
        {
            if (!await ExistsAsync(main, fullName, ct))
                continue;
            var commit = await ReadCommitAsync(main, fullName, ct);
            return new GitReference
            {
                Name = reference,
                FullName = fullName,
                Kind = kind,
                Commit = commit,
            };
        }
        throw NotFound(reference);
    }

    public async Task<GitReference> ResolveLocalBranchAsync(string main, string name, CancellationToken ct)
    {
        ValidateReference(name);
        var fullName = $"{LocalReferencePrefix}{name}";
        if (!await ExistsAsync(main, fullName, ct))
            throw NotFound(name);
        return new GitReference
        {
            Name = name,
            FullName = fullName,
            Kind = GitReferenceKind.LocalBranch,
            Commit = await ReadCommitAsync(main, fullName, ct),
        };
    }

    internal async Task<bool> ExistsAsync(string main, string fullName, CancellationToken ct)
    {
        var result = await _git.RunAsync(main, ["show-ref", "--verify", "--quiet", fullName], ct);
        if (!result.IsSuccess && result.ExitCode != 1)
            throw GitCli.CommandFailure("show-ref", result);
        return result.IsSuccess;
    }

    internal async Task<bool> BranchExistsAsync(string main, string fullName, CancellationToken ct) =>
        (await _git.RunCheckedAsync(main, ["for-each-ref", "--count=1", "--format=%(refname)", fullName], ct))
            .TrimEnd('\r', '\n')
            .Equals(fullName, StringComparison.Ordinal);

    internal async Task ValidateBranchNameAsync(string main, string name, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(name) || name.StartsWith('-'))
            throw new AgwException(ErrorCodes.InvalidParam, "A valid branch name is required.");
        var checkName = await _git.RunAsync(main, ["check-ref-format", "--branch", name], ct);
        if (!checkName.IsSuccess || !checkName.StandardOutput.Trim().Equals(name, StringComparison.Ordinal))
            throw new AgwException(ErrorCodes.InvalidParam, "A valid literal branch name is required.");
    }

    internal async Task<string> ReadUpstreamAsync(string main, string fullName, CancellationToken ct) =>
        (await _git.RunCheckedAsync(main, ["for-each-ref", "--count=1", "--format=%(upstream)", fullName], ct)).TrimEnd(
            '\r',
            '\n'
        );

    internal async Task<GitBranchCheckout[]> ListBranchCheckoutsAsync(string main, CancellationToken ct)
    {
        const string branchPrefix = "branch " + LocalReferencePrefix;
        const string pathPrefix = "worktree ";
        var output = await _git.RunCheckedAsync(main, ["worktree", "list", "--porcelain", "-z"], ct);
        var records = output.Split("\0\0", StringSplitOptions.RemoveEmptyEntries);
        var checkouts = new List<GitBranchCheckout>();
        for (var index = 0; index < records.Length; index++)
        {
            var fields = records[index].Split('\0');
            var branch = fields.FirstOrDefault(field => field.StartsWith(branchPrefix, StringComparison.Ordinal));
            if (branch is not null)
                checkouts.Add(new(branch[branchPrefix.Length..], fields[0][pathPrefix.Length..], index == 0));
        }
        return checkouts.ToArray();
    }

    public async Task<RepositoryCheckout?> ReadCheckoutAsync(
        string root,
        string main,
        string branch,
        CancellationToken ct
    )
    {
        var output = await _git.RunCheckedAsync(
            main,
            ["for-each-ref", "--format=%(worktreepath)", $"{LocalReferencePrefix}{branch}"],
            ct
        );
        var path = output.TrimEnd('\r', '\n');
        if (path.Length == 0)
            return null;
        var relative = RepositoryLayout.ProjectRelative(root, path);
        return new RepositoryCheckout(relative, relative is null);
    }

    public async Task<RepositoryCommit[]> ReadCommitsAsync(
        string main,
        IReadOnlyList<string> arguments,
        CancellationToken ct
    ) => (await ReadCommitsCoreAsync(main, arguments, includeMark: false, ct)).Select(item => item.Commit).ToArray();

    internal async Task<RepositoryCommit> ReadCommitRecordAsync(string main, string commit, CancellationToken ct) =>
        (await ReadCommitsAsync(main, ["-1", commit], ct)).Single();

    public Task<GitCommitRead[]> ReadCommitsWithMarksAsync(
        string main,
        IReadOnlyList<string> arguments,
        CancellationToken ct
    ) => ReadCommitsCoreAsync(main, arguments, includeMark: true, ct);

    public Task<string> ReadCommitMessageAsync(string main, string commit, CancellationToken ct) =>
        _git.RunCheckedAsync(main, ["log", "--no-show-signature", "-1", "--pretty=format:%B", commit, "--"], ct);

    public async Task<IReadOnlyDictionary<string, RepositoryRef[]>> ReadDecorationsAsync(
        string main,
        CancellationToken ct
    )
    {
        const string format = "--format=%(objectname)%00%(*objectname)%00%(refname)";
        var output = await _git.RunCheckedAsync(
            main,
            ["for-each-ref", format, "refs/heads", "refs/remotes", "refs/tags"],
            ct
        );
        var decorations = new Dictionary<string, List<RepositoryRef>>(StringComparer.Ordinal);
        foreach (var line in output.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            var fields = line.Split('\0');
            if (fields.Length != 3 || fields[0].Length == 0 || fields[2].TrimEnd('\r').Length == 0)
                throw new AgwException(ErrorCodes.RepositoryStateConflict, "Git returned an invalid reference record.");
            var objectName = fields[0];
            var peeledObjectName = fields[1];
            var fullName = fields[2].TrimEnd('\r');
            var (name, kind) = DecorationName(fullName);
            if (kind == RepositoryRefKind.Remote && name.EndsWith("/HEAD", StringComparison.Ordinal))
                continue;
            var commit = peeledObjectName.Length > 0 ? peeledObjectName : objectName;
            if (!decorations.TryGetValue(commit, out var references))
            {
                references = [];
                decorations.Add(commit, references);
            }
            references.Add(new RepositoryRef(name, kind));
        }
        return decorations.ToDictionary(
            pair => pair.Key,
            pair => pair.Value.OrderBy(reference => reference.Name, StringComparer.Ordinal).ToArray(),
            StringComparer.Ordinal
        );
    }

    public async Task<string> DefaultBranchAsync(string main, CancellationToken ct)
    {
        var remote = await _git.RunAsync(main, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], ct);
        var name = remote.StandardOutput.Trim();
        if (remote.IsSuccess && name.StartsWith("origin/", StringComparison.Ordinal))
            return name["origin/".Length..];
        var current = (await _git.RunCheckedAsync(main, ["branch", "--show-current"], ct)).Trim();
        return current.Length > 0
            ? current
            : throw new AgwException(
                ErrorCodes.RepositoryStateConflict,
                "Cannot determine the default branch: origin/HEAD is missing and HEAD is detached."
            );
    }

    private async Task<string> ReadCommitAsync(string main, string reference, CancellationToken ct) =>
        (await _git.RunCheckedAsync(main, ["rev-parse", "--verify", $"{reference}^{{commit}}"], ct)).Trim();

    private async Task<GitCommitRead[]> ReadCommitsCoreAsync(
        string main,
        IReadOnlyList<string> arguments,
        bool includeMark,
        CancellationToken ct
    )
    {
        var format = includeMark
            ? "%m%x00%H%x00%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%s"
            : "%H%x00%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%s";
        var output = await _git.RunCheckedAsync(
            main,
            ["log", "-z", "--no-show-signature", $"--format={format}", .. arguments, "--"],
            ct
        );
        var fields = output.Split('\0');
        var fieldCount = includeMark ? 10 : 9;
        var records = new List<GitCommitRead>(fields.Length / fieldCount);
        for (var index = 0; index + fieldCount - 1 < fields.Length; index += fieldCount)
        {
            var offset = includeMark ? 1 : 0;
            var mark = includeMark ? TrimLineBreaks(fields[index]) : "";
            var id = TrimLineBreaks(fields[index + offset]);
            if (id.Length == 0)
                continue;
            var parents = fields[index + offset + 1];
            records.Add(
                new GitCommitRead(
                    new RepositoryCommit
                    {
                        Id = id,
                        Parents = parents.Length == 0 ? [] : parents.Split(' ', StringSplitOptions.RemoveEmptyEntries),
                        AuthorName = fields[index + offset + 2],
                        AuthorEmail = fields[index + offset + 3],
                        AuthoredAt = DateTimeOffset.Parse(fields[index + offset + 4], CultureInfo.InvariantCulture),
                        CommitterName = fields[index + offset + 5],
                        CommitterEmail = fields[index + offset + 6],
                        CommittedAt = DateTimeOffset.Parse(fields[index + offset + 7], CultureInfo.InvariantCulture),
                        Subject = fields[index + offset + 8].TrimEnd('\r', '\n'),
                        Refs = [],
                    },
                    mark
                )
            );
        }
        return records.ToArray();
    }

    private static (string Name, RepositoryRefKind Kind) DecorationName(string fullName)
    {
        if (fullName.StartsWith(LocalReferencePrefix, StringComparison.Ordinal))
            return (fullName[LocalReferencePrefix.Length..], RepositoryRefKind.Local);
        if (fullName.StartsWith(RemoteReferencePrefix, StringComparison.Ordinal))
            return (fullName[RemoteReferencePrefix.Length..], RepositoryRefKind.Remote);
        return (fullName[TagReferencePrefix.Length..], RepositoryRefKind.Tag);
    }

    internal static bool IsCommitId(string reference) =>
        reference.Length is 40 or 64 && reference.All(character => character is >= '0' and <= '9' or >= 'a' and <= 'f');

    private static void ValidateReference(string reference)
    {
        if (string.IsNullOrWhiteSpace(reference) || reference.StartsWith('-'))
            throw new AgwException(ErrorCodes.InvalidParam, "A valid reference is required.");
    }

    private static string TrimLineBreaks(string value) => value.Trim('\r', '\n');

    private static AgwException NotFound(string reference) =>
        new(ErrorCodes.ResourceNotFound, $"Reference not found: {reference}.");
}
