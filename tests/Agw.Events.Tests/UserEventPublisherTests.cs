using System.Data.Common;
using System.Security.Claims;
using System.Text.Json;
using Agw.Auth.Contracts;
using Agw.Events.Application;
using Agw.Events.Application.Sources;
using Agw.Events.Contracts;
using Agw.Events.Contracts.Transport;
using Agw.Events.Infrastructure.Dispatch;
using Agw.Infrastructure.Data;
using Agw.Infrastructure.Events;
using Agw.Shared.Contracts.Events;
using Agw.Shared.Data.Entities.Events;
using Agw.Shared.Exceptions;
using Agw.Testing;
using Agw.Tests;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace Agw.Events.Tests;

public sealed class UserEventPublisherTests
{
    [Fact]
    public async Task PublishAsync_NullList_ThrowsInvalidParam()
    {
        await using var host = await ModuleCompositionTestHost.CreateAsync(outboxEnabled: true);
        using var user = PushUser("owner");
        await using var scope = host.Services.CreateAsyncScope();

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            scope
                .ServiceProvider.GetRequiredService<IUserEventPublisher>()
                .PublishAsync(null!, null, TestContext.Current.CancellationToken)
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
        Assert.Empty(
            await scope
                .ServiceProvider.GetRequiredService<AgwDbContext>()
                .EventSources.ToArrayAsync(TestContext.Current.CancellationToken)
        );
    }

    [Fact]
    public async Task PublishAsync_EmptyBatch_ReturnsEmptyWithoutCreatingSource()
    {
        await using var host = await ModuleCompositionTestHost.CreateAsync(outboxEnabled: true);
        using var user = PushUser("owner");
        await using var scope = host.Services.CreateAsyncScope();

        var results = await scope
            .ServiceProvider.GetRequiredService<IUserEventPublisher>()
            .PublishAsync([], null, TestContext.Current.CancellationToken);

        Assert.Empty(results);
        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        Assert.Empty(await db.EventSources.ToArrayAsync(TestContext.Current.CancellationToken));
        Assert.Empty(await db.Events.ToArrayAsync(TestContext.Current.CancellationToken));
        Assert.Empty(await db.EventOutbox.ToArrayAsync(TestContext.Current.CancellationToken));
    }

    [Fact]
    public async Task PublishAsync_BatchExceedsMaximum_RejectsBeforeCreatingSource()
    {
        await using var host = await ModuleCompositionTestHost.CreateAsync(outboxEnabled: true);
        using var user = PushUser("owner");
        await using var scope = host.Services.CreateAsyncScope();
        var events = Enumerable
            .Repeat(new UserEventPublishItem { Type = "demo.created" }, IUserEventPublisher.MaxBatchSize + 1)
            .ToArray();

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            scope
                .ServiceProvider.GetRequiredService<IUserEventPublisher>()
                .PublishAsync(events, null, TestContext.Current.CancellationToken)
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        Assert.Empty(await db.EventSources.ToArrayAsync(TestContext.Current.CancellationToken));
        Assert.Empty(await db.Events.ToArrayAsync(TestContext.Current.CancellationToken));
        Assert.Empty(await db.EventOutbox.ToArrayAsync(TestContext.Current.CancellationToken));
    }

