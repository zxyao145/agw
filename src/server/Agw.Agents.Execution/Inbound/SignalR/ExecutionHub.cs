using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Commands.Abstracts;
using Agw.Agents.Execution.Configuration;
using Agw.Agents.Execution.Outbound.SignalR;
using Agw.Agents.Execution.Runtimes.Durable;
using Agw.Agents.Execution.Runtimes.InProcess;
using Agw.Agents.Execution.Turns;
using Agw.Auth.Contracts;
using Agw.Shared.Exceptions;
using Agw.Shared.Extensions;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace Agw.Agents.Execution.Inbound.SignalR;

[Authorize]
public sealed class ExecutionHub : Hub<IExecutionHubClient>
{
    private readonly ExecutionConnectionRegistry _registry;
    private readonly ExecutionProvider _executionProvider;
    private readonly IServiceProvider _services;

    /// <summary>
    /// 初始化执行 Hub，并缓存当前服务端启用的执行提供程序。
    /// </summary>
    public ExecutionHub(
        ExecutionConnectionRegistry registry,
        IOptions<ExecutionRuntimeOptions> executionOptions,
        IServiceProvider services
    )
    {
        _registry = registry;
        _executionProvider = executionOptions.Value.Provider;
        _services = services;
    }

    public override Task OnConnectedAsync()
    {
        _registry.Connect(Context.ConnectionId, CurrentUserId);
        return base.OnConnectedAsync();
    }

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        await _registry.DisconnectAsync(Context.ConnectionId);
        await base.OnDisconnectedAsync(exception);
    }

    public Task DispatchCommand(AgentRunCommand command)
    {
        return InvokeAsync(() =>
            _registry.DispatchAsync(Context.ConnectionId, CurrentUserId, command, Context.ConnectionAborted)
        );
    }

    public Task<ConversationSubscription> SubscribeConversation(ConversationSubscriptionRequest? request) =>
        InvokeResultAsync(() =>
            _registry.SubscribeConversationAsync(
                Context.ConnectionId,
                CurrentUserId,
                request?.Resume,
                Context.ConnectionAborted
            )
        );

    public Task<IReadOnlyList<AgentflowCheckpointAvailability>> GetAgentflowCheckpoints(Guid agentflowId) =>
        InvokeResultAsync(() =>
            _registry.GetAgentflowCheckpointsAsync(
                Context.ConnectionId,
                CurrentUserId,
                agentflowId,
                Context.ConnectionAborted
            )
        );

    /// <summary>
    /// 返回当前用户在指定项目和会话中的活动 Agentflow Turn 快照。
    /// 如果当前用户在指定范围内找不到对应的活动 Agentflow Turn，则返回空值。
    /// Returns the current user's active Agentflow turn snapshot for the project and conversation.
    /// Returns null when the current user has no matching active Agentflow turn in that scope.
    /// </summary>
    public Task<AgentflowNodeStatusSnapshot?> GetAgentflowNodeStatuses(
        Guid projectId,
        Guid conversationId,
        Guid? turnId
    ) =>
        InvokeResultAsync(async () =>
        {
            if (turnId is not { } id || id == Guid.Empty || projectId == Guid.Empty || conversationId == Guid.Empty)
                throw new AgwException(ErrorCodes.InvalidParam);
            var cancellationToken = Context.ConnectionAborted;
            if (_executionProvider == ExecutionProvider.Distributed)
            {
                using var userScope = UserInfoUtil.Push(Context.User);
                return await _services
                    .GetRequiredService<DurableExecutionCoordinator>()
                    .ReadAgentflowNodeStatusesAsync(projectId, conversationId, id, cancellationToken);
            }

            return ReadInProcessAgentflowNodeStatuses(
                _services.GetRequiredService<InProcessTurnRegistry>(),
                projectId,
                conversationId,
                id,
                CurrentUserId
            );
        });

    internal static AgentflowNodeStatusSnapshot? ReadInProcessAgentflowNodeStatuses(
        InProcessTurnRegistry registry,
        Guid projectId,
        Guid conversationId,
        Guid turnId,
        string userId
    )
    {
        var target = registry.Find(turnId, userId);
        if (target?.ProjectId != projectId || target.ConversationId != conversationId)
            return null;
        var entries = target.Broadcast.ReadAll();
        return target.Broadcast.IsFinished
            ? null
            : AgentflowNodeStatusSnapshotReader.Read(entries.Select(entry => entry.Message));
    }

    private string CurrentUserId => Context.User.GetUserId();

    private static async Task InvokeAsync(Func<Task> action)
    {
        try
        {
            await action();
        }
        catch (AgwException exception)
        {
            throw CreateHubException(exception);
        }
    }

    private static async Task<T> InvokeResultAsync<T>(Func<Task<T>> action)
    {
        try
        {
            return await action();
        }
        catch (AgwException exception)
        {
            throw CreateHubException(exception);
        }
    }

    private static HubException CreateHubException(AgwException exception) =>
        new($"{exception.Code}: {exception.Message}");
}
