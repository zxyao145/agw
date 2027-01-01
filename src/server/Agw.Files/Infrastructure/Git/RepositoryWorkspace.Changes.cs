using System.Text;
using Agw.Files.Abstracts;
using DiffPlex;
using DiffPlex.Chunkers;
using DiffPlex.Model;
using Microsoft.Extensions.Caching.Memory;

namespace Agw.Files.Infrastructure.Git;

public sealed partial class RepositoryWorkspace
{
    private const string PartialTextRequired = "Partial staging supports UTF-8 text files up to 2 MiB.";
    private const int MaxNativeIndexBytes = 2 * 1024 * 1024;

    public async Task DiscardChangeAsync(
        string root,
        string repository,
        string branch,
        string path,
        string status,
        CancellationToken ct
    )
    {
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var (worktree, name) = await RequireBranchCheckoutAsync(root, repository, branch, lease.Token);
        if ((await RequireFileChangeAsync(worktree, path, staged: false, lease.Token)).Status != status)
            throw Conflict("The change has been updated. Refresh Changes and try again.");
        await RequireCurrentBranchAsync(worktree, name, lease.Token);
        string[] action = status == "untracked" ? ["clean", "-f"] : ["restore", "--worktree"];
        await _git.RunCheckedAsync(worktree, ["--literal-pathspecs", .. action, "--", path], lease.Token);
    }

    private readonly record struct FileEntry(string? Mode, string? Id)
    {
        public override string ToString() => Mode is null ? "" : $"{Mode} {Id}";
    }

    private async Task<(string Status, FileEntry Head, FileEntry Index)> RequireFileChangeAsync(
        string worktree,
        string path,
        bool staged,
        CancellationToken ct
    )
    {
        if (!staged && Directory.Exists(RepositoryLayout.SafePath(worktree, path)))
            throw Conflict("Select an unstaged file without conflicts.");
        // 一次读取变更和对应的 HEAD、索引对象。Read the change and its HEAD and index objects together.
        var output = await _git.RunCheckedAsync(
            worktree,
            [
                "--literal-pathspecs",
                "--no-optional-locks",
                "status",
                "--porcelain=v2",
                "-z",
                "--no-renames",
                staged ? "--untracked-files=no" : "--untracked-files=all",
                "--",
                path,
            ],
            ct
        );
        foreach (var record in output.Split('\0', StringSplitOptions.RemoveEmptyEntries))
        {
            if (!staged && record.StartsWith("? ", StringComparison.Ordinal) && record[2..] == path)
                return ("untracked", default, default);
            if (!record.StartsWith("1 ", StringComparison.Ordinal))
                continue;
            var fields = record.Split(' ', 9);
            if (fields[8] != path)
                continue;
            var column = fields[1][staged ? 0 : 1];
            if (column == '.' || (!staged && column == 'A'))
                continue;
            var status = ChangeColumnStatus(column)!;
            if (status is "added" or "deleted")
                await RequireStandaloneChangeAsync(worktree, path, status, staged, ct);
            return (status, Entry(fields[3], fields[6]), Entry(fields[4], fields[7]));
        }
        throw Conflict(
            staged ? "Select a staged file without conflicts." : "Select an unstaged file without conflicts."
        );

        static FileEntry Entry(string mode, string id) => mode == "000000" ? default : new(mode, id);
    }

    private async Task RequireStandaloneChangeAsync(
        string worktree,
        string path,
        string status,
        bool staged,
        CancellationToken ct
    )
    {
        // 索引中只有新增或只有删除时，不可能构成重命名。小写过滤器排除指定类型。
        // All additions or all deletions cannot form a rename. Lowercase filters exclude that change type.
        if (staged)
        {
            var filter = status == "added" ? "--diff-filter=a" : "--diff-filter=d";
            var other = await _git.RunAsync(
                worktree,
                ["--literal-pathspecs", "diff", "--cached", "--quiet", "--no-renames", filter, "--"],
                ct
            );
            if (other.IsSuccess)
                return;
            if (other.ExitCode != 1)
                throw GitCli.CommandFailure("diff", other);
        }
        var changes = await ReadWorktreeChangesAsync(worktree, ct);
        if (
            !changes.Any(item =>
                item.Change.Path == path && (staged ? item.Change.StagedStatus : item.Change.UnstagedStatus) == status
            )
        )
            throw Conflict(
                staged ? "Select a staged file without conflicts." : "Select an unstaged file without conflicts."
            );
    }

