using System.Text.Json;
using Agw.Auth.Contracts;
using Agw.Events.Application.Delivery;
using Agw.Events.Application.Persistence;
using Agw.Events.Contracts;
using Agw.Shared.Contracts.Events;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Events.Application;

public sealed class UserEventPublisher : IUserEventPublisher
{
    private readonly IServiceScopeFactory _scopeFactory;

    public UserEventPublisher(IServiceScopeFactory scopeFactory)
    {
        _scopeFactory = scopeFactory;
    }

    public async Task<IReadOnlyList<CloudEventEnvelope>> PublishCloudEventsAsync(
        IReadOnlyList<UserEventPublishItem> events,
        Guid? parentEventId,
        CancellationToken cancellationToken
    )
    {
        var receipts = await PublishAsync(events, parentEventId, cancellationToken);
        if (receipts.Count == 0)
            return [];

        var eventIds = receipts.Select(receipt => receipt.EventId).ToArray();
        await using var scope = _scopeFactory.CreateAsyncScope();
        var cloudEvents = await scope
            .ServiceProvider.GetRequiredService<IEventsDbContext>()
            .Events.AsNoTracking()
            .Where(record => eventIds.Contains(record.Id))
            .ToDictionaryAsync(
                record => record.Id,
                record => EventDeliveryMessageFactory.Create(record, deliveryId: null),
                cancellationToken
            );
        return eventIds.Select(id => cloudEvents[id]).ToArray();
    }

    public async Task<IReadOnlyList<EventPublishResult>> PublishAsync(
        IReadOnlyList<UserEventPublishItem> events,
        Guid? parentEventId,
        CancellationToken cancellationToken
    )
    {
        if (events is null)
            throw new AgwException(ErrorCodes.InvalidParam);
        _ = UserInfoUtil.RequiredUserId;
        if (events.Count > IUserEventPublisher.MaxBatchSize)
            throw new AgwException(
                ErrorCodes.InvalidParam,
                $"Event batches may contain at most {IUserEventPublisher.MaxBatchSize} items."
            );
        var batch = events.ToArray();
        if (batch.Length == 0)
            return [];

        await using var scope = _scopeFactory.CreateAsyncScope();
        var services = scope.ServiceProvider;
        var publisherSources = services.GetRequiredService<IEventPublisherSources>();
        var records = services.GetRequiredService<IEventRecordStaging>();
        var validator = services.GetRequiredService<IEventTemplateValidator>();
        var transaction = services.GetRequiredService<IEventIngestTransaction>();
        var timeProvider = services.GetRequiredService<TimeProvider>();
        var source = await publisherSources.EnsureUserCustomAsync(cancellationToken);
        var now = timeProvider.GetUtcNow();
        var drafts = new CloudEventDraft[batch.Length];
        for (var index = 0; index < batch.Length; index++)
        {
            var item = batch[index];
            if (item is null || !EventTypePatterns.IsExactType(item.Type))
                throw new AgwException(ErrorCodes.InvalidParam);
            if (EventTypePatterns.IsReserved(item.Type))
                throw new AgwException(ErrorCodes.EventTypeReserved);
            var data = CreateData(item.Data);
            var draft = new CloudEventDraft
            {
                Id = item.Id ?? Guid.CreateVersion7().ToString("N"),
                Type = item.Type,
                Source = source.CeSource,
                Time = now,
                Subject = item.Subject,
                DataContentType = data is null ? null : "application/json",
                Data = data,
                Scope = item.Scope,
                Tags = item.Tags,
                Summary = item.Summary,
                Link = item.Link,
                ParentEventId = parentEventId,
            };
            validator.Validate(draft);
            drafts[index] = draft;
        }

        IReadOnlyList<EventPublishResult> results = [];
        await transaction.ExecuteAsync(
            async token =>
            {
                var staged = new List<EventPublishResult>(drafts.Length);
                foreach (var draft in drafts)
                    staged.Add(await records.StageSourceAsync(source, draft, null, token));
                results = staged;
            },
            cancellationToken
        );
        return results;
    }

    private static CloudEventData? CreateData(JsonElement data)
    {
        if (data.ValueKind == JsonValueKind.Undefined)
            return null;
        var text = data.GetRawText();
        return new CloudEventData
        {
            Kind = CloudEventDataKind.Json,
            Text = text,
            Json = data.Clone(),
        };
    }
}
