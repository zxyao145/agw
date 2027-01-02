using System.Net;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using Agw.Extensions.Application.Marketplace;
using Agw.Shared.Exceptions;
using Agw.Shared.Net;
using Microsoft.Extensions.Options;
using Semver;

namespace Agw.Extensions.Infrastructure.Marketplace;

internal sealed class MarketplaceFeed : IMarketplaceFeed
{
    internal const string ClientName = "ExtensionMarketplace";
    internal const string PublicClientName = "ExtensionMarketplaceCdn";
    private const int MetadataLimit = 4 * 1024 * 1024;
    private readonly IHttpClientFactory _clients;
    private readonly TimeProvider _clock;
    private readonly int _packageLimit;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private Snapshot? _snapshot;

    public MarketplaceFeed(IHttpClientFactory clients, TimeProvider clock, IOptions<ExtensionOptions> options)
    {
        _clients = clients;
        _clock = clock;
        _packageLimit = options.Value.MaximumPackageBytes;
    }

    internal static SocketsHttpHandler Transport(bool external)
    {
        var handler = new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false };
        if (!external)
            return handler;
        handler.UseProxy = false;
        handler.ConnectCallback = async (context, ct) =>
        {
            var addresses = await PrivateNetworkAddresses.ResolveAsync(
                context.DnsEndPoint.Host,
                false,
                "Marketplace CDN must use a public address.",
                ct
            );
            var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
            try
            {
                await socket.ConnectAsync(addresses, context.DnsEndPoint.Port, ct);
                return new NetworkStream(socket, ownsSocket: true);
            }
            catch
            {
                socket.Dispose();
                throw;
            }
        };
        return handler;
    }

    public async Task<MarketplaceEntry[]> CatalogAsync(MarketplaceSource source, CancellationToken cancellationToken) =>
        (await GetCatalogAsync(source, cancellationToken)).Items.Values.Select(item => item.Entry).ToArray();

    public async Task<MarketplaceVersion[]> VersionsAsync(
        MarketplaceSource source,
        Guid id,
        CancellationToken cancellationToken
    ) => (await GetReleasesAsync(source, id, cancellationToken)).Select(release => release.Version).ToArray();

    public async Task<byte[]> DownloadAsync(
        MarketplaceSource source,
        Guid id,
        string version,
        string sha256,
        CancellationToken cancellationToken
    )
    {
        var releases = await GetReleasesAsync(source, id, cancellationToken);
        var release =
            releases.SingleOrDefault(item => item.Version.Version == version && item.Version.Sha256 == sha256)
            ?? throw new AgwException(
                ErrorCodes.ExtensionVersionMismatch,
                "The requested archive is no longer available."
            );
        var (content, _) = await FetchAsync(source, release.Url, (int)release.Version.Size, cancellationToken);
        if (content.LongLength != release.Version.Size || Convert.ToHexStringLower(SHA256.HashData(content)) != sha256)
            throw new AgwException(ErrorCodes.ExtensionPackageCorrupted, "The Marketplace ZIP failed verification.");
        return content;
    }

    private async Task<Snapshot> GetCatalogAsync(MarketplaceSource source, CancellationToken cancellationToken)
    {
        await _gate.WaitAsync(cancellationToken);
        try
        {
            if (
                _snapshot is { } previous
                && previous.Index == source.Index
                && previous.Revision == source.Revision
                && previous.Expires > _clock.GetUtcNow()
            )
                return previous;
            var (index, indexUrl) = await ReadAsync<IndexDocument>(source, source.Index, cancellationToken);
            if (index.Version != "1.0.0" || index.Resources is null)
                throw Invalid("Unsupported Marketplace index version.");
            var resource =
                index.Resources.FirstOrDefault(r => r?.Type == "ExtensionCatalog/1.0.0")
                ?? throw Invalid("The Marketplace does not advertise a supported extension catalog.");
            var (catalog, catalogUrl) = await ReadAsync<CatalogDocument>(
                source,
                Resolve(indexUrl, resource.Id),
                cancellationToken
            );
            var items = new Dictionary<Guid, CatalogItem>();
            var ids = new HashSet<Guid>();
            if (catalog.Extensions is null)
                throw Invalid("The Marketplace catalog is missing.");
            foreach (var item in catalog.Extensions)
            {
                if (
                    item is null
                    || item.Id == Guid.Empty
                    || !ids.Add(item.Id)
                    || string.IsNullOrWhiteSpace(item.DisplayName)
                    || string.IsNullOrWhiteSpace(item.Slug)
                    || item.Types is null
                    || item.Types.Any(string.IsNullOrWhiteSpace)
                    || !SemVersion.TryParse(item.Version, SemVersionStyles.Strict, out _)
                )
                    throw Invalid("Invalid or duplicate Marketplace entry.");
                if (item.Targets is not (1 or 3))
                    continue;
                var entry = new MarketplaceEntry(
                    item.Id,
                    item.Slug,
                    item.DisplayName,
                    item.Description ?? "",
                    item.Author ?? "",
                    item.Version,
                    item.Targets,
                    item.Types
                );
                items.Add(item.Id, new CatalogItem(entry, Resolve(catalogUrl, item.VersionsUrl)));
            }
            return _snapshot = new Snapshot(source.Index, source.Revision, _clock.GetUtcNow().AddMinutes(1), items);
        }
        finally
        {
            _gate.Release();
        }
    }

    private async Task<Release[]> GetReleasesAsync(
        MarketplaceSource source,
        Guid id,
        CancellationToken cancellationToken
    )
    {
        var snapshot = await GetCatalogAsync(source, cancellationToken);
        if (!snapshot.Items.TryGetValue(id, out var item))
            throw new AgwException(ErrorCodes.ExtensionNotFound);
        var (document, url) = await ReadAsync<VersionsDocument>(source, item.Versions, cancellationToken);
        if (document.Id != id || document.Versions is null)
            throw Invalid("The release list does not match the requested extension.");
        var versions = new HashSet<string>(StringComparer.Ordinal);
        var result = new List<Release>();
        foreach (var release in document.Versions)
        {
            if (
                release is null
                || !SemVersion.TryParse(release.Version, SemVersionStyles.Strict, out _)
                || !versions.Add(release.Version)
                || !IsDigest(release.Sha256)
                || !IsDigest(release.ReleaseHash)
                || release.Size <= 0
                || release.Size > _packageLimit
            )
                throw Invalid("Invalid or duplicate Marketplace release.");
            result.Add(
                new Release(
                    new MarketplaceVersion(release.Version, release.Sha256, release.ReleaseHash, release.Size),
                    Resolve(url, release.PackageUrl)
                )
            );
        }
        return result
            .OrderByDescending(
                r => SemVersion.Parse(r.Version.Version, SemVersionStyles.Strict),
                SemVersion.PrecedenceComparer
            )
            .ToArray();
    }

    private static bool IsDigest(string? digest) =>
        digest is { Length: 64 } && digest.All(c => c is >= 'a' and <= 'f' or >= '0' and <= '9');

    private static AgwException Invalid(string message) => new(ErrorCodes.ExtensionPackageInvalid, message);

    private static Uri Resolve(Uri parent, string? value)
    {
        if (
            string.IsNullOrWhiteSpace(value)
            || !Uri.TryCreate(parent, value, out var url)
            || url.Scheme is not ("https" or "http")
            || url.UserInfo.Length != 0
            || url.Fragment.Length != 0
        )
            throw Invalid("Invalid Marketplace resource address.");
        return url;
    }

    private async Task<(T Document, Uri Url)> ReadAsync<T>(
        MarketplaceSource source,
        Uri url,
        CancellationToken cancellationToken
    )
    {
        var (content, resolved) = await FetchAsync(source, url, MetadataLimit, cancellationToken);
        try
        {
            return (
                JsonSerializer.Deserialize<T>(content, JsonSerializerOptions.Web)
                    ?? throw Invalid("Empty Marketplace response."),
                resolved
            );
        }
        catch (JsonException)
        {
            throw Invalid("Invalid Marketplace JSON.");
        }
    }

    private async Task<(byte[] Content, Uri Url)> FetchAsync(
        MarketplaceSource source,
        Uri url,
        int limit,
        CancellationToken cancellationToken
    )
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(TimeSpan.FromMinutes(2));
        var ct = timeout.Token;
        try
        {
            for (var hop = 0; hop <= 4; hop++)
            {
                var local = source.Index.GetLeftPart(UriPartial.Authority) == url.GetLeftPart(UriPartial.Authority);
                if (!local && url.Scheme != Uri.UriSchemeHttps)
                    throw Invalid("Cross-origin Marketplace resources require HTTPS.");
                using var client = _clients.CreateClient(local ? ClientName : PublicClientName);
                using var request = new HttpRequestMessage(HttpMethod.Get, url);
                if (local && source.Token is not null && url.Scheme == Uri.UriSchemeHttps)
                    request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", source.Token);
                using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
                if (
                    response.StatusCode
                    is HttpStatusCode.Redirect
                        or HttpStatusCode.Moved
                        or HttpStatusCode.SeeOther
                        or HttpStatusCode.TemporaryRedirect
                        or HttpStatusCode.PermanentRedirect
                )
                {
                    url = Resolve(url, response.Headers.Location?.OriginalString);
                    continue;
                }
                if (!response.IsSuccessStatusCode)
                    throw new AgwException(
                        ErrorCodes.ExtensionUnavailable,
                        $"Marketplace returned HTTP {(int)response.StatusCode}."
                    );
                if (response.Content.Headers.ContentLength > limit)
                    throw new AgwException(ErrorCodes.ExtensionPayloadTooLarge);
                await using var stream = await response.Content.ReadAsStreamAsync(ct);
                using var output = new MemoryStream();
                var buffer = new byte[65536];
                int count;
                while ((count = await stream.ReadAsync(buffer, ct)) > 0)
                {
                    if (output.Length + count > limit)
                        throw new AgwException(ErrorCodes.ExtensionPayloadTooLarge);
                    output.Write(buffer, 0, count);
                }
                return (output.ToArray(), url);
            }
            throw Invalid("Too many Marketplace redirects.");
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            throw new AgwException(ErrorCodes.ExtensionUnavailable, "Marketplace request timed out.");
        }
        catch (Exception exception) when (exception is HttpRequestException or IOException)
        {
            throw new AgwException(ErrorCodes.ExtensionUnavailable, "Marketplace download failed.");
        }
    }

    private sealed record Snapshot(
        Uri Index,
        long Revision,
        DateTimeOffset Expires,
        Dictionary<Guid, CatalogItem> Items
    );

    private sealed record CatalogItem(MarketplaceEntry Entry, Uri Versions);

    private sealed record Release(MarketplaceVersion Version, Uri Url);

    private sealed record IndexDocument(string Version, Resource[] Resources);

    private sealed record Resource(
        [property: JsonPropertyName("@type")] string Type,
        [property: JsonPropertyName("@id")] string Id
    );

    private sealed record CatalogDocument(Entry[] Extensions);

    private sealed record Entry(
        Guid Id,
        string Slug,
        string DisplayName,
        string? Description,
        string? Author,
        string Version,
        int Targets,
        string[] Types,
        string VersionsUrl
    );

    private sealed record VersionsDocument(Guid Id, VersionEntry[] Versions);

    private sealed record VersionEntry(string Version, string Sha256, string ReleaseHash, long Size, string PackageUrl);
}