    [Fact]
    public async Task PublishAsync_NewUser_ProvidesSourceOptionAndPersistsJson()
    {
        await using var host = await ModuleCompositionTestHost.CreateAsync(outboxEnabled: true);
        using var user = PushUser("owner");
        await using var scope = host.Services.CreateAsyncScope();
        var cancellationToken = TestContext.Current.CancellationToken;
        var sourceOptions = await scope
            .ServiceProvider.GetRequiredService<EventSourceAppService>()
            .ListOptionsAsync(cancellationToken);
        var source = Assert.Single(sourceOptions, option => option.Name == EventUserSources.Custom);
        var result = Assert.Single(
            await scope
                .ServiceProvider.GetRequiredService<IUserEventPublisher>()
                .PublishAsync(
                    [
                        new UserEventPublishItem
                        {
                            Id = "event-one",
                            Type = "demo.created",
                            Scope = "orders",
                            Subject = "order-1",
                            Summary = "Order created",
                            Link = "https://example.test/orders/1",
                            Tags = ["important"],
                            Data = JsonSerializer.SerializeToElement(new { count = 3 }),
                        },
                    ],
                    null,
                    cancellationToken
                )
        );

        var eventView = await scope
            .ServiceProvider.GetRequiredService<EventManagementAppService>()
            .GetEventAsync(result.EventId, cancellationToken);
        Assert.False(result.Duplicate);
        Assert.Equal(EventSourceKind.Publisher, source.Kind);
        Assert.Equal(EventManagedBy.User, source.ManagedBy);
        Assert.Empty(source.EventTypes);
        Assert.Equal(source.Id, eventView.SourceId);
        Assert.Equal($"agw/sources/{source.Id:N}", eventView.CloudEvent.Source);
        Assert.Equal("event-one", eventView.CloudEvent.Id);
        Assert.Equal("demo.created", eventView.CloudEvent.Type);
        Assert.NotNull(eventView.CloudEvent.Time);
        Assert.Equal("orders", eventView.CloudEvent.Scope);
        Assert.Equal("order-1", eventView.CloudEvent.Subject);
        Assert.Equal("Order created", eventView.CloudEvent.Summary);
        Assert.Equal("https://example.test/orders/1", eventView.CloudEvent.Link);
        Assert.Equal(["important"], eventView.CloudEvent.Tags);
        Assert.Equal("application/json", eventView.CloudEvent.DataContentType);
        var data = Assert.IsType<CloudEventData>(eventView.CloudEvent.Data);
        Assert.Equal(CloudEventDataKind.Json, data.Kind);
        using var document = JsonDocument.Parse(data.Text!);
        Assert.Equal(3, document.RootElement.GetProperty("count").GetInt32());
    }

    [Fact]
    public async Task PublishAsync_JsonNullAndOmittedData_RemainDistinct()
    {
        await using var host = await ModuleCompositionTestHost.CreateAsync(outboxEnabled: true);
        using var user = PushUser("owner");
        await using var scope = host.Services.CreateAsyncScope();
        var cancellationToken = TestContext.Current.CancellationToken;

        var results = await scope
            .ServiceProvider.GetRequiredService<IUserEventPublisher>()
            .PublishAsync(
                [
                    new UserEventPublishItem { Id = "omitted", Type = "demo.created" },
                    new UserEventPublishItem
                    {
                        Id = "json-null",
                        Type = "demo.created",
                        Data = JsonSerializer.SerializeToElement<string?>(null),
                    },
                ],
                null,
                cancellationToken
            );

        var management = scope.ServiceProvider.GetRequiredService<EventManagementAppService>();
        var omitted = await management.GetEventAsync(results[0].EventId, cancellationToken);
        var jsonNull = await management.GetEventAsync(results[1].EventId, cancellationToken);
        Assert.Null(omitted.CloudEvent.Data);
        Assert.Null(omitted.CloudEvent.DataContentType);
        Assert.Equal("application/json", jsonNull.CloudEvent.DataContentType);
        var data = Assert.IsType<CloudEventData>(jsonNull.CloudEvent.Data);
        Assert.Equal(CloudEventDataKind.Json, data.Kind);
        Assert.Equal("null", data.Text);
        Assert.Equal(JsonValueKind.Null, data.Json!.Value.ValueKind);
    }

