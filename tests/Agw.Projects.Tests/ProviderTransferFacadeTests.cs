using System.Text.Json.Nodes;
using Agw.Agents.Definitions.Facades;
using Agw.Infrastructure.Data;
using Agw.Infrastructure.Data.Interceptors;
using Agw.Providers.Application.Facades;
using Agw.Providers.Domain.Services;
using Agw.Providers.Infrastructure;
using Agw.Shared.Contracts.ConfigurationTransfer;
using Agw.Shared.Exceptions;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;

namespace Agw.Projects.Tests;

public class ProviderTransferFacadeTests
{
    [Fact]
    public async Task ApplyAsync_ProviderModelAndBinding_RoundTripsAndPreservesOtherBindings()
    {
        var token = TestContext.Current.CancellationToken;
        var user = new TestUserInfoService("tester");
        await using var connection = new SqliteConnection("Data Source=:memory:;Foreign Keys=False");
        await connection.OpenAsync(token);
        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(connection)
            .UseSnakeCaseNamingConvention()
            .AddInterceptors(new EntityCreatorInterceptor(new TestAuditUserIdProvider(), TimeProvider.System))
            .Options;
        await using var db = new AgwDbContext(options);
        await db.Database.EnsureCreatedAsync(token);
        var agents = new AgentCatalogFacade(db, user);
        var bindings = new ProviderModelBindingDomainService(new ProviderModelRepository(db, user), agents);
        var facade = new ProviderTransferFacade(db, user, bindings, agents);
        var providerId = Guid.CreateVersion7();
        var modelId = Guid.CreateVersion7();
        var otherModelId = Guid.CreateVersion7();
        var relationId = Guid.CreateVersion7();
        var otherRelationId = Guid.CreateVersion7();
        var provider = new JsonObject
        {
            ["name"] = "Team",
            ["providerType"] = "OpenAIResponses",
            ["endpoint"] = "https://example.test/v1",
            ["authConfigs"] = new JsonArray(
                new JsonObject
                {
                    ["authType"] = "ApiKey",
                    ["enable"] = true,
                    ["apiKey"] = "secret",
                }
            ),
        };
        JsonObject Model(string name) =>
            new()
            {
                ["name"] = name,
                ["maxContextWindowTokens"] = 100,
                ["maxOutputTokens"] = 20,
            };
        JsonObject Relation(Guid model) =>
            new()
            {
                ["modelRef"] = model.ToString(),
                ["providerRef"] = providerId.ToString(),
                ["inputPrice"] = 1.5m,
            };
        await facade.ApplyAsync(
            [
                new TransferWrite("Provider", providerId, provider, false),
                new TransferWrite("Model", modelId, Model("chat"), false),
                new TransferWrite("Model", otherModelId, Model("other"), false),
                new TransferWrite("ModelProvider", relationId, Relation(modelId), false),
                new TransferWrite("ModelProvider", otherRelationId, Relation(otherModelId), false),
            ],
            token
        );
        db.ChangeTracker.Clear();

        var entries = await facade.ReadAsync(false, token);
        var exported = Assert.Single(entries, e => e.Kind == "Provider");
        Assert.Equal("secret", exported.Data["authConfigs"]![0]!["apiKey"]!["$secret"]!.GetValue<string>());
        Assert.Equal(2, entries.Count(e => e.Kind == "ModelProvider"));

        var update = new JsonObject
        {
            ["name"] = "Team",
            ["providerType"] = "OpenAIResponses",
            ["endpoint"] = "https://example.test/v1",
            ["authConfigs"] = new JsonArray(new JsonObject { ["authType"] = "ApiKey", ["enable"] = true }),
        };
        await facade.ApplyAsync([new TransferWrite("Provider", providerId, update, true)], token);
        db.ChangeTracker.Clear();
        Assert.Equal("secret", (await db.ProviderAuthConfigs.SingleAsync(token)).ApiKey);
        Assert.Equal(2, await db.ModelProviders.CountAsync(token));

        update["endpoint"] = "https://different.test/v1";
        await Assert.ThrowsAsync<AgwException>(() =>
            facade.ValidateAsync([new TransferWrite("Provider", providerId, update, true)], token)
        );
        Assert.Equal("https://example.test/v1", (await db.Providers.SingleAsync(token)).Endpoint);
    }

    [Fact]
    public async Task ValidateAsync_InvalidModelOrForeignReference_RejectsWithoutWriting()
    {
        var token = TestContext.Current.CancellationToken;
        var user = new TestUserInfoService("tester");
        await using var connection = new SqliteConnection("Data Source=:memory:;Foreign Keys=False");
        await connection.OpenAsync(token);
        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(connection)
            .UseSnakeCaseNamingConvention()
            .Options;
        await using var db = new AgwDbContext(options);
        await db.Database.EnsureCreatedAsync(token);
        var agents = new AgentCatalogFacade(db, user);
        var bindings = new ProviderModelBindingDomainService(new ProviderModelRepository(db, user), agents);
        var facade = new ProviderTransferFacade(db, user, bindings, agents);
        var invalid = new JsonObject
        {
            ["name"] = "chat",
            ["maxContextWindowTokens"] = 10,
            ["maxOutputTokens"] = 10,
        };
        await Assert.ThrowsAsync<AgwException>(() =>
            facade.ValidateAsync([new TransferWrite("Model", Guid.CreateVersion7(), invalid, false)], token)
        );
        var relation = new JsonObject
        {
            ["modelRef"] = Guid.CreateVersion7().ToString(),
            ["providerRef"] = Guid.CreateVersion7().ToString(),
        };
        await Assert.ThrowsAsync<AgwException>(() =>
            facade.ValidateAsync([new TransferWrite("ModelProvider", Guid.CreateVersion7(), relation, false)], token)
        );
        Assert.Empty(await db.Models.ToListAsync(token));
        Assert.Empty(await db.ModelProviders.ToListAsync(token));
    }
}
