using System.Security.Claims;
using Agw.Auth.Contracts;
using Agw.Extensions.Contracts;
using Agw.Infrastructure.Data;
using Agw.Shared;
using Agw.Shared.Contracts.Events;
using Agw.Shared.Data.Entities.Events;
using Agw.Shared.Exceptions;
using Agw.Tests;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Agw.Events.Tests;

public sealed class ExtensionEventMaintenanceTests
{
    [Fact]
    public async Task StopAsync_RetainsRegistrationsUntilPurge_AndPreservesOtherExtension()
    {
        var token = TestContext.Current.CancellationToken;
        await using var host = await ModuleCompositionTestHost.CreateAsync();
        var extension = Guid.CreateVersion7();
        var other = Guid.CreateVersion7();
        foreach (var owner in new[] { "first", "second" })
        {
            using var user = PushUser(owner);
            await using var scope = host.Services.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
            db.EventSubscriptions.Add(
                new EventSubscription
                {
                    Id = Guid.CreateVersion7(),
                    Name = "changed-to-agent",
                    TargetKind = EventSubscriptionTargetKind.Agent,
                    HandlerExtensionId = extension,
                    ManagedBy = EventManagedBy.User,
                    Enabled = true,
                }
            );
            foreach (var id in new[] { extension, other })
            {
                var subscription = new EventSubscription
                {
                    Id = Guid.CreateVersion7(),
                    Name = $"subscription-{id:N}",
                    Enabled = true,
                    TargetKind = EventSubscriptionTargetKind.ExtensionHandler,
                    HandlerExtensionId = id,
                    ManagedBy = EventManagedBy.ForExtension(id),
                    ManagedKey = "test",
                };
                db.EventSubscriptions.Add(subscription);
                db.EventDeliveries.Add(
                    new EventDelivery
                    {
                        Id = Guid.CreateVersion7(),
                        EventId = Guid.CreateVersion7(),
                        SubscriptionId = subscription.Id,
                        State = id == extension ? EventDeliveryState.Pending : EventDeliveryState.Running,
                    }
                );
            }
            await db.SaveChangesAsync(token);
        }

        await using var maintenanceScope = host.Services.CreateAsyncScope();
        var maintenance = maintenanceScope.ServiceProvider.GetRequiredService<IExtensionEventMaintenance>();
        using (PushUser("first"))
        {
            var failure = await Assert.ThrowsAsync<AgwException>(() => maintenance.StopAsync(extension, true, token));
            Assert.Equal(ErrorCodes.AdministratorRequired.Code, failure.Code);
        }
        using var admin = PushUser(Constants.AdminUserId);
        Assert.Empty(await maintenance.ListInFlightAsync(extension, token));
        Assert.Equal(2, (await maintenance.ListInFlightAsync(other, token)).Count);
        var blocked = await Assert.ThrowsAsync<AgwException>(() => maintenance.StopAsync(other, true, token));
        Assert.Equal(ErrorCodes.ExtensionOperationConflict.Code, blocked.Code);
        await maintenance.StopAsync(extension, false, token);
        using (UserInfoUtil.PushSystemScope())
        {
            var db = maintenanceScope.ServiceProvider.GetRequiredService<AgwDbContext>();
            Assert.Equal(2, await db.EventDeliveries.CountAsync(row => row.State == EventDeliveryState.Held, token));
            Assert.Equal(4, await db.EventSubscriptions.CountAsync(row => row.HandlerExtensionId == extension, token));
        }
        await maintenance.StopAsync(extension, true, token);
        using (UserInfoUtil.PushSystemScope())
        {
            var db = maintenanceScope.ServiceProvider.GetRequiredService<AgwDbContext>();
            Assert.Equal(2, await db.EventSubscriptions.CountAsync(row => row.Name == "changed-to-agent", token));
            Assert.Equal(
                0,
                await db.EventSubscriptions.CountAsync(
                    row =>
                        row.TargetKind == EventSubscriptionTargetKind.ExtensionHandler
                        && row.HandlerExtensionId == extension,
                    token
                )
            );
            Assert.Equal(2, await db.EventSubscriptions.CountAsync(row => row.HandlerExtensionId == other, token));
            Assert.Equal(2, await db.EventDeliveries.CountAsync(token));
        }
    }

    private static IDisposable PushUser(string id) =>
        UserInfoUtil.Push(new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, id)], "test")));
}
