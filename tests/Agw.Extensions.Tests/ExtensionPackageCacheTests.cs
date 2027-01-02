using System.Security.Cryptography;
using Agw.Extensions.Contracts;
using Agw.Extensions.Infrastructure.Packages;
using Agw.Shared.Exceptions;
using Agw.Shared.Runtime;
using Xunit;

namespace Agw.Extensions.Tests;

public sealed class ExtensionPackageCacheTests
{
    [Fact]
    public async Task CacheSourceArchiveAsync_CorruptedSource_RestoresOnlyVerifiedHash()
    {
        var root = Path.Combine(AppContext.BaseDirectory, "extension-cache-tests", Guid.CreateVersion7().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            var first = ExtensionPackageTests.CreatePackage("server/entry.dll", "first", "first");
            var second = ExtensionPackageTests.CreatePackage("server/entry.dll", "second", "second");
            var firstHash = Convert.ToHexStringLower(SHA256.HashData(first));
            var secondHash = Convert.ToHexStringLower(SHA256.HashData(second));
            var cache = new ExtensionPackageCache(AgwDataPaths.Resolve(root, root));
            var firstPath = await cache.CacheSourceArchiveAsync(
                firstHash,
                first,
                TestContext.Current.CancellationToken
            );
            var secondPath = await cache.CacheSourceArchiveAsync(
                secondHash,
                second,
                TestContext.Current.CancellationToken
            );
            var corrupted = first.ToArray();
            corrupted[^1] ^= 1;
            await File.WriteAllBytesAsync(firstPath, corrupted, TestContext.Current.CancellationToken);

            await Assert.ThrowsAsync<AgwException>(() =>
                cache.CacheSourceArchiveAsync(firstHash, corrupted, TestContext.Current.CancellationToken)
            );
            Assert.Equal(corrupted, await File.ReadAllBytesAsync(firstPath, TestContext.Current.CancellationToken));
            Assert.Equal(
                firstPath,
                await cache.CacheSourceArchiveAsync(firstHash, first, TestContext.Current.CancellationToken)
            );
            Assert.Equal(first, await File.ReadAllBytesAsync(firstPath, TestContext.Current.CancellationToken));
            Assert.Equal(second, await File.ReadAllBytesAsync(secondPath, TestContext.Current.CancellationToken));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public async Task MaterializeAsync_UnexpectedCachedFile_RejectsChangedSnapshot()
    {
        var root = Path.Combine(AppContext.BaseDirectory, "extension-cache-tests", Guid.CreateVersion7().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            var bytes = ExtensionPackageTests.CreatePackage("server/entry.dll", "entry", "entry");
            var package = await ExtensionPackageReader.ValidateAsync(
                bytes,
                new ExtensionOptions(),
                TestContext.Current.CancellationToken
            );
            var cache = new ExtensionPackageCache(AgwDataPaths.Resolve(root, root));
            var (directory, _) = await cache.MaterializeAsync(package, TestContext.Current.CancellationToken);
            await File.WriteAllTextAsync(
                Path.Combine(directory, "server", "unexpected.dll"),
                "extra",
                TestContext.Current.CancellationToken
            );

            var error = await Assert.ThrowsAsync<AgwException>(() =>
                cache.MaterializeAsync(package, TestContext.Current.CancellationToken)
            );
            Assert.Equal(ErrorCodes.ExtensionPackageInvalid.Code, error.Code);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public async Task CacheAsync_TwoInstancesSharingRoot_ReuseConcurrentWinners()
    {
        var root = Path.Combine(AppContext.BaseDirectory, "extension-cache-tests", Guid.CreateVersion7().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            var content = new string('x', 4 * 1024 * 1024);
            var bytes = ExtensionPackageTests.CreatePackage("server/entry.dll", content, content);
            var package = await ExtensionPackageReader.ValidateAsync(
                bytes,
                new ExtensionOptions(),
                TestContext.Current.CancellationToken
            );
            var paths = AgwDataPaths.Resolve(root, root);
            var firstCache = new ExtensionPackageCache(paths);
            var secondCache = new ExtensionPackageCache(paths);

            var materializationStart = new TaskCompletionSource<bool>(
                TaskCreationOptions.RunContinuationsAsynchronously
            );
            var firstMaterialization = MaterializeAsync(firstCache);
            var secondMaterialization = MaterializeAsync(secondCache);
            materializationStart.SetResult(true);
            var materialized = await Task.WhenAll(firstMaterialization, secondMaterialization);
            var expectedDirectory = Path.Combine(paths.Root, "extensions", "releases", package.ReleaseHash);
            Assert.All(materialized, result => Assert.Equal(expectedDirectory, result.Directory));
            Assert.Equal(
                content,
                await File.ReadAllTextAsync(
                    Path.Combine(expectedDirectory, "server", "entry.dll"),
                    TestContext.Current.CancellationToken
                )
            );

            var archiveStart = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            var firstArchive = CacheArchiveAsync(firstCache);
            var secondArchive = CacheArchiveAsync(secondCache);
            archiveStart.SetResult(true);
            var archives = await Task.WhenAll(firstArchive, secondArchive);
            var expectedArchive = Path.Combine(paths.Root, "extensions", "packages", $"{package.ReleaseHash}.zip");
            Assert.All(archives, archivePath => Assert.Equal(expectedArchive, archivePath));
            Assert.Equal(bytes, await File.ReadAllBytesAsync(expectedArchive, TestContext.Current.CancellationToken));

            async Task<(string Directory, ExtensionManifest Manifest)> MaterializeAsync(ExtensionPackageCache cache)
            {
                await materializationStart.Task;
                return await cache.MaterializeAsync(package, TestContext.Current.CancellationToken);
            }

            async Task<string> CacheArchiveAsync(ExtensionPackageCache cache)
            {
                await archiveStart.Task;
                return await cache.CacheArchiveAsync(
                    package.ReleaseHash,
                    Convert.ToHexStringLower(SHA256.HashData(bytes)),
                    bytes,
                    TestContext.Current.CancellationToken
                );
            }
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }
}
