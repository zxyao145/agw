using System.ComponentModel;
using Agw.Agents.Contracts.Execution;
using Agw.Auth.Contracts;
using Agw.Events.Contracts;
using Agw.Events.Contracts.Tools;
using Agw.Shared.Exceptions;
using Agw.Shared.Tooling;
using Agw.Tools.Abstractions;
using Agw.Tools.Abstractions.Attributes;
using Microsoft.Extensions.AI;

namespace Agw.Events.Application.Tools;

internal sealed class PublishEventsToolExecutor
{
    private readonly IUserEventPublisher _publisher;
    private readonly IAgentExecutionContextAccessor _executionContext;

    public PublishEventsToolExecutor(IUserEventPublisher publisher, IAgentExecutionContextAccessor executionContext)
    {
        _publisher = publisher;
        _executionContext = executionContext;
    }

    [AgwTool(ToolDefinitionNames.PublishEvents, AgwToolPermission.Write, Category = "Events")]
    [Description(
        "Publishes a batch of custom events to the current user's Event Center and returns a receipt for each event in order."
    )]
    public async Task<IReadOnlyList<PublishedEventToolResult>> PublishAsync(
        [AgwToolParameterSchema(MaxItems = IUserEventPublisher.MaxBatchSize)]
        [Description(
            "Up to 20 events. Each requires a non-reserved type. Scope, subject, tags, summary, link and JSON data are optional."
        )]
            UserEventPublishItem[] events,
        CancellationToken cancellationToken
    )
    {
        var execution = _executionContext.Required;
        if (execution.UserId != UserInfoUtil.RequiredUserId)
            throw new AgwException(ErrorCodes.ExecutionOwnerMismatch);
        if (events is not { Length: <= IUserEventPublisher.MaxBatchSize } || events.Any(item => item is null))
            throw new AgwException(ErrorCodes.InvalidParam);

        var callId = FunctionInvokingChatClient.CurrentContext?.CallContent.CallId;
        if (!string.IsNullOrEmpty(callId))
        {
            var prefix = $"tool:{execution.TurnId:N}:{execution.Node?.ExecutionId:N}:{callId}";
            events = events
                .Select((item, index) => item.Id is null ? item with { Id = $"{prefix}:{index}" } : item)
                .ToArray();
        }

        var results = await _publisher.PublishAsync(events, execution.ParentEventId, cancellationToken);
        return results.Select(result => new PublishedEventToolResult(result.EventId, result.Duplicate)).ToArray();
    }
}
