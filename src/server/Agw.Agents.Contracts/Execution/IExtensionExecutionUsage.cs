namespace Agw.Agents.Contracts.Execution;

public interface IExtensionExecutionUsage
{
    Task<bool> HasNonterminalExecutionsAsync(Guid extensionId, CancellationToken cancellationToken = default);

    Task<IReadOnlyList<ExtensionExecutionUsage>> ListNonterminalExecutionsAsync(
        Guid extensionId,
        CancellationToken cancellationToken = default
    );
}

public sealed record ExtensionExecutionUsage(Guid ExecutionId, string Status);

public interface IInProcessExtensionExecutionUsage
{
    IReadOnlyList<ExtensionExecutionUsage> ListNonterminalExecutions(Guid extensionId);
}
