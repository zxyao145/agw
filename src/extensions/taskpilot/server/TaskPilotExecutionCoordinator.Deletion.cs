using Agw.Extensions.Sdk;
using Agw.Extensions.Sdk.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore;

namespace Agw.Extensions.TaskPilot;

internal sealed partial class TaskPilotExecutionCoordinator
{
    public async Task<bool> DeleteMattersAsync(
        TaskPilotDbContext db,
        IExtensionContext context,
        TaskPilotMatter[] matters,
        CancellationToken ct
    )
    {
        if (matters.Length == 0)
            return true;

        var byId = matters.ToDictionary(matter => matter.Id);
        var ids = byId.Keys.ToArray();
        foreach (var matter in matters)
        {
            matter.State = TaskPilotMatterState.Deleting;
            matter.Version++;
            if (matter.RetryRequestSeq > 0 && matter.ConsecutiveFailures > 0)
                CancelSchedule($"retry:{matter.Id:D}", matter.RetryRequestSeq + 1);
        }

        var rounds = await db.Rounds.Where(row => ids.Contains(row.RootId)).ToArrayAsync(ct);
        foreach (var round in rounds)
        {
            if (round.State == TaskPilotRoundState.Queued)
            {
                round.State = TaskPilotRoundState.Cancelled;
                round.EndedAt = _timeProvider.GetUtcNow();
                round.Version++;
            }
            else if (
                round.State
                is TaskPilotRoundState.Submitting
                    or TaskPilotRoundState.Running
                    or TaskPilotRoundState.ReceiptRepair
            )
            {
                await CancelRoundAsync(db, context, byId[round.RootId], round, ct);
            }
        }

        var reviews = await db.Reviews.Where(row => ids.Contains(row.RootId)).ToArrayAsync(ct);
        foreach (var review in reviews.Where(row => row.State == TaskPilotReviewState.Scheduled))
        {
            await CancelReviewAsync(db, context, review, ct);
        }
        db.Reviews.RemoveRange(reviews);
        var deliveries = await db.Deliveries.Where(row => ids.Contains(row.RootId)).ToArrayAsync(ct);
        foreach (var delivery in deliveries)
        {
            CancelSchedule($"delivery:{delivery.Id:D}:tick", delivery.Version + 1);
        }

        return await TryFinishDeletionAsync(db, matters, rounds, deliveries, ct);

        void CancelSchedule(string key, long sequence) =>
            ExtensionOutbox.Enqueue(
                db,
                ExtensionOutboxKind.CancelSchedule,
                $"taskpilot:{key}:cancel:{sequence}",
                new TaskPilotCancelReviewScheduleRequest { BusinessKey = key, RequestSeq = sequence },
                context.JsonOptions
            );
    }

    public static async Task<bool> TryFinishDeletionAsync(
        TaskPilotDbContext db,
        TaskPilotMatter matter,
        CancellationToken ct
    )
    {
        var rounds = await db.Rounds.Where(row => row.RootId == matter.Id).ToArrayAsync(ct);
        return await TryFinishDeletionAsync(db, [matter], rounds, null, ct);
    }

    private static async Task<bool> TryFinishDeletionAsync(
        TaskPilotDbContext db,
        TaskPilotMatter[] matters,
        TaskPilotRound[] rounds,
        TaskPilotDelivery[]? deliveries,
        CancellationToken ct
    )
    {
        // 保留取消中的执行记录和并发名额，直到执行结束。Keep the round and its slot until cancellation finishes.
        if (rounds.Any(round => round.State == TaskPilotRoundState.Cancelling))
            return false;

        // 通知创建或更新完成后才能使用正确的版本关闭通知。
        // Wait for the notification ID and current version before closing an open notification.
        var ids = matters.Select(matter => matter.Id).ToArray();
        var cards = await db.Cards.Where(row => ids.Contains(row.RootId)).ToArrayAsync(ct);
        if (
            cards.Any(card =>
                card.NotificationOutboxId != null
                || (card.State == TaskPilotCardState.Open && card.NotificationUpdateOutboxId != null)
            )
        )
            return false;
        foreach (var card in cards.Where(card => card.State == TaskPilotCardState.Open))
        {
            card.State = TaskPilotCardState.Closed;
            TaskPilotNotificationService.StageUpdateAsync(
                db,
                TaskPilotJsonContext.Default.Options,
                card,
                $"taskpilot:card:{card.Id:D}:delete"
            );
        }

        var roundIds = rounds.Select(row => row.Id).ToArray();
        deliveries ??= await db.Deliveries.Where(row => ids.Contains(row.RootId)).ToArrayAsync(ct);
        var deliveryIds = deliveries.Select(row => row.Id).ToArray();
        db.DeliveryStages.RemoveRange(
            await db.DeliveryStages.Where(row => deliveryIds.Contains(row.RootId)).ToArrayAsync(ct)
        );
        db.Deliveries.RemoveRange(deliveries);
        db.Cards.RemoveRange(cards);
        db.RoundInputs.RemoveRange(await db.RoundInputs.Where(row => roundIds.Contains(row.RootId)).ToArrayAsync(ct));
        db.RoundAttempts.RemoveRange(
            await db.RoundAttempts.Where(row => roundIds.Contains(row.RootId)).ToArrayAsync(ct)
        );
        db.Rounds.RemoveRange(rounds);
        db.Matters.RemoveRange(matters);
        return true;
    }
}
