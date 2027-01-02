using Agw.Extensions.Application.Marketplace;
using Agw.Extensions.Infrastructure.Packages;
using Agw.Shared.Exceptions;
using Agw.Shared.Runtime;

namespace Agw.Extensions.Infrastructure.Marketplace;

internal sealed class MarketplaceFiles : IMarketplaceFiles
{
    private readonly string _root;
    private readonly ExtensionPackageCache _cache;

    public MarketplaceFiles(AgwDataPaths paths, ExtensionPackageCache cache)
    {
        _root = Path.Combine(paths.Root, "extensions");
        _cache = cache;
    }

    public void RemoveRelease(string sha256, string releaseHash)
    {
        if (releaseHash.Length != 64 || !releaseHash.All(char.IsAsciiHexDigitLower))
            throw new AgwException(ErrorCodes.ExtensionPackageInvalid);
        EnsureManagedDirectory("source-packages");
        EnsureManagedDirectory("packages");
        _cache.DeleteSourceArchive(sha256);
        File.Delete(Path.Combine(_root, "packages", $"{releaseHash}.zip"));
        RemoveDirectory("releases", releaseHash);
    }

    public void RemoveData(Guid extensionId) => RemoveDirectory("data", extensionId.ToString("N"));

    private void EnsureManagedDirectory(string parent)
    {
        var root = new DirectoryInfo(_root);
        var container = new DirectoryInfo(Path.Combine(_root, parent));
        if (root.LinkTarget is not null || container.LinkTarget is not null)
            throw new AgwException(
                ErrorCodes.ExtensionPackageInvalid,
                "Managed extension directories cannot be symbolic links."
            );
    }

    private void RemoveDirectory(string parent, string name)
    {
        EnsureManagedDirectory(parent);
        var directory = new DirectoryInfo(Path.Combine(_root, parent, name));
        if (directory.LinkTarget is not null)
            throw new AgwException(
                ErrorCodes.ExtensionPackageInvalid,
                "Managed extension directories cannot be symbolic links."
            );
        if (directory.Exists)
            directory.Delete(recursive: true);
    }
}