    [Fact]
    public async Task PublishAsync_SameBatchDuplicateIds_ReturnsDuplicateReceipt()
    {
        await using var host = await ModuleCompositionTestHost.CreateAsync(outboxEnabled: true);
        using var user = PushUser("owner");
        await using var scope = host.Services.CreateAsyncScope();
        var cancellationToken = TestContext.Current.CancellationToken;

        var results = await scope
            .ServiceProvider.GetRequiredService<IUserEventPublisher>()
            .PublishAsync(
                [
                    new UserEventPublishItem { Id = "same-id", Type = "demo.created" },
                    new UserEventPublishItem { Id = "same-id", Type = "demo.created" },
                ],
                null,
                cancellationToken
            );

        Assert.False(results[0].Duplicate);
        Assert.True(results[1].Duplicate);
        Assert.Equal(results[0].EventId, results[1].EventId);
        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        Assert.Single(await db.Events.ToArrayAsync(cancellationToken));
        Assert.Single(await db.EventOutbox.ToArrayAsync(cancellationToken));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task PublishCloudEventsAsync_DuplicateInBatchAndRetry_ReturnsOriginalEvent(bool usePostgres)
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var database = usePostgres ? await PostgresEventTestDatabase.CreateAsync(cancellationToken) : null;
        var timeProvider = new TestTimeProvider(new DateTimeOffset(2026, 12, 8, 0, 0, 0, TimeSpan.Zero).AddTicks(7));
        await using var host = await ModuleCompositionTestHost.CreateAsync(
            outboxEnabled: true,
            settings: database?.HostSettings,
            configureServices: services => services.Replace(ServiceDescriptor.Singleton<TimeProvider>(timeProvider))
        );
        using var user = PushUser("owner");
        await using var scope = host.Services.CreateAsyncScope();
        var services = scope.ServiceProvider;
        var publisher = services.GetRequiredService<IUserEventPublisher>();
        var original = new UserEventPublishItem
        {
            Id = "same-id",
            Type = "demo.created",
            Subject = "Initial event",
        };
        var changed = original with { Type = "demo.changed", Subject = "Attempted replacement" };

        var batch = await publisher.PublishCloudEventsAsync([original, changed], null, cancellationToken);
        var retried = await publisher.PublishCloudEventsAsync([changed], null, cancellationToken);

        Assert.Equal(2, batch.Count);
        Assert.Equal(original.Subject, batch[0].Subject);
        var serializer = services.GetRequiredService<ICloudEventEnvelopeSerializer>();
        var encoded = serializer.Serialize(batch[0]);
        Assert.Equal(encoded, serializer.Serialize(batch[1]));
        Assert.Equal(encoded, serializer.Serialize(Assert.Single(retried)));
        var stored = await services
            .GetRequiredService<AgwDbContext>()
            .Events.AsNoTracking()
            .SingleAsync(cancellationToken);
        Assert.Equal(stored.CeTime, batch[0].Time);
    }

    [Fact]
    public async Task PublishAsync_MissingParent_RollsBackAndNextBatchSucceedsInSameScope()
    {
        await using var host = await ModuleCompositionTestHost.CreateAsync(outboxEnabled: true);
        using var user = PushUser("owner");
        await using var scope = host.Services.CreateAsyncScope();
        var publisher = scope.ServiceProvider.GetRequiredService<IUserEventPublisher>();

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            publisher.PublishAsync(
                [
                    new UserEventPublishItem { Id = "failed-one", Type = "demo.created" },
                    new UserEventPublishItem { Id = "failed-two", Type = "demo.created" },
                ],
                Guid.CreateVersion7(),
                TestContext.Current.CancellationToken
            )
        );

        Assert.Equal(ErrorCodes.ResourceNotFound.Code, error.Code);
        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        Assert.Empty(await db.EventSources.ToArrayAsync(TestContext.Current.CancellationToken));
        Assert.Empty(await db.Events.ToArrayAsync(TestContext.Current.CancellationToken));
        Assert.Empty(await db.EventOutbox.ToArrayAsync(TestContext.Current.CancellationToken));

