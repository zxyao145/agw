using System.Globalization;
using Agw.Files.Abstracts;
using Agw.Files.Infrastructure.Storage;
using Agw.Shared.Exceptions;

namespace Agw.Files.Infrastructure.Git;

/// <summary>读取分支、提交与对比信息。Reads branches, commits, and comparison details.</summary>
public sealed class RepositoryHistory : IRepositoryHistory
{
    private const int MaxBranchLimit = 100;
    private const int MaxLogLimit = 500;
    private const int MaxCompareCommits = 1000;
    private const int MaxCommitFiles = 5000;
    private const int MaxPatchBytes = 2 * 1024 * 1024;
    private readonly GitCli _git;
    private readonly GitRefs _refs;

    public RepositoryHistory(GitCli git, GitRefs refs)
    {
        _git = git;
        _refs = refs;
    }

    public async Task<RepositoryBranchList> ListBranchesAsync(
        string root,
        string repository,
        CancellationToken ct,
        RepositoryBranchQuery? query = null
    )
    {
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, ct);
        return await ReadBranchesAsync(_git, _refs, root, main, ct, query);
    }

    internal static async Task<RepositoryBranchList> ReadBranchesAsync(
        GitCli git,
        GitRefs refs,
        string root,
        string main,
        CancellationToken ct,
        RepositoryBranchQuery? query = null
    )
    {
        query ??= new();
        if (query.Skip < 0 || query.Limit is < 1 or > MaxBranchLimit)
            throw new AgwException(
                ErrorCodes.InvalidParam,
                $"Use skip >= 0 and a limit between 1 and {MaxBranchLimit}."
            );
        if (query.Exact && (string.IsNullOrEmpty(query.Query) || query.Query.Any(char.IsControl)))
            throw new AgwException(ErrorCodes.InvalidParam, "A branch name is required for an exact match.");

        // 先按名称分页，只读取当前页的提交和上游状态。
        // Page by name before reading commit and upstream details for the selected refs.
        var searchSubjects = query.SearchSubjects && !query.Exact && !string.IsNullOrEmpty(query.Query);
        var suffix = query.Exact ? query.Query : "";
        var remotes = GitRefs.RemoteReferencePrefix + suffix;
        string[] patterns = query.RemoteOnly ? [remotes] : [GitRefs.LocalReferencePrefix + suffix, remotes];
        var names = git.RunCheckedAsync(
            main,
            ["for-each-ref", searchSubjects ? "--format=%(refname)%00%(subject)" : "--format=%(refname)", .. patterns],
            ct
        );
        var checkouts = query.RemoteOnly
            ? Task.FromResult(Array.Empty<GitBranchCheckout>())
            : refs.ListBranchCheckoutsAsync(main, ct);
        var defaultTask = refs.DefaultBranchAsync(main, ct);
        await Task.WhenAll(names, checkouts, defaultTask);
        var defaultBranch = await defaultTask;
        var (page, hasMore) = SelectBranchPage(await names, await checkouts, defaultBranch, query);
        if (page.Length == 0)
            return new(defaultBranch, [], [], false);
        var records = await ReadBranchRecordsAsync(git, main, page.Select(item => item.FullName), ct);
        var mainPath = PhysicalPaths.ResolveContent(main);
        var linkedWorktrees = (await checkouts)
            .Where(checkout => !checkout.IsMainWorktree && !RepositoryLayout.IsSamePath(checkout.Path, mainPath))
            .ToLookup(checkout => checkout.Branch, checkout => checkout.Path, StringComparer.Ordinal);
        var local = new List<RepositoryBranch>();
        var remote = new List<RepositoryBranch>();
        foreach (var item in page)
        {
            if (!records.TryGetValue(item.FullName, out var fields))
                throw new AgwException(
                    ErrorCodes.RepositoryStateConflict,
                    "Branches changed while loading. Refresh the list."
                );
            var branch = CreateBranch(root, item.Name, fields);
            if (item.FullName.StartsWith(GitRefs.LocalReferencePrefix, StringComparison.Ordinal))
                local.Add(branch with { LinkedWorktreePaths = linkedWorktrees[item.Name].ToArray() });
            else
                remote.Add(branch);
        }
        return new(defaultBranch, local.ToArray(), remote.ToArray(), hasMore);
    }

    private static ((string FullName, string Name)[] Page, bool HasMore) SelectBranchPage(
        string names,
        GitBranchCheckout[] checkouts,
        string defaultBranch,
        RepositoryBranchQuery query
    )
    {
        var checkedOut = checkouts.Select(item => item.Branch).ToHashSet(StringComparer.Ordinal);
        var candidates = new List<(string Name, int Order)>();
        foreach (var range in names.AsSpan().Split('\n'))
        {
            var line = names.AsSpan(range).TrimEnd('\r');
            if (line.IsEmpty)
                continue;
            var separator = line.IndexOf('\0');
            var fullName = separator < 0 ? line : line[..separator];
            var isRemote = fullName.StartsWith(GitRefs.RemoteReferencePrefix, StringComparison.Ordinal);
            var prefix = isRemote ? GitRefs.RemoteReferencePrefix : GitRefs.LocalReferencePrefix;
            var name = fullName[prefix.Length..];
            if (isRemote && name.EndsWith("/HEAD", StringComparison.Ordinal))
                continue;
            if (query.Query is { Length: > 0 } filter)
            {
                var matches = query.Exact
                    ? name.Equals(filter, StringComparison.Ordinal)
                    : name.Contains(filter, StringComparison.OrdinalIgnoreCase)
                        || (
                            separator >= 0
                            && line[(separator + 1)..].Contains(filter, StringComparison.OrdinalIgnoreCase)
                        );
                if (!matches)
                    continue;
            }
            var branchName = name.ToString();
            var order =
                isRemote ? 3
                : branchName == defaultBranch ? 0
                : checkedOut.Contains(branchName) ? 1
                : 2;
            candidates.Add((branchName, order));
        }
        var page = candidates
            .OrderBy(item => item.Order)
            .ThenBy(item => item.Name, StringComparer.OrdinalIgnoreCase)
            .ThenBy(item => item.Name, StringComparer.Ordinal)
            .Skip(query.Skip)
            .Take(query.Limit)
            .Select(item =>
                (
                    (item.Order == 3 ? GitRefs.RemoteReferencePrefix : GitRefs.LocalReferencePrefix) + item.Name,
                    item.Name
                )
            )
            .ToArray();
        return (page, candidates.Count - query.Skip > page.Length);
    }

    private static async Task<Dictionary<string, string[]>> ReadBranchRecordsAsync(
        GitCli git,
        string main,
        IEnumerable<string> names,
        CancellationToken ct
    )
    {
        var output = await git.RunCheckedAsync(
            main,
            [
                "for-each-ref",
                "--stdin",
                "--format=%(refname)%00%(objectname)%00%(upstream:short)%00%(upstream:track,nobracket)%00"
                    + "%(worktreepath)%00%(committerdate:iso-strict)%00%(subject)%00",
            ],
            new GitRunOptions
            {
                EnvironmentVariables = new Dictionary<string, string?> { ["LC_ALL"] = "C" },
                StandardInput = string.Join('\n', names) + "\n",
            },
            ct
        );
        return ParseRefRecords(output).ToDictionary(fields => fields[0], StringComparer.Ordinal);
    }

    public async Task<RepositoryLog> ReadLogAsync(
        string root,
        string repository,
        string reference,
        int skip,
        int limit,
        CancellationToken ct
    )
    {
        if (skip < 0 || limit is < 1 or > MaxLogLimit)
            throw new AgwException(ErrorCodes.InvalidParam, $"Use skip >= 0 and a limit between 1 and {MaxLogLimit}.");
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, ct);
        var resolved = await _refs.ResolveAsync(main, reference, ct);
        var commits = await _refs.ReadCommitsAsync(
            main,
            ["--date-order", $"--skip={skip}", $"--max-count={limit + 1}", resolved.Commit],
            ct
        );
        var hasMore = commits.Length > limit;
        if (hasMore)
            commits = commits[..limit];
        return new RepositoryLog(resolved.Commit, await AddDecorationsAsync(main, commits, ct), hasMore);
    }

    public async Task<RepositoryCommitDetail> ReadCommitAsync(
        string root,
        string repository,
        string commit,
        CancellationToken ct
    )
    {
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, ct);
        var resolved = await ResolveCommitAsync(main, commit, ct);
        var commitRecord = await _refs.ReadCommitRecordAsync(main, resolved.Commit, ct);
        var baseCommit = commitRecord.Parents.FirstOrDefault();
        var decorated = AddDecorationsAsync(main, [commitRecord], ct);
        var message = _refs.ReadCommitMessageAsync(main, resolved.Commit, ct);
        var nameStatus = ReadDiffOutputAsync(main, resolved.Commit, baseCommit, ["--name-status"], ct);
        var numstat = ReadDiffOutputAsync(main, resolved.Commit, baseCommit, ["--numstat"], ct);
        await Task.WhenAll(decorated, message, nameStatus, numstat);
        var stats = ParseNumstat(await numstat);
        var files = ParseNameStatus(await nameStatus)
            .Select(change =>
            {
                stats.TryGetValue(change.Path, out var stat);
                return new RepositoryCommitFile
                {
                    Path = change.Path,
                    OldPath = change.OldPath,
                    Status = change.Status,
                    Additions = stat?.Additions,
                    Deletions = stat?.Deletions,
                };
            })
            .OrderBy(change => change.Path, StringComparer.Ordinal)
            .ToArray();
        var filesTruncated = files.Length > MaxCommitFiles;
        if (filesTruncated)
            files = files[..MaxCommitFiles];
        return new RepositoryCommitDetail
        {
            Commit = (await decorated)[0],
            Message = (await message).TrimEnd('\n'),
            Base = baseCommit,
            Files = files,
            FilesTruncated = filesTruncated,
        };
    }

    public async Task<RepositoryFileDiff> ReadCommitDiffAsync(
        string root,
        string repository,
        string commit,
        string path,
        string? oldPath,
        CancellationToken ct
    )
    {
        if (string.IsNullOrWhiteSpace(path) || path.Contains('\0'))
            throw new AgwException(ErrorCodes.InvalidParam, "A file path is required.");
        if (oldPath?.Contains('\0') == true)
            throw new AgwException(ErrorCodes.InvalidParam, "The old file path is invalid.");
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, ct);
        var resolved = await ResolveCommitAsync(main, commit, ct);
        var commitRecord = await _refs.ReadCommitRecordAsync(main, resolved.Commit, ct);
        var baseCommit = commitRecord.Parents.FirstOrDefault();
        var pathspecs = oldPath is null ? new[] { path } : new[] { oldPath, path };
        var numstat = await ReadDiffOutputAsync(main, resolved.Commit, baseCommit, ["--numstat"], ct, pathspecs);
        if (!ParseNumstat(numstat).TryGetValue(path, out var selected) || selected.OldPath != oldPath)
            throw new AgwException(ErrorCodes.ResourceNotFound, $"File not found in commit: {path}.");
        if (selected.IsBinary)
            return new RepositoryFileDiff
            {
                Base = baseCommit,
                IsBinary = true,
                TooLarge = false,
                Patch = null,
            };

        var arguments = DiffTreeArguments(
            resolved.Commit,
            baseCommit,
            ["-p", "--no-color", "--no-ext-diff", "--no-textconv", "--unified=3"],
            pathspecs
        );
        var patch = await _git.RunLimitedAsync(main, arguments, MaxPatchBytes, new GitRunOptions(), ct);
        if (!patch.Result.IsSuccess)
            throw GitCli.CommandFailure("diff-tree", patch.Result);
        return new RepositoryFileDiff
        {
            Base = baseCommit,
            IsBinary = false,
            TooLarge = patch.StandardOutputTruncated,
            Patch = patch.StandardOutputTruncated ? null : patch.Result.StandardOutput,
        };
    }

    public async Task<RepositoryCompare> CompareAsync(
        string root,
        string repository,
        string left,
        string right,
        CancellationToken ct
    )
    {
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, ct);
        var leftRef = await _refs.ResolveAsync(main, left, ct);
        var rightRef = await _refs.ResolveAsync(main, right, ct);
        var range = $"{leftRef.Commit}...{rightRef.Commit}";
        var mergeBaseResult = await _git.RunAsync(main, ["merge-base", leftRef.Commit, rightRef.Commit], ct);
        string? mergeBaseId;
        if (mergeBaseResult.ExitCode == 1 && string.IsNullOrWhiteSpace(mergeBaseResult.StandardOutput))
            mergeBaseId = null;
        else if (mergeBaseResult.IsSuccess)
            mergeBaseId = mergeBaseResult.StandardOutput.Trim();
        else
            throw GitCli.CommandFailure("merge-base", mergeBaseResult);

        var countOutput = await _git.RunCheckedAsync(main, ["rev-list", "--left-right", "--count", range], ct);
        var counts = countOutput.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        var leftCount = int.Parse(counts[0], CultureInfo.InvariantCulture);
        var rightCount = int.Parse(counts[1], CultureInfo.InvariantCulture);
        var leftReads = await _refs.ReadCommitsWithMarksAsync(
            main,
            ["--left-only", "--cherry-mark", "--date-order", $"--max-count={MaxCompareCommits + 1}", range],
            ct
        );
        var rightReads = await _refs.ReadCommitsWithMarksAsync(
            main,
            ["--right-only", "--cherry-mark", "--date-order", $"--max-count={MaxCompareCommits + 1}", range],
            ct
        );
        var decorations = await _refs.ReadDecorationsAsync(main, ct);
        var leftSide = CreateCompareSide(left, leftRef.Commit, leftCount, leftReads, decorations);
        var rightSide = CreateCompareSide(right, rightRef.Commit, rightCount, rightReads, decorations);
        RepositoryMergeBase? mergeBase = null;
        if (mergeBaseId is not null)
        {
            var record = await _refs.ReadCommitRecordAsync(main, mergeBaseId, ct);
            mergeBase = new RepositoryMergeBase(record.Id, record.Subject, record.CommittedAt);
        }
        return new RepositoryCompare(leftSide, rightSide, mergeBase);
    }

    private async Task<GitReference> ResolveCommitAsync(string main, string commit, CancellationToken ct)
    {
        var resolved = await _refs.ResolveAsync(main, commit, ct);
        if (resolved.Kind != GitReferenceKind.Commit)
            throw new AgwException(ErrorCodes.InvalidParam, "A commit object name is required.");
        return resolved;
    }

    private async Task<RepositoryCommit[]> AddDecorationsAsync(
        string main,
        RepositoryCommit[] commits,
        CancellationToken ct
    )
    {
        var decorations = await _refs.ReadDecorationsAsync(main, ct);
        return commits
            .Select(commit => commit with { Refs = decorations.TryGetValue(commit.Id, out var refs) ? refs : [] })
            .ToArray();
    }

    private static RepositoryCompareSide CreateCompareSide(
        string reference,
        string head,
        int count,
        GitCommitRead[] reads,
        IReadOnlyDictionary<string, RepositoryRef[]> decorations
    )
    {
        var truncated = reads.Length > MaxCompareCommits;
        var commits = reads
            .Take(MaxCompareCommits)
            .Select(read => new RepositoryCompareCommit
            {
                Id = read.Commit.Id,
                Parents = read.Commit.Parents,
                AuthorName = read.Commit.AuthorName,
                AuthorEmail = read.Commit.AuthorEmail,
                AuthoredAt = read.Commit.AuthoredAt,
                CommitterName = read.Commit.CommitterName,
                CommitterEmail = read.Commit.CommitterEmail,
                CommittedAt = read.Commit.CommittedAt,
                Subject = read.Commit.Subject,
                Refs = decorations.TryGetValue(read.Commit.Id, out var refs) ? refs : [],
                Equivalent = read.Mark == "=",
            })
            .ToArray();
        return new RepositoryCompareSide
        {
            Ref = reference,
            Head = head,
            Count = count,
            Commits = commits,
            Truncated = truncated,
        };
    }

    private static RepositoryBranch CreateBranch(string root, string name, string[] fields)
    {
        var checkoutPath = fields[4];
        var checkout = string.IsNullOrEmpty(checkoutPath) ? null : RepositoryLayout.ProjectRelative(root, checkoutPath);
        var isCheckedOutOutsideProject = !string.IsNullOrEmpty(checkoutPath) && checkout is null;
        var upstream = string.IsNullOrEmpty(fields[2]) ? null : fields[2];
        var track = fields[3];
        int? ahead = null;
        int? behind = null;
        var upstreamGone = false;
        if (upstream is not null)
        {
            if (track == "gone")
                upstreamGone = true;
            else
            {
                ahead = TrackCount(track, "ahead");
                behind = TrackCount(track, "behind");
            }
        }
        return new RepositoryBranch
        {
            Name = name,
            Head = fields[1],
            Subject = fields[6],
            CommittedAt = DateTimeOffset.Parse(fields[5], CultureInfo.InvariantCulture),
            Upstream = upstream,
            Ahead = ahead,
            Behind = behind,
            UpstreamGone = upstreamGone,
            Checkout = checkout,
            CheckedOutOutsideProject = isCheckedOutOutsideProject,
        };
    }

    private static List<string[]> ParseRefRecords(string output)
    {
        var normalized = output.Replace("\0\n", "\0", StringComparison.Ordinal);
        var fields = normalized.Split('\0');
        if (fields.Length > 0 && fields[^1].Length == 0)
            fields = fields[..^1];
        const int width = 7;
        if (fields.Length % width != 0)
            throw new AgwException(ErrorCodes.RepositoryStateConflict, "Git returned an invalid branch list.");
        var records = new List<string[]>(fields.Length / width);
        for (var index = 0; index < fields.Length; index += width)
        {
            fields[index + 6] = fields[index + 6].TrimEnd('\r', '\n');
            records.Add(fields[index..(index + width)]);
        }
        return records;
    }

    private static int TrackCount(string track, string direction)
    {
        var marker = $"{direction} ";
        var start = track.IndexOf(marker, StringComparison.Ordinal);
        if (start < 0)
            return 0;
        start += marker.Length;
        var end = track.IndexOf(',', start);
        var value = end < 0 ? track[start..] : track[start..end];
        return int.Parse(value, CultureInfo.InvariantCulture);
    }

    private async Task<string> ReadDiffOutputAsync(
        string main,
        string commit,
        string? baseCommit,
        IReadOnlyList<string> formatArguments,
        CancellationToken ct,
        IReadOnlyList<string>? pathspecs = null
    )
    {
        var arguments = DiffTreeArguments(commit, baseCommit, formatArguments, pathspecs);
        return await _git.RunCheckedAsync(main, arguments, ct);
    }

    private static List<string> DiffTreeArguments(
        string commit,
        string? baseCommit,
        IReadOnlyList<string> formatArguments,
        IReadOnlyList<string>? pathspecs
    )
    {
        var arguments = new List<string> { "diff-tree", "--no-commit-id", "-r", "-z", "-M" };
        arguments.AddRange(formatArguments);
        arguments.Add(baseCommit ?? "--root");
        arguments.Add(commit);
        arguments.Add("--");
        if (pathspecs is not null)
        {
            arguments.Insert(0, "--literal-pathspecs");
            arguments.AddRange(pathspecs);
        }
        return arguments;
    }

    private static ParsedFileChange[] ParseNameStatus(string output)
    {
        var fields = output.Split('\0', StringSplitOptions.RemoveEmptyEntries);
        var changes = new List<ParsedFileChange>();
        for (var index = 0; index < fields.Length; )
        {
            var statusField = fields[index++];
            var status = statusField[0] switch
            {
                'A' => RepositoryCommitFileStatus.Added,
                'M' => RepositoryCommitFileStatus.Modified,
                'D' => RepositoryCommitFileStatus.Deleted,
                'R' => RepositoryCommitFileStatus.Renamed,
                'C' => RepositoryCommitFileStatus.Copied,
                'T' => RepositoryCommitFileStatus.TypeChanged,
                _ => throw new AgwException(ErrorCodes.RepositoryStateConflict, "Git returned an invalid file status."),
            };
            var oldPath = status is RepositoryCommitFileStatus.Renamed or RepositoryCommitFileStatus.Copied
                ? fields[index++]
                : null;
            changes.Add(new(fields[index++], oldPath, status));
        }
        return changes.ToArray();
    }

    private static Dictionary<string, ParsedNumstat> ParseNumstat(string output)
    {
        var fields = output.Split('\0', StringSplitOptions.RemoveEmptyEntries);
        var stats = new Dictionary<string, ParsedNumstat>(StringComparer.Ordinal);
        for (var index = 0; index < fields.Length; )
        {
            var columns = fields[index++].Split('\t', 3);
            if (columns.Length != 3)
                throw new AgwException(ErrorCodes.RepositoryStateConflict, "Git returned invalid file statistics.");
            var oldPath = (string?)null;
            var path = columns[2];
            if (path.Length == 0)
            {
                oldPath = fields[index++];
                path = fields[index++];
            }
            stats[path] = new ParsedNumstat
            {
                Path = path,
                OldPath = oldPath,
                Additions = ParseLineCount(columns[0]),
                Deletions = ParseLineCount(columns[1]),
            };
        }
        return stats;
    }

    private static int? ParseLineCount(string value) =>
        value == "-" ? null : int.Parse(value, CultureInfo.InvariantCulture);

    private sealed record ParsedFileChange(string Path, string? OldPath, RepositoryCommitFileStatus Status);

    private sealed record ParsedNumstat
    {
        public required string Path { get; init; }
        public string? OldPath { get; init; }
        public int? Additions { get; init; }
        public int? Deletions { get; init; }
        public bool IsBinary => Additions is null && Deletions is null;
    }
}
