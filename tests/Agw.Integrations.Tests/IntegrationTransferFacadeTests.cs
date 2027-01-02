using System.Text.Json.Nodes;
using Agw.Infrastructure.Data;
using Agw.Integrations.Application.Facades;
using Agw.Integrations.Application.Management;
using Agw.Integrations.Domain.Services;
using Agw.Integrations.Infrastructure;
using Agw.Integrations.Infrastructure.Plugins;
using Agw.Shared.Contracts.ConfigurationTransfer;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Entities.Integrations;
using Agw.Shared.Exceptions;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;

namespace Agw.Integrations.Tests;

public class IntegrationTransferFacadeTests
{
    [Fact]
    public async Task ApplyAsync_GitHubOAuth_CreatesPendingConnectionAndExcludesTokensOnExport()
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
        var catalog = new BuiltInPluginCatalog();
        var mutations = new IntegrationMutationCoordinator(db, InMemoryApplicationLock.Shared, user);
        var readiness = new PluginInstallationReadinessDomainService(
            new PluginInstallationRepository(db, user),
            new ConnectionRepository(db, user)
        );
        var facade = new IntegrationTransferFacade(db, catalog, user, mutations, readiness, TimeProvider.System);
        var installationId = Guid.CreateVersion7();
        var connectionId = Guid.CreateVersion7();
        var installation = new JsonObject
        {
            ["pluginId"] = "github",
            ["connectorId"] = "github-cloud",
            ["authSchemeId"] = "oauth2",
            ["enabled"] = true,
            ["configuration"] = new JsonObject { ["client-id"] = "client" },
            ["secrets"] = new JsonObject { ["client-secret"] = "client-secret-value" },
        };
        var connectionData = new JsonObject
        {
            ["pluginId"] = "github",
            ["connectorId"] = "github-cloud",
            ["authSchemeId"] = "oauth2",
            ["alias"] = "work",
            ["displayName"] = "Work",
            ["enabled"] = true,
            ["installationRef"] = installationId.ToString(),
        };
        TransferWrite[] writes =
        [
            new("Installation", installationId, installation, false),
            new("Connection", connectionId, connectionData, false),
        ];
        await using (var scope = await facade.AcquireAsync(writes, token))
            await facade.ApplyAsync(writes, scope.Token);
        Assert.True(writes[1].PendingAuthorization);
        Assert.Equal(ConnectionStatus.PendingAuthorization, (await db.Connections.SingleAsync(token)).Status);

        var stored = await db.Connections.SingleAsync(token);
        stored.Subject = "private-account";
        stored.LastValidatedAtUtc = TimeProvider.System.GetUtcNow();
        stored.Credentials.Add(
            new ConnectionCredential
            {
                ConnectionId = connectionId,
                Slot = "oauth.access-token",
                Value = "access-token-value",
                CreateBy = "tester",
                CreateTime = TimeProvider.System.GetUtcNow(),
            }
        );
        await db.SaveChangesAsync(token);
        db.ChangeTracker.Clear();
        var entries = await facade.ReadAsync(false, token);
        var exportedInstallation = Assert.Single(entries, entry => entry.Kind == "Installation");
        Assert.Equal(
            "client-secret-value",
            exportedInstallation.Data["secrets"]!["client-secret"]!["$secret"]!.GetValue<string>()
        );
        var exportedConnection = Assert.Single(entries, entry => entry.Kind == "Connection").Data;
        Assert.Equal(installationId.ToString(), exportedConnection["installationRef"]!.GetValue<string>());
        Assert.DoesNotContain("access-token-value", exportedConnection.ToJsonString());
        Assert.DoesNotContain("private-account", exportedConnection.ToJsonString());

        var update = new JsonObject
        {
            ["pluginId"] = "github",
            ["connectorId"] = "github-cloud",
            ["authSchemeId"] = "oauth2",
            ["enabled"] = true,
            ["configuration"] = new JsonObject { ["client-id"] = "different-client" },
        };
        await Assert.ThrowsAsync<AgwException>(() =>
            facade.ValidateAsync([new TransferWrite("Installation", installationId, update, true)], token)
        );
        Assert.Contains("client", (await db.PluginInstallations.SingleAsync(token)).ConfigurationJson);
    }

    [Fact]
    public async Task ValidateAsync_MissingInstallationOrUnknownField_RejectsConfiguration()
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
        var mutations = new IntegrationMutationCoordinator(db, InMemoryApplicationLock.Shared, user);
        var readiness = new PluginInstallationReadinessDomainService(
            new PluginInstallationRepository(db, user),
            new ConnectionRepository(db, user)
        );
        var facade = new IntegrationTransferFacade(
            db,
            new BuiltInPluginCatalog(),
            user,
            mutations,
            readiness,
            TimeProvider.System
        );
        var data = new JsonObject
        {
            ["pluginId"] = "github",
            ["connectorId"] = "github-cloud",
            ["authSchemeId"] = "oauth2",
            ["alias"] = "work",
            ["displayName"] = "Work",
            ["installationRef"] = Guid.CreateVersion7().ToString(),
        };
        await Assert.ThrowsAsync<AgwException>(() =>
            facade.ValidateAsync([new TransferWrite("Connection", Guid.CreateVersion7(), data, false)], token)
        );
        data["unexpected"] = true;
        await Assert.ThrowsAsync<AgwException>(() =>
            facade.ValidateAsync([new TransferWrite("Connection", Guid.CreateVersion7(), data, false)], token)
        );
        Assert.Empty(await db.Connections.ToListAsync(token));
    }
}
