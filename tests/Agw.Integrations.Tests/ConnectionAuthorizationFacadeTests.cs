using System.Security.Claims;
using System.Text.Json;
using Agw.Auth.Application;
using Agw.Infrastructure.Data;
using Agw.Integrations.Application.Capabilities;
using Agw.Integrations.Application.Management;
using Agw.Integrations.Application.Persistence;
using Agw.Integrations.Application.Plugins;
using Agw.Integrations.Contracts;
using Agw.Integrations.Contracts.Management;
using Agw.Integrations.Domain.Plugins;
using Agw.Integrations.Extensions;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Entities.Integrations;
using Agw.Shared.Exceptions;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Integrations.Tests;

public sealed class ConnectionAuthorizationFacadeTests
{
    [Fact]
    public async Task GetAuthorizationHeaderAsync_OwnedGitHubConnection_ReadsLatestEncryptedCredential()
    {
        using var user = PushUser("owner");
        await using var host = await AuthorizationHost.CreateAsync();
        await using var scope = host.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        var connectionId = await AddConnectionAsync(db, null);
        var facade = scope.ServiceProvider.GetRequiredService<IConnectionAuthorizationFacade>();
        Assert.Equal(
            "Bearer initial-token",
            await facade.GetAuthorizationHeaderAsync(connectionId, TestContext.Current.CancellationToken)
        );
        (await db.ConnectionCredentials.SingleAsync(TestContext.Current.CancellationToken)).Value = "updated-token";
        await db.SaveChangesAsync(TestContext.Current.CancellationToken);
        Assert.Equal(
            "Bearer updated-token",
            await facade.GetAuthorizationHeaderAsync(connectionId, TestContext.Current.CancellationToken)
        );
    }

    [Fact]
    public async Task GetAuthorizationHeaderAsync_ForeignConnection_ReturnsNotFound()
    {
        await using var host = await AuthorizationHost.CreateAsync();
        Guid id;
        using (PushUser("owner"))
        {
            await using var scope = host.Services.CreateAsyncScope();
            id = await AddConnectionAsync(scope.ServiceProvider.GetRequiredService<AgwDbContext>(), null);
        }
        using (PushUser("another"))
        {
            await using var scope = host.Services.CreateAsyncScope();
            var error = await Assert.ThrowsAsync<AgwException>(() =>
                scope
                    .ServiceProvider.GetRequiredService<IConnectionAuthorizationFacade>()
                    .GetAuthorizationHeaderAsync(id, TestContext.Current.CancellationToken)
            );
            Assert.Equal(ErrorCodes.ConnectionNotFound.Code, error.Code);
        }
    }

    [Fact]
    public async Task GetAuthorizationHeaderAsync_ExpiredNonRefreshableCredential_RejectsAuthorization()
    {
        using var user = PushUser("owner");
        await using var host = await AuthorizationHost.CreateAsync();
        await using var scope = host.Services.CreateAsyncScope();
        var id = await AddConnectionAsync(
            scope.ServiceProvider.GetRequiredService<AgwDbContext>(),
            TimeProvider.System.GetUtcNow().AddMinutes(-1)
        );
        var error = await Assert.ThrowsAsync<AgwException>(() =>
            scope
                .ServiceProvider.GetRequiredService<IConnectionAuthorizationFacade>()
                .GetAuthorizationHeaderAsync(id, TestContext.Current.CancellationToken)
        );
        Assert.Equal(ErrorCodes.IntegrationCredentialUnavailable.Code, error.Code);
    }

    [Fact]
    public async Task ResolveAsync_LinearConnectionWithoutInstallation_ChecksConnectionCredentials()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        using var user = PushUser("owner");
        await using var host = await AuthorizationHost.CreateAsync();
        await using var scope = host.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        var connections = scope.ServiceProvider.GetRequiredService<ConnectionAppService>();
        var connection = await CreateLinearConnectionAsync(connections, cancellationToken);
        var validated = await connections.ValidateAsync(connection.Id, cancellationToken);
        db.ConnectionCredentials.Remove(await db.ConnectionCredentials.SingleAsync(cancellationToken));
        await db.SaveChangesAsync(cancellationToken);
        var resolver = scope.ServiceProvider.GetRequiredService<IConnectionCapabilityResolver>();

        await using var resolution = await resolver.ResolveAsync(
            Guid.CreateVersion7(),
            [connection.Id],
            cancellationToken
        );

