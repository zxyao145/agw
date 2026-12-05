using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Contracts;
using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Agents.Execution.Commands.Hitl;
using Agw.Agents.Execution.HumanInteraction.Durable.Contracts;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Runtimes.Durable.Contracts;
using Agw.Agents.Execution.Turns;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Exceptions;
using static Agw.Agents.Application.Persistence.DurableExecutionQueries;

namespace Agw.Agents.Execution.Runtimes.Durable;

/// <summary>
/// 记录当前连接跟随的 Durable Turn，供命令处理使用。
/// Tracks the durable turn followed by this connection for command handling.
/// </summary>
internal sealed class DurableExecutionAttachment
{
    private readonly string _userId;
    private readonly IExecutionMessageSink _messageSink;
    private readonly DurableExecutionCoordinator _coordinator;
    private readonly Lock _stateLock = new();
    private Guid? _activeTurnId;

    public DurableExecutionAttachment(
        string userId,
        IExecutionMessageSink messageSink,
        DurableExecutionCoordinator coordinator
    )
    {
        _userId = string.IsNullOrWhiteSpace(userId)
            ? throw new AgwException(ErrorCodes.AuthenticationRequired)
            : userId.Trim();
        _messageSink = messageSink;
        _coordinator = coordinator;
    }

    public bool HasActiveTurn => ActiveTurnId.HasValue;

    public Guid? ActiveTurnId
    {
        get
        {
            lock (_stateLock)
            {
                return _activeTurnId;
            }
        }
    }

    public async Task<DurableExecutionStatusResponse> TrackAsync(
        Guid turnId,
        Guid conversationId,
        CancellationToken cancellationToken
    )
    {
        var status = await GetConversationStatusAsync(turnId, conversationId, cancellationToken).ConfigureAwait(false);
        lock (_stateLock)
        {
            _activeTurnId = IsTerminal(status.Status) ? null : turnId;
            PermissionStatus = status;
        }
        return status;
    }

    internal DurableExecutionStatusResponse? PermissionStatus
    {
        get
        {
            lock (_stateLock)
                return field;
        }
        private set;
    }

    public void TurnFinished(Guid turnId)
    {
        lock (_stateLock)
        {
            if (PermissionStatus?.TurnId == turnId)
            {
                _activeTurnId = null;
                PermissionStatus = null;
            }
        }
    }

    public void Clear()
    {
        lock (_stateLock)
        {
            _activeTurnId = null;
            PermissionStatus = null;
        }
    }

    /// <summary>
    /// 终止显式指定或当前附着的 execution；显式指定未附着的 execution 时必须属于该对话。结束事件与 Interrupted 一起提交，由订阅送达。
    /// Interrupts the explicit or attached execution; an explicit execution that is not attached must belong to the conversation. The finish event commits with Interrupted and the subscription delivers it.
    /// </summary>
    public async Task InterruptAsync(
        Guid? turnId,
        string? reason,
        Guid? conversationId,
        CancellationToken cancellationToken
    )
    {
        var targetTurnId = turnId ?? ActiveTurnId;
        if (!targetTurnId.HasValue)
        {
            await SendSystemMessageAsync(reason ?? "No active request is currently running.").ConfigureAwait(false);
            await _messageSink
                .WriteAsync(TurnMessageFactory.CreateFinished(AgwTurnStatus.Interrupted), CancellationToken.None)
                .ConfigureAwait(false);
            return;
        }

        var subscribed = ActiveTurnId == targetTurnId;
        if (!subscribed)
        {
            await GetConversationStatusAsync(targetTurnId.Value, conversationId, cancellationToken)
                .ConfigureAwait(false);
        }
        var interrupted = await _coordinator
            .InterruptAsync(targetTurnId.Value, _userId, reason, cancellationToken)
            .ConfigureAwait(false);
        if (interrupted && subscribed)
            return;
        var status = await _coordinator
            .GetStatusAsync(targetTurnId.Value, _userId, cancellationToken)
            .ConfigureAwait(false);
        if (subscribed)
            return;
        // 没有订阅这个 execution 的连接直接收到结局，不回放整个 Turn。
        // A connection not subscribed to this execution receives the outcome directly without replaying the whole turn.
        await _messageSink
            .WriteAsync(
                TurnMessageFactory.CreateFinished(
                    status.Status switch
                    {
                        DurableExecutionStatus.Failed => AgwTurnStatus.Failed,
                        DurableExecutionStatus.Completed => AgwTurnStatus.Completed,
                        _ => AgwTurnStatus.Interrupted,
                    }
                ),
                CancellationToken.None
            )
            .ConfigureAwait(false);
    }

