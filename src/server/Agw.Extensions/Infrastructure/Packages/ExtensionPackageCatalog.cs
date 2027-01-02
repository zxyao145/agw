using System.Buffers.Binary;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Agw.Extensions.Application.Packages;
using Agw.Extensions.Contracts;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Agw.Extensions.Infrastructure.Packages;

public sealed class ExtensionPackageCatalog : IExtensionPackageCatalog
{
    private readonly IHostEnvironment _environment;
    private readonly ExtensionOptions _options;
    private readonly ExtensionPackageCache _packages;
    private readonly IManagedExtensionPackageProvider? _managed;
    private readonly ILogger<ExtensionPackageCatalog>? _logger;
    private IReadOnlyList<ExtensionLocalPackage>? _entries;
    private readonly Dictionary<Guid, string> _manualDirectories = new();
    private readonly HashSet<Guid> _suppressedManualIds = new();
    private readonly Dictionary<Guid, ExtensionLocalPackage> _staged = new();
    private readonly object _gate = new();
    private readonly SemaphoreSlim _initializeGate = new(1, 1);

    public ExtensionPackageCatalog(
        IHostEnvironment environment,
        ExtensionPackageCache packages,
        IOptions<ExtensionOptions> options,
        IManagedExtensionPackageProvider? managed = null,
        ILogger<ExtensionPackageCatalog>? logger = null
    )
    {
        _environment = environment;
        _packages = packages;
        _options = options.Value;
        _managed = managed;
        _logger = logger;
    }

    public IReadOnlyList<ExtensionLocalPackage> GetEntries() =>
        Volatile.Read(ref _entries)
        ?? throw new AgwException(
            ErrorCodes.ExtensionUnavailable,
            "The extension package catalog has not been initialized."
        );

    public async Task InitializeAsync(CancellationToken cancellationToken)
    {
        await _initializeGate.WaitAsync(cancellationToken);
        try
        {
            if (Volatile.Read(ref _entries) is not null)
                return;
            _manualDirectories.Clear();
            _suppressedManualIds.Clear();
            await InitializeCoreAsync(cancellationToken);
        }
        finally
        {
            _initializeGate.Release();
        }
    }

