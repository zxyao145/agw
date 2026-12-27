namespace Agw.Integrations.Contracts;

public interface IConnectionAuthorizationFacade
{
    Task<IReadOnlyDictionary<Guid, string>> ListGitHubConnectionsAsync(CancellationToken cancellationToken);

    Task<string> GetAuthorizationHeaderAsync(Guid connectionId, CancellationToken cancellationToken);
}