        Assert.Equal(ConnectionStatusResponse.Unverified, connection.Status);
        Assert.Equal(ConnectionStatusResponse.Ready, validated.Status);
        Assert.True(validated.Secrets["api-key"].Configured);
        Assert.False(await db.PluginInstallations.AnyAsync(cancellationToken));
        Assert.Empty(resolution.Tools);
        Assert.Equal(ConnectionCapabilityWarningCodes.CredentialUnavailable, Assert.Single(resolution.Warnings).Code);
    }

    [Fact]
    public async Task CreateToolsAsync_LinearWriteKeySetAndCleared_TracksAvailabilityAndRejectsStaleTools()
    {
        const string writeKey = "issue-api-key";
        var cancellationToken = TestContext.Current.CancellationToken;
        using var user = PushUser("owner");
        await using var host = await AuthorizationHost.CreateAsync();
        await using var scope = host.Services.CreateAsyncScope();
        var connections = scope.ServiceProvider.GetRequiredService<ConnectionAppService>();
        var connection = await CreateLinearConnectionAsync(connections, cancellationToken);
        var plugin = scope.ServiceProvider.GetRequiredService<IPluginCatalog>().Find(connection.PluginId)!;
        var source = Assert.Single(
            Assert.Single(plugin.Connectors).CapabilitySources.OfType<NativeCapabilitySourceDefinition>()
        );
        var provider = Assert.Single(
            scope.ServiceProvider.GetServices<IConnectionNativeCapabilityProvider>(),
            item => item.Provider == source.Provider
        );
        var context = new ConnectionNativeCapabilityContext
        {
            ConnectionId = connection.Id,
            Alias = connection.Alias,
            ProjectId = Guid.CreateVersion7(),
            Source = source,
        };

        await connections.ValidateAsync(connection.Id, cancellationToken);
        Assert.Empty(await provider.CreateToolsAsync(context, cancellationToken));

        var update = new ConnectionUpdateRequest
        {
            Id = connection.Id,
            PluginId = connection.PluginId,
            ConnectorId = connection.ConnectorId,
            AuthSchemeId = connection.AuthSchemeId,
            Alias = connection.Alias,
            DisplayName = connection.DisplayName,
            Secrets = new()
            {
                [writeKey] = new() { Action = SecretUpdateAction.Set, SecretValue = "write-test-key" },
            },
        };
        await connections.UpdateAsync(update, cancellationToken);
        Assert.Empty(await provider.CreateToolsAsync(context, cancellationToken));

        var ready = await connections.ValidateAsync(connection.Id, cancellationToken);
        Assert.Equal(ConnectionStatusResponse.Ready, ready.Status);
        Assert.True(ready.Secrets[writeKey].Configured);
        var tools = await provider.CreateToolsAsync(context, cancellationToken);
        var issueTool = Assert.IsType<ApprovalRequiredAIFunction>(
            Assert.Single(tools, tool => tool.Name == "linear-work__create_issue")
        );
        var commentTool = Assert.IsType<ApprovalRequiredAIFunction>(
            Assert.Single(tools, tool => tool.Name == "linear-work__create_comment")
        );
        var updateTool = Assert.IsType<ApprovalRequiredAIFunction>(
            Assert.Single(tools, tool => tool.Name == "linear-work__update_issue")
        );
        Assert.Equal(3, tools.Count);
        Assert.Equal(
            new[] { "teamId", "title" },
            issueTool.JsonSchema.GetProperty("required").EnumerateArray().Select(item => item.GetString())
        );
        Assert.True(issueTool.JsonSchema.GetProperty("properties").TryGetProperty("properties", out _));
        Assert.Equal(
            new[] { "issueId" },
            updateTool.JsonSchema.GetProperty("required").EnumerateArray().Select(item => item.GetString())
        );
        Assert.Equal(
            new[] { "issueId", "body" },
            commentTool.JsonSchema.GetProperty("required").EnumerateArray().Select(item => item.GetString())
        );

        using (PushUser("another"))
        {
            Assert.Empty(await provider.CreateToolsAsync(context, cancellationToken));
        }

        update.Secrets[writeKey] = new() { Action = SecretUpdateAction.Clear };
        await connections.UpdateAsync(update, cancellationToken);
        var readOnly = await connections.ValidateAsync(connection.Id, cancellationToken);
        Assert.Equal(ConnectionStatusResponse.Ready, readOnly.Status);
        Assert.True(readOnly.Secrets["api-key"].Configured);
        Assert.False(readOnly.Secrets[writeKey].Configured);
        Assert.Empty(await provider.CreateToolsAsync(context, cancellationToken));

        var issueArguments = new AIFunctionArguments { ["teamId"] = Guid.CreateVersion7(), ["title"] = "Test issue" };
        var commentArguments = new AIFunctionArguments { ["issueId"] = "ENG-123", ["body"] = "Test comment" };
        var updateArguments = new AIFunctionArguments
        {
            ["issueId"] = "ENG-123",
            ["properties"] = JsonSerializer.SerializeToElement(new { priority = 2 }),
        };
        foreach (
            var (tool, arguments) in new[]
            {
                (issueTool, issueArguments),
                (updateTool, updateArguments),
                (commentTool, commentArguments),
            }
        )
        {
            var error = await Assert.ThrowsAsync<AgwException>(async () =>
                await tool.InvokeAsync(arguments, cancellationToken)
            );
            Assert.Equal(ErrorCodes.IntegrationCredentialUnavailable.Code, error.Code);
        }

        var invalidComment = await Assert.ThrowsAsync<AgwException>(async () =>
            await commentTool.InvokeAsync(
                new AIFunctionArguments { ["issueId"] = "ENG-123", ["body"] = " " },
                cancellationToken
            )
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, invalidComment.Code);
    }

    private static Task<ConnectionResponse> CreateLinearConnectionAsync(
        ConnectionAppService connections,
        CancellationToken cancellationToken
    ) =>
        connections.CreateAsync(
            new ConnectionCreateRequest
            {
                PluginId = "linear",
                ConnectorId = "linear-cloud",
                AuthSchemeId = "api-key",
                Alias = "linear-work",
                DisplayName = "Linear Work",
                Secrets = new Dictionary<string, SecretFieldUpdateRequest>
                {
                    ["api-key"] = new() { Action = SecretUpdateAction.Set, SecretValue = "example-key" },
                },
            },
            cancellationToken
        );

    private static async Task<Guid> AddConnectionAsync(AgwDbContext db, DateTimeOffset? expiresAt)
    {
        var connection = new Connection
        {
            Id = Guid.CreateVersion7(),
            CreateBy = "owner",
            Alias = "github",
            DisplayName = "GitHub",
            PluginId = "github",
            ConnectorId = "github-cloud",
            AuthSchemeId = "oauth2",
            Enabled = true,
            Status = ConnectionStatus.Ready,
        };
        db.Connections.Add(connection);
        db.ConnectionCredentials.Add(
            new ConnectionCredential
            {
                Id = Guid.CreateVersion7(),
                ConnectionId = connection.Id,
                Connection = connection,
                CreateBy = "owner",
                Slot = IntegrationCredentialSlots.OAuthAccessToken,
                Value = "initial-token",
                ExpiresAtUtc = expiresAt,
            }
        );
        await db.SaveChangesAsync(TestContext.Current.CancellationToken);
        return connection.Id;
    }

    private static IDisposable PushUser(string id) =>
        UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, id)], "authorization-test"))
        );

    private sealed class AuthorizationHost : IAsyncDisposable
    {
        private readonly SqliteConnection _connection;
        public ServiceProvider Services { get; }

        private AuthorizationHost(SqliteConnection connection, ServiceProvider services)
        {
            _connection = connection;
            Services = services;
        }

        public static async Task<AuthorizationHost> CreateAsync()
        {
            var connection = new SqliteConnection("Data Source=:memory:");
            await connection.OpenAsync(TestContext.Current.CancellationToken);
            var services = new ServiceCollection();
            services.AddLogging();
            services.AddHttpClient();
            services.AddSingleton<IDataProtectionProvider>(new EphemeralDataProtectionProvider());
            services.AddSingleton<IApplicationLock, InMemoryApplicationLock>();
            services.AddScoped<IUserInfoService, UserInfoService>();
            services.AddDbContext<AgwDbContext>(options =>
                options.UseSqlite(connection).UseSnakeCaseNamingConvention()
            );
            services.AddScoped<IIntegrationsDbContext>(provider => provider.GetRequiredService<AgwDbContext>());
            services.AddIntegrations(new ConfigurationBuilder().Build());
            var provider = services.BuildServiceProvider();
            await using var scope = provider.CreateAsyncScope();
            await scope
                .ServiceProvider.GetRequiredService<AgwDbContext>()
                .Database.EnsureCreatedAsync(TestContext.Current.CancellationToken);
            return new AuthorizationHost(connection, provider);
        }

        public async ValueTask DisposeAsync()
        {
            await Services.DisposeAsync();
            await _connection.DisposeAsync();
        }
    }
}
