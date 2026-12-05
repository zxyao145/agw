using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Agents.Execution.Context;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Data.Entities.Executions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Execution.Persistence.Durable;

internal sealed class RecordedFlowModelCall
{
    private readonly IExecutionWriteGuard _guard;
    private readonly DurableExecutionFlowModelCallRecord _key;

    internal int SegmentIndex => _key.SegmentIndex;

    internal int CallIndex => _key.CallIndex;

    private RecordedFlowModelCall(IExecutionWriteGuard guard, DurableExecutionFlowModelCallRecord key)
    {
        _guard = guard;
        _key = key;
    }

    public static RecordedFlowModelCall? Begin(ExecutionScope? scope, string? relativeNodeId)
    {
        if (scope?.WriteGuard is not { } guard || scope.Executions is not { } registry)
            return null;
        var parentPath = scope.Context.Node?.NodePath;
        var nodePath = relativeNodeId == null ? parentPath : AgentflowNodePathRules.Append(parentPath, relativeNodeId);
        if (nodePath == null)
            return null;
        var nodeKey = AgentflowNodePathRules.SessionKey(scope.Context.TurnTargetId, nodePath);
        return new RecordedFlowModelCall(
            guard,
            new DurableExecutionFlowModelCallRecord
            {
                TurnId = scope.Context.TurnId,
                AgentflowNodeId = nodeKey,
                SegmentIndex = registry.SegmentIndex,
                CallIndex = registry.NextModelCall(nodeKey),
            }
        );
    }

    public async Task<T?> ReadAsync<T>(CancellationToken cancellationToken)
        where T : class
    {
        var call = await _guard
            .RunAsync(
                (services, token) =>
                    services
                        .GetRequiredService<IAgentsDbContext>()
                        .DurableExecutionFlowModelCalls.AsNoTracking()
                        .SingleOrDefaultAsync(
                            item =>
                                item.TurnId == _key.TurnId
                                && item.AgentflowNodeId == _key.AgentflowNodeId
                                && item.SegmentIndex == _key.SegmentIndex
                                && item.CallIndex == _key.CallIndex,
                            token
                        ),
                cancellationToken
            )
            .ConfigureAwait(false);
        return call == null
            ? null
            : DurableExecutionJson.DeserializeRequired<T>(call.ResponseJson, "workflow model response");
    }

    public Task RecordAsync<T>(T response, CancellationToken cancellationToken) =>
        _guard.RunAsync(
            async (services, token) =>
            {
                var database = services.GetRequiredService<IAgentsDbContext>();
                _key.ResponseJson = DurableExecutionJson.Serialize(response);
                database.DurableExecutionFlowModelCalls.Add(_key);
                return await database.SaveChangesAsync(token).ConfigureAwait(false);
            },
            cancellationToken
        );
}
