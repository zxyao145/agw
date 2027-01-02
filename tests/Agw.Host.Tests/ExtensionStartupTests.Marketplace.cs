using System.IO.Compression;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using Agw.Extensions.Application.Marketplace;
using Agw.Infrastructure.Data.Encryption;
using Agw.Shared.Exceptions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Data.Sqlite;
using Xunit;

namespace Agw.Host.Tests;

public sealed partial class ExtensionStartupTests
{
    private const string MarketplacePath = "/api/extensions/marketplace/";

    [Fact]
    public async Task Marketplace_SourceCredentials_RequiresHttpsProtectsTokenAndClearsItOnSourceChange()
    {
        var root = Path.Combine(AppContext.BaseDirectory, "test-data", Guid.CreateVersion7().ToString("N"));
        var token = TestContext.Current.CancellationToken;
        var secret = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
        try
        {
            await using var host = await RunningHost.StartAsync(root, Path.Combine(root, "installed"));
            var request = new MarketplaceSettingsRequest("http://example.test/index.json", 0, secret);
            using var rejected = await host.Client.PostAsJsonAsync(MarketplacePath + "settings", request, token);
            Assert.Equal(HttpStatusCode.BadRequest, rejected.StatusCode);
            Assert.DoesNotContain(secret, await rejected.Content.ReadAsStringAsync(token));
            request = request with { IndexUrl = "https://example.test/index.json" };
            var saved = await MarketplaceAsync<JsonElement>(host.Client, "settings", request);
            var read = await MarketplaceAsync<JsonElement>(host.Client, "settings");
            foreach (var response in new[] { saved, read })
            {
                Assert.True(response.GetProperty("hasToken").GetBoolean());
                Assert.False(response.TryGetProperty("token", out _));
                Assert.False(response.TryGetProperty("protectedToken", out _));
                Assert.DoesNotContain(secret, response.GetRawText());
            }

            await using var database = new SqliteConnection(
                $"Data Source={Path.Combine(root, "agw.db")};Pooling=False"
            );
            await database.OpenAsync(token);
            await using var command = database.CreateCommand();
            command.CommandText =
                "SELECT value_json FROM setting WHERE key = 'extensions.marketplace' AND user_id IS NULL";
            var stored = Assert.IsType<string>(await command.ExecuteScalarAsync(token));
            Assert.DoesNotContain(secret, stored);
            using var document = JsonDocument.Parse(stored);
            var ciphertext = document.RootElement.GetProperty("protectedToken").GetString();
            Assert.NotNull(ciphertext);
            var keys = new DirectoryInfo(Path.Combine(root, "data", "keys"));
            var provider = AgwDataProtectionConfiguration.CreatePersistedProvider(keys);
            Assert.Equal(secret, provider.CreateProtector("Agw.Extensions.Marketplace.Token.v1").Unprotect(ciphertext));
            var change = new MarketplaceSettingsRequest(
                "https://mirror.test/index.json",
                read.GetProperty("version").GetInt64()
            );
            var changed = await MarketplaceAsync<MarketplaceSettings>(host.Client, "settings", change);
            Assert.False(changed.HasToken);
            Assert.DoesNotContain(ciphertext, Assert.IsType<string>(await command.ExecuteScalarAsync(token)));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public async Task Marketplace_OfflineWithMissingArchive_RequiresConfirmedRetryAndKeepsDisabledAfterCacheRepair()
    {
        var root = Path.Combine(AppContext.BaseDirectory, "test-data", Guid.CreateVersion7().ToString("N"));
        var installed = Path.Combine(root, "installed");
        var token = TestContext.Current.CancellationToken;
        try
        {
            await using var feed = await StartMarketplaceAsync(root);
            var address = feed.Urls.Single();
            var request = new MarketplaceRequest("install", ExtensionId, "1.0.0");
            string archive;
            string sha;
            await using (var host = await RunningHost.StartAsync(root, installed))
            {
                var source = new MarketplaceSettingsRequest(address + "/index.json", 0);
                await MarketplaceAsync<MarketplaceSettings>(host.Client, "settings", source);
                var approved = await PreviewAsync(host.Client, request);
                var installedSettings = await MarketplaceAsync<MarketplaceSettings>(host.Client, "execute", approved);
                sha = Assert.Single(installedSettings.Installations).Sha256;
                archive = Path.Combine(root, "data", "extensions", "source-packages", $"{sha}.zip");
                await host.ToggleAsync(false);
                await host.WaitForStateAsync("Disabled");
            }

            await feed.StopAsync(token);
            File.Delete(archive);
            await using (var offline = await RunningHost.StartAsync(root, installed))
            {
                var client = offline.Client;
                var settings = await MarketplaceAsync<MarketplaceSettings>(client, "settings");
                Assert.Equal("failed", Assert.Single(settings.Installations).State);
                Assert.Empty(await offline.CatalogAsync());
                await AssertRejectedAsync(client, "preview", request);
                await using var online = await ServeMarketplaceAsync(Path.Combine(root, "feed"), address);
                var retry = request with { Action = "upgrade" };
                var preview = await PreviewAsync(client, retry, migration: true);
                await AssertRejectedAsync(client, "execute", preview with { ConfirmMigration = false });
                Assert.False(File.Exists(archive));
                var approved = await PreviewAsync(client, retry, migration: true);
                var recovered = await MarketplaceAsync<MarketplaceSettings>(client, "execute", approved);
                Assert.Equal("installed", Assert.Single(recovered.Installations).State);
                await offline.WaitForStateAsync("Disabled");
            }

            Assert.True(File.Exists(archive));
            await File.WriteAllBytesAsync(archive, RandomNumberGenerator.GetBytes(64), token);
            await using var sourceAgain = await ServeMarketplaceAsync(Path.Combine(root, "feed"), address);
            await using var repaired = await RunningHost.StartAsync(root, installed);
            Assert.Equal(sha, Convert.ToHexStringLower(SHA256.HashData(await File.ReadAllBytesAsync(archive, token))));
            await repaired.WaitForStateAsync("Disabled");
            Assert.Empty(await repaired.CatalogAsync());
            await repaired.ToggleAsync(true);
            await repaired.WaitForStateAsync("Active");
            await repaired.AssertPackageAsync(Assert.Single(await repaired.CatalogAsync()));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public async Task Marketplace_UpgradeAndReinstall_RequiresConfirmationAndPreservesDataUntilPurge()
    {
        var root = Path.Combine(AppContext.BaseDirectory, "test-data", Guid.CreateVersion7().ToString("N"));
        var installed = Path.Combine(root, "installed");
        var token = TestContext.Current.CancellationToken;
        try
        {
            await using var feed = await StartMarketplaceAsync(root);
            await using var host = await RunningHost.StartAsync(root, installed);
            var client = host.Client;
            var index = feed.Urls.Single() + "/index.json";
            var initial = await MarketplaceAsync<MarketplaceSettings>(client, "settings");
            var settings = new MarketplaceSettingsRequest(index, initial.Version);
            var configured = await MarketplaceAsync<MarketplaceSettings>(client, "settings", settings);
            Assert.Equal(index, configured.IndexUrl);
            Assert.False(configured.HasToken);
            await AssertRejectedAsync(client, "settings", settings);
            var entries = await MarketplaceAsync<MarketplaceEntry[]>(client, "catalog?q=CAL&type=tool&targets=3");
            Assert.Equal(ExtensionId, Assert.Single(entries).Id);
            Assert.Empty(await MarketplaceAsync<MarketplaceEntry[]>(client, "catalog?targets=1"));
            var versions = await MarketplaceAsync<MarketplaceVersion[]>(client, $"versions?extensionId={ExtensionId}");
            Assert.Equal(["2.0.0", "1.0.0"], versions.Select(item => item.Version));

            var install = new MarketplaceRequest("install", ExtensionId, "1.0.0");
            var approved = await PreviewAsync(client, install);
            var result = await MarketplaceAsync<MarketplaceSettings>(client, "execute", approved);
            Assert.Equal(versions[1].Sha256, Assert.Single(result.Installations).Sha256);
            await host.WaitForStateAsync("Active");
            await AssertRejectedAsync(client, "execute", approved);
            var data = Path.Combine(root, "data", "extensions", "data", ExtensionId.ToString("N"));
            var marker = Path.Combine(data, "calendar.txt");
            await File.WriteAllTextAsync(marker, "appointment", token);

            var upgrade = new MarketplaceRequest("upgrade", ExtensionId, "2.0.0");
            var unconfirmed = await PreviewAsync(client, upgrade, migration: true);
            await AssertRejectedAsync(client, "execute", unconfirmed with { ConfirmMigration = false });
            var pending = await PreviewAsync(client, upgrade, migration: true);
            var archive = Path.Combine(root, "feed", "2.0.0.zip");
            var original = await File.ReadAllBytesAsync(archive, token);
            await File.WriteAllBytesAsync(archive, RandomNumberGenerator.GetBytes(original.Length), token);
            using var rejected = await client.PostAsJsonAsync(MarketplacePath + "execute", pending, token);
            var error = await rejected.Content.ReadFromJsonAsync<JsonElement>(token);
            Assert.Equal(ErrorCodes.ExtensionPackageCorrupted.Code, error.GetProperty("code").GetInt32());
            await File.WriteAllBytesAsync(archive, original, token);
            await host.WaitForStateAsync("Active");
            Assert.Equal("1.0.0", Assert.Single(await host.ListAsync()).GetProperty("currentVersion").GetString());
            await MarketplaceAsync<MarketplaceSettings>(client, "execute", await PreviewAsync(client, upgrade, true));
            await host.WaitForStateAsync("Active");
            Assert.Equal("2.0.0", Assert.Single(await host.ListAsync()).GetProperty("currentVersion").GetString());
            var release = Assert.Single(await host.CatalogAsync());
            Assert.Equal(versions[0].ReleaseHash, release.GetProperty("releaseHash").GetString());
            await host.AssertPackageAsync(release);

            var uninstall = new MarketplaceRequest("uninstall", ExtensionId, "2.0.0");
            var removal = await PreviewAsync(client, uninstall);
            var retained = await MarketplaceAsync<MarketplaceSettings>(client, "execute", removal);
            Assert.Equal("retained", Assert.Single(retained.Installations).State);
            await host.AssertPackageUnavailableAsync(release);
            Assert.Equal("appointment", await File.ReadAllTextAsync(marker, token));
            var reinstall = await PreviewAsync(client, install with { Version = "2.0.0" }, migration: true);
            await MarketplaceAsync<MarketplaceSettings>(client, "execute", reinstall);
            await host.WaitForStateAsync("Active");
            Assert.Equal("appointment", await File.ReadAllTextAsync(marker, token));

            var purge = uninstall with { Purge = true };
            await AssertRejectedAsync(client, "execute", await PreviewAsync(client, purge));
            Assert.True(File.Exists(marker));
            var confirmed = (await PreviewAsync(client, purge)) with { ConfirmPurge = true };
            var purged = await MarketplaceAsync<MarketplaceSettings>(client, "execute", confirmed);
            Assert.Empty(purged.Installations);
            Assert.False(Directory.Exists(data));
            await host.AssertPackageUnavailableAsync(release);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public async Task Marketplace_AdoptAndSwitchSource_RestoresMissingArchiveOnceAndSuppressesManualCopyAfterPurge()
    {
        var root = Path.Combine(AppContext.BaseDirectory, "test-data", Guid.CreateVersion7().ToString("N"));
        var installed = Path.Combine(root, "1.0.0");
        try
        {
            await using var feed = await StartMarketplaceAsync(root);
            var index = feed.Urls.Single() + "/index.json";
            var mirror = feed.Urls.Single() + "/mirror.json";
            string archive;
            await using (var host = await RunningHost.StartAsync(root, installed))
            {
                var client = host.Client;
                await MarketplaceAsync<MarketplaceSettings>(
                    client,
                    "settings",
                    new MarketplaceSettingsRequest(index, 0)
                );
                await host.ToggleAsync(true);
                await host.WaitForStateAsync("Active");
                var request = new MarketplaceRequest("install", ExtensionId, "1.0.0");
                await AssertRejectedAsync(client, "preview", request);
                var extra = Path.Combine(installed, "calendar", "unlisted.txt");
                await File.WriteAllTextAsync(extra, "local change", TestContext.Current.CancellationToken);
                using var invalid = await client.PostAsJsonAsync(
                    MarketplacePath + "preview",
                    request with
                    {
                        Action = "adopt",
                    },
                    TestContext.Current.CancellationToken
                );
                Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
                var failure = await invalid.Content.ReadFromJsonAsync<JsonElement>(
                    TestContext.Current.CancellationToken
                );
                Assert.Equal(ErrorCodes.ExtensionPackageInvalid.Code, failure.GetProperty("code").GetInt32());
                await host.WaitForStateAsync("Active");
                File.Delete(extra);
                var adopt = await PreviewAsync(client, request with { Action = "adopt" });
                var adopted = await MarketplaceAsync<MarketplaceSettings>(client, "execute", adopt);
                var sha = Assert.Single(adopted.Installations).Sha256;
                var upgrade = new MarketplaceRequest("upgrade", ExtensionId, "2.0.0");
                var pending = await PreviewAsync(client, upgrade, migration: true);
                var change = new MarketplaceSettingsRequest(mirror, adopted.Version);
                await MarketplaceAsync<MarketplaceSettings>(client, "settings", change);
                await AssertRejectedAsync(client, "execute", pending);
                await AssertRejectedAsync(client, "preview", upgrade);
                var migrate = await PreviewAsync(client, request with { Action = "switchSource" });
                var switched = await MarketplaceAsync<MarketplaceSettings>(client, "execute", migrate);
                Assert.Equal(mirror, Assert.Single(switched.Installations).Source);
                archive = Path.Combine(root, "data", "extensions", "source-packages", $"{sha}.zip");
            }

            Assert.True(File.Exists(archive));
            File.Delete(archive);
            await using (var restored = await RunningHost.StartAsync(root, installed))
            {
                Assert.True(File.Exists(archive));
                await restored.WaitForStateAsync("Active");
                await restored.AssertPackageAsync(Assert.Single(await restored.CatalogAsync()));
                var purge = new MarketplaceRequest("uninstall", ExtensionId, "1.0.0", Purge: true);
                var approved = (await PreviewAsync(restored.Client, purge)) with { ConfirmPurge = true };
                await MarketplaceAsync<MarketplaceSettings>(restored.Client, "execute", approved);
            }

            Assert.True(File.Exists(Path.Combine(installed, "calendar", "manifest.json")));
            await using var restarted = await RunningHost.StartAsync(root, installed);
            Assert.Empty(await restarted.ListAsync());
            Assert.Empty(await restarted.CatalogAsync());
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    private static async Task<MarketplaceRequest> PreviewAsync(
        HttpClient client,
        MarketplaceRequest request,
        bool migration = false
    )
    {
        var preview = await MarketplaceAsync<MarketplacePreview>(client, "preview", request);
        Assert.Empty(preview.Blockers);
        Assert.Equal(migration, preview.RequiresMigrationConfirmation);
        Assert.False(string.IsNullOrEmpty(preview.Confirmation));
        return request with { Confirmation = preview.Confirmation, ConfirmMigration = migration };
    }

    private static async Task<T> MarketplaceAsync<T>(HttpClient client, string path, object? body = null)
    {
        var token = TestContext.Current.CancellationToken;
        using var response = body is null
            ? await client.GetAsync(MarketplacePath + path, token)
            : await client.PostAsJsonAsync(MarketplacePath + path, body, token);
        var json = await response.Content.ReadAsStringAsync(token);
        Assert.True(response.IsSuccessStatusCode, $"{path} {response.StatusCode}: {json}");
        using var document = JsonDocument.Parse(json);
        return document.RootElement.GetProperty("data").Deserialize<T>(JsonSerializerOptions.Web)!;
    }

    private static async Task AssertRejectedAsync(HttpClient client, string path, object request)
    {
        using var response = await client.PostAsJsonAsync(
            MarketplacePath + path,
            request,
            TestContext.Current.CancellationToken
        );
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
    }

    private static async Task<WebApplication> StartMarketplaceAsync(string root)
    {
        var token = TestContext.Current.CancellationToken;
        var feed = Directory.CreateDirectory(Path.Combine(root, "feed")).FullName;
        var versions = new List<object>();
        foreach (var version in new[] { "1.0.0", "2.0.0" })
        {
            var installed = Path.Combine(root, version);
            await WriteExtensionAsync(installed, version);
            var directory = Path.Combine(installed, "calendar");
            var manifest = await File.ReadAllBytesAsync(Path.Combine(directory, "manifest.json"), token);
            var packageUrl = $"{version}.zip";
            var archive = Path.Combine(feed, packageUrl);
            ZipFile.CreateFromDirectory(directory, archive);
            var bytes = await File.ReadAllBytesAsync(archive, token);
            versions.Add(
                new
                {
                    version,
                    packageUrl,
                    size = bytes.Length,
                    sha256 = Convert.ToHexStringLower(SHA256.HashData(bytes)),
                    releaseHash = Convert.ToHexStringLower(SHA256.HashData(manifest)),
                }
            );
        }
        var entry = new
        {
            id = ExtensionId,
            slug = "calendar",
            displayName = "Calendar",
            version = "2.0.0",
            targets = 3,
            types = new[] { "tool" },
            versionsUrl = "versions.json",
        };
        var resource = new Dictionary<string, string>
        {
            ["@type"] = "ExtensionCatalog/1.0.0",
            ["@id"] = "catalog.json",
        };
        var index = new { version = "1.0.0", resources = new[] { resource } };
        Task PublishAsync(string file, object document) =>
            File.WriteAllTextAsync(Path.Combine(feed, file), JsonSerializer.Serialize(document), token);
        await PublishAsync("versions.json", new { id = ExtensionId, versions });
        await PublishAsync("catalog.json", new { extensions = new[] { entry } });
        await PublishAsync("index.json", index);
        await PublishAsync("mirror.json", index);
        return await ServeMarketplaceAsync(feed, "http://127.0.0.1:0");
    }

    private static async Task<WebApplication> ServeMarketplaceAsync(string feed, string address)
    {
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions { WebRootPath = feed });
        builder.WebHost.UseUrls(address);
        var app = builder.Build();
        app.UseStaticFiles();
        await app.StartAsync(TestContext.Current.CancellationToken);
        return app;
    }
}
