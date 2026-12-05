using Agw.Agents.Application.Persistence;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Persistence.Durable;

internal sealed class DurableExecutionInstanceStore
{
    private readonly IAgentsDbContext _dbContext;
    private readonly ILogger<DurableExecutionInstanceStore> _logger;

    public DurableExecutionInstanceStore(IAgentsDbContext dbContext, ILogger<DurableExecutionInstanceStore> logger)
    {
        _dbContext = dbContext;
        _logger = logger;
    }

    public Task<DurableExecutionInstanceRecord?> FindAsync(Guid turnId, Guid executionId, CancellationToken token) =>
        _dbContext
            .DurableExecutionInstances.AsNoTracking()
            .SingleOrDefaultAsync(item => item.TurnId == turnId && item.Id == executionId, token);

    public Task<DurableExecutionInstanceRecord?> FindByActivationAsync(
        Guid turnId,
        string key,
        int activation,
        CancellationToken token
    ) =>
        _dbContext
            .DurableExecutionInstances.AsNoTracking()
            .SingleOrDefaultAsync(
                item => item.TurnId == turnId && item.AgentflowNodeId == key && item.ActivationIndex == activation,
                token
            );

    public Task<int> CountBeforeSegmentAsync(
        Guid turnId,
        string sessionKey,
        int segmentIndex,
        CancellationToken token
    ) =>
        _dbContext.DurableExecutionInstances.CountAsync(
            item => item.TurnId == turnId && item.AgentflowNodeId == sessionKey && item.SegmentIndex < segmentIndex,
            token
        );

    public async Task<DurableExecutionInstanceRecord> OpenOrFindAsync(
        DurableExecutionInstanceRecord input,
        Func<CancellationToken, Task<string?>> takeModeRequest,
        CancellationToken token
    )
    {
        var existing = await _dbContext
            .DurableExecutionInstances.AsNoTracking()
            .SingleOrDefaultAsync(
                item =>
                    item.TurnId == input.TurnId
                    && item.AgentflowNodeId == input.AgentflowNodeId
                    && item.ActivationIndex == input.ActivationIndex,
                token
            )
            .ConfigureAwait(false);
        if (existing is { Status: DurableInstanceStatus.Closed, ResultJson: null })
        {
            throw new AgwException(ErrorCodes.DurableExecutionConflict);
        }
        if (existing != null)
            return existing;
        input.Status = DurableInstanceStatus.Open;
        input.RequestedMode = await takeModeRequest(token).ConfigureAwait(false);
        _dbContext.DurableExecutionInstances.Add(input);
        await _dbContext.SaveChangesAsync(token).ConfigureAwait(false);
        _logger.LogDebug(
            "Opened durable execution instance {ExecutionId} for turn {TurnId} at node {NodePath} activation {ActivationIndex}.",
            input.Id,
            input.TurnId,
            input.NodePath,
            input.ActivationIndex
        );
        return input;
    }

    public async Task<bool> SaveCheckpointAsync(
        Guid turnId,
        Guid executionId,
        string checkpointJson,
        CancellationToken token
    )
    {
        var instance =
            await _dbContext
                .DurableExecutionInstances.Where(item =>
                    item.TurnId == turnId && item.Id == executionId && item.ResultJson == null
                )
                .SingleOrDefaultAsync(token)
                .ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.DurableExecutionConflict);
        instance.CheckpointJson = checkpointJson;
        await _dbContext.SaveChangesAsync(token).ConfigureAwait(false);
        _logger.LogDebug(
            "Saved a checkpoint for durable execution instance {ExecutionId} in turn {TurnId}.",
            executionId,
            turnId
        );
        return true;
    }

    public async Task<bool> CompleteAsync(Guid turnId, Guid executionId, string resultJson, CancellationToken token)
    {
        var instance =
            await _dbContext
                .DurableExecutionInstances.Where(item => item.TurnId == turnId && item.Id == executionId)
                .SingleOrDefaultAsync(token)
                .ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.DurableExecutionConflict);
        instance.ResultJson = resultJson;
        instance.Status = DurableInstanceStatus.Closed;
        await _dbContext.SaveChangesAsync(token).ConfigureAwait(false);
        _logger.LogDebug("Completed durable execution instance {ExecutionId} in turn {TurnId}.", executionId, turnId);
        return true;
    }

    public async Task<int> CloseAllAsync(Guid turnId, CancellationToken token)
    {
        var closedCount = await _dbContext
            .DurableExecutionInstances.Where(item => item.TurnId == turnId && item.Status == DurableInstanceStatus.Open)
            .ExecuteUpdateAsync(
                setters => setters.SetProperty(item => item.Status, DurableInstanceStatus.Closed),
                token
            )
            .ConfigureAwait(false);
        if (closedCount > 0)
        {
            _logger.LogDebug(
                "Closed {InstanceCount} durable execution instances for turn {TurnId}.",
                closedCount,
                turnId
            );
        }

        return closedCount;
    }
}