    public async Task<RepositoryLineDiff> LineDiffAsync(
        string root,
        string repository,
        string branch,
        string path,
        CancellationToken ct,
        bool unstage = false
    )
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrEmpty(path) || path.Contains('\0'))
            throw Invalid("A file path is required.");
        var main = RepositoryLayout.MainPath(root, repository);
        using var primary = OpenObjectDatabase(main);
        var recent = primary is null && !branch.StartsWith('-') ? _checkoutHints.Get<string>((main, branch)) : null;
        var hint = recent is not null && recent != main ? ManagedCheckout(root, recent) : null;
        var registered =
            recent == main ? Task.FromResult<string?>(null) : FindLinkedCheckoutAsync(root, main, branch, primary, ct);
        var candidate = hint ?? await registered;
        var checkout = candidate is null
            ? ResolveCheckoutAsync(root, main, branch, primary, ct)
            : VerifyPreviewCheckoutAsync(root, main, branch, candidate, registered, ct);
        return await ReadCheckoutPreviewAsync(main, candidate, path, unstage, primary, checkout, ct);
    }

    public async Task<RepositoryFileLineDiff> FileLineDiffAsync(
        string root,
        string path,
        bool unstage,
        CancellationToken ct
    )
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrEmpty(path) || path.Contains('\0'))
            throw Invalid("A file path is required.");
        root = Path.TrimEndingDirectorySeparator(root);
        var fullPath = RepositoryLayout.SafePath(root, path);
        var directory =
            GitCommandService.FindGitDirectory(fullPath, root)
            ?? throw Conflict("No checked-out branch for this file.");
        var owner = new DirectoryInfo(directory);
        string? candidate = null;
        if (File.Exists(RepositoryLayout.SafePath(directory, ".git")) && !RepositoryLayout.IsSamePath(directory, root))
        {
            // 由 libgit2 解析工作树的 .git 文件，目录名可以与分支名、仓库名不同。
            // Let libgit2 resolve the .git file. The directory need not match the branch or repository name.
            var gitDir = LibGit2Sharp.Repository.Discover(directory);
            if (
                gitDir is null
                || new DirectoryInfo(gitDir).Parent
                    is not { Name: "worktrees", Parent: { Name: ".git", Parent: { } repository } }
            )
                throw Conflict("The file does not belong to a linked worktree.");
            owner = repository;
            candidate = directory;
        }
        var main = RepositoryLayout.MainPath(root, owner.Name);
        if (!RepositoryLayout.IsSamePath(main, owner.FullName))
            throw Conflict("The checkout does not belong to this Project.");
        var file = Path.GetRelativePath(directory, fullPath).Replace(Path.DirectorySeparatorChar, '/');
        using var primary = OpenObjectDatabase(main);
        var checkout = candidate is null
            ? ResolveCheckoutAsync(root, main, null, primary, ct)
            : VerifyFileCheckoutAsync(root, main, candidate, ct);
        var diff = await ReadCheckoutPreviewAsync(main, candidate, file, unstage, primary, checkout, ct);
        var branch = (await checkout).Branch;
        RememberCheckout(main, branch, candidate ?? main);
        return new(owner.Name, branch, file, diff);
    }

    private async Task<RepositoryLineDiff> ReadCheckoutPreviewAsync(
        string main,
        string? candidate,
        string path,
        bool unstage,
        LibGit2Sharp.Repository? primary,
        Task<(string Worktree, string Branch)> checkout,
        CancellationToken ct
    )
    {
        var nativeIndex = candidate is null && primary is not null && CanReadNativeIndex(primary) ? primary : null;
        // --stdin-paths 按行读取，并将开头的双引号当作 Git 路径引用。
        // --stdin-paths reads one path per line and interprets a leading double quote as Git quoting.
        var canSendPath = !path.StartsWith('"') && !path.AsSpan().ContainsAny('\r', '\n');
        if (nativeIndex is null && (unstage || canSendPath))
        {
            var gitPreview = await ReadGitPreviewAsync(candidate ?? main, path, unstage, primary, checkout, ct);
            if (gitPreview is not null)
                return gitPreview;
            // 目录发生变化时，丢弃旧目录的查询结果，使用 Git 刚核对过的目录。
            // If the branch moved, discard the speculative result and query the verified directory.
            var current = (await checkout).Worktree;
            if (!RepositoryLayout.IsSamePath(candidate ?? main, current))
            {
                gitPreview = await ReadGitPreviewAsync(current, path, unstage, primary, checkout, ct);
                if (gitPreview is not null)
                    return gitPreview;
            }
        }
        var (worktree, _) = await checkout;
        if (
            !unstage
            && nativeIndex is not null
            && RepositoryLayout.IsSamePath(main, worktree)
            && await ReadModifiedPreviewAsync(worktree, path, nativeIndex, ct) is { } preview
        )
            return preview;
        return (await ReadLineDiffAsync(worktree, path, unstage, ct, primary)).Diff;
    }

    private async Task<string?> FindLinkedCheckoutAsync(
        string root,
        string main,
        string branch,
        LibGit2Sharp.Repository? primary,
        CancellationToken ct
    )
    {
        var git = Path.Combine(main, ".git");
        if (
            branch.StartsWith('-')
            || !Directory.Exists(Path.Combine(git, "worktrees"))
            || File.Exists(Path.Combine(git, "commondir"))
        )
            return null;
        if (primary is null)
        {
            var checkouts = await ReadRegisteredCheckoutsAsync(main, ct);
            var target = checkouts.FirstOrDefault(item => item.Branch == branch);
            var directory = target is { IsMainWorktree: false } ? ManagedCheckout(root, target.Path) : null;
            if (directory is not null || target is { IsMainWorktree: true })
                RememberCheckout(main, branch, directory ?? main);
            return directory;
        }
        RequireNativeRoot(main, primary);
        if (primary.Head.CanonicalName == GitRefs.LocalReferencePrefix + branch)
            return null;
        foreach (var worktree in primary.Worktrees)
        {
            ct.ThrowIfCancellationRequested();
            using var linked = worktree?.WorktreeRepository;
            if (linked is not null && linked.Head.CanonicalName == GitRefs.LocalReferencePrefix + branch)
                return ManagedCheckout(root, Path.TrimEndingDirectorySeparator(linked.Info.WorkingDirectory));
        }
        return null;
    }

    private static string? ManagedCheckout(string root, string path)
    {
        if (RepositoryLayout.ProjectRelative(root, path) is not { } relative)
            return null;
        var directory = RepositoryLayout.SafePath(root, relative);
        return File.Exists(RepositoryLayout.SafePath(directory, ".git")) ? directory : null;
    }

    private async Task<GitBranchCheckout[]> ReadRegisteredCheckoutsAsync(string main, CancellationToken ct)
    {
        var checkouts = _refs.ListBranchCheckoutsAsync(main, ct);
        var verify = RepositoryLayout.RequireWorktreeRootAsync(_git, main, ct);
        await Task.WhenAll(verify, checkouts);
        return await checkouts;
    }

    private async Task<(string Worktree, string Branch)> VerifyFileCheckoutAsync(
        string root,
        string main,
        string candidate,
        CancellationToken ct
    )
    {
        var registered = ReadRegisteredCheckoutsAsync(main, ct);
        var head = RepositoryLayout.ReadLinkedBranchAsync(_git, main, candidate, ct);
        await Task.WhenAll(registered, head);
        var branch = await head;
        var target = (await registered).FirstOrDefault(item => item.Branch == branch);
        if (
            branch is null
            || branch.StartsWith('-')
            || target is not { IsMainWorktree: false }
            || ManagedCheckout(root, target.Path) is not { } current
            || !RepositoryLayout.IsSamePath(candidate, current)
        )
            throw Conflict("No checked-out branch for this file.");
        return (candidate, branch);
    }

    private async Task<(string Worktree, string Branch)> VerifyPreviewCheckoutAsync(
        string root,
        string main,
        string branch,
        string candidate,
        Task<string?> registered,
        CancellationToken ct
    )
    {
        var head = RepositoryLayout.ReadLinkedBranchAsync(_git, main, candidate, ct);
        await Task.WhenAll(registered, head);
        if (await registered is not { } current)
            return await ResolveCheckoutAsync(root, main, branch, null, ct);
        if (!RepositoryLayout.IsSamePath(candidate, current))
            head = RepositoryLayout.ReadLinkedBranchAsync(_git, main, current, ct);
        if (await head != branch)
            throw Conflict($"The checkout for {branch} changed. Refresh the branch and try again.");
        return (current, branch);
    }

    private async Task<RepositoryLineDiff?> ReadGitPreviewAsync(
        string worktree,
        string path,
        bool staged,
        LibGit2Sharp.Repository? objects,
        Task<(string Worktree, string Branch)> checkout,
        CancellationToken ct
    )
    {
        // 同时启动 Git 命令。只有工作树和索引条目通过验证后才向 hash-object 发送文件名。
        // Start Git commands together. Send the path to hash-object only after verifying the checkout and index entry.
        var entries = ReadPreviewEntriesAsync(worktree, path, staged, checkout, ct);
        async Task<string?> FileNameAsync() => (await entries).After.Mode is null ? null : path;
        async Task<string?> BeforeIdAsync() => (await entries).Before.Id;
        async Task<string?> AfterIdAsync()
        {
            if (staged)
                return (await entries).After.Id;
            var value = await _git.RunCheckedAsync(
                worktree,
                ["--work-tree=.", "hash-object", "-w", "--stdin-paths"],
                new GitRunOptions { InputLine = FileNameAsync() },
                ct
            );
            return value.Length == 0 ? null : value.TrimEnd('\r', '\n');
        }
        var afterId = AfterIdAsync();
        var before = ReadPreviewBlobAsync(worktree, BeforeIdAsync(), objects, ct);
        // 同一 libgit2 句柄按顺序读取。独立的 cat-file 进程可以同时等待对象 ID。
        // Serialize reads on one libgit2 handle. Independent cat-file processes can wait for IDs concurrently.
        if (objects is not null)
            await Task.WhenAll(entries, afterId, before);
        var after = ReadPreviewBlobAsync(worktree, afterId, objects, ct);
        await Task.WhenAll(entries, afterId, before, after);
        var (original, target) = await entries;
        var blob = await afterId;
        if ((original.Mode is null && target.Mode is null) || (!staged && original.Id == blob))
            return null;
        var version = staged ? $"staged:{original}:{target}" : $"{original}:{blob}:{original.Mode ?? target.Mode}";
        return BuildLineDiff(await before, await after, version);
    }

    private Task<GitLimitedResult> ReadRawChangeAsync(string worktree, string path, bool staged, CancellationToken ct)
    {
        string[] command = staged ? ["diff", "--cached"] : ["diff-files"];
        // 只保留一个路径和包含两个完整对象 ID 的 raw 记录头。
        // Bound the raw output to a single path and a header with two full object IDs.
        return _git.RunLimitedAsync(
            worktree,
            [
                "--work-tree=.",
                "--literal-pathspecs",
                "--no-optional-locks",
                .. command,
                "--raw",
                "--no-abbrev",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                "-z",
                "--",
                path,
            ],
            Encoding.UTF8.GetByteCount(path) + 256,
            new(),
            ct
        );
    }

    private async Task<(FileEntry Before, FileEntry After)> ReadPreviewEntriesAsync(
        string worktree,
        string path,
        bool staged,
        Task<(string Worktree, string Branch)> checkout,
        CancellationToken ct
    )
    {
        var status = ReadRawChangeAsync(worktree, path, staged, ct);
        await Task.WhenAll(checkout, status);
        if (!RepositoryLayout.IsSamePath(worktree, (await checkout).Worktree))
            return default;
        var file = staged ? null : new FileInfo(RepositoryLayout.SafePath(worktree, path));
        if (file is not null && Directory.Exists(file.FullName))
            throw Conflict("Select an unstaged file without conflicts.");
        var (result, truncated, _) = await status;
        if (!result.IsSuccess)
            throw GitCli.CommandFailure(staged ? "diff" : "diff-files", result);
        if (file is { Exists: true, Length: > MaxBlobBytes })
            return default;
        if (file is { Exists: true } && result.StandardOutput.Length == 0)
        {
            var untracked = await _git.RunCheckedAsync(
                worktree,
                ["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--", path],
                ct
            );
            return untracked == path + '\0' ? (default, new(WorkingFileMode(file.FullName), null)) : default;
        }
        if (truncated || result.StandardOutput.Split('\0', 3) is not [var header, var name, ""] || name != path)
            return default;
        var fields = header.Split(' ');
        if (staged && fields is [":000000", "100644" or "100755", _, var added, "A"])
        {
            await RequireStandaloneChangeAsync(worktree, path, "added", staged, ct);
            return (default, new(fields[1], added));
        }
        if (fields is [":100644" or ":100755", "000000", var deleted, _, "D"])
        {
            await RequireStandaloneChangeAsync(worktree, path, "deleted", staged, ct);
            return (new(fields[0][1..], deleted), default);
        }
        if (
            file is { Exists: false }
            || fields is not [":100644" or ":100755", "100644" or "100755", var id, var target, "M"]
        )
            return default;
        return (new(fields[0][1..], id), new(fields[1], staged ? target : null));
    }

    private async Task<string> ReadPreviewBlobAsync(
        string worktree,
        Task<string?> id,
        LibGit2Sharp.Repository? objects,
        CancellationToken ct
    )
    {
        if (objects is not null)
            return await ReadTextAsync(worktree, await id, ct, objects);
        const string header = "blob\n";
        var read = await _git.RunLimitedAsync(
            worktree,
            ["cat-file", "--batch=%(objecttype)"],
            (int)MaxBlobBytes + header.Length + 1,
            new GitRunOptions { InputLine = id },
            ct
        );
        if (!read.Result.IsSuccess)
            throw GitCli.CommandFailure("cat-file", read.Result);
        if (await id is null)
            return "";
        if (read.StandardOutputTruncated)
            throw Invalid(PartialTextRequired);
        var output = read.Result.StandardOutput;
        if (!output.StartsWith(header, StringComparison.Ordinal) || !output.EndsWith('\n'))
            throw Conflict("The file or index changed. Reopen the diff to review it.");
        return RequireText(output[header.Length..^1]);
    }

    // libgit2 会载入整个索引。对大索引和特殊索引使用 Git 的单路径查询。
    // libgit2 loads the entire index. Use Git's path-limited query for large or special indexes.
    private static bool CanReadNativeIndex(LibGit2Sharp.Repository objects) =>
        new FileInfo(Path.Combine(objects.Info.Path, "index")) is { Exists: true, Length: <= MaxNativeIndexBytes }
        && objects.Config.Get<string>("core.safecrlf") is null
        && objects.Config.Get<bool>("core.sparsecheckout")?.Value != true
        && !Directory.EnumerateFiles(objects.Info.Path, "sharedindex.*").Any();

    private async Task<RepositoryLineDiff?> ReadModifiedPreviewAsync(
        string worktree,
        string path,
        LibGit2Sharp.Repository objects,
        CancellationToken ct
    )
    {
        var file = new FileInfo(RepositoryLayout.SafePath(worktree, path));
        if (!file.Exists || file.Length > MaxBlobBytes)
            return null;
        var attributes = _git.RunCheckedAsync(worktree, ["check-attr", "-z", "--all", "--", path], ct);
        var entry = objects.Index[path];
        var status = objects.RetrieveStatus(path);
        var fields = (await attributes).Split('\0');
        if (
            entry is not { StageLevel: LibGit2Sharp.StageLevel.Staged, AssumeUnchanged: false }
            || entry.Path != path
            || entry.Mode is not (LibGit2Sharp.Mode.NonExecutableFile or LibGit2Sharp.Mode.ExecutableFile)
            || !status.HasFlag(LibGit2Sharp.FileStatus.ModifiedInWorkdir)
            || status.HasFlag(LibGit2Sharp.FileStatus.Conflicted)
        )
            return null;
        for (var i = 1; i < fields.Length; i += 3)
            if (fields[i] is "filter" or "working-tree-encoding" or "ident" or "crlf")
                return null;

        var mode = entry.Mode == LibGit2Sharp.Mode.ExecutableFile ? "100755" : "100644";
        var before = await ReadTextAsync(worktree, entry.Id.Sha, ct, objects);
        // Git 的自动换行转换取决于索引中已有的 CRLF。
        // Git's automatic line ending conversion depends on CRLF already present in the index.
        if (before.Contains("\r\n", StringComparison.Ordinal))
            return null;
        var data = await File.ReadAllBytesAsync(RepositoryLayout.SafePath(worktree, path), ct);
        if (data.Length > MaxBlobBytes)
            throw Invalid("Partial staging supports text files up to 2 MiB.");
        // 自定义转换已由 Git 处理。没有 CR 的文件可以直接使用同一份字节生成版本和预览。
        // Custom conversions go through Git. Without CR, the same bytes give both the version and the preview.
        string blob;
        string after;
        if (data.AsSpan().Contains((byte)'\r'))
        {
            using var stream = new MemoryStream(data, writable: false);
            blob = objects.ObjectDatabase.CreateBlob(stream, path).Id.Sha;
            after = await ReadTextAsync(worktree, blob, ct, objects);
        }
        else
        {
            after = RequireText(BlobEncoding.GetString(data));
            blob = objects.ObjectDatabase.Write<LibGit2Sharp.Blob>(data).Sha;
            if (objects.Refs[$"refs/replace/{blob}"] is not null)
                after = await ReadTextAsync(worktree, blob, ct, objects);
        }
        return BuildLineDiff(before, after, $"{mode} {entry.Id.Sha}:{blob}:{mode}");
    }

    private async Task<(RepositoryLineDiff Diff, string Mode, bool RemoveFromIndex)> ReadLineDiffAsync(
        string worktree,
        string path,
        bool unstage,
        CancellationToken ct,
        LibGit2Sharp.Repository? objects
    )
    {
        if (string.IsNullOrEmpty(path) || path.Contains('\0'))
            throw Invalid("A file path is required.");
        var (status, head, index) = await RequireFileChangeAsync(worktree, path, unstage, ct);
        if (
            index.Mode is not (null or "100644" or "100755")
            || (unstage && head.Mode is not (null or "100644" or "100755"))
        )
            throw Invalid("Select a regular text file.");
        if (unstage)
        {
            var entries = await Task.WhenAll(
                ReadTextAsync(worktree, head.Id, ct, objects),
                ReadTextAsync(worktree, index.Id, ct, objects)
            );
            return (
                BuildLineDiff(entries[0], entries[1], $"staged:{head}:{index}"),
                index.Mode ?? head.Mode ?? throw Conflict("The staged change no longer exists."),
                head.Mode is null
            );
        }

        var deleted = status == "deleted";
        var file = RepositoryLayout.SafePath(worktree, path);
        var mode = index.Mode ?? WorkingFileMode(file);
        if (!deleted && new FileInfo(file).Length > MaxBlobBytes)
            throw Invalid("Partial staging supports text files up to 2 MiB.");
        // 由 Git 应用文件的 clean 过滤规则。Let Git apply the file's clean filters.
        var working = deleted
            ? Task.FromResult("")
            : _git.RunCheckedAsync(worktree, ["hash-object", "-w", "--", path], ct);
        var indexedText = ReadTextAsync(worktree, index.Id, ct, objects);
        await Task.WhenAll(indexedText, working);
        var blob = (await working).Trim();
        var after = deleted ? "" : await ReadTextAsync(worktree, blob, ct, objects);
        return (BuildLineDiff(await indexedText, after, $"{index}:{blob}:{mode}"), mode, deleted);
    }

    private static string WorkingFileMode(string file) =>
        !OperatingSystem.IsWindows() && File.GetUnixFileMode(file).HasFlag(UnixFileMode.UserExecute)
            ? "100755"
            : "100644";

    private static DiffResult CompareLines(string before, string after)
    {
        var chunker = LineEndingsPreservingChunker.Instance;
        var left = chunker.Chunk(before);
        var right = chunker.Chunk(after);
        var start = 0;
        var endA = left.Count;
        var endB = right.Count;
        while (start < endA && start < endB && left[start] == right[start])
            start++;
        while (endA > start && endB > start && left[endA - 1] == right[endB - 1])
        {
            endA--;
            endB--;
        }

        // 中间没有相同行时，全部变更构成一个连续区块。
        // Without a shared line in the middle, all edits form a single block.
        if (
            endA > start
            && endB > start
            && left.Skip(start).Take(endA - start).Intersect(right.Skip(start).Take(endB - start)).Any()
        )
        {
            var lines = new CustomFunctionChunker(text => text == before ? left : right);
            return Differ.Instance.CreateDiffs(before, after, false, false, lines);
        }
        return new DiffResult(left, right, [new DiffBlock(start, endA - start, start, endB - start)]);
    }

    private static RepositoryLineDiff BuildLineDiff(string before, string after, string version)
    {
        var diff = CompareLines(before, after);
        var lines = new RepositoryDiffLine[diff.PiecesOld.Count + diff.DiffBlocks.Sum(block => block.InsertCountB)];
        var next = 0;
        var old = 0;
        foreach (var block in diff.DiffBlocks)
        {
            while (old < block.DeleteStartA)
                lines[next++] = new(" ", diff.PiecesOld[old++]);
            // 逐行配对替换内容，保留未选中行的位置。Pair replacements to keep unselected lines in place.
            for (var i = 0; i < Math.Max(block.DeleteCountA, block.InsertCountB); i++)
            {
                if (i < block.DeleteCountA)
                    lines[next++] = new("-", diff.PiecesOld[old++]);
                if (i < block.InsertCountB)
                    lines[next++] = new("+", diff.PiecesNew[block.InsertStartB + i]);
            }
        }
        while (old < diff.PiecesOld.Count)
            lines[next++] = new(" ", diff.PiecesOld[old++]);
        return new(version, lines);
    }

    private async Task<string> ReadTextAsync(
        string worktree,
        string? blob,
        CancellationToken ct,
        LibGit2Sharp.Repository? objects
    )
    {
        if (blob is null)
            return "";
        string content;
        if (objects is not null && objects.Refs[$"refs/replace/{blob}"] is null)
        {
            ct.ThrowIfCancellationRequested();
            var id = new LibGit2Sharp.ObjectId(blob);
            var metadata = objects.ObjectDatabase.RetrieveObjectMetadata(id);
            if (metadata.Size > MaxBlobBytes)
                throw Invalid(PartialTextRequired);
            content = ReadBlobContent(objects, id);
        }
        else
        {
            var text = await _git.RunLimitedAsync(worktree, ["cat-file", "blob", blob], (int)MaxBlobBytes, new(), ct);
            if (!text.Result.IsSuccess)
                throw GitCli.CommandFailure("cat-file", text.Result);
            if (text.StandardOutputTruncated)
                throw Invalid(PartialTextRequired);
            content = text.Result.StandardOutput;
        }
        return RequireText(content);
    }

    private static string RequireText(string content) =>
        content.IndexOfAny(['\0', '\uFFFD']) >= 0 ? throw Invalid(PartialTextRequired) : content;

    public async Task StageLinesAsync(
        string root,
        string repository,
        string branch,
        string path,
        string version,
        int[] lines,
        CancellationToken ct,
        bool unstage = false
    )
    {
        await using var lease = await RepositoryLayout.AcquireWorktreesLockAsync(_locks, root, ct);
        var (worktree, name) = await RequireBranchCheckoutAsync(root, repository, branch, lease.Token);
        using var objects = OpenObjectDatabase(worktree);
        var (diff, mode, removeFromIndex) = await ReadLineDiffAsync(worktree, path, unstage, lease.Token, objects);
        if (diff.Version != version)
            throw Conflict("The file or index changed. Reopen the diff to review it.");
        var selected = lines.ToHashSet();
        if (selected.Count == 0 || selected.Any(i => i < 0 || i >= diff.Lines.Length || diff.Lines[i].Kind == " "))
            throw Invalid("Select changed lines.");
        await RequireCurrentBranchAsync(worktree, name, lease.Token);
        if (removeFromIndex && selected.Count == diff.Lines.Length)
        {
            await _git.RunCheckedAsync(
                worktree,
                ["--literal-pathspecs", "update-index", "--force-remove", "--", path],
                lease.Token
            );
            return;
        }
        var selectedKind = unstage ? "-" : "+";
        var content = string.Concat(
            diff.Lines.Where((line, i) => line.Kind == " " || (line.Kind == selectedKind) == selected.Contains(i))
                .Select(line => line.Text)
        );
        var blob = (
            await _git.RunCheckedAsync(
                worktree,
                ["hash-object", "-w", "--stdin"],
                new GitRunOptions { StandardInput = content },
                lease.Token
            )
        ).Trim();
        await _git.RunCheckedAsync(
            worktree,
            ["update-index", "--add", "--cacheinfo", $"{mode},{blob},{path}"],
            lease.Token
        );
    }
}
