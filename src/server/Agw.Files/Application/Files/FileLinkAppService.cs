using Agw.Files.Abstracts;
using Agw.Shared.Exceptions;
using Agw.Shared.Runtime;
using Agw.Shared.Utils;

namespace Agw.Files.Application.Files;

public sealed class FileLinkAppService
{
    private readonly IProjectFileSystemConfigurationProvider _configurationProvider;
    private readonly IAgwFileSystemResolver _fileSystemResolver;

    public FileLinkAppService(
        IProjectFileSystemConfigurationProvider configurationProvider,
        IAgwFileSystemResolver fileSystemResolver
    )
    {
        _configurationProvider = configurationProvider;
        _fileSystemResolver = fileSystemResolver;
    }

    public async Task<(Guid? DirectoryId, string Path)> ResolveAsync(
        Guid projectId,
        string? path,
        bool absolute,
        CancellationToken cancellationToken
    )
    {
        if (projectId == Guid.Empty)
        {
            throw new AgwException(ErrorCodes.ResourceNotFound);
        }

        var linkPath = ValidatePath(path);
        var configuration = await GetRequiredConfigurationAsync(projectId, cancellationToken).ConfigureAwait(false);
        var snapshot = ProjectWorkspacePaths.CreateSnapshot(
            projectId,
            configuration.Workspace,
            configuration.AdditionalDirectories
        );
        var location = ResolveLocation(snapshot, linkPath, absolute);
        var localFileSystem = await ResolveSelectedDirectoryAsync(projectId, location, cancellationToken)
            .ConfigureAwait(false);
        var confinedFileSystem = localFileSystem.Confine([location.DirectoryPath]);
        var file = await confinedFileSystem.StatAsync(location.RelativePath, cancellationToken).ConfigureAwait(false);
        if (file is null)
        {
            throw new AgwException(ErrorCodes.FileNotFound);
        }

        if (file.IsDirectory)
        {
            throw new AgwException(ErrorCodes.InvalidParam, $"The file link points to a directory: {linkPath}");
        }

        return (location.DirectoryId, location.RelativePath);
    }

    private async Task<ILocalFileSystem> ResolveSelectedDirectoryAsync(
        Guid projectId,
        ResolvedLinkLocation location,
        CancellationToken cancellationToken
    )
    {
        var fileSystem = await _fileSystemResolver
            .ResolveAsync(projectId, location.DirectoryId, cancellationToken)
            .ConfigureAwait(false);
        var currentConfiguration = await GetRequiredConfigurationAsync(projectId, cancellationToken)
            .ConfigureAwait(false);
        var currentSnapshot = ProjectWorkspacePaths.CreateSnapshot(
            projectId,
            currentConfiguration.Workspace,
            currentConfiguration.AdditionalDirectories
        );

        if (!IsSelectedDirectoryCurrent(currentSnapshot, location))
        {
            throw new AgwException(ErrorCodes.FilePathOutsideRoot, "The selected project directory changed.");
        }

        if (fileSystem is not ILocalFileSystem localFileSystem)
        {
            throw new AgwException(ErrorCodes.FileOperationFailed, "File links require a local project directory.");
        }

        var resolvedDirectoryPath = Path.TrimEndingDirectorySeparator(
            localFileSystem.ResolvePhysicalPath(string.Empty)
        );
        if (!ProjectWorkspacePaths.Comparer.Equals(resolvedDirectoryPath, location.DirectoryPath))
        {
            throw new AgwException(ErrorCodes.FilePathOutsideRoot, "The selected project directory changed.");
        }

        return localFileSystem;
    }

    private async Task<ProjectFileSystemConfiguration> GetRequiredConfigurationAsync(
        Guid projectId,
        CancellationToken cancellationToken
    )
    {
        var configuration = await _configurationProvider.GetAsync(projectId, cancellationToken).ConfigureAwait(false);
        if (configuration is null || string.IsNullOrWhiteSpace(configuration.OwnerUserId))
        {
            throw new AgwException(ErrorCodes.ResourceNotFound);
        }

        return configuration;
    }

    private static string ValidatePath(string? path)
    {
        if (string.IsNullOrEmpty(path))
        {
            throw new AgwException(ErrorCodes.InvalidParam, "The file link path is required.");
        }

        if (path.Any(char.IsControl) || path.IndexOfAny(Path.GetInvalidPathChars()) >= 0)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "The file link path contains invalid characters.");
        }

        if (OperatingSystem.IsWindows())
        {
            var rootLength = Path.GetPathRoot(path)?.Length ?? 0;
            var segments = path[rootLength..]
                .Split(
                    [Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar],
                    StringSplitOptions.RemoveEmptyEntries
                );
            if (segments.Any(segment => segment.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0))
            {
                throw new AgwException(ErrorCodes.InvalidParam, "The file link path contains invalid characters.");
            }
        }

        return path;
    }

    private static ResolvedLinkLocation ResolveLocation(ProjectWorkspaceSnapshot snapshot, string path, bool absolute)
    {
        string fullPath;
        if (absolute)
        {
            fullPath = PathUtil.ExpandTilde(path);
            if (!Path.IsPathFullyQualified(fullPath))
            {
                throw new AgwException(
                    ErrorCodes.InvalidParam,
                    "An absolute file link requires a fully qualified path."
                );
            }

            fullPath = Path.TrimEndingDirectorySeparator(Path.GetFullPath(fullPath));
        }
        else
        {
            if (Path.IsPathRooted(path))
            {
                throw new AgwException(ErrorCodes.InvalidParam, "A relative file link requires a relative path.");
            }

            fullPath = Path.GetFullPath(Path.Combine(snapshot.Workspace, path));
            if (!ProjectWorkspacePaths.IsSameOrBelow(fullPath, snapshot.Workspace))
            {
                throw new AgwException(ErrorCodes.FilePathOutsideRoot);
            }
        }

        WorkspaceRoot[] directories =
        [
            new(null, snapshot.Workspace),
            .. snapshot.AdditionalDirectories.Select(directory => new WorkspaceRoot(directory.Id, directory.Path)),
        ];
        var selectedDirectory = directories
            .Where(directory => ProjectWorkspacePaths.IsSameOrBelow(fullPath, directory.Path))
            .OrderByDescending(directory => directory.Path.Length)
            .FirstOrDefault();
        if (selectedDirectory is null)
        {
            throw new AgwException(ErrorCodes.FilePathOutsideRoot);
        }

        var relativePath = Path.GetRelativePath(selectedDirectory.Path, fullPath);
        var normalizedRelativePath = relativePath.Replace(Path.DirectorySeparatorChar, '/');
        return new ResolvedLinkLocation(selectedDirectory.DirectoryId, selectedDirectory.Path, normalizedRelativePath);
    }

    private static bool IsSelectedDirectoryCurrent(ProjectWorkspaceSnapshot current, ResolvedLinkLocation location)
    {
        var currentDirectoryPath = location.DirectoryId is Guid directoryId
            ? current.AdditionalDirectories.FirstOrDefault(directory => directory.Id == directoryId)?.Path
            : current.Workspace;
        return currentDirectoryPath is not null
            && ProjectWorkspacePaths.Comparer.Equals(currentDirectoryPath, location.DirectoryPath);
    }

    private sealed record WorkspaceRoot(Guid? DirectoryId, string Path);

    private sealed record ResolvedLinkLocation(Guid? DirectoryId, string DirectoryPath, string RelativePath);
}
