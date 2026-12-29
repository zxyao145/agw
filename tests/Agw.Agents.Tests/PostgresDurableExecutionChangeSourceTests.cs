using System.Threading.Channels;
using Agw.Agents.Application.Persistence;
using Agw.Infrastructure.Agents;
using Agw.Infrastructure.Configuration;
using Agw.Shared.Configuration;
using Agw.Shared.Data.Entities.Executions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace Agw.Agents.Tests;

public sealed class PostgresDurableExecutionChangeSourceTests
{
    public static bool PostgresEnabled => !string.IsNullOrWhiteSpace(DurableTestConnections.PostgresConnectionString);

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires an isolated PostgreSQL test server.")]
    [Trait("Category", "Postgres")]
    public async Task ListenAsync_RolledBackSequenceAndCommittedChanges_PublishesOnlyCommittedNotifications()
    {
        using var user = TurnPersistenceTestKit.EnterUser();
        var testCancellation = TestContext.Current.CancellationToken;
        await using var kit = await TurnPersistenceTestKit.CreatePostgresAsync(
            DurableTestConnections.PostgresConnectionString!
        );
        await using var db = kit.CreateContext();
        using var listenerCancellation = CancellationTokenSource.CreateLinkedTokenSource(testCancellation);
        listenerCancellation.CancelAfter(TimeSpan.FromSeconds(15));
        var token = listenerCancellation.Token;
        var signal = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var notifications = Channel.CreateUnbounded<DurableExecutionChange>();
        var source = new PostgresDurableExecutionChangeSource(
            Options.Create(
                new DatabaseSettings
                {
                    Provider = DatabaseProvider.Postgres,
                    ConnectionString = db.Database.GetDbConnection().ConnectionString,
                }
            )
        );
        var listening = source.ListenAsync(
            () => signal.SetResult(),
            change => notifications.Writer.TryWrite(change),
            token
        );
        var conversation = await kit.SeedConversationAsync();
        var turnId = Guid.CreateVersion7();
        var sequence = new DurableExecutionEventSequence(db);

        try
        {
            await signal.Task.WaitAsync(token);
            var execution = new DurableExecutionRecord
            {
                Id = turnId,
                UserId = TurnPersistenceTestKit.UserId,
                CreateBy = TurnPersistenceTestKit.UserId,
                ProjectId = conversation.ProjectId,
                ProjectConversationId = conversation.ProjectConversationId,
                ScopeBackfilled = true,
                Status = DurableExecutionStatus.WaitingForHuman,
                StateVersion = Guid.CreateVersion7(),
                StateChangedAt = kit.Clock.GetUtcNow(),
                ManifestJson = "{}",
            };
            db.DurableExecutions.Add(execution);
            await db.SaveChangesAsync(token);
            Assert.Equal(
                new DurableExecutionChange(
                    DurableExecutionChangeKind.ConversationAccepted,
                    conversation.ProjectConversationId
                ),
                await notifications.Reader.ReadAsync(token)
            );

            await using (var transaction = await db.Database.BeginTransactionAsync(token))
            {
                await sequence.ReserveAsync(turnId, 1, token);
                await transaction.RollbackAsync(token);
            }

            execution.Status = DurableExecutionStatus.Resuming;
            await db.SaveChangesAsync(token);
            await using (var transaction = await db.Database.BeginTransactionAsync(token))
            {
                Assert.Equal(1L, await sequence.ReserveAsync(turnId, 1, token));
                await transaction.CommitAsync(token);
            }

            Assert.Equal(
                new DurableExecutionChange(DurableExecutionChangeKind.WorkAvailable),
                await notifications.Reader.ReadAsync(token)
            );
            Assert.Equal(
                new DurableExecutionChange(DurableExecutionChangeKind.EventsCommitted, turnId),
                await notifications.Reader.ReadAsync(token)
            );

            var duration = TimeSpan.FromSeconds(30);
            var lease = Assert.IsType<DurableLease>(await kit.Leases.TryClaimAsync(turnId, "a", duration, token));
            Assert.False(await kit.Leases.TryReleaseAsync(lease with { WorkerId = "other" }, token));
            Assert.True(await kit.Leases.TryReleaseAsync(lease, token));
            Assert.Equal(
                new DurableExecutionChange(DurableExecutionChangeKind.WorkAvailable),
                await notifications.Reader.ReadAsync(token)
            );
            var next = Assert.IsType<DurableLease>(await kit.Leases.TryClaimAsync(turnId, "a", duration, token));
            Assert.False(await kit.Leases.TryReleaseAsync(lease, token));
            Assert.True(await kit.Leases.RenewAsync(next, duration, token));
        }
        finally
        {
            await listenerCancellation.CancelAsync();
            await listening.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        }
    }
}
