using System.Diagnostics;
using System.Text.Json;
using Agw.Auth.Contracts;
using Agw.Events.Application.Persistence;
using Agw.Events.Configuration;
using Agw.Events.Contracts;
using Agw.Events.Observability;
using Agw.Infrastructure.Data;
using Agw.Shared.Contracts.Events;
using Agw.Shared.Data.Entities.Events;
using Agw.Shared.Diagnostics;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace Agw.Infrastructure.Events;

public sealed class EventRecordStaging : IEventRecordStaging
{
    private readonly AgwDbContext _db;
    private readonly IOutboxStaging _outbox;
    private readonly CloudEventEnvelopeSerializer _serializer;
    private readonly EventsOptions _options;
    private readonly TimeProvider _timeProvider;

    public EventRecordStaging(
        AgwDbContext db,
        IOutboxStaging outbox,
        CloudEventEnvelopeSerializer serializer,
        IOptions<EventsOptions> options,
        TimeProvider timeProvider
    )
    {
        _db = db;
        _outbox = outbox;
        _serializer = serializer;
        _options = options.Value;
        _timeProvider = timeProvider;
    }

    public async Task<IReadOnlyList<EventPublishResult>> StageUserBatchAsync(
        EventSource source,
        IReadOnlyList<CloudEventDraft> drafts,
        CancellationToken cancellationToken
    )
    {
        if (source.CreateBy != UserInfoUtil.RequiredUserId)
            throw new AgwException(ErrorCodes.EventSourceNotFound);

        var ids = drafts.Select(draft => draft.Id).ToArray();
        var existing = await _db
            .Events.Where(row => row.SourceId == source.Id && row.CeSource == source.CeSource && ids.Contains(row.CeId))
            .Select(row => new { row.CeId, row.Id })
            .ToDictionaryAsync(row => row.CeId, row => row.Id, cancellationToken);

        // 同批事件共用来源和父事件。仅在首次写入时读取父事件。
        // User batches share a source and parent. Only new events require a parent lookup.
        EventRecord? parent = null;
        var results = new List<EventPublishResult>(drafts.Count);
        foreach (var draft in drafts)
        {
            if (existing.TryGetValue(draft.Id, out var id))
            {
                results.Add(Duplicate(source, id));
                continue;
            }
            if (draft.ParentEventId is { } parentId && parent?.Id != parentId)
                parent = await RequireParentAsync(parentId, cancellationToken);
            var result = Stage(source, draft, null, draft.ParentEventId.HasValue ? parent : null);
            existing.Add(draft.Id, result.EventId);
            results.Add(result);
        }
        return results;
    }

    public async Task<EventPublishResult> StageSourceAsync(
        EventSource source,
        CloudEventDraft draft,
        EventStagingRequest? lineage,
        CancellationToken cancellationToken
    )
    {
        if (source.CreateBy != UserInfoUtil.RequiredUserId)
            throw new AgwException(ErrorCodes.EventSourceNotFound);
        var ceSource = draft.Source ?? source.CeSource;
        var duplicate =
            _db.Events.Local.FirstOrDefault(row =>
                row.SourceId == source.Id && row.CeSource == ceSource && row.CeId == draft.Id
            )
            ?? await _db.Events.SingleOrDefaultAsync(
                row => row.SourceId == source.Id && row.CeSource == ceSource && row.CeId == draft.Id,
                cancellationToken
            );
        if (duplicate is not null)
            return Duplicate(source, duplicate.Id);
        var parent = draft.ParentEventId is { } parentId ? await RequireParentAsync(parentId, cancellationToken) : null;
        return Stage(source, draft, lineage, parent);
    }

    private async Task<EventRecord> RequireParentAsync(Guid id, CancellationToken cancellationToken) =>
        await _db.Events.SingleOrDefaultAsync(row => row.Id == id, cancellationToken)
        ?? throw new AgwException(ErrorCodes.ResourceNotFound);

    private static EventPublishResult Duplicate(EventSource source, Guid id)
    {
        EventTelemetry.Received.Add(1, new("source_kind", source.Kind.ToString()), new("duplicate", true));
        return new EventPublishResult(id, true);
    }

    private EventPublishResult Stage(
        EventSource source,
        CloudEventDraft draft,
        EventStagingRequest? lineage,
        EventRecord? parent
    )
    {
        var activityTraceParent = Activity.Current is { IdFormat: ActivityIdFormat.W3C } activity
            ? AgwTelemetry.FormatTraceParent(activity)
            : null;
        var id = Guid.CreateVersion7();
        var record = new EventRecord
        {
            Id = id,
            CreateBy = UserInfoUtil.RequiredUserId,
            SourceId = source.Id,
            CeSource = draft.Source ?? source.CeSource,
            CeId = draft.Id,
            Type = draft.Type,
            CeTime = draft.Time,
            Subject = draft.Subject,
            CeDataContentType = draft.DataContentType,
            CeDataSchema = draft.DataSchema,
            CeData = CloudEventDataCodec.StoreData(draft.Data),
            CeDataIsBinary = draft.Data?.Kind == CloudEventDataKind.Binary,
            Scope = draft.Scope,
            TagsJson = draft.Tags is null ? null : JsonSerializer.Serialize(draft.Tags),
            Summary = draft.Summary,
            Link = draft.Link,
            ReceivedAt = _timeProvider.GetUtcNow(),
            ParentEventId = draft.ParentEventId,
            ChainId = parent?.ChainId ?? lineage?.ChainId ?? id,
            Hops = parent is null ? lineage?.Hops ?? 0 : parent.Hops + (lineage?.InheritParentHops == true ? 0 : 1),
            TraceParent = draft.TraceParent ?? activityTraceParent ?? parent?.TraceParent,
            DispatchState = EventDispatchState.Pending,
            RecoverAfter = _timeProvider.GetUtcNow() + _options.Outbox.StaleAfter,
        };
        var message = EventMessages.FromRecord(record, "agweventid");
        _serializer.Validate(message);
        _db.Events.Add(record);
        EventTelemetry.Received.Add(1, new("source_kind", source.Kind.ToString()), new("duplicate", false));
        _outbox.Stage(
            new OutboxMessage
            {
                Topic = EventMessages.Accepted,
                EntityId = id,
                Message = message,
            }
        );
        return new EventPublishResult(id, false);
    }
}
