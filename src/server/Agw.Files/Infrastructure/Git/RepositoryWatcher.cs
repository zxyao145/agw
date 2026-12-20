using System.Runtime.CompilerServices;
using System.Threading.Channels;

namespace Agw.Files.Infrastructure.Git;

internal static class RepositoryWatcher
{
    private const int WindowsBufferSize = 64 * 1024;

    public static async IAsyncEnumerable<string> WatchAsync(
        GitCli git,
        string root,
        TimeProvider time,
        [EnumeratorCancellation] CancellationToken ct
    )
    {
        var signals = Channel.CreateBounded<bool>(1);
        var changes = 0;
        var watchers = new List<FileSystemWatcher>();
        var interval = TimeSpan.FromSeconds(20);
        using var heartbeat = time.CreateTimer(_ => signals.Writer.TryWrite(true), null, interval, interval);
        try
        {
            Watch(root, false);
            // 项目根目录可能是链接的 worktree。The Project root can itself be a linked worktree.
            if (File.Exists(RepositoryLayout.SafePath(root, ".git")))
            {
                await RepositoryLayout.RequireWorktreeRootAsync(git, root, ct);
                var common = await git.RunCheckedAsync(
                    root,
                    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
                    ct
                );
                Watch(common.TrimEnd('\r', '\n'), true);
            }
            yield return "ready";
            while (await signals.Reader.WaitToReadAsync(ct))
            {
                await Task.Delay(TimeSpan.FromMilliseconds(200), time, ct);
                signals.Reader.TryRead(out _);
                yield return Interlocked.Exchange(ref changes, 0) switch
                {
                    0 => "heartbeat",
                    1 => "files",
                    _ => "refs",
                };
            }
        }
        finally
        {
            foreach (var watcher in watchers)
                watcher.Dispose();
        }

        void Watch(string path, bool metadata)
        {
            var watcher = CreateWatcher(
                path,
                metadata,
                (_, kind) =>
                {
                    // 仅通知数据种类，不发送服务器路径。Send only the change category, never server paths.
                    Interlocked.Or(ref changes, kind == ChangeKind.Refs ? 2 : 1);
                    signals.Writer.TryWrite(true);
                }
            );
            watchers.Add(watcher);
            watcher.Error += (_, e) => signals.Writer.TryComplete(e.GetException());
            watcher.EnableRaisingEvents = true;
        }
    }

    internal enum ChangeKind
    {
        File,
        Index,
        Refs,
    }

    internal static FileSystemWatcher CreateWatcher(string path, bool metadata, Action<string?, ChangeKind> onChange)
    {
        var watcher = new FileSystemWatcher(path)
        {
            IncludeSubdirectories = true,
            NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite,
        };
        // Windows 在执行忽略规则前就会缓冲所有通知。
        // Windows buffers bursts of notifications before the ignore rules can filter them.
        if (OperatingSystem.IsWindows())
            watcher.InternalBufferSize = WindowsBufferSize;

        var ignores = new WatchIgnoreRules(path);
        watcher.Error += (_, _) => ignores.Clear();
        watcher.Created += Changed;
        watcher.Deleted += Changed;
        watcher.Changed += Changed;
        watcher.Renamed += (_, e) =>
        {
            Notify(e.OldName);
            Notify(e.Name);
        };
        return watcher;

        void Changed(object sender, FileSystemEventArgs e)
        {
            // 子项写入也会更新目录时间。Writing a child can also update the directory timestamp.
            if (e.ChangeType == WatcherChangeTypes.Changed && Directory.Exists(e.FullPath))
                return;
            Notify(e.Name);
        }

        void Notify(string? name)
        {
            var relative = "/" + name?.Replace(Path.DirectorySeparatorChar, '/');
            var index = relative.LastIndexOf("/.git/", StringComparison.OrdinalIgnoreCase);
            if (!metadata && index < 0 && !relative.EndsWith("/.git", StringComparison.OrdinalIgnoreCase))
            {
                if (!string.IsNullOrEmpty(name) && ignores.IsIgnored(name))
                    return;
                onChange(name, ChangeKind.File);
                return;
            }
            var gitPath = index >= 0 ? relative[(index + 5)..] : relative;
            if (
                gitPath.StartsWith("/objects/", StringComparison.Ordinal)
                || gitPath.EndsWith(".lock", StringComparison.Ordinal)
                || (!metadata && index > 0 && ignores.IsIgnored(relative[1..index]))
            )
                return;
            onChange(name, gitPath.EndsWith("/index", StringComparison.Ordinal) ? ChangeKind.Index : ChangeKind.Refs);
        }
    }
}
