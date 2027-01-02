using System.Security.Cryptography;
using Agw.Extensions.Contracts;
using Agw.Shared.Exceptions;
using Agw.Shared.Runtime;
using Microsoft.Extensions.Options;

namespace Agw.Extensions.Infrastructure.Packages;

public sealed class ExtensionPackageCache
{
    private readonly AgwDataPaths _paths;
    private readonly ExtensionOptions _options;
    private readonly SemaphoreSlim _gate = new(1, 1);

    public ExtensionPackageCache(AgwDataPaths paths, IOptions<ExtensionOptions>? options = null)
    {
        _paths = paths;
        _options = options?.Value ?? new ExtensionOptions();
    }

    public string GetSourceArchivePath(string sha256)
    {
        if (sha256.Length != 64 || sha256.Any(character => character is not (>= '0' and <= '9' or >= 'a' and <= 'f')))
            throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Extension package digest is invalid.");
        return Path.Combine(_paths.Root, "extensions", "source-packages", $"{sha256}.zip");
    }

    public async Task<string> CacheSourceArchiveAsync(string sha256, byte[] bytes, CancellationToken cancellationToken)
    {
        var path = GetSourceArchivePath(sha256);
        if (bytes.Length == 0 || bytes.Length > _options.MaximumPackageBytes)
            throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Extension package size is invalid.");
        var source = bytes.ToArray();
        if (Convert.ToHexStringLower(SHA256.HashData(source)) != sha256)
            throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Extension package digest does not match.");
        var package = await ExtensionPackageReader.ValidateAsync(source, _options, cancellationToken);
        ExtensionHostCompatibility.Validate(package.Manifest);
        return await CacheArchiveAtPathAsync(path, sha256, source, cancellationToken, replaceCorrupt: true);
    }

    internal Task<string> CacheValidatedSourceArchiveAsync(
        string sha256,
        byte[] bytes,
        CancellationToken cancellationToken
    ) => CacheArchiveAtPathAsync(GetSourceArchivePath(sha256), sha256, bytes, cancellationToken, replaceCorrupt: true);

    public void DeleteSourceArchive(string sha256) => File.Delete(GetSourceArchivePath(sha256));

