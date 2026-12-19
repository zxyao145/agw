using System.Runtime.CompilerServices;
using System.Threading.Channels;
using Agw.Files.Abstracts;
using Agw.Shared.Exceptions;

namespace Agw.Files.Infrastructure.Storage;

internal sealed class ProjectFileWatcher(IAgwFileSystemResolver resolver, TimeProvider time) : IProjectFileWatcher
{
    public async IAsyncEnumerable<ProjectFileChange> WatchAsync(
        Guid projectId,
        Guid? directoryId,
        [EnumeratorCancellation] CancellationToken ct
    )
    {
        if (projectId == Guid.Empty || directoryId == Guid.Empty)
            throw new AgwException(ErrorCodes.InvalidParam);

        async Task<ILocalFileSystem> ResolveAsync() =>
            await resolver.ResolveAsync(projectId, directoryId, ct) as ILocalFileSystem
            ?? throw new AgwException(ErrorCodes.ResourceNotFound);

        var fileSystem = await ResolveAsync();
        var signals = Channel.CreateBounded<bool>(1);
        var paths = new HashSet<string>(StringComparer.Ordinal);
        var overflow = false;
        void Signal(string? path)
        {
            lock (paths)
            {
                if (string.IsNullOrEmpty(path) || (!overflow && paths.Add(path) && paths.Count > 256))
                {
                    paths.Clear();
                    overflow = true;
                }
            }
            signals.Writer.TryWrite(true);
        }

        using var watcher = new FileSystemWatcher(fileSystem.ResolvePhysicalPath(""))
        {
            IncludeSubdirectories = true,
            NotifyFilter =
                NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite | NotifyFilters.Size,
        };
        watcher.Created += (_, e) => Signal(e.Name);
        watcher.Changed += (_, e) => Signal(e.Name);
        watcher.Deleted += (_, e) => Signal(e.Name);
        watcher.Renamed += (_, e) =>
        {
            Signal(e.OldName);
            Signal(e.Name);
        };
        watcher.Error += (_, _) => Signal(null);
        var interval = TimeSpan.FromSeconds(20);
        using var timer = time.CreateTimer(_ => signals.Writer.TryWrite(true), null, interval, interval);
        watcher.EnableRaisingEvents = true;
        yield return new("ready");

        while (await signals.Reader.WaitToReadAsync(ct))
        {
            await Task.Delay(TimeSpan.FromMilliseconds(100), time, ct);
            string[] batch;
            bool resync;
            lock (paths)
            {
                signals.Reader.TryRead(out _);
                batch = [.. paths];
                paths.Clear();
                resync = overflow;
                overflow = false;
            }
            // 目录身份改变时由客户端重新订阅。Reopen the subscription when the root identity changes.
            if (!ReferenceEquals(fileSystem, await ResolveAsync()))
            {
                yield return new("resync");
                yield break;
            }
            if (resync || batch.Length == 0)
            {
                yield return new(resync ? "resync" : "heartbeat");
                continue;
            }
            var changes = new HashSet<ProjectFileChange>();
            foreach (var name in batch)
            {
                var path = name.Replace(Path.DirectorySeparatorChar, '/');
                var fileName = Path.GetFileName(path);
                var marker = fileName.LastIndexOf(".agw-", StringComparison.Ordinal);
                if (marker > 1 && AtomicFileWrite.IsTemporaryNameOf(fileName, fileName[1..marker]))
                    continue;
                if (path.Split('/').Contains(".git", StringComparer.OrdinalIgnoreCase))
                {
                    changes.Add(new("git"));
                    continue;
                }
                var entry = await fileSystem.StatAsync(path, ct);
                if (entry is { IsDirectory: false })
                {
                    changes.Add(new("changed", path));
                    continue;
                }
                var parent = Path.GetDirectoryName(path)?.Replace(Path.DirectorySeparatorChar, '/') ?? "";
                if (!await fileSystem.ExistsDirectoryAsync(parent, ct))
                {
                    changes.Clear();
                    changes.Add(new("resync"));
                    break;
                }
                changes.Add(new("directory", parent));
            }
            foreach (var change in changes)
                yield return change;
        }
    }
}
