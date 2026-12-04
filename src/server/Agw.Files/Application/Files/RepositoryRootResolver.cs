using Agw.Files.Abstracts;
using Agw.Shared.Exceptions;

namespace Agw.Files.Application.Files;

public sealed class RepositoryRootResolver
{
    private readonly IAgwFileSystemResolver _resolver;

    public RepositoryRootResolver(IAgwFileSystemResolver resolver) => _resolver = resolver;

    public async Task<string> ResolveAsync(Guid projectId, CancellationToken ct)
    {
        var fileSystem = await _resolver.ResolveAsync(projectId, ct);
        if (fileSystem is null)
            throw new AgwException(ErrorCodes.ResourceNotFound);
        if (fileSystem is not ILocalFileSystem local)
            throw new AgwException(
                ErrorCodes.InvalidParam,
                "Repository workspaces require a local project file system."
            );

        return local.ResolvePhysicalPath("");
    }
}
