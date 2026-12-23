using System.Security.Claims;
using Agw.Infrastructure.Data;
using Agw.Shared.Data.Entities.Agents;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;

namespace Agw.Agents.Tests;

public class AgentEnvironmentVariablesTests
{
    [Fact]
    public void Model_AgentEnvironmentVariables_DoesNotWarn()
    {
        var warnings = new List<PropertyEventData>();
        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite("Data Source=:memory:")
            .EnableServiceProviderCaching(false)
            .LogTo(
                (id, _) => id == CoreEventId.CollectionWithoutComparer,
                data => warnings.Add((PropertyEventData)data)
            )
            .Options;
        using var db = new AgwDbContext(options);

        _ = db.Model;

        Assert.DoesNotContain(
            warnings,
            e =>
                e.Property.DeclaringType.ClrType == typeof(Agent)
                && e.Property.Name == nameof(Agent.EnvironmentVariables)
        );
    }

    [Fact]
    public async Task SaveChangesAsync_EnvironmentVariableUpdatedInPlace_PersistsNewValue()
    {
        using var user = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner")], "test"))
        );
        using var database = new TestAgentDatabase();
        var db = database.Context;
        var ct = TestContext.Current.CancellationToken;
        var agent = new Agent { CreateBy = "owner", EnvironmentVariables = { ["MODE"] = "before" } };
        db.Agents.Add(agent);
        await db.SaveChangesAsync(ct);

        agent.EnvironmentVariables["MODE"] = "after";
        await db.SaveChangesAsync(ct);

        var saved = await db.Agents.AsNoTracking().SingleAsync(ct);
        Assert.Equal("after", saved.EnvironmentVariables["MODE"]);
    }

    [Fact]
    public void DetectChanges_EnvironmentVariablesReordered_LeavesPropertyUnmodified()
    {
        using var database = new TestAgentDatabase();
        var agent = new Agent { Id = Guid.CreateVersion7(), EnvironmentVariables = { ["A"] = "1", ["B"] = "2" } };
        var entry = database.Context.Agents.Attach(agent);

        agent.EnvironmentVariables = new Dictionary<string, string> { ["B"] = "2", ["A"] = "1" };
        database.Context.ChangeTracker.DetectChanges();

        Assert.False(entry.Property(a => a.EnvironmentVariables).IsModified);
    }
}
