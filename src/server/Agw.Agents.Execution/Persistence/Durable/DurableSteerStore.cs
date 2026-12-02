using Agw.Agents.Application.Persistence;
using Agw.Agents.Execution.Steering;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Persistence.Durable;

/// <summary>
/// execution_steer 的读写。每个方法都在调用方锁定执行行的事务中运行：受理与终态交还因此互斥，
/// 终态提交之前受理的输入一定被送达或交还，之后的输入一定被拒绝。
/// Reads and writes execution_steer. Every method runs in the caller's transaction that locks the execution row: acceptance and the terminal hand-back exclude each other,
/// so an input accepted before the terminal commit is always delivered or handed back, and later inputs are always refused.
/// </summary>
internal sealed class DurableSteerStore
{
    private readonly IAgentsDbContext _dbContext;
    private readonly DurableExecutionStore _executions;
    private readonly TimeProvider _timeProvider;
    private readonly ILogger<DurableExecutionInstanceStore> _instanceLogger;

    public DurableSteerStore(
        IAgentsDbContext dbContext,
        DurableExecutionStore executions,
        TimeProvider timeProvider,
        ILogger<DurableExecutionInstanceStore> instanceLogger
    )
    {
        _dbContext = dbContext;
        _executions = executions;
        _timeProvider = timeProvider;
        _instanceLogger = instanceLogger;
    }

    /// <summary>
    /// 受理一条输入：Turn 必须属于该用户与对话、仍未结束且执行目标是 Agent；同一个 steerId 只受理一次。
    /// Accepts one input: the turn must belong to the user and conversation, not have finished, and target an Agent; one steerId is accepted once.
    /// </summary>
    public async Task OfferAsync(
        Guid turnId,
        string userId,
        Guid conversationId,
        SteerEntry entry,
        int maxPending,
        CancellationToken cancellationToken,
        Guid? executionId = null
    )
    {
        ArgumentNullException.ThrowIfNull(entry);
        var snapshot = await _executions.GetAuthorizedAsync(turnId, userId, cancellationToken).ConfigureAwait(false);
        if (snapshot.Manifest.Task.ProjectConversationId != conversationId)
            throw new AgwException(ErrorCodes.SteerNoActiveTurn);
        if ((snapshot.Manifest.AgentType == AgentRuntimeType.Agentflow) != executionId.HasValue)
            throw new AgwException(ErrorCodes.InvalidParam, "A node execution ID is required for Agentflow steering.");

        var existing = await _dbContext
            .DurableExecutionSteers.AsNoTracking()
            .Where(steer => steer.Id == entry.SteerId)
            .Select(steer => new { steer.TurnId, steer.ExecutionId })
            .SingleOrDefaultAsync(cancellationToken)
            .ConfigureAwait(false);
        if (existing != null)
        {
            if (existing.TurnId != turnId || existing.ExecutionId != executionId)
                throw new AgwException(ErrorCodes.InvalidParam, "The steerId is already used by another execution.");
            return;
        }

        if (DurableExecutionQueries.IsTerminal(snapshot.Status))
            throw new AgwException(ErrorCodes.SteerNoActiveTurn);
        if (executionId is { } id)
        {
            var instance =
                await LockInstanceAsync(turnId, id, cancellationToken).ConfigureAwait(false)
                ?? throw new AgwException(
                    ErrorCodes.InvalidParam,
                    "The execution instance does not belong to this turn."
                );
            if (instance.Status == DurableInstanceStatus.Closed)
                throw new AgwException(ErrorCodes.SteerNoActiveTurn);
            if (!instance.Steerable)
                throw new AgwException(ErrorCodes.SteerNotSupported);
        }
        SteerDelivery.Validate(entry.Input);
        var pending = await _dbContext
            .DurableExecutionSteers.CountAsync(
                steer =>
                    steer.TurnId == turnId
                    && steer.Status == DurableExecutionSteerStatus.Pending
                    && steer.ExecutionId == executionId,
                cancellationToken
            )
            .ConfigureAwait(false);
        if (pending >= maxPending)
            throw new AgwException(ErrorCodes.SteerLimitExceeded);

        _dbContext.DurableExecutionSteers.Add(
            new DurableExecutionSteerRecord
            {
                Id = entry.SteerId,
                TurnId = turnId,
                ExecutionId = executionId,
                Status = DurableExecutionSteerStatus.Pending,
                InputJson = DurableExecutionJson.Serialize(entry.Input),
            }
        );
        await _dbContext.SaveChangesAsync(cancellationToken).ConfigureAwait(false);
    }

    /// <summary>
    /// 取走 Turn 全部等待中的输入并记为 Delivered，按受理顺序返回。
    /// Takes all waiting inputs of the turn, records them as Delivered, and returns them in acceptance order.
    /// </summary>
    public Task<IReadOnlyList<SteerEntry>> TakePendingAsync(
        Guid turnId,
        int stepIndex,
        CancellationToken cancellationToken
    ) => TakePendingAsync(turnId, null, stepIndex, 0, cancellationToken);

    public Task<IReadOnlyList<SteerEntry>> TakePendingAsync(
        Guid turnId,
        Guid? executionId,
        int stepIndex,
        int segmentIndex,
        CancellationToken cancellationToken
    ) =>
        CompletePendingAsync(
            turnId,
            steer =>
            {
                steer.Status = DurableExecutionSteerStatus.Delivered;
                steer.StepIndex = stepIndex;
                steer.SegmentIndex = segmentIndex;
            },
            cancellationToken,
            scopeToExecution: true,
            executionId
        );