    private async Task InitializeCoreAsync(CancellationToken cancellationToken)
    {
        if (_entries is not null)
            return;

        var startup = _managed is null
            ? new ManagedExtensionStartup([], new HashSet<Guid>())
            : await _managed.GetStartupAsync(cancellationToken);
        foreach (var id in startup.SuppressedManualIds.Concat(startup.Packages.Select(package => package.ExtensionId)))
            _suppressedManualIds.Add(id);
        var directory = Path.GetFullPath(_options.Directory, _environment.ContentRootPath);
        var entries = new List<ExtensionLocalPackage>();
        var ids = new HashSet<Guid>();
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (
            var childDirectory in System.IO.Directory.Exists(directory)
                ? System.IO.Directory.EnumerateDirectories(directory).Order(StringComparer.Ordinal)
                : Enumerable.Empty<string>()
        )
        {
            cancellationToken.ThrowIfCancellationRequested();
            var directoryName = Path.GetFileName(childDirectory);
            if (directoryName.StartsWith(".", StringComparison.Ordinal))
                continue;

            var manualId = await ReadManualIdAsync(childDirectory, cancellationToken);
            if (_suppressedManualIds.Contains(manualId))
                continue;
            if (!_manualDirectories.TryAdd(manualId, childDirectory))
                throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Extension ids must be unique.");

            var entry = await ReadChildAsync(childDirectory, cancellationToken);
            if (!ids.Add(entry.ExtensionId))
                throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Extension ids must be unique.");
            if (!names.Add(entry.Manifest.Name))
                throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Extension technical names must be unique.");
            entries.Add(entry);
        }
        foreach (var managed in startup.Packages)
        {
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                var expectedPath = GetSourceArchivePath(managed.Sha256);
                if (!string.Equals(Path.GetFullPath(managed.ArchivePath), expectedPath, StringComparison.Ordinal))
                    throw new AgwException(
                        ErrorCodes.ExtensionPackageInvalid,
                        "Managed extension archive path is invalid."
                    );
                var file = new FileInfo(expectedPath);
                if (!file.Exists || file.Length > _options.MaximumPackageBytes || file.LinkTarget is not null)
                    throw new AgwException(
                        ErrorCodes.ExtensionPackageInvalid,
                        "Managed extension archive is unavailable."
                    );
                var bytes = await File.ReadAllBytesAsync(expectedPath, cancellationToken);
                if (Convert.ToHexStringLower(SHA256.HashData(bytes)) != managed.Sha256)
                    throw new AgwException(
                        ErrorCodes.ExtensionPackageInvalid,
                        "Managed extension archive digest does not match."
                    );
                var package = await PrepareAsync(bytes, cancellationToken);
                if (package.ExtensionId != managed.ExtensionId || package.Manifest.Version != managed.Version)
                    throw new AgwException(
                        ErrorCodes.ExtensionPackageInvalid,
                        "Managed extension identity does not match."
                    );
                if (!ids.Add(package.ExtensionId) || !names.Add(package.Manifest.Name))
                    throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Managed extension identity conflicts.");
                entries.Add(package);
            }
            catch (Exception exception) when (exception is not OperationCanceledException)
            {
                _logger?.LogError(
                    exception,
                    "Managed extension {ExtensionId} could not be loaded",
                    managed.ExtensionId
                );
            }
        }
        Volatile.Write(ref _entries, Array.AsReadOnly(entries.ToArray()));
    }

    public async Task<ExtensionLocalPackage> PrepareAsync(byte[] sourceZip, CancellationToken cancellationToken)
    {
        if (sourceZip.Length == 0 || sourceZip.Length > _options.MaximumPackageBytes)
            throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Extension package size is invalid.");
        var bytes = sourceZip.ToArray();
        var package = await ExtensionPackageReader.ValidateAsync(bytes, _options, cancellationToken);
        ExtensionHostCompatibility.Validate(package.Manifest);
        return await CreateLocalPackageAsync(package, bytes, cancellationToken);
    }

    public string GetSourceArchivePath(string sha256) => _packages.GetSourceArchivePath(sha256);

    public async Task VerifyAdoptionAsync(Guid id, byte[] sourceZip, CancellationToken cancellationToken)
    {
        var local = GetValidPackage(id);
        var package = await ExtensionPackageReader.ValidateAsync(sourceZip, _options, cancellationToken);
        ExtensionHostCompatibility.Validate(package.Manifest);
        if (package.ReleaseHash != local.ReleaseHash || package.ManifestJson != local.ManifestJson)
            throw new AgwException(
                ErrorCodes.ExtensionOperationConflict,
                "The installed manifest does not match the archive."
            );
        await ValidateReplacementAsync(local, cancellationToken);
    }

    public async Task ValidateReplacementAsync(ExtensionLocalPackage replacement, CancellationToken cancellationToken)
    {
        string? manualDirectory;
        lock (_gate)
        {
            ValidateIdentity(replacement.ExtensionId, replacement);
            manualDirectory =
                !_suppressedManualIds.Contains(replacement.ExtensionId)
                && _manualDirectories.TryGetValue(replacement.ExtensionId, out var directory)
                    ? directory
                    : null;
        }
        if (manualDirectory is null)
            return;

        var manualFiles = await ReadFilesAsync(manualDirectory, cancellationToken);
        var manual = ExtensionPackageReader.ValidateFiles(manualFiles);
        var replacementFiles = await ReadFilesAsync(replacement.SnapshotDirectory, cancellationToken);
        if (
            manual.ManifestJson != replacement.ManifestJson
            || manualFiles.Count != replacementFiles.Count
            || manualFiles.Any(file =>
                !replacementFiles.TryGetValue(file.Key, out var contents)
                || !file.Value.AsSpan().SequenceEqual(contents)
            )
        )
            throw new AgwException(
                ErrorCodes.ExtensionOperationConflict,
                "The manual extension does not match the package."
            );
    }

    internal void ApplyReplacement(Guid extensionId, ExtensionLocalPackage? replacement)
    {
        lock (_gate)
        {
            ValidateIdentity(extensionId, replacement);
            var entries = GetEntries().Where(entry => entry.ExtensionId != extensionId).ToList();
            if (replacement is not null)
                entries.Add(replacement);
            _suppressedManualIds.Add(extensionId);
            Volatile.Write(ref _entries, Array.AsReadOnly(entries.OrderBy(entry => entry.ExtensionId).ToArray()));
            _staged.Remove(extensionId);
        }
    }

    internal void StageReplacement(ExtensionLocalPackage replacement)
    {
        lock (_gate)
        {
            ValidateIdentity(replacement.ExtensionId, replacement);
            _staged.Add(replacement.ExtensionId, replacement);
        }
    }

    internal void ClearStagedReplacement(Guid extensionId)
    {
        lock (_gate)
            _staged.Remove(extensionId);
    }

    internal bool HasRuntimeRelease(Guid extensionId, string releaseHash)
    {
        lock (_gate)
            return _staged.TryGetValue(extensionId, out var staged)
                ? staged.ReleaseHash == releaseHash
                : GetEntries().Any(entry => entry.ExtensionId == extensionId && entry.ReleaseHash == releaseHash);
    }

    private void ValidateIdentity(Guid extensionId, ExtensionLocalPackage? replacement)
    {
        if (extensionId == Guid.Empty || replacement is not null && replacement.ExtensionId != extensionId)
            throw new AgwException(ErrorCodes.ExtensionOperationConflict, "Extension identity does not match.");
        if (
            replacement is not null
            && GetEntries()
                .Any(entry => entry.ExtensionId != extensionId && entry.Manifest.Name == replacement.Manifest.Name)
        )
            throw new AgwException(
                ErrorCodes.ExtensionOperationConflict,
                "Extension technical name is already in use."
            );
    }

    private async Task<Guid> ReadManualIdAsync(string directory, CancellationToken cancellationToken)
    {
        if ((File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0)
            throw new AgwException(
                ErrorCodes.ExtensionPackageInvalid,
                "Extension directories cannot be symbolic links."
            );
        var path = Path.Combine(directory, "manifest.json");
        if (
            !File.Exists(path)
            || (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0
            || new FileInfo(path).Length > _options.MaximumExtractedBytes
        )
            throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Extension manifest is unavailable.");
        var manifest = ExtensionManifestReader.Parse(await File.ReadAllTextAsync(path, cancellationToken));
        return Guid.Parse(manifest.Id);
    }

    public ExtensionLocalPackage GetValidPackage(Guid extensionId)
    {
        var package = GetEntries().SingleOrDefault(entry => entry.ExtensionId == extensionId);
        return package ?? throw new AgwException(ErrorCodes.ExtensionNotFound);
    }

    public (long Revision, IReadOnlyList<ExtensionCatalogEntry> Entries) GetDesktopCatalog(
        long? afterRevision,
        IReadOnlySet<Guid> activeDesktopExtensions
    )
    {
        var entries = GetEntries()
            .Where(package =>
                package.Manifest.Targets.HasFlag(ExtensionTarget.Desktop)
                && activeDesktopExtensions.Contains(package.ExtensionId)
            )
            .OrderBy(package => package.ExtensionId)
            .Select(package =>
            {
                using var document = JsonDocument.Parse(package.ManifestJson!);
                return new ExtensionCatalogEntry
                {
                    Id = package.Manifest.Id,
                    Name = package.Manifest.Name,
                    DisplayName = package.Manifest.DisplayName,
                    Version = package.Manifest.Version,
                    ReleaseHash = package.ReleaseHash,
                    PackageHash = package.PackageHash,
                    Manifest = document.RootElement.Clone(),
                };
            })
            .ToArray();
        var revision = CreateRevision(entries);
        return (revision, afterRevision == revision ? [] : entries);
    }

    public async Task<Stream> GetDesktopPackageAsync(
        Guid extensionId,
        string releaseHash,
        CancellationToken cancellationToken
    )
    {
        var package = GetValidPackage(extensionId);
        if (
            !package.Manifest.Targets.HasFlag(ExtensionTarget.Desktop)
            || !string.Equals(package.ReleaseHash, releaseHash, StringComparison.Ordinal)
        )
            throw new AgwException(ErrorCodes.ExtensionNotFound);
        var stream = new FileStream(
            package.ArchivePath,
            FileMode.Open,
            FileAccess.Read,
            FileShare.Read | FileShare.Delete,
            64 * 1024,
            FileOptions.Asynchronous | FileOptions.SequentialScan
        );
        try
        {
            if (Convert.ToHexStringLower(await SHA256.HashDataAsync(stream, cancellationToken)) != package.PackageHash)
                throw new AgwException(ErrorCodes.ExtensionPackageCorrupted);
            stream.Position = 0;
            return stream;
        }
        catch
        {
            await stream.DisposeAsync();
            throw;
        }
    }

    private async Task<ExtensionLocalPackage> ReadChildAsync(string childDirectory, CancellationToken cancellationToken)
    {
        if ((File.GetAttributes(childDirectory) & FileAttributes.ReparsePoint) != 0)
            throw new AgwException(
                ErrorCodes.ExtensionPackageInvalid,
                "Extension directories cannot be symbolic links."
            );

        var files = await ReadFilesAsync(childDirectory, cancellationToken);
        var fileBytes = files.Values.Sum(contents => contents.LongLength);
        if (fileBytes > _options.MaximumPackageBytes)
            throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Extension package exceeds the size limit.");

        var package = ExtensionPackageReader.ValidateFiles(files);
        return await CreateLocalPackageAsync(package, null, cancellationToken);
    }

    private async Task<ExtensionLocalPackage> CreateLocalPackageAsync(
        ValidatedExtensionPackage package,
        byte[]? sourceZip,
        CancellationToken cancellationToken
    )
    {
        var files = package.Files;
        var manifest = package.Manifest;
        var (snapshotDirectory, _) = await _packages.MaterializeAsync(package, cancellationToken);
        var desktopBytes =
            manifest.Targets == (ExtensionTarget.Server | ExtensionTarget.Desktop)
                ? CreateArchive(
                    files
                        .Where(file =>
                            file.Key == "manifest.json" || file.Key.StartsWith("desktop/", StringComparison.Ordinal)
                        )
                        .ToDictionary(file => file.Key, file => file.Value, StringComparer.Ordinal)
                )
                : CreateArchive(files);
        var desktopPackageHash = Convert.ToHexStringLower(SHA256.HashData(desktopBytes));
        var archivePath = await _packages.CacheArchiveAsync(
            package.ReleaseHash,
            desktopPackageHash,
            desktopBytes,
            cancellationToken
        );
        string? sourceHash = null;
        string? sourcePath = null;
        if (sourceZip is not null)
        {
            sourceHash = Convert.ToHexStringLower(SHA256.HashData(sourceZip));
            sourcePath = await _packages.CacheValidatedSourceArchiveAsync(sourceHash, sourceZip, cancellationToken);
        }
        return new ExtensionLocalPackage
        {
            ExtensionId = Guid.Parse(manifest.Id),
            Manifest = package.Manifest,
            ManifestJson = package.ManifestJson,
            ReleaseHash = package.ReleaseHash,
            PackageHash = desktopPackageHash,
            SnapshotDirectory = snapshotDirectory,
            ArchivePath = archivePath,
            SourcePackageHash = sourceHash,
            SourceArchivePath = sourcePath,
        };
    }

    private async Task<Dictionary<string, byte[]>> ReadFilesAsync(string root, CancellationToken cancellationToken)
    {
        var files = new Dictionary<string, byte[]>(StringComparer.Ordinal);
        await ReadFilesAsync(root, root, files, 0, cancellationToken);
        return files;
    }

    private async Task<long> ReadFilesAsync(
        string root,
        string directory,
        Dictionary<string, byte[]> files,
        long totalBytes,
        CancellationToken cancellationToken
    )
    {
        foreach (var path in System.IO.Directory.EnumerateFileSystemEntries(directory).Order(StringComparer.Ordinal))
        {
            cancellationToken.ThrowIfCancellationRequested();
            var attributes = File.GetAttributes(path);
            if ((attributes & FileAttributes.ReparsePoint) != 0)
                throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Extension files cannot be symbolic links.");
            if ((attributes & FileAttributes.Directory) != 0)
            {
                totalBytes = await ReadFilesAsync(root, path, files, totalBytes, cancellationToken);
                continue;
            }

            var relativePath = Path.GetRelativePath(root, path).Replace(Path.DirectorySeparatorChar, '/');
            ExtensionManifestReader.ValidatePath(relativePath);
            var length = new FileInfo(path).Length;
            if (length > _options.MaximumExtractedBytes - totalBytes)
                throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Extension files exceed the size limit.");
            var contents = await File.ReadAllBytesAsync(path, cancellationToken);
            if (contents.LongLength > _options.MaximumExtractedBytes - totalBytes)
                throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Extension files exceed the size limit.");
            totalBytes += contents.LongLength;
            if (!files.TryAdd(relativePath, contents))
                throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Extension contains duplicate file names.");
        }
        return totalBytes;
    }

    private static byte[] CreateArchive(IReadOnlyDictionary<string, byte[]> files)
    {
        using var stream = new MemoryStream();
        using (var archive = new ZipArchive(stream, ZipArchiveMode.Create, leaveOpen: true))
        {
            foreach (var (path, contents) in files.OrderBy(file => file.Key, StringComparer.Ordinal))
            {
                var entry = archive.CreateEntry(path, CompressionLevel.NoCompression);
                entry.LastWriteTime = new DateTimeOffset(1980, 1, 1, 0, 0, 0, TimeSpan.Zero);
                using var output = entry.Open();
                output.Write(contents);
            }
        }
        return stream.ToArray();
    }

    private static long CreateRevision(IReadOnlyList<ExtensionCatalogEntry> entries)
    {
        var contents = string.Join(
            "\n",
            entries.Select(entry => $"{entry.Id}\0{entry.ReleaseHash}\0{entry.PackageHash}")
        );
        var digest = SHA256.HashData(Encoding.UTF8.GetBytes(contents));
        var revision = (long)(BinaryPrimitives.ReadUInt64LittleEndian(digest) & 0x1FFFFFFFFFFFFFUL);
        return revision == 0 ? 1 : revision;
    }
}