        var result = Assert.Single(
            await publisher.PublishAsync(
                [new UserEventPublishItem { Id = "successful", Type = "demo.created" }],
                null,
                TestContext.Current.CancellationToken
            )
        );
        Assert.False(result.Duplicate);
        Assert.Single(await db.EventSources.ToArrayAsync(TestContext.Current.CancellationToken));
        Assert.Single(await db.Events.ToArrayAsync(TestContext.Current.CancellationToken));
        Assert.Single(await db.EventOutbox.ToArrayAsync(TestContext.Current.CancellationToken));
    }

    [Fact]
    public async Task PublishAsync_InvalidLaterItem_IsRejectedBeforeStagingAndCanRetry()
    {
        await using var host = await ModuleCompositionTestHost.CreateAsync(outboxEnabled: true);
        using var user = PushUser("owner");
        await using var scope = host.Services.CreateAsyncScope();
        var publisher = scope.ServiceProvider.GetRequiredService<IUserEventPublisher>();

        var error = await Assert.ThrowsAsync<AgwException>(() =>
            publisher.PublishAsync(
                [
                    new UserEventPublishItem { Id = "would-have-been-first", Type = "demo.created" },
                    new UserEventPublishItem { Id = "invalid-second", Type = "" },
                ],
                null,
                TestContext.Current.CancellationToken
            )
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        Assert.Empty(await db.EventSources.ToArrayAsync(TestContext.Current.CancellationToken));
        Assert.Empty(await db.Events.ToArrayAsync(TestContext.Current.CancellationToken));
        Assert.Empty(await db.EventOutbox.ToArrayAsync(TestContext.Current.CancellationToken));

        var result = Assert.Single(
            await publisher.PublishAsync(
                [new UserEventPublishItem { Id = "retry", Type = "demo.created" }],
                null,
                TestContext.Current.CancellationToken
            )
        );
        Assert.False(result.Duplicate);
        Assert.Single(await db.EventSources.ToArrayAsync(TestContext.Current.CancellationToken));
        Assert.Single(await db.Events.ToArrayAsync(TestContext.Current.CancellationToken));
        Assert.Single(await db.EventOutbox.ToArrayAsync(TestContext.Current.CancellationToken));
    }

    [Fact]
    public async Task PublishAsync_SameTypeScopeAndIdAcrossUsers_OnlyDeliversToSameOwnerSubscription()
    {
        await using var host = await ModuleCompositionTestHost.CreateAsync(outboxEnabled: true);
        var first = await PublishAndDispatchAsync(host, "owner-one");
        var second = await PublishAndDispatchAsync(host, "owner-two");

        Assert.False(first.Result.Duplicate);
        Assert.False(second.Result.Duplicate);
        Assert.NotEqual(first.Result.EventId, second.Result.EventId);
        Assert.NotEqual(first.Event.SourceId, second.Event.SourceId);
        Assert.Equal("shared-id", first.Event.CloudEvent.Id);
        Assert.Equal(first.Event.CloudEvent.Id, second.Event.CloudEvent.Id);
        Assert.Equal("demo.created", first.Event.CloudEvent.Type);
        Assert.Equal(first.Event.CloudEvent.Type, second.Event.CloudEvent.Type);
        Assert.Equal("shared-scope", first.Event.CloudEvent.Scope);
        Assert.Equal(first.Event.CloudEvent.Scope, second.Event.CloudEvent.Scope);
        Assert.Equal(1, first.Event.MatchedCount);
        Assert.Equal(1, second.Event.MatchedCount);
        Assert.Equal([first.SubscriptionId], first.DeliverySubscriptionIds);
        Assert.Equal([second.SubscriptionId], second.DeliverySubscriptionIds);

        using var user = PushUser("owner-two");
        await using var scope = host.Services.CreateAsyncScope();
        var management = scope.ServiceProvider.GetRequiredService<EventManagementAppService>();
        var foreignError = await Assert.ThrowsAsync<AgwException>(() =>
            management.GetEventAsync(first.Result.EventId, TestContext.Current.CancellationToken)
        );
        var missingError = await Assert.ThrowsAsync<AgwException>(() =>
            management.GetEventAsync(Guid.CreateVersion7(), TestContext.Current.CancellationToken)
        );
        Assert.Equal(ErrorCodes.ResourceNotFound.Code, foreignError.Code);
        Assert.Equal(missingError.Code, foreignError.Code);
    }

    [Fact]
    public async Task PublishAsync_TrustedParent_InheritsChainAndIncrementsHops()
    {
        await using var host = await ModuleCompositionTestHost.CreateAsync(outboxEnabled: true);
        using var user = PushUser("owner");
        await using var scope = host.Services.CreateAsyncScope();
        var publisher = scope.ServiceProvider.GetRequiredService<IUserEventPublisher>();
        var cancellationToken = TestContext.Current.CancellationToken;
        var parent = Assert.Single(
            await publisher.PublishAsync(
                [new UserEventPublishItem { Id = "parent", Type = "demo.created" }],
                null,
                cancellationToken
            )
        );

        var child = Assert.Single(
            await publisher.PublishAsync(
                [new UserEventPublishItem { Id = "child", Type = "demo.created" }],
                parent.EventId,
                cancellationToken
            )
        );

        var management = scope.ServiceProvider.GetRequiredService<EventManagementAppService>();
        var parentView = await management.GetEventAsync(parent.EventId, cancellationToken);
        var childView = await management.GetEventAsync(child.EventId, cancellationToken);
        Assert.Equal(parent.EventId, childView.CloudEvent.ParentEventId);
        Assert.Equal(parentView.ChainId, childView.ChainId);
        Assert.Equal(parentView.Hops + 1, childView.Hops);
    }

    [Fact]
    public async Task PublishAsync_MixedBatch_ReadsExistingEventsAndParentOnce()
    {
        var reads = new EventReadCounter();
        await using var host = await ModuleCompositionTestHost.CreateAsync(
            outboxEnabled: true,
            configureServices: services =>
                services.ConfigureDbContext<AgwDbContext>(options => options.AddInterceptors(reads))
        );
        using var user = PushUser("owner");
        await using var scope = host.Services.CreateAsyncScope();
        var publisher = scope.ServiceProvider.GetRequiredService<IUserEventPublisher>();
        var ct = TestContext.Current.CancellationToken;
        var existing = new UserEventPublishItem { Id = "existing", Type = "demo.created" };
        var parent = Assert.Single(await publisher.PublishAsync([existing], null, ct));
        var first = existing with { Id = "first" };
        var second = existing with { Id = "second" };
        reads.Count = 0;

        var results = await publisher.PublishAsync([first, existing, second, first], parent.EventId, ct);

        Assert.Equal([false, true, false, true], results.Select(item => item.Duplicate));
        Assert.Equal(parent.EventId, results[1].EventId);
        Assert.Equal(results[0].EventId, results[3].EventId);
        Assert.Equal(2, reads.Count);
    }

    private sealed class EventReadCounter : DbCommandInterceptor
    {
        public int Count { get; set; }

        public override ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(
            DbCommand command,
            CommandEventData eventData,
            InterceptionResult<DbDataReader> result,
            CancellationToken cancellationToken = default
        )
        {
            if (command.CommandText.Contains("FROM \"event\"", StringComparison.Ordinal))
                Count++;
            return ValueTask.FromResult(result);
        }
    }

    [Fact]
    public async Task PublishAsync_ConcurrentBatchesForUser_ReuseOneSource()
    {
        await using var host = await ModuleCompositionTestHost.CreateAsync(outboxEnabled: true);
        using var user = PushUser("owner");
        var start = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var cancellationToken = TestContext.Current.CancellationToken;
        var tasks = Enumerable
            .Range(0, 2)
            .Select(async index =>
            {
                await using var scope = host.Services.CreateAsyncScope();
                await start.Task;
                return await scope
                    .ServiceProvider.GetRequiredService<IUserEventPublisher>()
                    .PublishAsync(
                        [new UserEventPublishItem { Id = $"event-{index}", Type = "demo.created" }],
                        null,
                        cancellationToken
                    );
            })
            .ToArray();
        start.SetResult();

        var results = await Task.WhenAll(tasks);

        Assert.All(results, batch => Assert.False(Assert.Single(batch).Duplicate));
        await using var verification = host.Services.CreateAsyncScope();
        var db = verification.ServiceProvider.GetRequiredService<AgwDbContext>();
        var events = await db.Events.ToArrayAsync(cancellationToken);
        Assert.Equal(2, events.Length);
        Assert.Single(events.Select(record => record.SourceId).Distinct());
        Assert.Single(await db.EventSources.ToArrayAsync(cancellationToken));
    }

    [Fact]
    public async Task PublishAsync_ConcurrentBatchesOnPostgres_DeduplicateAndReuseOneSource()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var database = await PostgresEventTestDatabase.CreateAsync(cancellationToken);
        await using var firstHost = await ModuleCompositionTestHost.CreateAsync(
            outboxEnabled: true,
            settings: database.HostSettings
        );
        await using var secondHost = await ModuleCompositionTestHost.CreateAsync(
            outboxEnabled: true,
            settings: database.HostSettings
        );
        using var user = PushUser("owner");
        var start = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var tasks = new[] { firstHost, secondHost }
            .Select(async host =>
            {
                await using var scope = host.Services.CreateAsyncScope();
                await start.Task;
                return await scope
                    .ServiceProvider.GetRequiredService<IUserEventPublisher>()
                    .PublishAsync(
                        [new UserEventPublishItem { Id = "shared-postgres-id", Type = "demo.created" }],
                        null,
                        cancellationToken
                    );
            })
            .ToArray();
        start.SetResult();

        var results = await Task.WhenAll(tasks);
        var receipts = results.Select(Assert.Single).ToArray();

        Assert.Single(receipts, receipt => receipt.Duplicate);
        Assert.Single(receipts, receipt => !receipt.Duplicate);
        Assert.Equal(receipts[0].EventId, receipts[1].EventId);
        await using var verification = firstHost.Services.CreateAsyncScope();
        var db = verification.ServiceProvider.GetRequiredService<AgwDbContext>();
        Assert.Single(await db.Events.AsNoTracking().ToArrayAsync(cancellationToken));
        Assert.Single(await db.EventSources.AsNoTracking().ToArrayAsync(cancellationToken));
        Assert.Single(await db.EventOutbox.AsNoTracking().ToArrayAsync(cancellationToken));
    }

    [Fact]
    public async Task PublishAsync_ParentOwnedByAnotherUser_ThrowsNotFound()
    {
        await using var host = await ModuleCompositionTestHost.CreateAsync(outboxEnabled: true);
        Guid parentEventId;
        using (PushUser("owner-one"))
        {
            await using var scope = host.Services.CreateAsyncScope();
            parentEventId = Assert
                .Single(
                    await scope
                        .ServiceProvider.GetRequiredService<IUserEventPublisher>()
                        .PublishAsync(
                            [new UserEventPublishItem { Id = "parent", Type = "demo.created" }],
                            null,
                            TestContext.Current.CancellationToken
                        )
                )
                .EventId;
        }

        using (PushUser("owner-two"))
        {
            await using var scope = host.Services.CreateAsyncScope();
            var publisher = scope.ServiceProvider.GetRequiredService<IUserEventPublisher>();
            var error = await Assert.ThrowsAsync<AgwException>(() =>
                publisher.PublishAsync(
                    [new UserEventPublishItem { Id = "child", Type = "demo.created" }],
                    parentEventId,
                    TestContext.Current.CancellationToken
                )
            );

            Assert.Equal(ErrorCodes.ResourceNotFound.Code, error.Code);
            await using var verification = host.Services.CreateAsyncScope();
            var db = verification.ServiceProvider.GetRequiredService<AgwDbContext>();
            Assert.Empty(await db.EventSources.ToArrayAsync(TestContext.Current.CancellationToken));
            Assert.Empty(await db.Events.ToArrayAsync(TestContext.Current.CancellationToken));
        }
    }

    private static IDisposable PushUser(string id) =>
        UserInfoUtil.Push(new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, id)], "test")));

    private static async Task<PublishedEventEvidence> PublishAndDispatchAsync(
        ModuleCompositionTestHost host,
        string ownerId
    )
    {
        using var user = PushUser(ownerId);
        await using var scope = host.Services.CreateAsyncScope();
        var cancellationToken = TestContext.Current.CancellationToken;
        var result = Assert.Single(
            await scope
                .ServiceProvider.GetRequiredService<IUserEventPublisher>()
                .PublishAsync(
                    [
                        new UserEventPublishItem
                        {
                            Id = "shared-id",
                            Type = "demo.created",
                            Scope = "shared-scope",
                        },
                    ],
                    null,
                    cancellationToken
                )
        );
        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        var record = await db.Events.SingleAsync(cancellationToken);
        var subscriptionId = Guid.CreateVersion7();
        db.EventSubscriptions.Add(
            new EventSubscription
            {
                Id = subscriptionId,
                CreateBy = ownerId,
                Name = "matching-custom-events",
                ManagedBy = EventManagedBy.User,
                ManagedState = EventSubscriptionManagedState.Active,
                Enabled = true,
                SourceIdsJson = "[]",
                EventTypesJson = "[\"demo.created\"]",
                TargetKind = EventSubscriptionTargetKind.ExtensionHandler,
            }
        );
        await db.SaveChangesAsync(cancellationToken);
        await scope
            .ServiceProvider.GetRequiredService<EventDispatcher>()
            .DispatchAsync(
                new TransportDelivery
                {
                    Topic = EventMessages.Accepted,
                    Message = EventMessages.FromRecord(record, "agweventid"),
                    MessageId = $"accepted-{ownerId}",
                    DeliveryCount = 1,
                },
                cancellationToken
            );
        var eventView = await scope
            .ServiceProvider.GetRequiredService<EventManagementAppService>()
            .GetEventAsync(result.EventId, cancellationToken);
        var deliveries = await db.EventDeliveries.ToArrayAsync(cancellationToken);
        return new PublishedEventEvidence(
            result,
            eventView,
            subscriptionId,
            deliveries.Select(row => row.SubscriptionId).ToArray()
        );
    }

    private sealed record PublishedEventEvidence(
        EventPublishResult Result,
        EventView Event,
        Guid SubscriptionId,
        IReadOnlyList<Guid> DeliverySubscriptionIds
    );
}
