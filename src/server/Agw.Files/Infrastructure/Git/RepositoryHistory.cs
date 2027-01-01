using System.Globalization;
using System.Text;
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
        CancellationToken ct,
        RepositoryLogFilter? filter = null
    )
    {
        if (skip < 0 || limit is < 1 or > MaxLogLimit)
            throw new AgwException(ErrorCodes.InvalidParam, $"Use skip >= 0 and a limit between 1 and {MaxLogLimit}.");
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, ct);
        var resolved = await _refs.ResolveAsync(main, reference, ct);
        var arguments = new List<string> { "--date-order", $"--skip={skip}", $"--max-count={limit + 1}" };
        if (filter is not null)
        {
            arguments.AddRange(["--fixed-strings", "--regexp-ignore-case"]);
            if (!string.IsNullOrEmpty(filter.Author))
                arguments.Add($"--author={filter.Author}");
            if (!string.IsNullOrEmpty(filter.Message))
                arguments.Add($"--grep={filter.Message}");
            if (!string.IsNullOrEmpty(filter.Content))
                arguments.Add($"-S{filter.Content}");
            if (!string.IsNullOrEmpty(filter.Path))
                arguments.Add("--follow");
        }
        arguments.Add(resolved.Commit);
        var commits = await _refs.ReadCommitsAsync(main, arguments, ct, filter?.Path, includeRefs: true);
        var hasMore = commits.Length > limit;
        return new RepositoryLog(resolved.Commit, hasMore ? commits[..limit] : commits, hasMore);
    }

    public async Task<string> BlameAsync(
        string root,
        string repository,
        string reference,
        string path,
        CancellationToken ct
    )
    {
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, ct);
        var resolved = await _refs.ResolveAsync(main, reference, ct);
        var result = await _git.RunLimitedAsync(
            main,
            [
                "--literal-pathspecs",
                "blame",
                "--no-progress",
                "--date=short",
                "--abbrev=12",
                resolved.Commit,
                "--",
                path,
            ],
            MaxPatchBytes,
            new(),
            ct
        );
        if (!result.Result.IsSuccess)
            throw GitCli.CommandFailure("blame", result.Result);
        if (result.StandardOutputTruncated || result.Result.StandardOutput.Contains('\0'))
            throw new AgwException(ErrorCodes.InvalidParam, "Blame requires text output up to 2 MiB.");
        return result.Result.StandardOutput;
    }

    public async Task<RepositoryReferences> ReferencesAsync(string root, string repository, CancellationToken ct)
    {
        var main = await RepositoryLayout.MainPathAsync(_git, root, repository, ct);
        var remotes = _refs.RemotesAsync(main, ct);
        var tags = _git.RunCheckedAsync(main, ["for-each-ref", "--format=%(refname:strip=2)", "refs/tags"], ct);
        await Task.WhenAll(remotes, tags);
        return new(await remotes, (await tags).Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries));
    }

    public async Task<RepositoryCommitDetail> ReadCommitAsync(
        string root,
        string repository,
        string commit,
        CancellationToken ct
    )
    {
        var main = await RequireCommitPathAsync(root, repository, commit, ct);
        var id = await ResolveCommitAsync(main, commit, ct);
        var record = _refs.ReadCommitRecordAsync(main, id, ct, includeRefs: true);
        var message = _refs.ReadCommitMessageAsync(main, id, ct);
        var nameStatus = _git.RunCheckedAsync(main, DiffTreeArguments(id, ["--no-commit-id", "--name-status"]), ct);
        var numstat = _git.RunCheckedAsync(main, DiffTreeArguments(id, ["--no-commit-id", "--numstat"]), ct);
        await Task.WhenAll(record, message, nameStatus, numstat);
        var commitRecord = await record;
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
            Commit = commitRecord,
            Message = (await message).TrimEnd('\n'),
            Base = commitRecord.Parents.FirstOrDefault(),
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
        var main = await RequireCommitPathAsync(root, repository, commit, ct);
        var pathspecs = oldPath is null ? new[] { path } : new[] { oldPath, path };
        var arguments = DiffTreeArguments(
            $"{commit}^{{commit}}",
            ["--format=%P", "--numstat", "-p", "--no-color", "--no-ext-diff", "--no-textconv", "--unified=3"],
            pathspecs
        );
        // 限定工作目录，读取提交对象时并行核对仓库路径和提交 ID。
        // Pin the worktree while verifying the repository root and commit ID alongside the object read.
        var revision = ResolveCommitAsync(main, commit, ct);
        // Git 用两个 NUL 分隔统计与补丁。仅补丁原始字节计入上限。
        // Git separates numstat and the patch with two NULs. Only raw patch bytes count toward the limit.
        const int metadataBytes = 64 * 1024;
        var read = _git.RunLimitedAsync(
            main,
            ["--work-tree=.", .. arguments],
            MaxPatchBytes + metadataBytes,
            new(),
            ct
        );
        await Task.WhenAll(revision, read);
        var id = await revision;
        var diff = await read;
        if (!diff.Result.IsSuccess)
            throw GitCli.CommandFailure("diff-tree", diff.Result);
        var output = diff.Result.StandardOutput;
        var parentsEnd = output.IndexOf('\0');
        var statsEnd = output.IndexOf("\0\0", parentsEnd + 1, StringComparison.Ordinal);
        if (
            parentsEnd < 0
            || statsEnd < 0
            || !ParseNumstat(output[(parentsEnd + 1)..statsEnd].TrimStart('\r', '\n'))
                .TryGetValue(path, out var selected)
            || selected.OldPath != oldPath
        )
            throw new AgwException(ErrorCodes.ResourceNotFound, $"File not found in commit: {path}.");
        var patchStart = statsEnd + 2;
        var patchBytes = diff.StandardOutputBytes - Encoding.UTF8.GetByteCount(output.AsSpan(0, patchStart));
        var tooLarge = !selected.IsBinary && (diff.StandardOutputTruncated || patchBytes > MaxPatchBytes);
        return new RepositoryFileDiff
        {
            Base = parentsEnd == 0 ? null : output[..id.Length],
            IsBinary = selected.IsBinary,
            TooLarge = tooLarge,
            Patch = selected.IsBinary || tooLarge ? null : output[patchStart..],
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
        var resolved = await Task.WhenAll(_refs.ResolveAsync(main, left, ct), _refs.ResolveAsync(main, right, ct));
        var leftRef = resolved[0];
        var rightRef = resolved[1];
        var range = $"{leftRef.Commit}...{rightRef.Commit}";
        var mergeBase = ReadMergeBaseAsync(main, leftRef.Commit, rightRef.Commit, ct);
        var counts = _git.RunCheckedAsync(main, ["rev-list", "--left-right", "--count", range], ct);
        var leftReads = _refs.ReadCommitsWithMarksAsync(
            main,
            ["--left-only", "--cherry-mark", "--date-order", $"--max-count={MaxCompareCommits + 1}", range],
            ct
        );
        var rightReads = _refs.ReadCommitsWithMarksAsync(
            main,
            ["--right-only", "--cherry-mark", "--date-order", $"--max-count={MaxCompareCommits + 1}", range],
            ct
        );
        await Task.WhenAll(mergeBase, counts, leftReads, rightReads);
        var totals = (await counts).Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        var leftCount = int.Parse(totals[0], CultureInfo.InvariantCulture);
        var rightCount = int.Parse(totals[1], CultureInfo.InvariantCulture);
        var leftSide = CreateCompareSide(left, leftRef.Commit, leftCount, await leftReads);
        var rightSide = CreateCompareSide(right, rightRef.Commit, rightCount, await rightReads);
        return new RepositoryCompare(leftSide, rightSide, await mergeBase);
    }

    private async Task<RepositoryMergeBase?> ReadMergeBaseAsync(
        string main,
        string left,
        string right,
        CancellationToken ct
    )
    {
        var result = await _git.RunAsync(main, ["merge-base", left, right], ct);
        if (result.ExitCode == 1 && string.IsNullOrWhiteSpace(result.StandardOutput))
            return null;
        if (!result.IsSuccess)
            throw GitCli.CommandFailure("merge-base", result);
        var record = await _refs.ReadCommitRecordAsync(main, result.StandardOutput.Trim(), ct);
        return new RepositoryMergeBase(record.Id, record.Subject, record.CommittedAt);
    }

    private async Task<string> RequireCommitPathAsync(
        string root,
        string repository,
        string commit,
        CancellationToken ct
    )
    {
        if (!GitRefs.IsCommitId(commit))
        {
            var checkout = await RepositoryLayout.MainPathAsync(_git, root, repository, ct);
            await _refs.ResolveAsync(checkout, commit, ct);
            throw new AgwException(ErrorCodes.InvalidParam, "A commit object name is required.");
        }
        return RepositoryLayout.MainPath(root, repository);
    }

    private async Task<string> ResolveCommitAsync(string main, string commit, CancellationToken ct) =>
        await RepositoryLayout.ResolveMainRevisionAsync(_git, main, commit, ct)
        ?? throw new AgwException(ErrorCodes.ResourceNotFound, $"Reference not found: {commit}.");

    private static RepositoryCompareSide CreateCompareSide(
        string reference,
        string head,
        int count,
        GitCommitRead[] reads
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
                Refs = read.Commit.Refs,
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

    private static List<string> DiffTreeArguments(
        string commit,
        IReadOnlyList<string> formatArguments,
        IReadOnlyList<string>? pathspecs = null
    )
    {
        // 让 Git 选择第一个父提交，文件差异与提交信息可以同时读取。
        // Let Git select the first parent so diffs can load alongside the commit metadata.
        var arguments = new List<string> { "diff-tree", "--root", "--diff-merges=first-parent", "-r", "-z", "-M" };
        arguments.AddRange(formatArguments);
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
