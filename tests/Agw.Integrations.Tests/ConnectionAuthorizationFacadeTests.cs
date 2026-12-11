using System.Security.Claims;
using System.Text.Json;
using Agw.Extensions.Application.Persistence;
using Agw.Infrastructure.Data;
using Agw.Integrations.Application.Capabilities;
using Agw.Integrations.Application.Management;
using Agw.Integrations.Application.Plugins;
using Agw.Integrations.Contracts;
using Agw.Integrations.Contracts.Management;
using Agw.Integrations.Contracts.Plugins;
using Agw.Integrations.Domain.Plugins;
using Agw.Shared.Data.Entities.Integrations;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Integrations.Tests;

public sealed class ConnectionAuthorizationFacadeTests
{
    [Fact]
    public async Task GetAuthorizationHeaderAsync_OwnedGitHubConnection_ReadsLatestEncryptedCredential()
    {
        using var user = PushUser("owner");
        await using var host = await LinearExtensionTestHost.CreateAsync(TestContext.Current.CancellationToken);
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
        await using var host = await LinearExtensionTestHost.CreateAsync(TestContext.Current.CancellationToken);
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
        await using var host = await LinearExtensionTestHost.CreateAsync(TestContext.Current.CancellationToken);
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
        await using var host = await LinearExtensionTestHost.CreateAsync(cancellationToken);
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
    public async Task ListExtensionIdsAsync_ExistingOwnedReadyLinearConnection_ReturnsExtensionId()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        using var user = PushUser("owner");
        await using var host = await LinearExtensionTestHost.CreateAsync(cancellationToken);
        await using var scope = host.Services.CreateAsyncScope();
        var connections = scope.ServiceProvider.GetRequiredService<ConnectionAppService>();
        var connection = await CreateLinearConnectionAsync(connections, cancellationToken);

        var validated = await connections.ValidateAsync(connection.Id, cancellationToken);
        Assert.Equal(ConnectionStatusResponse.Ready, validated.Status);
        var resolver = scope.ServiceProvider.GetRequiredService<IConnectionCapabilityResolver>();
        Assert.Equal(
            [LinearExtensionTestHost.ExtensionId],
            await resolver.ListExtensionIdsAsync([connection.Id], cancellationToken)
        );

        using (PushUser("another"))
        {
            Assert.Empty(await resolver.ListExtensionIdsAsync([connection.Id], cancellationToken));
        }
    }

