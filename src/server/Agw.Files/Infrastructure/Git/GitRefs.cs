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
    internal string? WorktreePath { get; init; }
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

        return await ResolveBranchAsync(main, reference, localOnly: false, ct);
    }

    public Task<GitReference> ResolveLocalBranchAsync(string main, string name, CancellationToken ct)
    {
        ValidateReference(name);
        return ResolveBranchAsync(main, name, localOnly: true, ct);
    }

    private async Task<GitReference> ResolveBranchAsync(string main, string name, bool localOnly, CancellationToken ct)
    {
        if (name.AsSpan().ContainsAny('*', '?', '['))
            throw NotFound(name);
        var local = LocalReferencePrefix + name;
        var remote = RemoteReferencePrefix + name;
        string[] patterns = localOnly ? [local] : [local, remote];
        const string format = "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(worktreepath)%00";
        var output = await _git.RunCheckedAsync(main, ["for-each-ref", format, .. patterns], ct);
        // Git 按 refname 排序，本地分支优先。路径前缀也能匹配，需要核对完整名称。
        // Git sorts local refs first. Patterns also match descendants, so check the full name.
        var fields = output.Split('\0');
        for (var index = 0; index + 3 < fields.Length; index += 4)
        {
            var fullName = fields[index].TrimStart('\r', '\n');
            if (fullName != local && (localOnly || fullName != remote))
                continue;
            return new GitReference
            {
                Name = name,
                FullName = fullName,
                Kind = fullName == local ? GitReferenceKind.LocalBranch : GitReferenceKind.RemoteBranch,
                Commit = fields[index + 2] == "commit" ? fields[index + 1] : await ReadCommitAsync(main, fullName, ct),
                WorktreePath = fullName == local && fields[index + 3].Length > 0 ? fields[index + 3] : null,
            };
        }
        throw NotFound(name);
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
        CancellationToken ct,
        string? path = null,
        bool includeRefs = false
    ) =>
        (await ReadCommitsCoreAsync(main, arguments, includeMark: false, ct, path, includeRefs))
            .Select(item => item.Commit)
            .ToArray();

    internal async Task<RepositoryCommit> ReadCommitRecordAsync(
        string main,
        string commit,
        CancellationToken ct,
        bool includeRefs = false
    ) => (await ReadCommitsAsync(main, ["-1", commit], ct, includeRefs: includeRefs)).Single();

    public Task<GitCommitRead[]> ReadCommitsWithMarksAsync(
        string main,
        IReadOnlyList<string> arguments,
        CancellationToken ct
    ) => ReadCommitsCoreAsync(main, arguments, includeMark: true, ct, includeRefs: true);

    public Task<string> ReadCommitMessageAsync(string main, string commit, CancellationToken ct) =>
        _git.RunCheckedAsync(main, ["log", "--no-show-signature", "-1", "--pretty=format:%B", commit, "--"], ct);

    internal async Task<string[]> RemotesAsync(string main, CancellationToken ct) =>
        (await _git.RunCheckedAsync(main, ["remote"], ct))
            .Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries)
            .OrderByDescending(name => name == "origin")
            .ToArray();

    public async Task<string> DefaultBranchAsync(string main, CancellationToken ct)
    {
        var remote = await _git.RunAsync(main, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], ct);
        var name = remote.StandardOutput.Trim();
        if (remote.IsSuccess && name.StartsWith("origin/", StringComparison.Ordinal))
            return name["origin/".Length..];
        foreach (var other in (await RemotesAsync(main, ct)).Where(item => item != "origin"))
        {
            var prefix = $"refs/remotes/{other}/";
            var head = await _git.RunAsync(main, ["symbolic-ref", "--quiet", prefix + "HEAD"], ct);
            if (head.IsSuccess && head.StandardOutput.StartsWith(prefix, StringComparison.Ordinal))
                return head.StandardOutput.Trim()[prefix.Length..];
        }
        var current = (await _git.RunCheckedAsync(main, ["branch", "--show-current"], ct)).Trim();
        return current.Length > 0
            ? current
            : throw new AgwException(
                ErrorCodes.RepositoryStateConflict,
                "Cannot determine the default branch: remote HEAD is missing and HEAD is detached."
            );
    }

    private async Task<string> ReadCommitAsync(string main, string reference, CancellationToken ct) =>
        (await _git.RunCheckedAsync(main, ["rev-parse", "--verify", $"{reference}^{{commit}}"], ct)).Trim();

    private async Task<GitCommitRead[]> ReadCommitsCoreAsync(
        string main,
        IReadOnlyList<string> arguments,
        bool includeMark,
        CancellationToken ct,
        string? path = null,
        bool includeRefs = false
    )
    {
        const string fieldsFormat = "%H%x00%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%s";
        var format = (includeMark ? "%m%x00" : "") + fieldsFormat + (includeRefs ? "%x00%D" : "");
        string[] decorations = includeRefs
            ?
            [
                "--no-color",
                "--decorate=full",
                "--decorate-refs=refs/heads",
                "--decorate-refs=refs/remotes",
                "--decorate-refs=refs/tags",
            ]
            : [];
        var output = await _git.RunCheckedAsync(
            main,
            [
                "--literal-pathspecs",
                "log",
                "-z",
                "--no-show-signature",
                .. decorations,
                $"--format={format}",
                .. arguments,
                "--",
                .. path is null ? Array.Empty<string>() : [path],
            ],
            ct
        );
        var fields = output.Split('\0');
        var offset = includeMark ? 1 : 0;
        var fieldCount = offset + (includeRefs ? 10 : 9);
        var records = new List<GitCommitRead>(fields.Length / fieldCount);
        for (var index = 0; index + fieldCount - 1 < fields.Length; index += fieldCount)
        {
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
                        Refs = includeRefs ? Decorations(fields[index + offset + 9]) : [],
                    },
                    mark
                )
            );
        }
        return records.ToArray();
    }

    private static RepositoryRef[] Decorations(string text)
    {
        if (text.Length == 0)
            return [];
        var references = new List<RepositoryRef>();
        // Git 引用名称可以包含逗号，不能包含空格。%D 用逗号和空格分隔引用。
        // Git refs can contain commas but no spaces. %D separates refs with a comma followed by a space.
        foreach (var label in text.Split(", "))
        {
            var name = label[(label.LastIndexOf(' ') + 1)..];
            if (name.StartsWith(LocalReferencePrefix, StringComparison.Ordinal))
                references.Add(new(name[LocalReferencePrefix.Length..], RepositoryRefKind.Local));
            else if (name.StartsWith(TagReferencePrefix, StringComparison.Ordinal))
                references.Add(new(name[TagReferencePrefix.Length..], RepositoryRefKind.Tag));
            else if (
                name.StartsWith(RemoteReferencePrefix, StringComparison.Ordinal)
                && !name.EndsWith("/HEAD", StringComparison.Ordinal)
            )
                references.Add(new(name[RemoteReferencePrefix.Length..], RepositoryRefKind.Remote));
        }
        return references.OrderBy(item => item.Name, StringComparer.Ordinal).ThenBy(item => item.Kind).ToArray();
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
