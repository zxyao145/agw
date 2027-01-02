using Agw.Events.Contracts.Transport;
using Agw.Extensions.Contracts;
using Agw.Shared.Contracts.Events;
using Agw.Shared.Data.Entities.Events;
using Microsoft.EntityFrameworkCore;

namespace Agw.Events.Infrastructure.Dispatch;

public sealed partial class EventDispatcher
{
    private async Task<IReadOnlyList<ExtensionEventWork>> ListExtensionDeliveriesAsync(
        Guid extensionId,
        CancellationToken cancellationToken = default
    )
    {
        var managedBy = EventManagedBy.ForExtension(extensionId);
        var rows = await (
            from delivery in _db.EventDeliveries.AsNoTracking()
            join subscription in _db.EventSubscriptions.AsNoTracking() on delivery.SubscriptionId equals subscription.Id
            where
                (
                    subscription.ManagedBy == managedBy
                    || subscription.TargetKind == EventSubscriptionTargetKind.ExtensionHandler
                        && subscription.HandlerExtensionId == extensionId
                )
                && (
                    delivery.State == EventDeliveryState.Running
                    || delivery.State == EventDeliveryState.WaitingExecution
                )
            orderby delivery.Id
            select new { delivery.Id, delivery.State }
        ).ToArrayAsync(cancellationToken);
        return rows.Select(row => new ExtensionEventWork(row.Id, row.State.ToString())).ToArray();
    }

    private async Task StopExtensionDeliveriesAsync(Guid extensionId, bool purge, CancellationToken cancellationToken)
    {
        var managedBy = EventManagedBy.ForExtension(extensionId);
        await _transaction.ExecuteAsync(
            async token =>
            {
                var subscriptions = _db.EventSubscriptions.Where(row =>
                    row.ManagedBy == managedBy
                    || row.TargetKind == EventSubscriptionTargetKind.ExtensionHandler
                        && row.HandlerExtensionId == extensionId
                );
                var subscriptionIds = subscriptions.Select(row => row.Id);
                var deliveries = _db.EventDeliveries.Where(row => subscriptionIds.Contains(row.SubscriptionId));
                if (!purge)
                {
                    await deliveries
                        .Where(row =>
                            row.State == EventDeliveryState.Pending || row.State == EventDeliveryState.RetryScheduled
                        )
                        .ExecuteUpdateAsync(
                            setters =>
                                setters
                                    .SetProperty(row => row.State, EventDeliveryState.Held)
                                    .SetProperty(row => row.NextAttemptAt, (DateTimeOffset?)null)
                                    .SetProperty(row => row.Version, row => row.Version + 1),
                            token
                        );
                    return;
                }

                var deliveryIds = deliveries.Select(row => row.Id);
                await _db
                    .EventDeliveryAttempts.Where(row => deliveryIds.Contains(row.DeliveryId))
                    .ExecuteDeleteAsync(token);
                await _db
                    .EventOutbox.Where(row => row.Topic == EventTopics.Delivery && deliveryIds.Contains(row.EntityId))
                    .ExecuteDeleteAsync(token);
                await deliveries.ExecuteDeleteAsync(token);
                await subscriptions.ExecuteDeleteAsync(token);
                await _db.EventSchedules.Where(row => row.CallerKey == managedBy).ExecuteDeleteAsync(token);

                var sources = _db.EventSources.Where(row =>
                    row.ManagedBy == managedBy
                    || row.Kind == EventSourceKind.Provider && row.ProviderExtensionId == extensionId
                );
                var sourceIds = sources.Select(row => row.Id);
                await _db.EventSourceItems.Where(row => sourceIds.Contains(row.SourceId)).ExecuteDeleteAsync(token);
                await sources.Where(row => !_db.Events.Any(ev => ev.SourceId == row.Id)).ExecuteDeleteAsync(token);
                // 保留历史事件的来源标识并清除配置。Keep historical event identities while clearing their configuration.
                var now = _timeProvider.GetUtcNow();
                await sources.ExecuteUpdateAsync(
                    setters =>
                        setters
                            .SetProperty(row => row.Enabled, false)
                            .SetProperty(row => row.DeletedAt, now)
                            .SetProperty(row => row.NextRunAt, (DateTimeOffset?)null)
                            .SetProperty(row => row.SecretJson, (string?)null)
                            .SetProperty(row => row.CursorJson, (string?)null)
                            .SetProperty(row => row.ConfigJson, "{}")
                            .SetProperty(row => row.ProviderExtensionId, (Guid?)null)
                            .SetProperty(row => row.ProviderId, (string?)null)
                            .SetProperty(row => row.ManagedBy, EventManagedBy.User)
                            .SetProperty(row => row.ManagedKey, (string?)null),
                    token
                );
            },
            cancellationToken
        );
    }
}