    [Fact]
    public async Task CreateNativeToolsAsync_LinearWriteKeySetAndCleared_TracksAvailabilityAndRejectsStaleTools()
    {
        const string writeKey = "issue-api-key";
        var cancellationToken = TestContext.Current.CancellationToken;
        using var user = PushUser("owner");
        await using var host = await LinearExtensionTestHost.CreateAsync(cancellationToken);
        await using var scope = host.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        var connections = scope.ServiceProvider.GetRequiredService<ConnectionAppService>();
        var connection = await CreateLinearConnectionAsync(connections, cancellationToken);
        var plugin = scope.ServiceProvider.GetRequiredService<IPluginCatalog>().Find(connection.PluginId)!;
        var connector = Assert.Single(plugin.Connectors);
        var authScheme = Assert.Single(connector.AuthSchemes);
        var source = Assert.Single(connector.CapabilitySources.OfType<NativeCapabilitySourceDefinition>());
        var extensionPlugin = Assert.Single(
            scope.ServiceProvider.GetRequiredService<IExtensionIntegrationPlugins>().List(),
            item => string.Equals(item.Definition.Id, plugin.Id, StringComparison.OrdinalIgnoreCase)
        );
        var resolver = Assert.IsType<ConnectionCapabilityResolver>(
            scope.ServiceProvider.GetRequiredService<Agw.Integrations.Contracts.Capabilities.IConnectionCapabilityResolver>()
        );
        var connectionEntity = await db.Connections.SingleAsync(item => item.Id == connection.Id, cancellationToken);
        var projectId = Guid.CreateVersion7();
        var currentGeneration = new ConnectionCapabilityResolver.ReadyConnection(
            plugin,
            connector,
            authScheme,
            null,
            extensionPlugin.ExtensionId
        );

        await connections.ValidateAsync(connection.Id, cancellationToken);
        await using (var noWriteKeyLease = new ConnectionCapabilityLease())
        {
            Assert.Empty(
                await resolver.CreateNativeToolsAsync(
                    projectId,
                    connectionEntity,
                    currentGeneration,
                    source,
                    noWriteKeyLease,
                    cancellationToken
                )
            );
        }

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
        await using (var unverifiedLease = new ConnectionCapabilityLease())
        {
            Assert.Empty(
                await resolver.CreateNativeToolsAsync(
                    projectId,
                    connectionEntity,
                    currentGeneration,
                    source,
                    unverifiedLease,
                    cancellationToken
                )
            );
        }

        var ready = await connections.ValidateAsync(connection.Id, cancellationToken);
        Assert.Equal(ConnectionStatusResponse.Ready, ready.Status);
        Assert.True(ready.Secrets[writeKey].Configured);
        await using var toolsLease = new ConnectionCapabilityLease();
        var tools = await resolver.CreateNativeToolsAsync(
            projectId,
            connectionEntity,
            currentGeneration,
            source,
            toolsLease,
            cancellationToken
        );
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

        var enablement = scope.ServiceProvider.GetRequiredService<IExtensionEnablementStore>();
        var disabledState = await enablement.SetAsync(extensionPlugin.ExtensionId, false, cancellationToken);
        Assert.False(disabledState.Enabled);
        await using var newWorkLease = new ConnectionCapabilityLease();
        var disabledAvailability = await Assert.ThrowsAsync<AgwException>(() =>
            resolver
                .CreateNativeToolsAsync(
                    projectId,
                    connectionEntity,
                    currentGeneration with
                    {
                        RetainedExtensionId = null,
                    },
                    source,
                    newWorkLease,
                    cancellationToken
                )
                .AsTask()
        );
        Assert.Equal(ErrorCodes.ExtensionUnavailable.Code, disabledAvailability.Code);

        await using var retainedToolsLease = new ConnectionCapabilityLease();
        var retainedTools = await resolver.CreateNativeToolsAsync(
            projectId,
            connectionEntity,
            currentGeneration,
            source,
            retainedToolsLease,
            cancellationToken
        );
        Assert.Equal(3, retainedTools.Count);
        var retainedCommentTool = Assert.IsType<ApprovalRequiredAIFunction>(
            Assert.Single(retainedTools, tool => tool.Name == "linear-work__create_comment")
        );
        var invalidComment = await Assert.ThrowsAsync<AgwException>(async () =>
            await retainedCommentTool.InvokeAsync(
                new AIFunctionArguments { ["issueId"] = "ENG-123", ["body"] = " " },
                cancellationToken
            )
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, invalidComment.Code);

        using (PushUser("another"))
        {
            await using var foreignLease = new ConnectionCapabilityLease();
            Assert.Empty(
                await resolver.CreateNativeToolsAsync(
                    projectId,
                    connectionEntity,
                    currentGeneration,
                    source,
                    foreignLease,
                    cancellationToken
                )
            );
        }

        update.Secrets[writeKey] = new() { Action = SecretUpdateAction.Clear };
        await connections.UpdateAsync(update, cancellationToken);
        var readOnly = await connections.ValidateAsync(connection.Id, cancellationToken);
        Assert.Equal(ConnectionStatusResponse.Ready, readOnly.Status);
        Assert.True(readOnly.Secrets["api-key"].Configured);
        Assert.False(readOnly.Secrets[writeKey].Configured);
        await using (var readOnlyLease = new ConnectionCapabilityLease())
        {
            Assert.Empty(
                await resolver.CreateNativeToolsAsync(
                    projectId,
                    connectionEntity,
                    currentGeneration,
                    source,
                    readOnlyLease,
                    cancellationToken
                )
            );
        }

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
}