    public Task SetPermissionModeAsync(AgwPermissionMode mode, CancellationToken cancellationToken) =>
        ActiveTurnId is { } turnId
            ? _coordinator.SetPermissionModeAsync(turnId, _userId, mode, cancellationToken)
            : Task.CompletedTask;

    public Task SetNodePermissionModeAsync(
        AgentflowNodePermissionMode selection,
        CancellationToken cancellationToken
    ) =>
        ActiveTurnId is { } turnId
            ? _coordinator.SetNodePermissionModeAsync(turnId, _userId, selection, cancellationToken)
            : Task.CompletedTask;

    /// <summary>
    /// 提交类型化响应；显式指定未附着的 execution 时必须属于该对话。请求发布统一由已提交的事件负责。
    /// Submits a typed response; an explicit execution that is not attached must belong to the conversation. Requests are published by committed events.
    /// </summary>
    /// <summary>
    /// 向附着的 Turn 追加一条输入；客户端跟踪的必须是这条连接附着的 Turn。
    /// Adds an input to the attached turn; the client must track the turn this connection is attached to.
    /// </summary>
    public async Task SteerAsync(
        Guid turnId,
        Guid steerId,
        AgwUserInput input,
        Guid? conversationId,
        CancellationToken cancellationToken,
        Guid? executionId = null
    )
    {
        if (conversationId is not { } configuredConversationId)
            throw new AgwException(ErrorCodes.SteerNoActiveTurn);
        await _coordinator
            .SteerAsync(turnId, _userId, configuredConversationId, steerId, input, cancellationToken, executionId)
            .ConfigureAwait(false);
    }

    public async Task RespondAsync(
        HumanResponseCommand command,
        Guid? conversationId,
        CancellationToken cancellationToken
    )
    {
        var turnId = command.TurnId ?? ActiveTurnId;
        if (!turnId.HasValue)
        {
            await SendSystemMessageAsync("No matching durable human interaction is waiting for this response.")
                .ConfigureAwait(false);
            return;
        }
        if (turnId != ActiveTurnId)
        {
            await GetConversationStatusAsync(turnId.Value, conversationId, cancellationToken).ConfigureAwait(false);
        }

        await _coordinator
            .SubmitHumanResponseAsync(
                new SubmitDurableHumanResponseRequest(turnId.Value, command.Response),
                _userId,
                cancellationToken
            )
            .ConfigureAwait(false);
    }

    /// <summary>
    /// 原子创建 checkpoint 恢复分支。
    /// Atomically creates a checkpoint resume branch.
    /// </summary>
    public async Task<AgentflowCheckpointSnapshot> ResumeCheckpointAsync(
        Guid occurrenceId,
        Guid resumeTurnId,
        Guid projectId,
        string contextId,
        Guid agentflowId,
        CancellationToken cancellationToken,
        DurableExecutionSettings? permissionSettings = null,
        Func<AgentflowRevisionSnapshot, CancellationToken, Task>? validateSnapshot = null
    )
    {
        return await _coordinator
            .ResumeCheckpointAsync(
                occurrenceId,
                resumeTurnId,
                projectId,
                contextId,
                agentflowId,
                _userId,
                cancellationToken,
                permissionSettings,
                validateSnapshot
            )
            .ConfigureAwait(false);
    }

    /// <summary>
    /// 读取 execution 状态并确认它属于连接配置的对话；属于其他对话的 execution 与不存在的一样。
    /// Reads the execution status and confirms it belongs to the connection's configured conversation; an execution of another conversation looks like a missing one.
    /// </summary>
    private async Task<DurableExecutionStatusResponse> GetConversationStatusAsync(
        Guid turnId,
        Guid? conversationId,
        CancellationToken cancellationToken
    )
    {
        var expectedConversationId =
            conversationId
            ?? throw new AgwException(
                ErrorCodes.InvalidParam,
                "Execution settings must be configured before accessing an execution."
            );
        var status = await _coordinator.GetStatusAsync(turnId, _userId, cancellationToken).ConfigureAwait(false);
        return status.ConversationId == expectedConversationId
            ? status
            : throw new AgwException(ErrorCodes.DurableExecutionNotFound);
    }

    private Task SendSystemMessageAsync(string message) =>
        _messageSink
            .WriteAsync(CreateMessage(new AgwTextContent { Content = message }), CancellationToken.None)
            .AsTask();

    private static AgwMessage CreateMessage(AgwContent content) =>
        new(Guid.CreateVersion7().ToString("D"), Constants.DefaultAgentAuthor, AiRole.System, [content]);
}
