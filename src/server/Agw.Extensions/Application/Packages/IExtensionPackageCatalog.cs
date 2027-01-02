using Agw.Extensions.Contracts;

namespace Agw.Extensions.Application.Packages;

public sealed record ExtensionLocalPackage
{
    public required Guid ExtensionId { get; init; }
    public required ExtensionManifest Manifest { get; init; }
    public required string ManifestJson { get; init; }
    public required string ReleaseHash { get; init; }
    public required string PackageHash { get; init; }
    public required string SnapshotDirectory { get; init; }
    public required string ArchivePath { get; init; }
    public string? SourcePackageHash { get; init; }
    public string? SourceArchivePath { get; init; }
}

public sealed record ManagedExtensionArchive(Guid ExtensionId, string ArchivePath, string Sha256, string Version);

public sealed record ManagedExtensionStartup(
    IReadOnlyList<ManagedExtensionArchive> Packages,
    IReadOnlySet<Guid> SuppressedManualIds
);

public interface IManagedExtensionPackageProvider
{
    Task<ManagedExtensionStartup> GetStartupAsync(CancellationToken cancellationToken);
}

public interface IExtensionPackageCatalog
{
    IReadOnlyList<ExtensionLocalPackage> GetEntries();

    Task<ExtensionLocalPackage> PrepareAsync(byte[] sourceZip, CancellationToken cancellationToken);

    Task VerifyAdoptionAsync(Guid id, byte[] sourceZip, CancellationToken cancellationToken);

    Task ValidateReplacementAsync(ExtensionLocalPackage replacement, CancellationToken cancellationToken);

    (long Revision, IReadOnlyList<ExtensionCatalogEntry> Entries) GetDesktopCatalog(
        long? afterRevision,
        IReadOnlySet<Guid> activeDesktopExtensions
    );

    Task<Stream> GetDesktopPackageAsync(Guid extensionId, string releaseHash, CancellationToken cancellationToken);
}
