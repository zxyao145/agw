using System.Security.Claims;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Contracts;
using Agw.Agents.Execution.Agentflows.Checkpoints.Durable;
using Agw.Agents.Execution.HumanInteraction;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.HumanInteraction.Durable.Contracts;
using Agw.Agents.Execution.Runtimes.Contracts;
using Agw.Agents.Execution.Runtimes.Durable.Contracts;
using Agw.Auth.Contracts;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Persistence.Durable;

/// <summary>
/// 从 durable_execution 单行状态机还原的 execution 快照。
/// The execution snapshot restored from the single-row durable_execution state machine.
/// </summary>
internal sealed record DurableExecutionSnapshot
{
    public required DurableExecutionManifest Manifest { get; init; }

    public required DurableExecutionStatus Status { get; init; }

    /// <summary>
    /// 下一次需要执行的分段序号。
    /// The next segment index to run.
    /// </summary>
    public required int SegmentIndex { get; init; }

    public Guid StateVersion { get; init; }

    public long LastEventSequence { get; init; }

    public DurableAgentflowCheckpoint? Checkpoint { get; init; }

    public IReadOnlyList<InteractionRequest> PendingInteractions { get; init; } = [];

    public IReadOnlyList<DurablePendingInteraction> PendingInteractionDetails { get; init; } = [];

    public IReadOnlyList<InteractionResponse> Responses { get; init; } = [];

    public string? ErrorMessage { get; init; }

    public IReadOnlyList<UserInputInteraction> InputCatalog { get; init; } = [];

    public IReadOnlyList<DurableResolvedInteraction> ResolvedInputs { get; init; } = [];
}

internal static class DurableExecutionSnapshotExtensions
{
    /// <summary>
    /// 返回当前仍未收到回答的人工请求。
    /// Returns the human requests still waiting for an answer.
    /// </summary>
    public static IReadOnlyList<InteractionRequest> GetUnansweredInteractions(this DurableExecutionSnapshot snapshot)
    {
        var answered = snapshot.Responses.Select(item => item.InteractionId).ToHashSet(StringComparer.Ordinal);
        return snapshot.PendingInteractions.Where(item => !answered.Contains(item.InteractionId)).ToArray();
    }

    /// <summary>
    /// 从持久化 checkpoint、pending 和 response 构造下一分段输入。
    /// Builds the next segment input from the persisted checkpoint, pending requests and responses.
    /// </summary>
    public static DurableExecutionSegmentInput CreateSegmentInput(this DurableExecutionSnapshot snapshot)
    {
        var pendingDetails = DurableExecutionStore.ResolvePendingDetails(
            snapshot.PendingInteractions,
            snapshot.PendingInteractionDetails,
            snapshot.Manifest.Settings.PermissionMode
        );
        var responses = snapshot.Responses.ToDictionary(item => item.InteractionId, StringComparer.Ordinal);
        if (
            responses.Count != snapshot.Responses.Count
            || responses.Keys.Any(id => !pendingDetails.Any(item => item.Request.InteractionId == id))
        )
        {
            throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                "A durable response does not match a pending interaction."
            );
        }

        var resolved = pendingDetails
            .GroupBy(item => item.ResumeUnitId, StringComparer.Ordinal)
            .Where(group => group.All(item => responses.ContainsKey(item.Request.InteractionId)))
            .SelectMany(group => group)
            .Select(item => ToResolvedInteraction(item, responses[item.Request.InteractionId]))
            .ToArray();
        if (
            snapshot.Manifest.AgentType == AgentRuntimeType.Agent
            && snapshot.SegmentIndex > 0
            && pendingDetails.Count > 0
            && resolved.Length == 0
        )
            throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                "A durable segment cannot resume before a complete interaction has an answer."
            );
        return new DurableExecutionSegmentInput(
            snapshot.Manifest.TurnId,
            snapshot.SegmentIndex,
            resolved,
            snapshot.Checkpoint
        )
        {
            PendingInteractions = pendingDetails.Select(item => item.Request).ToArray(),
            PendingInteractionDetails = pendingDetails,
            InputCatalog = snapshot.InputCatalog,
            ResolvedInputs = snapshot
                .ResolvedInputs.Concat(resolved.Where(item => item.Request is UserInputInteraction))
                .DistinctBy(item => item.Request.InteractionId)
                .ToArray(),
        };
    }

    internal static DurableResolvedInteraction ToResolvedInteraction(
        DurablePendingInteraction pending,
        InteractionResponse response
    ) =>
        new(pending.Request, response)
        {
            ResumeUnitId = pending.ResumeUnitId,
            PermissionMode = pending.PermissionMode,
            ReplyMessageId = pending.ReplyMessageId,
        };
}

/// <summary>
/// durable_execution 单行状态机的读写：启动清单、状态、checkpoint、pending 与 response。执行结果在租约检查事务中写入，
/// 用户回答、权限切换与中断属于用户命令，按 StateVersion 做乐观并发。
/// Reads and writes the single-row durable_execution state machine: manifest, status, checkpoint, pending requests and responses. Execution results are written inside lease-checked transactions,
/// while answers, permission changes and interrupts are user commands using StateVersion optimistic concurrency.
/// </summary>
internal sealed class DurableExecutionStore
{
    private readonly IAgentsDbContext _dbContext;
    private readonly IAgentConversationChangesWriter _conversationChangesWriter;
    private readonly TimeProvider _timeProvider;
    private readonly IApplicationLock _applicationLock;
    private readonly IDurableExecutionScopeMaintenance _scopeMaintenance;
    private readonly ILogger<DurableExecutionStore> _logger;

    public DurableExecutionStore(
        IAgentsDbContext dbContext,
        IAgentConversationChangesWriter conversationChangesWriter,
        TimeProvider timeProvider,
        IApplicationLock applicationLock,
        IDurableExecutionScopeMaintenance scopeMaintenance,
        ILogger<DurableExecutionStore> logger
    )
    {
        _dbContext = dbContext;
        _conversationChangesWriter = conversationChangesWriter;
        _timeProvider = timeProvider;
        _applicationLock = applicationLock;
        _scopeMaintenance = scopeMaintenance;
        _logger = logger;
    }

