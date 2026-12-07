using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Events.Contracts;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Exceptions;
using Microsoft.Agents.AI.Workflows;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Execution.Agentflows.Publishing;

internal sealed class AgentflowPublishEventsExecutor : ChatProtocolExecutor
{
    private readonly string _nodePath;
    private readonly string? _instructions;
    private readonly PublishEventsOptions _options;
    private readonly IServiceScopeFactory? _services;
    private readonly PublishEventsResponseSchema? _responseSchema;

    public AgentflowPublishEventsExecutor(
        AgentflowNode node,
        string nodePath,
        PublishEventsOptions options,
        IServiceScopeFactory? services
    )
        : base(
            node.NodeId,
            new ChatProtocolExecutorOptions { AutoSendTurnToken = true },
            declareCrossRunShareable: true
        )
    {
        _nodePath = nodePath;
        _instructions = node.Instructions;
        _options = options;
        _services = services;
        _responseSchema =
            options.GeneratedFields.Count == 0 ? null : PublishEventsResponseSchema.Create(options.GeneratedFields);
    }

    protected override async ValueTask TakeTurnAsync(
        List<ChatMessage> messages,
        IWorkflowContext context,
        bool? emitEvents,
        CancellationToken cancellationToken = default
    )
    {
        var services = _services ?? throw new AgwException(ErrorCodes.ExecutionContextMissing);
        var execution = ExecutionScope.Required;
        var registry = execution.Executions ?? throw new AgwException(ErrorCodes.ExecutionContextMissing);
        var modelCall = RecordedFlowModelCall.BeginForNodePath(execution, _nodePath);
        var nodeKey = AgentflowNodePathRules.SessionKey(execution.Context.TurnTargetId, _nodePath);
        var activationIndex = modelCall?.CallIndex ?? registry.NextModelCall(nodeKey);
        var segmentIndex = modelCall?.SegmentIndex ?? registry.SegmentIndex;
        IReadOnlyList<PublishEventsGeneratedFields> generated = [];

        if (_options.GeneratedFields.Count > 0)
        {
            var response = modelCall is null
                ? null
                : await modelCall.ReadAsync<string>(cancellationToken).ConfigureAwait(false);
            if (response is null)
            {
                await using var modelScope = services.CreateAsyncScope();
                response = await modelScope
                    .ServiceProvider.GetRequiredService<AgentflowPublishEventsModelGenerator>()
                    .GenerateAsync(
                        _options.ModelProviderId ?? throw new AgwException(ErrorCodes.InvalidParam),
                        _options.FixedFields,
                        _options.GeneratedFields,
                        _responseSchema!,
                        messages,
                        _instructions,
                        execution.Context.ProjectId,
                        execution.Context.ContextId,
                        execution.Context.TurnId,
                        cancellationToken
                    )
                    .ConfigureAwait(false);
                if (modelCall is not null)
                    await modelCall.RecordAsync(response, cancellationToken).ConfigureAwait(false);
            }
            generated = PublishEventsResponseParser.Parse(response, _responseSchema!);
        }

        var events = CreateEvents(generated, execution.Context.TurnId, activationIndex, segmentIndex);
        if (events.Count > 0)
        {
            await using var publishScope = services.CreateAsyncScope();
            await publishScope
                .ServiceProvider.GetRequiredService<IUserEventPublisher>()
                .PublishAsync(events, execution.Context.ParentEventId, cancellationToken)
                .ConfigureAwait(false);
        }

        await context.SendMessageAsync(messages, cancellationToken).ConfigureAwait(false);
    }

    private IReadOnlyList<UserEventPublishItem> CreateEvents(
        IReadOnlyList<PublishEventsGeneratedFields> generated,
        Guid turnId,
        int activationIndex,
        int segmentIndex
    )
    {
        var count = _options.GeneratedFields.Count == 0 ? 1 : generated.Count;
        var events = new List<UserEventPublishItem>(count);
        for (var index = 0; index < count; index++)
        {
            var generatedFields = _options.GeneratedFields.Count == 0 ? null : generated[index];
            var fields = _options.FixedFields;
            var type = fields.Type ?? generatedFields?.Type;
            if (string.IsNullOrWhiteSpace(type))
                throw new AgwException(ErrorCodes.InvalidParam);
            events.Add(
                new UserEventPublishItem
                {
                    Id = CreateEventId(turnId, index, activationIndex, segmentIndex),
                    Type = type,
                    Scope = fields.Scope ?? generatedFields?.Scope,
                    Subject = fields.Subject ?? generatedFields?.Subject,
                    Tags = fields.Tags ?? generatedFields?.Tags,
                    Summary = fields.Summary ?? generatedFields?.Summary,
                    Link = fields.Link ?? generatedFields?.Link,
                    Data = fields.DataJson is { } dataJson
                        ? JsonSerializer.Deserialize<JsonElement>(dataJson)
                        : generatedFields?.Data ?? default,
                }
            );
        }
        return events;
    }

    private string CreateEventId(Guid turnId, int index, int activationIndex, int segmentIndex)
    {
        var identity = $"{turnId:N}:{_nodePath.Length}:{_nodePath}:{segmentIndex}:{activationIndex}:{index}";
        return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(identity)));
    }
}
