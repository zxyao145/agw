namespace Agw.Extensions.Application.Marketplace;

public sealed record MarketplaceSource(Uri Index, long Revision, string? Token)
{
    public override string ToString() => Index.GetLeftPart(UriPartial.Path);
}

public interface IMarketplaceFeed
{
    Task<MarketplaceEntry[]> CatalogAsync(MarketplaceSource source, CancellationToken cancellationToken);
    Task<MarketplaceVersion[]> VersionsAsync(MarketplaceSource source, Guid id, CancellationToken cancellationToken);
    Task<byte[]> DownloadAsync(
        MarketplaceSource source,
        Guid id,
        string version,
        string sha256,
        CancellationToken cancellationToken
    );
}