    public async Task<IReadOnlyList<SteerEntry>> TakePendingOrCloseAsync(
        Guid turnId,
        Guid executionId,
        int stepIndex,
        int segmentIndex,
        CancellationToken cancellationToken
    )
    {
        var instance =
            await LockInstanceAsync(turnId, executionId, cancellationToken).ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.DurableExecutionConflict);
        var pending = await TakePendingAsync(turnId, executionId, stepIndex, segmentIndex, cancellationToken)
            .ConfigureAwait(false);
        if (pending.Count == 0 && instance.Status == DurableInstanceStatus.Open)
            await _dbContext
                .DurableExecutionInstances.Where(item => item.Id == executionId)
                .ExecuteUpdateAsync(
                    setters => setters.SetProperty(item => item.Status, DurableInstanceStatus.Closed),
                    cancellationToken
                )
                .ConfigureAwait(false);
        return pending;
    }

    private async Task<DurableExecutionInstanceRecord?> LockInstanceAsync(
        Guid turnId,
        Guid executionId,
        CancellationToken cancellationToken
    )
    {
        var instances = _dbContext.DurableExecutionInstances.Where(item =>
            item.Id == executionId && item.TurnId == turnId
        );
        var updated = await instances
            .ExecuteUpdateAsync(
                setters => setters.SetProperty(item => item.Status, item => item.Status),
                cancellationToken
            )
            .ConfigureAwait(false);
        return updated == 0
            ? null
            : await instances.AsNoTracking().SingleAsync(cancellationToken).ConfigureAwait(false);
    }

    public async Task<IReadOnlyList<DeliveredSteer>> ReadDeliveredOfSegmentAsync(
        Guid turnId,
        Guid? executionId,
        int segmentIndex,
        CancellationToken cancellationToken
    )
    {
        var delivered = await _dbContext
            .DurableExecutionSteers.AsNoTracking()
            .Where(steer =>
                steer.TurnId == turnId
                && steer.ExecutionId == executionId
                && steer.Status == DurableExecutionSteerStatus.Delivered
                && steer.SegmentIndex == segmentIndex
            )
            .OrderBy(steer => steer.CreateTime)
            .ThenBy(steer => steer.Id)
            .ToListAsync(cancellationToken)
            .ConfigureAwait(false);
        return delivered
            .Select(steer => new DeliveredSteer(
                steer.StepIndex ?? throw new AgwException(ErrorCodes.DurableExecutionConflict),
                ToEntry(steer)
            ))
            .ToArray();
    }

    /// <summary>
    /// Turn 结束时交还全部等待中的输入并记为 Returned，按受理顺序返回。
    /// Hands back all waiting inputs when the turn ends, records them as Returned, and returns them in acceptance order.
    /// </summary>
    public async Task<IReadOnlyList<SteerEntry>> ReturnPendingAsync(
        Guid turnId,
        string reason,
        CancellationToken cancellationToken
    )
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(reason);
        await new DurableExecutionInstanceStore(_dbContext, _instanceLogger)
            .CloseAllAsync(turnId, cancellationToken)
            .ConfigureAwait(false);
        var returned = await CompletePendingAsync(
                turnId,
                steer =>
                {
                    steer.Status = DurableExecutionSteerStatus.Returned;
                    steer.ReturnReason = reason;
                },
                cancellationToken
            )
            .ConfigureAwait(false);
        var instanceIds = returned
            .Where(item => item.ExecutionId.HasValue)
            .Select(item => item.ExecutionId!.Value)
            .Distinct()
            .ToArray();
        if (instanceIds.Length == 0)
            return returned;
        var paths = await _dbContext
            .DurableExecutionInstances.AsNoTracking()
            .Where(instance => instance.TurnId == turnId && instanceIds.Contains(instance.Id))
            .ToDictionaryAsync(instance => instance.Id, instance => instance.NodePath, cancellationToken)
            .ConfigureAwait(false);
        return returned
            .Select(item => item.ExecutionId is { } id ? item with { NodePath = paths[id] } : item)
            .ToArray();
    }

    private async Task<IReadOnlyList<SteerEntry>> CompletePendingAsync(
        Guid turnId,
        Action<DurableExecutionSteerRecord> complete,
        CancellationToken cancellationToken,
        bool scopeToExecution = false,
        Guid? executionId = null
    )
    {
        var pending = await _dbContext
            .DurableExecutionSteers.Where(steer =>
                steer.TurnId == turnId
                && steer.Status == DurableExecutionSteerStatus.Pending
                && (!scopeToExecution || steer.ExecutionId == executionId)
            )
            .OrderBy(steer => steer.CreateTime)
            .ThenBy(steer => steer.Id)
            .ToListAsync(cancellationToken)
            .ConfigureAwait(false);
        if (pending.Count == 0)
            return [];
        foreach (var steer in pending)
            complete(steer);
        await _dbContext.SaveChangesAsync(cancellationToken).ConfigureAwait(false);
        var terminalAt = _timeProvider.GetUtcNow();
        return pending
            .Select(steer => ToEntry(steer) with { DurablePendingDuration = terminalAt - steer.CreateTime })
            .ToArray();
    }

    private static SteerEntry ToEntry(DurableExecutionSteerRecord steer) =>
        new(steer.Id, DurableExecutionJson.DeserializeRequired<AgwUserInput>(steer.InputJson, "steering input"))
        {
            ExecutionId = steer.ExecutionId,
        };

    internal sealed record DeliveredSteer(int StepIndex, SteerEntry Entry);
}
