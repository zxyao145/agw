using System.Text.Json;
using Agw.Agents.Execution.Turns;
using Agw.Events.Contracts;
using Agw.Infrastructure.Data;
using Agw.Tests;
using Agw.Tools.Abstractions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Tests;

public sealed class PublishEventsToolTests
{
    [Fact]
    public async Task PublishEvents_InvokedByAgent_PreservesJsonAndLinksToTrigger()
    {
        var ct = TestContext.Current.CancellationToken;
        await using var host = await ModuleCompositionTestHost.CreateAsync();
        var context = ExecutionTestScopes.Context(userId: "event-owner");
        var output = new TurnBroadcast(context.TurnId, context.UserId, TimeProvider.System);
        using var owner = ExecutionTestScopes.Scope(context, output).Push();
        await using var scope = host.Services.CreateAsyncScope();
        var publisher = scope.ServiceProvider.GetRequiredService<IUserEventPublisher>();
        var parent = Assert.Single(
            await publisher.PublishAsync([new UserEventPublishItem { Type = "build.started" }], null, ct)
        );
        using var execution = ExecutionTestScopes.Scope(context with { ParentEventId = parent.EventId }, output).Push();

        var registry = host.Services.GetRequiredService<ToolRegistryService>();
        var descriptor = registry.GetTool("publish_events");
        Assert.NotNull(descriptor);
        Assert.Equal(AgwToolPermission.Write, descriptor.RequiredPermission);
        Assert.False(descriptor.AllowInPlanMode);
        var function = Assert.IsAssignableFrom<AIFunction>(
            registry.CreateAIFunction("publish_events", context.ProjectId)
        );
        var eventSchema = function.JsonSchema.GetProperty("properties").GetProperty("events");
        Assert.Equal(20, eventSchema.GetProperty("maxItems").GetInt32());
        var itemSchema = eventSchema.GetProperty("items");
        Assert.True(itemSchema.GetProperty("properties").TryGetProperty("data", out var dataSchema));
        Assert.Empty(dataSchema.EnumerateObject());
        Assert.DoesNotContain(
            itemSchema.GetProperty("required").EnumerateArray(),
            field => field.GetString() == "data"
        );

        var empty = new AIFunctionArguments { ["events"] = Array.Empty<UserEventPublishItem>() };
        Assert.Equal(0, Assert.IsType<JsonElement>(await function.InvokeAsync(empty, ct)).GetArrayLength());

        var arguments = new AIFunctionArguments
        {
            ["events"] = JsonSerializer.Deserialize<JsonElement>(
                """
                [{"id":"a","type":"build.completed","data":{"count":3}},{"id":"b","type":"report.ready","data":[1,2]}]
                """
            ),
        };
        var receipts = Assert.IsType<JsonElement>(await function.InvokeAsync(arguments, ct));
        var repeated = Assert.IsType<JsonElement>(await function.InvokeAsync(arguments, ct));
        Assert.Equal(2, receipts.GetArrayLength());
        for (var index = 0; index < receipts.GetArrayLength(); index++)
        {
            Assert.False(receipts[index].GetProperty("duplicate").GetBoolean());
            Assert.True(repeated[index].GetProperty("duplicate").GetBoolean());
            Assert.Equal(
                receipts[index].GetProperty("eventId").GetGuid(),
                repeated[index].GetProperty("eventId").GetGuid()
            );
        }

        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        var children = await db
            .Events.AsNoTracking()
            .Where(item => item.ParentEventId == parent.EventId)
            .OrderBy(item => item.CeId)
            .ToListAsync(ct);
        Assert.Equal(2, children.Count);
        Assert.All(
            children,
            child =>
            {
                Assert.Equal(context.UserId, child.CreateBy);
                Assert.Equal(parent.EventId, child.ChainId);
                Assert.Equal(1, child.Hops);
                Assert.Equal("application/json", child.CeDataContentType);
            }
        );
        Assert.Equal(3, JsonSerializer.Deserialize<JsonElement>(children[0].CeData!).GetProperty("count").GetInt32());
        Assert.Equal([1, 2], Assert.IsType<int[]>(JsonSerializer.Deserialize<int[]>(children[1].CeData!)));
    }
}
