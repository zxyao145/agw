namespace Agw.Files.Abstracts;

public sealed record ProjectFileChange(string Type, string? Path = null);

public interface IProjectFileWatcher
{
    IAsyncEnumerable<ProjectFileChange> WatchAsync(Guid projectId, Guid? directoryId, CancellationToken ct);
}