    public async Task<(string Directory, ExtensionManifest Manifest)> MaterializeAsync(
        ValidatedExtensionPackage package,
        CancellationToken cancellationToken
    )
    {
        var releaseHash = package.ReleaseHash;
        await _gate.WaitAsync(cancellationToken);
        try
        {
            var directory = Path.Combine(_paths.Root, "extensions", "releases", releaseHash);
            if (Directory.Exists(directory))
            {
                await ValidateCachedDirectoryAsync(directory, package.Files, cancellationToken);
                return (directory, package.Manifest);
            }
            var stage = Path.Combine(_paths.Root, "extensions", "staging", Guid.CreateVersion7().ToString("N"));
            Directory.CreateDirectory(stage);
            try
            {
                foreach (var (relativePath, contents) in package.Files)
                {
                    var path = Path.Combine(stage, relativePath);
                    Directory.CreateDirectory(Path.GetDirectoryName(path)!);
                    await File.WriteAllBytesAsync(path, contents, cancellationToken);
                }
                Directory.CreateDirectory(Path.GetDirectoryName(directory)!);
                try
                {
                    Directory.Move(stage, directory);
                }
                catch (IOException) when (Directory.Exists(directory))
                {
                    await ValidateCachedDirectoryAsync(directory, package.Files, cancellationToken);
                }
                return (directory, package.Manifest);
            }
            finally
            {
                if (Directory.Exists(stage))
                    Directory.Delete(stage, recursive: true);
            }
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task<string> CacheArchiveAsync(
        string releaseHash,
        string packageHash,
        byte[] bytes,
        CancellationToken cancellationToken
    )
    {
        var archivePath = Path.Combine(_paths.Root, "extensions", "packages", $"{releaseHash}.zip");
        return await CacheArchiveAtPathAsync(archivePath, packageHash, bytes, cancellationToken);
    }

    private async Task<string> CacheArchiveAtPathAsync(
        string archivePath,
        string packageHash,
        byte[] bytes,
        CancellationToken cancellationToken,
        bool replaceCorrupt = false
    )
    {
        if (Convert.ToHexStringLower(SHA256.HashData(bytes)) != packageHash)
            throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Extension package digest does not match.");

        await _gate.WaitAsync(cancellationToken);
        try
        {
            if (new FileInfo(archivePath).LinkTarget is not null)
                throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Cached extension archive has changed.");
            if (File.Exists(archivePath))
            {
                if (new FileInfo(archivePath).Length == bytes.LongLength)
                {
                    var cached = await File.ReadAllBytesAsync(archivePath, cancellationToken);
                    if (Convert.ToHexStringLower(SHA256.HashData(cached)) == packageHash)
                    {
                        if (!cached.AsSpan().SequenceEqual(bytes))
                            throw new AgwException(
                                ErrorCodes.ExtensionPackageInvalid,
                                "Cached extension archive has changed."
                            );
                        return archivePath;
                    }
                }
                if (!replaceCorrupt)
                    throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Cached extension archive has changed.");
            }

            Directory.CreateDirectory(Path.GetDirectoryName(archivePath)!);
            var stage = archivePath + $".{Guid.CreateVersion7():N}.new";
            try
            {
                await File.WriteAllBytesAsync(stage, bytes, cancellationToken);
                try
                {
                    File.Move(stage, archivePath, overwrite: replaceCorrupt);
                }
                catch (IOException) when (File.Exists(archivePath))
                {
                    await ValidateCachedArchiveAsync(archivePath, packageHash, bytes, cancellationToken);
                }
                return archivePath;
            }
            finally
            {
                if (File.Exists(stage))
                    File.Delete(stage);
            }
        }
        finally
        {
            _gate.Release();
        }
    }

    private static async Task ValidateCachedDirectoryAsync(
        string directory,
        IReadOnlyDictionary<string, byte[]> files,
        CancellationToken cancellationToken
    )
    {
        if ((File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0)
            throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Cached extension directory has changed.");
        var seen = new HashSet<string>(StringComparer.Ordinal);
        await ValidateCachedFilesAsync(directory, directory, files, seen, cancellationToken);
        if (seen.Count != files.Count)
            throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Cached extension package has changed.");
    }

    private static async Task ValidateCachedFilesAsync(
        string root,
        string directory,
        IReadOnlyDictionary<string, byte[]> files,
        HashSet<string> seen,
        CancellationToken cancellationToken
    )
    {
        foreach (var path in Directory.EnumerateFileSystemEntries(directory))
        {
            cancellationToken.ThrowIfCancellationRequested();
            var attributes = File.GetAttributes(path);
            if ((attributes & FileAttributes.ReparsePoint) != 0)
                throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Cached extension package has changed.");
            if ((attributes & FileAttributes.Directory) != 0)
            {
                await ValidateCachedFilesAsync(root, path, files, seen, cancellationToken);
                continue;
            }
            var relativePath = Path.GetRelativePath(root, path).Replace('\\', '/');
            if (!files.TryGetValue(relativePath, out var contents) || new FileInfo(path).Length != contents.LongLength)
                throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Cached extension package has changed.");
            var cached = await File.ReadAllBytesAsync(path, cancellationToken);
            if (!contents.AsSpan().SequenceEqual(cached))
                throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Cached extension package has changed.");
            seen.Add(relativePath);
        }
    }

    private static async Task ValidateCachedArchiveAsync(
        string archivePath,
        string packageHash,
        byte[] bytes,
        CancellationToken cancellationToken
    )
    {
        if (new FileInfo(archivePath).LinkTarget is not null || new FileInfo(archivePath).Length != bytes.LongLength)
            throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Cached extension archive has changed.");
        var cached = await File.ReadAllBytesAsync(archivePath, cancellationToken);
        if (Convert.ToHexStringLower(SHA256.HashData(cached)) != packageHash || !cached.AsSpan().SequenceEqual(bytes))
            throw new AgwException(ErrorCodes.ExtensionPackageInvalid, "Cached extension archive has changed.");
    }
}
