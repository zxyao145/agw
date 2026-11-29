using Agw.Agents.Contracts.Execution;

namespace Agw.Agents.Contracts.Catalog;

public interface IAgentTargetNamesFacade
{
    Task<IReadOnlyDictionary<Guid, string>> GetTargetNamesAsync(
        AgentRuntimeType type,
        IReadOnlyCollection<Guid> targetIds,
        CancellationToken cancellationToken
    );
}
