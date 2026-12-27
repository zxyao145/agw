using Agw.Events.Contracts;
using Agw.Shared.Contracts.Events;
using Agw.Shared.Data.Entities.Events;

namespace Agw.Events.Application.Persistence;

public interface IEventRecordStaging
{
    Task<IReadOnlyList<EventPublishResult>> StageUserBatchAsync(
        EventSource source,
        IReadOnlyList<CloudEventDraft> drafts,
        CancellationToken cancellationToken
    );

    Task<EventPublishResult> StageSourceAsync(
        EventSource source,
        CloudEventDraft draft,
        EventStagingRequest? lineage,
        CancellationToken cancellationToken
    );
}