    /// <summary>
    /// 由已受理的请求生成加密前的启动清单 JSON。
    /// Builds the manifest JSON, before encryption, from an accepted request.
    /// </summary>
    internal static string CreateManifestJson(ExecutionRequest request) =>
        DurableExecutionJson.Serialize(
            new DurableExecutionManifest
            {
                TurnId = request.TurnId,
                UserId = request.UserId,
                AgentId = request.Target.AgentId,
                AgentType = request.Target.AgentType,
                AgentflowRevision = request.Target.AgentflowRevision,
                AgentflowDependencies = request.AgentflowSnapshot?.Dependencies,
                Input = request.Input,
                RequestedMode = request.RequestedMode,
                Task = DurableExecutionMapper.FromProjection(request.Task),
                Settings = DurableExecutionMapper.FromSettings(request.Settings),
                ExtensionIds = request.ExtensionPins.Select(pin => pin.ExtensionId).Distinct().ToArray(),
                WorkspaceSnapshot = request.WorkspaceSnapshot,
                StreamingScopeId = request.Envelope.StreamingScopeId,
                TraceParent = request.TraceParent,
            }
        );

    internal async Task<DurableExecutionSnapshot> GetAsync(Guid turnId, CancellationToken cancellationToken)
    {
        var record =
            await FindAsync(turnId, userId: null, tracking: false, cancellationToken).ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.DurableExecutionNotFound);
        return ToSnapshot(record);
    }

    internal Task<bool> IsTurnActiveAsync(
        Guid projectId,
        Guid conversationId,
        Guid turnId,
        CancellationToken cancellationToken
    ) =>
        _dbContext
            .DurableExecutions.AsNoTracking()
            .InConversation(projectId, conversationId, UserInfoUtil.RequiredUserId)
            .Where(DurableExecutionQueries.Active)
            .AnyAsync(item => item.Id == turnId, cancellationToken);

    /// <summary>
    /// 读取刚领取的记录；清单或所属范围无效的记录被隔离并返回空。
    /// Reads a just-claimed record; a record with an invalid manifest or scope is quarantined and null is returned.
    /// </summary>
    internal async Task<DurableExecutionSnapshot?> LoadClaimedAsync(Guid turnId, CancellationToken cancellationToken)
    {
        var record = await _scopeMaintenance
            .LoadValidatedExecutionAsync(turnId, cancellationToken)
            .ConfigureAwait(false);
        return record == null ? null : ToSnapshot(record);
    }

    /// <summary>
    /// 按 turnId 和 owner 同时加载快照，避免向其他用户泄露执行是否存在。
    /// Loads the snapshot by turnId and owner together so the existence of another user's execution is not disclosed.
    /// </summary>
    internal async Task<DurableExecutionSnapshot> GetAuthorizedAsync(
        Guid turnId,
        string userId,
        CancellationToken cancellationToken
    ) =>
        await FindAuthorizedAsync(turnId, userId, cancellationToken).ConfigureAwait(false)
        ?? throw new AgwException(ErrorCodes.DurableExecutionNotFound);

    internal async Task<DurableExecutionSnapshot?> FindAuthorizedAsync(
        Guid turnId,
        string userId,
        CancellationToken cancellationToken
    )
    {
        var record = await FindAsync(turnId, userId, tracking: false, cancellationToken).ConfigureAwait(false);
        if (record is null)
            return null;
        var snapshot = ToSnapshot(record);
        await EnsureSessionCurrentAsync(snapshot, cancellationToken);
        return snapshot;
    }

    /// <summary>
    /// Loads the authorized execution status without materializing the encrypted execution manifest.
    /// The encrypted error is loaded only for failed executions.
    /// </summary>
    internal async Task<DurableExecutionOutcome> GetAuthorizedOutcomeAsync(
        Guid turnId,
        string userId,
        CancellationToken cancellationToken
    )
    {
        var state = await _dbContext
            .DurableExecutions.AsNoTracking()
            .Where(item => item.Id == turnId && item.UserId == userId)
            .Select(item => new { item.Id, item.Status })
            .SingleOrDefaultAsync(cancellationToken)
            .ConfigureAwait(false);
        if (state == null)
        {
            throw new AgwException(ErrorCodes.DurableExecutionNotFound);
        }

        string? errorMessage = null;
        if (state.Status == DurableExecutionStatus.Failed)
        {
            var record = await FindAsync(turnId, userId, tracking: false, cancellationToken).ConfigureAwait(false);
            errorMessage = record?.ErrorMessage;
        }

        return new DurableExecutionOutcome(state.Id, state.Status, errorMessage);
    }

    /// <summary>
    /// 在调用方的租约检查事务中持久化一个分段的 checkpoint、pending 或终态。
    /// Persists a segment's checkpoint, pending requests or terminal state inside the caller's lease-checked transaction.
    /// </summary>
    internal async Task<DurableExecutionSnapshot> ApplySegmentResultAsync(
        DurableExecutionSegmentResult result,
        CancellationToken cancellationToken
    )
    {
        ArgumentNullException.ThrowIfNull(result);
        var record =
            await FindAsync(result.TurnId, userId: null, tracking: true, cancellationToken).ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.DurableExecutionNotFound);
        if (record.Status != DurableExecutionStatus.Running || record.SegmentIndex != result.SegmentIndex)
        {
            throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                "The persisted execution state does not match the completed segment."
            );
        }

        ApplySegmentResult(record, result);
        await SaveStateAsync(record, cancellationToken).ConfigureAwait(false);
        return ToSnapshot(record);
    }

    /// <summary>
    /// 受理后、执行开始前的失败：在调用方的事务中把 Queued 或 Running 的记录写为 Failed；记录已经被其他命令结束时返回假。
    /// A failure after acceptance and before execution: writes a Queued or Running record as Failed inside the caller's transaction; returns false when another command already ended it.
    /// </summary>
    internal async Task<bool> FailAcceptedAsync(Guid turnId, string errorMessage, CancellationToken cancellationToken)
    {
        var record =
            await FindAsync(turnId, userId: null, tracking: true, cancellationToken).ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.DurableExecutionNotFound);
        if (record.Status is not (DurableExecutionStatus.Queued or DurableExecutionStatus.Running))
            return false;
        SetTerminal(record, DurableExecutionStatus.Failed, errorMessage);
        await SaveStateAsync(record, cancellationToken).ConfigureAwait(false);
        return true;
    }

    internal async Task<DurableExecutionSnapshot> SetPermissionModeAsync(
        Guid turnId,
        string userId,
        AgwPermissionMode mode,
        CancellationToken cancellationToken
    )
    {
        if (!Enum.IsDefined(mode))
            throw new AgwException(ErrorCodes.InvalidParam, "Unknown permission mode.");
        await using var permissionLock = await _applicationLock
            .AcquireAsync($"agw:turn:permissions:{turnId:N}", cancellationToken)
            .ConfigureAwait(false);
        for (var attempt = 0; ; attempt++)
        {
            ClearTrackedDurableExecutions();
            var record =
                await FindAsync(turnId, userId, tracking: true, cancellationToken).ConfigureAwait(false)
                ?? throw new AgwException(ErrorCodes.DurableExecutionNotFound);
            var snapshot = ToSnapshot(record);
            await EnsureSessionCurrentAsync(snapshot, cancellationToken).ConfigureAwait(false);
            if (
                (snapshot.Manifest.Settings.NextPermissionMode ?? snapshot.Manifest.Settings.PermissionMode) == mode
                || record.Status
                    is DurableExecutionStatus.Completed
                        or DurableExecutionStatus.Failed
                        or DurableExecutionStatus.Interrupted
            )
                return snapshot;
            var nextPermissionVersion = checked(
                Math.Max(snapshot.Manifest.Settings.NextPermissionVersion, snapshot.Manifest.Settings.PermissionVersion)
                + 1
            );
            record.ManifestJson = DurableExecutionJson.Serialize(
                snapshot.Manifest with
                {
                    Settings = snapshot.Manifest.Settings with
                    {
                        NextPermissionMode = mode,
                        NextPermissionVersion = nextPermissionVersion,
                        NextPermissionModeVersion = nextPermissionVersion,
                    },
                }
            );
            try
            {
                await SaveStateAsync(
                        record,
                        cancellationToken,
                        preserveExecutionVersion: snapshot.Status == DurableExecutionStatus.Running
                    )
                    .ConfigureAwait(false);
                return ToSnapshot(record);
            }
            catch (DbUpdateConcurrencyException exception) when (attempt < 2)
            {
                _logger.LogWarning(
                    exception,
                    "Retrying durable execution permission update after a concurrent state change for turn {TurnId}.",
                    turnId
                );
                continue;
            }
            catch (DbUpdateConcurrencyException)
            {
                throw new AgwException(
                    ErrorCodes.DurableExecutionConflict,
                    "The permission mode changed concurrently. Retry the command."
                );
            }
        }
    }

    internal async Task<DurableExecutionSnapshot> SetNodePermissionModeAsync(
        Guid turnId,
        string userId,
        AgentflowNodePermissionMode selection,
        CancellationToken cancellationToken
    )
    {
        await using var permissionLock = await _applicationLock
            .AcquireAsync($"agw:turn:permissions:{turnId:N}", cancellationToken)
            .ConfigureAwait(false);
        for (var attempt = 0; ; attempt++)
        {
            ClearTrackedDurableExecutions();
            var record =
                await FindAsync(turnId, userId, tracking: true, cancellationToken).ConfigureAwait(false)
                ?? throw new AgwException(ErrorCodes.DurableExecutionNotFound);
            var snapshot = ToSnapshot(record);
            await EnsureSessionCurrentAsync(snapshot, cancellationToken).ConfigureAwait(false);
            if (
                record.Status
                is DurableExecutionStatus.Completed
                    or DurableExecutionStatus.Failed
                    or DurableExecutionStatus.Interrupted
            )
            {
                return snapshot;
            }

            var currentSettings = snapshot.Manifest.Settings.ToNextRuntimeSettings(
                snapshot.Manifest.Task.ProjectId,
                snapshot.Manifest.Task.ProjectConversationId
            );
            var nextSettings = currentSettings.WithNodePermissionMode(selection);
            if (nextSettings.PermissionVersion == currentSettings.PermissionVersion)
            {
                return snapshot;
            }

            record.ManifestJson = DurableExecutionJson.Serialize(
                snapshot.Manifest with
                {
                    Settings = snapshot.Manifest.Settings with
                    {
                        NextPermissionVersion = nextSettings.PermissionVersion,
                        NextNodePermissionModes = nextSettings
                            .NodePermissionModes.Select(entry => new DurableNodePermissionModeEntry(
                                entry.AgentflowId,
                                entry.NodePath,
                                entry.AgentId,
                                entry.PermissionMode,
                                entry.PermissionVersion
                            ))
                            .ToArray(),
                        NextPermissionModeVersion = nextSettings.PermissionModeVersion,
                    },
                }
            );
            try
            {
                await SaveStateAsync(
                        record,
                        cancellationToken,
                        preserveExecutionVersion: snapshot.Status == DurableExecutionStatus.Running
                    )
                    .ConfigureAwait(false);
                return ToSnapshot(record);
            }
            catch (DbUpdateConcurrencyException exception) when (attempt < 2)
            {
                _logger.LogWarning(
                    exception,
                    "Retrying durable execution node permission update after a concurrent state change for turn {TurnId}.",
                    turnId
                );
                continue;
            }
            catch (DbUpdateConcurrencyException)
            {
                throw new AgwException(
                    ErrorCodes.DurableExecutionConflict,
                    "Node permission settings changed concurrently."
                );
            }
        }
    }

    /// <summary>
    /// 校验 pending request 后持久化人工回答；全部回答到齐时把状态推进到 Resuming。
    /// Persists a human answer after validating its pending request; once every answer arrives the status advances to Resuming.
    /// </summary>
    internal async Task<DurableExecutionSnapshot> SubmitHumanResponseAsync(
        SubmitDurableHumanResponseRequest request,
        string userId,
        CancellationToken cancellationToken
    )
    {
        ArgumentNullException.ThrowIfNull(request);
        await using var permissionLock = await _applicationLock
            .AcquireAsync($"agw:turn:permissions:{request.TurnId:N}", cancellationToken)
            .ConfigureAwait(false);
        var requestId = request.Response.InteractionId;
        ClearTrackedDurableExecutions();
        var record =
            await FindAsync(request.TurnId, userId, tracking: true, cancellationToken).ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.DurableExecutionNotFound);
        var snapshot = ToSnapshot(record);
        await EnsureSessionCurrentAsync(snapshot, cancellationToken);
        var pending =
            snapshot.PendingInteractionDetails.SingleOrDefault(item => item.Request.InteractionId == requestId)
            ?? throw new AgwException(ErrorCodes.HumanInteractionNotFound);
        var response = InteractionRules.ValidateAndNormalize(
            pending.Request,
            request.Response,
            pending.PermissionMode ?? snapshot.Manifest.Settings.PermissionMode
        );
        var existing = snapshot.Responses.SingleOrDefault(item =>
            string.Equals(item.InteractionId, requestId, StringComparison.Ordinal)
        );
        if (existing != null)
        {
            if (
                string.Equals(
                    DurableExecutionJson.Serialize(existing),
                    DurableExecutionJson.Serialize(response),
                    StringComparison.Ordinal
                )
            )
            {
                return snapshot;
            }

            throw new AgwException(ErrorCodes.DurableExecutionConflict);
        }
        if (
            snapshot.Status
            is not (
                DurableExecutionStatus.WaitingForHuman
                or DurableExecutionStatus.Resuming
                or DurableExecutionStatus.Running
            )
        )
            throw new AgwException(ErrorCodes.HumanInteractionNotFound);

        var responses = snapshot.Responses.Append(response).ToArray();
        record.ResponsesJson = DurableExecutionJson.Serialize(responses);
        if (
            snapshot.Status == DurableExecutionStatus.WaitingForHuman
            && snapshot
                .PendingInteractionDetails.Where(item =>
                    string.Equals(item.ResumeUnitId, pending.ResumeUnitId, StringComparison.Ordinal)
                )
                .All(item =>
                    responses.Any(saved =>
                        string.Equals(saved.InteractionId, item.Request.InteractionId, StringComparison.Ordinal)
                    )
                )
        )
        {
            record.Status = DurableExecutionStatus.Resuming;
        }

        try
        {
            await SaveStateAsync(record, cancellationToken).ConfigureAwait(false);
            return ToSnapshot(record);
        }
        catch (DbUpdateConcurrencyException)
        {
            ClearTrackedDurableExecutions();
            var current = await GetAuthorizedAsync(request.TurnId, userId, cancellationToken).ConfigureAwait(false);
            if (current.Status == DurableExecutionStatus.Interrupted)
            {
                throw new AgwException(ErrorCodes.HumanInteractionNotFound);
            }

            throw;
        }
    }

    internal async Task<QuestionState> CheckOrRecordDeliveryAsync(
        Guid turnId,
        string userId,
        string interactionId,
        QuestionDelivery delivery,
        CancellationToken token
    )
    {
        var record = await FindAsync(turnId, userId, tracking: true, token);
        if (record == null)
            return QuestionState.Cancelled;
        var snapshot = ToSnapshot(record);
        var pending = snapshot.PendingInteractionDetails.SingleOrDefault(p => p.Request.InteractionId == interactionId);
        if (pending?.Request is not UserInputInteraction request || !QuestionDelivery.Supports(request))
        {
            if (delivery.ExternalMessageId == null)
                return QuestionState.Cancelled;
            return await ReadQuestionResolutionAsync(turnId, interactionId, token);
        }
        var response = snapshot
            .Responses.OfType<UserInputResponse>()
            .SingleOrDefault(r => r.InteractionId == interactionId);
        if (response != null)
            return QuestionState.Resolve(request, response);
        await EnsureSessionCurrentAsync(snapshot, token);
        var previous = pending.Deliveries.SingleOrDefault(d => d.DeliveryId == delivery.DeliveryId);
        if (previous == null || (previous.ExternalMessageId == null && delivery.ExternalMessageId != null))
        {
            var updated = pending with { Deliveries = [.. pending.Deliveries.Where(d => d != previous), delivery] };
            record.PendingInteractionsJson = DurableExecutionJson.Serialize(
                new DurableInteractionState
                {
                    Pending = snapshot.PendingInteractions,
                    PendingDetails = snapshot
                        .PendingInteractionDetails.Select(p => p == pending ? updated : p)
                        .ToArray(),
                    InputCatalog = snapshot.InputCatalog,
                    ResolvedInputs = snapshot.ResolvedInputs,
                }
            );
            await SaveStateAsync(record, token, preserveExecutionVersion: true);
        }
        return QuestionState.Pending;
    }

    private async Task<QuestionState> ReadQuestionResolutionAsync(
        Guid turnId,
        string interactionId,
        CancellationToken token
    )
    {
        var resolved = await DurableExecutionEvents.ReadByTypesAsync(
            _dbContext,
            turnId,
            [AgwMessageTypes.InteractionResolved],
            token
        );
        foreach (var entry in resolved)
        {
            var properties = entry.Message.AdditionalProperties;
            if (properties?.GetValueOrDefault("interactionId")?.ToString() == interactionId)
            {
                var payload = DurableExecutionJson.DeserializeRequired<StoredResolution>(
                    entry.PayloadJson!,
                    "question event"
                );
                return payload.QuestionResolution ?? QuestionState.Cancelled;
            }
        }
        return QuestionState.Cancelled;
    }

    private sealed record StoredResolution(QuestionState? QuestionResolution);

    internal async Task<IReadOnlyList<DurableAnsweredResumeUnit>> ReadAnsweredResumeUnitsAsync(
        Guid turnId,
        IReadOnlySet<string> alreadyContinued,
        CancellationToken cancellationToken
    )
    {
        ArgumentNullException.ThrowIfNull(alreadyContinued);
        var snapshot = await GetAsync(turnId, cancellationToken).ConfigureAwait(false);
        var responses = snapshot.Responses.ToDictionary(item => item.InteractionId, StringComparer.Ordinal);
        return snapshot
            .PendingInteractionDetails.GroupBy(item => item.ResumeUnitId, StringComparer.Ordinal)
            .Where(group =>
                !alreadyContinued.Contains(group.Key)
                && group.All(item => responses.ContainsKey(item.Request.InteractionId))
            )
            .Select(group =>
            {
                var executionIds = group.Select(item => item.Request.Source.ExecutionId).Distinct().ToArray();
                if (executionIds.Length > 1)
                    throw new AgwException(
                        ErrorCodes.DurableExecutionConflict,
                        "A durable resume unit spans multiple execution instances."
                    );
                return new DurableAnsweredResumeUnit(
                    group.Key,
                    executionIds.SingleOrDefault(),
                    group
                        .Select(item =>
                            DurableExecutionSnapshotExtensions.ToResolvedInteraction(
                                item,
                                responses[item.Request.InteractionId]
                            )
                        )
                        .ToArray()
                );
            })
            .ToArray();
    }

    internal async Task AddPendingAsync(
        Guid turnId,
        IReadOnlyList<DurablePendingInteraction> requests,
        CancellationToken cancellationToken
    )
    {
        ArgumentNullException.ThrowIfNull(requests);
        if (requests.Count == 0)
            return;

        var record =
            await FindAsync(turnId, userId: null, tracking: true, cancellationToken).ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.DurableExecutionNotFound);
        if (record.Status is not (DurableExecutionStatus.Running or DurableExecutionStatus.Resuming))
            throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                "Pending interactions require an active execution."
            );

        var snapshot = ToSnapshot(record);
        var details = snapshot.PendingInteractionDetails.ToList();
        var changed = false;
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var request in requests)
        {
            if (
                string.IsNullOrWhiteSpace(request.ResumeUnitId)
                || string.IsNullOrWhiteSpace(request.Request.InteractionId)
                || !seen.Add(request.Request.InteractionId)
            )
                throw new AgwException(
                    ErrorCodes.DurableExecutionConflict,
                    "A pending resume unit has an invalid identity."
                );

            var index = details.FindIndex(item => item.Request.InteractionId == request.Request.InteractionId);
            if (index < 0)
            {
                details.Add(request);
                changed = true;
                continue;
            }

            var existing = details[index];
            if (
                existing.ResumeUnitId != request.ResumeUnitId
                || existing.PermissionMode != request.PermissionMode
                || !string.Equals(
                    DurableExecutionJson.Serialize(existing.Request),
                    DurableExecutionJson.Serialize(request.Request),
                    StringComparison.Ordinal
                )
                || existing.ReplyMessageId is not null
                    && request.ReplyMessageId is not null
                    && !string.Equals(existing.ReplyMessageId, request.ReplyMessageId, StringComparison.Ordinal)
            )
                throw new AgwException(
                    ErrorCodes.DurableExecutionConflict,
                    "A pending interaction changed its identity."
                );

            if (existing.ReplyMessageId is null && request.ReplyMessageId is not null)
            {
                details[index] = existing with { ReplyMessageId = request.ReplyMessageId };
                changed = true;
            }
        }

        ValidatePendingDetails(details);
        if (!changed)
            return;
        record.PendingInteractionsJson = DurableExecutionJson.Serialize(
            new DurableInteractionState
            {
                Pending = details.Select(item => item.Request).ToArray(),
                PendingDetails = details,
                InputCatalog = snapshot.InputCatalog,
                ResolvedInputs = snapshot.ResolvedInputs,
            }
        );
        await SaveStateAsync(record, cancellationToken).ConfigureAwait(false);
    }

    internal async Task RemovePendingAsync(Guid turnId, string resumeUnitId, CancellationToken cancellationToken)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(resumeUnitId);
        var record =
            await FindAsync(turnId, userId: null, tracking: true, cancellationToken).ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.DurableExecutionNotFound);
        if (record.Status is not (DurableExecutionStatus.Running or DurableExecutionStatus.Resuming))
            throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                "Pending interactions require an active execution."
            );

        var snapshot = ToSnapshot(record);
        var removed = snapshot
            .PendingInteractionDetails.Where(item =>
                string.Equals(item.ResumeUnitId, resumeUnitId, StringComparison.Ordinal)
            )
            .ToArray();
        if (removed.Length == 0)
            throw new AgwException(ErrorCodes.DurableExecutionConflict, "The resume unit is no longer pending.");

        var responses = snapshot.Responses.ToDictionary(item => item.InteractionId, StringComparer.Ordinal);
        if (removed.Any(item => !responses.ContainsKey(item.Request.InteractionId)))
            throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                "A resume unit cannot be removed before it is answered."
            );

        var removedIds = removed.Select(item => item.Request.InteractionId).ToHashSet(StringComparer.Ordinal);
        var remaining = snapshot
            .PendingInteractionDetails.Where(item => !removedIds.Contains(item.Request.InteractionId))
            .ToArray();
        var resolvedInputs = snapshot
            .ResolvedInputs.Concat(
                removed
                    .Where(item => item.Request is UserInputInteraction)
                    .Select(item =>
                        DurableExecutionSnapshotExtensions.ToResolvedInteraction(
                            item,
                            responses[item.Request.InteractionId]
                        )
                    )
            )
            .DistinctBy(item => item.Request.InteractionId)
            .ToArray();
        record.PendingInteractionsJson = DurableExecutionJson.Serialize(
            new DurableInteractionState
            {
                Pending = remaining.Select(item => item.Request).ToArray(),
                PendingDetails = remaining,
                InputCatalog = snapshot.InputCatalog,
                ResolvedInputs = resolvedInputs,
            }
        );
        var remainingResponses = snapshot.Responses.Where(item => !removedIds.Contains(item.InteractionId)).ToArray();
        record.ResponsesJson =
            remainingResponses.Length == 0 ? null : DurableExecutionJson.Serialize(remainingResponses);
        await SaveStateAsync(record, cancellationToken).ConfigureAwait(false);
    }

    /// <summary>
    /// 在调用方的事务中把未结束的执行写为 Interrupted 并清除租约；返回是否由本次写入结束。条件更新锁定执行行，
    /// 与租约检查事务互斥，正在运行的实例之后的写入都会被拒绝。
    /// Writes an unfinished execution as Interrupted and clears its lease inside the caller's transaction; returns whether this write ended it. The conditional update locks the execution row,
    /// excluding lease-checked transactions, so every later write of a running instance is rejected.
    /// </summary>
    /// <summary>
    /// 写入 Interrupted 并清除租约，返回该 Turn 的用量结算时间；执行不在活动状态时返回空。调用方已经锁定执行行。
    /// 中断前仍有有效租约时，持有者可能还在运行并写入用量：结算时间为一个租约时长之后，并记下这份租约的代次，持有者退出后据此提前结算。
    /// Writes Interrupted and clears the lease, returning the turn's usage settlement time, or null when the execution is not active. The caller has locked the execution row.
    /// When a valid lease is still held its holder may keep running and writing usage: usage settles one lease duration later, and the lease epoch is recorded so the holder can settle earlier once it exits.
    /// </summary>
    internal async Task<DateTimeOffset?> InterruptAsync(
        Guid turnId,
        string userId,
        TimeSpan leaseDuration,
        CancellationToken cancellationToken
    )
    {
        var now = _timeProvider.GetUtcNow();
        var active = _dbContext
            .DurableExecutions.Where(item => item.Id == turnId && item.UserId == userId)
            .Where(DurableExecutionQueries.Active);
        var lease = await active
            .AsNoTracking()
            .Select(item => new
            {
                item.WorkerId,
                item.LeaseExpiresAt,
                item.LeaseEpoch,
            })
            .SingleOrDefaultAsync(cancellationToken)
            .ConfigureAwait(false);
        if (lease == null)
        {
            _ =
                await FindAsync(turnId, userId, tracking: false, cancellationToken).ConfigureAwait(false)
                ?? throw new AgwException(ErrorCodes.DurableExecutionNotFound);
            return null;
        }

        var held = lease.WorkerId != null && lease.LeaseExpiresAt > now;
        long? interruptedLeaseEpoch = held ? lease.LeaseEpoch : null;
        await active
            .ExecuteUpdateAsync(
                setters =>
                    setters
                        .SetProperty(item => item.Status, DurableExecutionStatus.Interrupted)
                        .SetProperty(item => item.WorkerId, (string?)null)
                        .SetProperty(item => item.LeaseExpiresAt, (DateTimeOffset?)null)
                        .SetProperty(item => item.InterruptedLeaseEpoch, interruptedLeaseEpoch)
                        .SetProperty(item => item.CheckpointJson, (string?)null)
                        .SetProperty(item => item.TurnCheckpointJson, (string?)null)
                        .SetProperty(item => item.PendingInteractionsJson, (string?)null)
                        .SetProperty(item => item.ResponsesJson, (string?)null)
                        .SetProperty(item => item.StateChangedAt, now)
                        .SetProperty(item => item.UpdateBy, userId)
                        .SetProperty(item => item.UpdateTime, now)
                        .SetProperty(item => item.StateVersion, Guid.CreateVersion7()),
                cancellationToken
            )
            .ConfigureAwait(false);
        return held ? now + leaseDuration : now;
    }

    /// <summary>
    /// 中断时记下的是否正是这份租约。
    /// Whether the interrupt recorded this very lease.
    /// </summary>
    internal Task<bool> IsInterruptedLeaseAsync(Guid turnId, long leaseEpoch, CancellationToken cancellationToken) =>
        _dbContext
            .DurableExecutions.AsNoTracking()
            .AnyAsync(item => item.Id == turnId && item.InterruptedLeaseEpoch == leaseEpoch, cancellationToken);

    /// <summary>
    /// 持有被中断租约的 worker 退出时清空记下的租约代次；代次不同（例如接管之前的旧租约）时不修改，返回是否清空。调用方已经锁定执行行。
    /// Clears the recorded lease epoch when the worker holding the interrupted lease exits; another epoch (for example an older lease from before a takeover) changes nothing. Returns whether it was cleared; the caller has locked the execution row.
    /// </summary>
    internal async Task<bool> ReleaseInterruptedLeaseAsync(
        Guid turnId,
        long leaseEpoch,
        CancellationToken cancellationToken
    ) =>
        await _dbContext
            .DurableExecutions.Where(item => item.Id == turnId && item.InterruptedLeaseEpoch == leaseEpoch)
            .ExecuteUpdateAsync(
                setters => setters.SetProperty(item => item.InterruptedLeaseEpoch, (long?)null),
                cancellationToken
            )
            .ConfigureAwait(false) == 1;

    private Task<DurableExecutionRecord?> FindAsync(
        Guid turnId,
        string? userId,
        bool tracking,
        CancellationToken cancellationToken
    )
    {
        IQueryable<DurableExecutionRecord> query = _dbContext.DurableExecutions;
        if (!tracking)
        {
            query = query.AsNoTracking();
        }
        if (userId != null)
        {
            query = query.Where(item => item.UserId == userId);
        }

        return query.SingleOrDefaultAsync(item => item.Id == turnId, cancellationToken);
    }

    /// <summary>
    /// 把分段结果映射到同一条 execution 状态记录；终态同时清除租约。
    /// Maps a segment result onto the execution record; a terminal state also clears the lease.
    /// </summary>
    private static void ApplySegmentResult(DurableExecutionRecord record, DurableExecutionSegmentResult result)
    {
        switch (result.Status)
        {
            case DurableExecutionSegmentStatus.WaitingForHuman:
                var previous = ToSnapshot(record);
                var pendingDetails = ResolvePendingDetails(
                    result.PendingInteractions,
                    result.PendingInteractionDetails,
                    previous.Manifest.Settings.PermissionMode
                );
                var pendingIds = pendingDetails
                    .Select(item => item.Request.InteractionId)
                    .ToHashSet(StringComparer.Ordinal);
                ValidatePendingInteractions(pendingDetails.Select(item => item.Request).ToArray());
                record.CheckpointJson =
                    result.Checkpoint == null ? null : DurableExecutionJson.Serialize(result.Checkpoint);
                var retainedInputs = previous
                    .ResolvedInputs.Concat(
                        previous
                            .PendingInteractionDetails.Where(item => item.Request is UserInputInteraction)
                            .Select(item => new
                            {
                                Pending = item,
                                Response = previous
                                    .Responses.OfType<UserInputResponse>()
                                    .SingleOrDefault(response => response.InteractionId == item.Request.InteractionId),
                            })
                            .Where(item => item.Response is not null)
                            .Select(item =>
                                DurableExecutionSnapshotExtensions.ToResolvedInteraction(item.Pending, item.Response!)
                            )
                    )
                    .DistinctBy(item => item.Request.InteractionId)
                    .ToArray();
                var savedInputs = previous
                    .InputCatalog.Concat(result.InputCatalog)
                    .DistinctBy(item =>
                        (
                            item.Source.ExecutionId,
                            item.Source.ProviderScopeId ?? item.Source.NodeId,
                            item.Source.ProviderRequestId
                        )
                    )
                    .ToArray();
                record.PendingInteractionsJson = DurableExecutionJson.Serialize(
                    new DurableInteractionState
                    {
                        Pending = pendingDetails.Select(item => item.Request).ToArray(),
                        PendingDetails = pendingDetails,
                        InputCatalog = savedInputs,
                        ResolvedInputs = retainedInputs,
                    }
                );
                var retainedResponses = previous
                    .Responses.Where(item => pendingIds.Contains(item.InteractionId))
                    .ToArray();
                var answeredIds = retainedResponses
                    .Select(item => item.InteractionId)
                    .ToHashSet(StringComparer.Ordinal);
                record.ResponsesJson =
                    retainedResponses.Length == 0 ? null : DurableExecutionJson.Serialize(retainedResponses);
                record.ErrorMessage = null;
                var ready = pendingDetails
                    .GroupBy(item => item.ResumeUnitId, StringComparer.Ordinal)
                    .Any(group => group.All(item => answeredIds.Contains(item.Request.InteractionId)));
                if (ready && previous.Manifest.AgentType == AgentRuntimeType.Agentflow)
                {
                    if (result.Checkpoint == null)
                    {
                        throw new AgwException(
                            ErrorCodes.DurableExecutionConflict,
                            "An answered Agentflow wait requires a checkpoint."
                        );
                    }
                    break;
                }
                record.Status = ready ? DurableExecutionStatus.Resuming : DurableExecutionStatus.WaitingForHuman;
                record.SegmentIndex = checked(result.SegmentIndex + 1);
                record.WorkerId = null;
                record.LeaseExpiresAt = null;
                break;
            case DurableExecutionSegmentStatus.Completed:
                SetTerminal(record, DurableExecutionStatus.Completed, errorMessage: null);
                break;
            case DurableExecutionSegmentStatus.Failed:
                SetTerminal(
                    record,
                    DurableExecutionStatus.Failed,
                    result.ErrorMessage ?? "Distributed execution failed."
                );
                break;
            default:
                throw new AgwException(
                    ErrorCodes.DurableExecutionConflict,
                    $"Unsupported durable segment status '{result.Status}'."
                );
        }
    }

    private static void ValidatePendingInteractions(IReadOnlyList<InteractionRequest> pending)
    {
        var distinct = pending.Select(item => item.InteractionId).Distinct(StringComparer.Ordinal).Count();
        if (
            pending.Count == 0
            || distinct != pending.Count
            || pending.Any(item => string.IsNullOrWhiteSpace(item.InteractionId) || item.InteractionId.Length > 128)
        )
        {
            throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                "A waiting durable segment requires valid, unique pending interactions."
            );
        }
    }

    internal static IReadOnlyList<DurablePendingInteraction> ResolvePendingDetails(
        IReadOnlyList<InteractionRequest> pending,
        IReadOnlyList<DurablePendingInteraction> details,
        AgwPermissionMode? fallbackPermissionMode
    )
    {
        var resolved =
            details.Count > 0
                ? details
                : pending
                    .Select(item => new DurablePendingInteraction(item, item.InteractionId, fallbackPermissionMode))
                    .ToArray();
        ValidatePendingDetails(resolved);
        if (details.Count > 0 && pending.Count > 0)
        {
            var detailsById = resolved.ToDictionary(
                item => item.Request.InteractionId,
                item => item.Request,
                StringComparer.Ordinal
            );
            if (
                pending.Count != resolved.Count
                || pending.Select(item => item.InteractionId).Distinct(StringComparer.Ordinal).Count() != pending.Count
                || pending.Any(item =>
                    !detailsById.TryGetValue(item.InteractionId, out var detail)
                    || !string.Equals(
                        DurableExecutionJson.Serialize(item),
                        DurableExecutionJson.Serialize(detail),
                        StringComparison.Ordinal
                    )
                )
            )
                throw new AgwException(
                    ErrorCodes.DurableExecutionConflict,
                    "Pending interactions do not match their details."
                );
        }

        return resolved;
    }

    private static void ValidatePendingDetails(IReadOnlyList<DurablePendingInteraction> pending)
    {
        var requestIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in pending)
        {
            if (
                string.IsNullOrWhiteSpace(item.ResumeUnitId)
                || string.IsNullOrWhiteSpace(item.Request.InteractionId)
                || !requestIds.Add(item.Request.InteractionId)
            )
                throw new AgwException(
                    ErrorCodes.DurableExecutionConflict,
                    "A pending resume unit has invalid identities."
                );
        }

        foreach (var group in pending.GroupBy(item => item.ResumeUnitId, StringComparer.Ordinal))
        {
            if (
                group.Select(item => item.Request.Source.ExecutionId).Distinct().Count() != 1
                || group.Select(item => item.PermissionMode).Distinct().Count() != 1
            )
                throw new AgwException(
                    ErrorCodes.DurableExecutionConflict,
                    "A resume unit has inconsistent execution identity or permission mode."
                );
        }
    }

    /// <summary>
    /// 把记录转换为已解密且经过 schema 校验的 execution 快照。
    /// Converts a record into a decrypted, schema-validated execution snapshot.
    /// </summary>
    private static DurableExecutionSnapshot ToSnapshot(DurableExecutionRecord record)
    {
        var manifest = DurableExecutionJson.DeserializeRequired<DurableExecutionManifest>(
            record.ManifestJson,
            "durable execution manifest"
        );
        if (manifest.SchemaVersion != DurableExecutionManifest.CurrentSchemaVersion)
        {
            throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                $"Execution '{record.Id}' uses unsupported manifest schema version '{manifest.SchemaVersion}'."
            );
        }
        if (manifest.TurnId != record.Id)
        {
            throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                $"Execution '{record.Id}' contains an inconsistent manifest."
            );
        }
        if (
            string.IsNullOrWhiteSpace(manifest.UserId)
            || !string.Equals(manifest.UserId, record.UserId, StringComparison.Ordinal)
        )
        {
            throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                $"Execution '{record.Id}' contains an inconsistent owner."
            );
        }

        if (
            !record.ScopeBackfilled
            || manifest.WorkspaceSnapshot == null
            || manifest.Task == null
            || manifest.Input == null
            || manifest.Settings == null
            || manifest.Task.ProjectId == Guid.Empty
            || manifest.Task.ProjectConversationId == Guid.Empty
            || record.ProjectId != manifest.Task.ProjectId
            || record.ProjectConversationId != manifest.Task.ProjectConversationId
        )
        {
            throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                $"Execution '{record.Id}' contains an incomplete or inconsistent manifest scope."
            );
        }

        var interactionState = string.IsNullOrWhiteSpace(record.PendingInteractionsJson)
            ? new DurableInteractionState()
            : DurableExecutionJson.DeserializeRequired<DurableInteractionState>(
                record.PendingInteractionsJson,
                "durable interaction state"
            );
        var pendingDetails = ResolvePendingDetails(
            interactionState.Pending,
            interactionState.PendingDetails,
            manifest.Settings.PermissionMode
        );
        var pending = pendingDetails.Select(item => item.Request).ToArray();
        if (pending.Length > 0)
            ValidatePendingInteractions(pending);
        ValidatePendingDetails(pendingDetails);
        return new DurableExecutionSnapshot
        {
            Manifest = manifest,
            Status = record.Status,
            SegmentIndex = record.SegmentIndex,
            StateVersion = record.StateVersion,
            LastEventSequence = record.LastEventSequence,
            Checkpoint = string.IsNullOrWhiteSpace(record.CheckpointJson)
                ? null
                : DurableExecutionJson.DeserializeRequired<DurableAgentflowCheckpoint>(
                    record.CheckpointJson,
                    "durable execution checkpoint"
                ),
            PendingInteractions = pending,
            PendingInteractionDetails = pendingDetails,
            InputCatalog = interactionState.InputCatalog,
            ResolvedInputs = interactionState.ResolvedInputs,
            Responses = string.IsNullOrWhiteSpace(record.ResponsesJson)
                ? []
                : DurableExecutionJson.DeserializeRequired<InteractionResponse[]>(
                    record.ResponsesJson,
                    "durable execution responses"
                ),
            ErrorMessage = record.ErrorMessage,
        };
    }

    private static void SetTerminal(DurableExecutionRecord record, DurableExecutionStatus status, string? errorMessage)
    {
        record.Status = status;
        record.WorkerId = null;
        record.LeaseExpiresAt = null;
        record.CheckpointJson = null;
        record.TurnCheckpointJson = null;
        record.PendingInteractionsJson = null;
        record.ResponsesJson = null;
        record.ErrorMessage = errorMessage;
    }

    private void ClearTrackedDurableExecutions()
    {
        foreach (var record in _dbContext.DurableExecutions.Local.ToArray())
        {
            _dbContext.DurableExecutions.Entry(record).State = EntityState.Detached;
        }
    }

    /// <summary>
    /// 更新时间与乐观并发版本后保存状态变更；对话 Generation 在同一事务中校验。
    /// Saves the state change after updating the time and optimistic concurrency version; the conversation generation is checked in the same transaction.
    /// </summary>
    private async Task SaveStateAsync(
        DurableExecutionRecord record,
        CancellationToken cancellationToken,
        bool preserveExecutionVersion = false
    )
    {
        if (!preserveExecutionVersion)
        {
            record.StateChangedAt = _timeProvider.GetUtcNow();
            record.StateVersion = Guid.CreateVersion7();
        }

        using var userScope = UserInfoUtil.Push(CreateUserPrincipal(record.UserId));
        var task = ToSnapshot(record).Manifest.Task;
        await _conversationChangesWriter
            .SaveConversationChangesAsync(task.ProjectConversationId, task.Generation, cancellationToken)
            .ConfigureAwait(false);
    }

    private async Task EnsureSessionCurrentAsync(DurableExecutionSnapshot snapshot, CancellationToken cancellationToken)
    {
        var task = snapshot.Manifest.Task;
        if (
            !await _scopeMaintenance.IsSessionCurrentAsync(
                task.ProjectId,
                task.ProjectConversationId,
                snapshot.Manifest.UserId,
                task.Generation,
                cancellationToken
            )
        )
        {
            throw new AgwException(ErrorCodes.ConversationSessionConflict);
        }
    }

    private static ClaimsPrincipal CreateUserPrincipal(string userId) =>
        new(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, userId.Trim())], "DurableExecution"));
}
