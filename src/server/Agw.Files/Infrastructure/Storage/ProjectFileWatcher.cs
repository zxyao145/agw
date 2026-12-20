using System.Runtime.CompilerServices;
using System.Threading.Channels;
using Agw.Files.Abstracts;
using Agw.Files.Infrastructure.Git;
using Agw.Shared.Exceptions;

namespace Agw.Files.Infrastructure.Storage;

internal sealed class ProjectFileWatcher(IAgwFileSystemResolver resolver, TimeProvider time) : IProjectFileWatcher
{
    internal sealed class PendingChanges
    {
        private const int MaxPaths = 256;
        private readonly HashSet<(string Name, RepositoryWatcher.ChangeKind Kind)> _paths = [];
        private bool _resync;

        public void Add(string? path, RepositoryWatcher.ChangeKind kind)
        {
            if (_resync)
                return;
            if (string.IsNullOrEmpty(path) || (_paths.Add((path, kind)) && _paths.Count > MaxPaths))
            {
                _paths.Clear();
                _resync = true;
            }
        }

        public (bool Resync, (string Name, RepositoryWatcher.ChangeKind Kind)[] Paths) Drain()
        {
            var batch = (_resync, _paths.ToArray());
            _paths.Clear();
            _resync = false;
            return batch;
        }
    }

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
        var pending = new PendingChanges();
        void Signal(string? path, RepositoryWatcher.ChangeKind kind)
        {
            lock (pending)
            {
                pending.Add(path, kind);
                signals.Writer.TryWrite(true);
            }
        }

        using var watcher = RepositoryWatcher.CreateWatcher(fileSystem.ResolvePhysicalPath(""), false, Signal);
        watcher.NotifyFilter |= NotifyFilters.Size;
        watcher.Error += (_, _) => Signal(null, RepositoryWatcher.ChangeKind.File);
        var interval = TimeSpan.FromSeconds(20);
        using var timer = time.CreateTimer(_ => signals.Writer.TryWrite(true), null, interval, interval);
        watcher.EnableRaisingEvents = true;
        yield return new("ready");

        while (await signals.Reader.WaitToReadAsync(ct))
        {
            await Task.Delay(TimeSpan.FromMilliseconds(100), time, ct);
            (string Name, RepositoryWatcher.ChangeKind Kind)[] batch;
            bool resync;
            lock (pending)
            {
                signals.Reader.TryRead(out _);
                (resync, batch) = pending.Drain();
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
            foreach (var (name, kind) in batch)
            {
                if (kind != RepositoryWatcher.ChangeKind.File)
                {
                    changes.Add(new("git"));
                    continue;
                }
                var path = name.Replace(Path.DirectorySeparatorChar, '/');
                var fileName = Path.GetFileName(path);
                var marker = fileName.LastIndexOf(".agw-", StringComparison.Ordinal);
                if (marker > 1 && AtomicFileWrite.IsTemporaryNameOf(fileName, fileName[1..marker]))
                    continue;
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
