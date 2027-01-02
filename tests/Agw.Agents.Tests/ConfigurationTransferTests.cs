using System.Security.Claims;
using System.Text;
using System.Text.Json.Nodes;
using Agw.Agents.Definitions.ConfigurationTransfer;
using Agw.Infrastructure.Data;
using Agw.Shared.Data.Entities.Skills;
using Agw.Shared.Exceptions;
using Agw.Shared.Runtime;
using Agw.Skills.Contracts;
using Agw.Tests;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;

namespace Agw.Agents.Tests;

public sealed class ConfigurationTransferTests
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;
    private const string Example = """
        apiVersion: agw/v1
        kind: Configuration
        roots: [{kind: Agentflow, key: review}, {kind: Agent, key: writer}]
        providers:
          - key: p
            name: Team
            providerType: OpenAIResponses
            endpoint: https://api.example.com/v1
            authConfigs: [{authType: ApiKey, secretRef: team-key}]
        models:
          - {key: m, name: team-chat, maxContextWindowTokens: 16384, maxOutputTokens: 1024}
        modelProviders:
          - {key: route, modelRef: m, providerRef: p, inputPrice: 1.25, rpsLimit: 10}
        mcpServers:
          - key: docs
            name: Docs
            transportType: http
            url: https://example.com/mcp
            headers: {Authorization: {secretRef: docs-auth}}
        skills:
          - key: rules
            kind: Local
            name: review-rules
            description: Review rules
            files:
              - path: SKILL.md
                text: |
                  ---
                  name: review-rules
                  description: Review rules
                  ---
                  Review the changes.
              - {path: assets/sample.bin, base64: "AAH/"}
        integrations:
          installations:
            - key: gh
              pluginId: github
              connectorId: github-cloud
              authSchemeId: oauth2
              configuration: {client-id: test-client}
              secrets: {client-secret: {secretRef: gh-auth}}
          connections:
            - key: work
              installationRef: gh
              pluginId: github
              connectorId: github-cloud
              authSchemeId: oauth2
              alias: work
              displayName: Work
        agents:
          - key: reviewer
            name: reviewer
            displayName: Reviewer
            modelProviderRef: route
            systemPrompt: "Check this."
            skillRefs: [rules]
            mcpServerRefs: [docs]
            connectionRefs: [work]
          - {key: writer, name: writer, displayName: Writer, modelProviderRef: route}
        agentflows:
          - key: review
            name: Review
            published: true
            definition:
              nodes:
                - {nodeId: input, kind: Input, position: {x: 0, y: 0}}
                - {nodeId: check, kind: Agent, agentRef: reviewer, position: {x: 200, y: 0}}
                - {nodeId: result, kind: Output, position: {x: 400, y: 0}, options: {enableSummary: false}}
              edges:
                - {edgeId: first, sourceNodeId: input, targetNodeId: check}
                - {edgeId: last, sourceNodeId: check, targetNodeId: result}
        """;

    private static Dictionary<string, string> Secrets() =>
        new()
        {
            ["team-key"] = "private-provider-value",
            ["docs-auth"] = "private-mcp-value",
            ["gh-auth"] = "private-github-value",
        };

    private static IDisposable SignIn(string id) =>
        UserInfoUtil.Push(new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, id)], "Test")));

    private static async Task<JsonObject> ParseAsync(string yaml)
    {
        await using var input = new MemoryStream(Encoding.UTF8.GetBytes(yaml));
        return await TransferYaml.ReadAsync(input, Token);
    }

    private static async Task<ConfigurationImportResult> ImportAsync(
        ModuleCompositionTestHost host,
        string yaml,
        string? password = null
    )
    {
        await using var scope = host.Services.CreateAsyncScope();
        var service = scope.ServiceProvider.GetRequiredService<ConfigurationTransferAppService>();
        var plan = await service.PreviewImportAsync(
            await ParseAsync(yaml),
            new(),
            password,
            password is null ? Secrets() : [],
            Token
        );
        Assert.True(plan.Preview.CanApply, string.Join(", ", plan.Preview.Issues));
        return await service.ApplyAsync(plan, plan.Preview.PreviewVersion, Token);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ImportAsync_EncryptedSevenKindsAndSharedModel_RoundTripsAcrossUsers(bool postgres)
    {
        Dictionary<string, string?>? settings = null;
        if (postgres)
        {
            if (IsolatedTestConnections.Postgres is null)
                Assert.Skip("Set the isolated PostgreSQL test connection.");
            var builder = new NpgsqlConnectionStringBuilder(IsolatedTestConnections.Postgres)
            {
                Database = "agw_config_" + Guid.CreateVersion7().ToString("N"),
                Pooling = false,
            };
            settings = new()
            {
                ["Database:Provider"] = "postgres",
                ["Database:ConnectionString"] = builder.ConnectionString,
            };
        }
        await using var host = await ModuleCompositionTestHost.CreateAsync(settings: settings);
        try
        {
            using var owner = SignIn("source");
            var first = await ImportAsync(host, Example);
            Assert.Single(first.PendingAuthorizations);
            await using var scope = host.Services.CreateAsyncScope();
            var service = scope.ServiceProvider.GetRequiredService<ConfigurationTransferAppService>();
            var request = new ExportConfigurationRequest
            {
                Selected = first
                    .Items.Where(i => i.Kind == "Agentflow" || i.Key == "writer")
                    .Select(i => new TransferSelection(i.Kind, i.Id))
                    .ToArray(),
            };
            var preview = await service.PreviewExportAsync(request, Token);
            Assert.True(preview.CanApply, string.Join(", ", preview.Issues));
            Assert.Equal(10, preview.Items.Count(i => i.Selected));
            request = request with { PreviewVersion = preview.PreviewVersion };
            var plain = Encoding.UTF8.GetString(await service.ExportAsync(request, Token));
            var encrypted = Encoding.UTF8.GetString(
                await service.ExportAsync(
                    request with
                    {
                        CredentialMode = "encrypted",
                        Password = "export-password",
                    },
                    Token
                )
            );
            foreach (var secret in Secrets().Values)
            {
                Assert.DoesNotContain(secret, plain);
                Assert.DoesNotContain(secret, encrypted);
            }
            Assert.DoesNotContain("$secret", plain);
            Assert.Contains("secretRef", plain);
            Assert.Contains("encryptedSecrets", encrypted);
            foreach (var item in first.Items)
                Assert.DoesNotContain(item.Id.ToString(), plain);
            using var next = SignIn("destination");
            var second = await ImportAsync(host, encrypted, "export-password");
            Assert.Single(second.PendingAuthorizations);
            Assert.DoesNotContain(second.Items, i => first.Items.Any(original => original.Id == i.Id));
            var repeated = await ImportAsync(host, encrypted, "export-password");
            Assert.All(repeated.Items, i => Assert.Equal("reuse", i.Action));
            await using var other = host.Services.CreateAsyncScope();
            var db = other.ServiceProvider.GetRequiredService<AgwDbContext>();
            var relation = Assert.Single(await db.ModelProviders.ToListAsync(Token));
            Assert.Equal(1.25m, relation.InputPrice);
            var agents = await db.Agents.ToListAsync(Token);
            Assert.Equal(2, agents.Count);
            Assert.All(agents, a => Assert.Equal(relation.Id, a.ModelProviderId));
            Assert.Equal(1, (await db.Agentflows.SingleAsync(Token)).PublishedRevision);
            Assert.Equal("private-provider-value", (await db.ProviderAuthConfigs.SingleAsync(Token)).ApiKey);
            Assert.Equal("private-mcp-value", (await db.McpToolServers.SingleAsync(Token)).Headers["Authorization"]);
            var paths = other.ServiceProvider.GetRequiredService<AgwDataPaths>();
            var skill = await db.Skills.SingleAsync(s => s.Name == "review-rules", Token);
            Assert.Equal(
                new byte[] { 0, 1, 255 },
                await File.ReadAllBytesAsync(Path.Combine(paths.Root, skill.ContentPath, "assets/sample.bin"), Token)
            );
        }
        finally
        {
            if (postgres)
            {
                await using var cleanup = host.Services.CreateAsyncScope();
                await cleanup
                    .ServiceProvider.GetRequiredService<AgwDbContext>()
                    .Database.EnsureDeletedAsync(CancellationToken.None);
            }
        }
    }

    [Fact]
    public async Task ImportAsync_LateDatabaseFailure_RestoresSkillFilesAndDatabase()
    {
        using var user = SignIn("rollback");
        await using var host = await ModuleCompositionTestHost.CreateAsync();
        await using var scope = host.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        var paths = scope.ServiceProvider.GetRequiredService<AgwDataPaths>();
        await db.Database.ExecuteSqlRawAsync(
            "CREATE TRIGGER reject_flow BEFORE INSERT ON agentflow BEGIN SELECT RAISE(ABORT, 'rejected'); END",
            Token
        );
        await Assert.ThrowsAsync<DbUpdateException>(() => ImportAsync(host, Example));
        Assert.Empty(await db.Providers.ToListAsync(Token));
        Assert.Empty(await db.Skills.ToListAsync(Token));
        Assert.Empty(await db.Agents.ToListAsync(Token));
        Assert.Empty(Directory.EnumerateFiles(paths.SkillsDirectory, "SKILL.md", SearchOption.AllDirectories));
    }

    [Fact]
    public async Task ImportAsync_ExcludedProvider_BindsExistingProviderAndRejectsForeignIds()
    {
        await using var host = await ModuleCompositionTestHost.CreateAsync();
        using var source = SignIn("source");
        var first = await ImportAsync(host, Example);
        var provider = first.Items.Single(i => i.Kind == "Provider");
        var writer = first.Items.Single(i => i.Key == "writer");
        var selection = new ExportConfigurationRequest
        {
            Selected = [new("Agent", writer.Id)],
            Excluded = [new("Provider", provider.Id)],
        };
        await using var scope = host.Services.CreateAsyncScope();
        var service = scope.ServiceProvider.GetRequiredService<ConfigurationTransferAppService>();
        var preview = await service.PreviewExportAsync(selection, Token);
        Assert.Contains(preview.Issues, i => i.Reason == "externalReference" && !i.Blocking);
        var bytes = await service.ExportAsync(selection with { PreviewVersion = preview.PreviewVersion }, Token);
        var document = await ParseAsync(Encoding.UTF8.GetString(bytes));
        Assert.False(document.ContainsKey("providers"));
        var key = document["externalRefs"]![0]!["key"]!.GetValue<string>();
        using var destination = SignIn("target");
        await using var target = host.Services.CreateAsyncScope();
        var other = target.ServiceProvider.GetRequiredService<ConfigurationTransferAppService>();
        var missing = await other.PreviewImportAsync(document, new(), null, [], Token);
        Assert.False(missing.Preview.CanApply);
        Assert.Contains(missing.Preview.Items, i => i.External && i.AllowedActions.Contains("map"));
        var local = await ImportAsync(
            host,
            """
            apiVersion: agw/v1
            kind: Configuration
            providers:
              - { key: local, name: Local, providerType: OpenAIResponses, endpoint: https://local.example.com }
            """
        );
        var replacement = Assert.Single(local.Items).Id;
        ImportConfigurationOptions Map(Guid id) => new() { Decisions = [new("Provider", key, "map", id, null)] };
        var foreign = await other.PreviewImportAsync(document, Map(provider.Id), null, [], Token);
        Assert.False(foreign.Preview.CanApply);
        var valid = await other.PreviewImportAsync(document, Map(replacement), null, [], Token);
        Assert.True(valid.Preview.CanApply, string.Join(", ", valid.Preview.Issues));
        await other.ApplyAsync(valid, valid.Preview.PreviewVersion, Token);
        var db = target.ServiceProvider.GetRequiredService<AgwDbContext>();
        Assert.Equal(replacement, (await db.ModelProviders.SingleAsync(Token)).ProviderId);
        Assert.Equal("writer", (await db.Agents.SingleAsync(Token)).Name);
    }

    [Fact]
    public async Task ImportAsync_OverwriteFailure_PreservesPreviousModelAndSkill()
    {
        using var user = SignIn("replace");
        await using var host = await ModuleCompositionTestHost.CreateAsync();
        var initial = await ImportAsync(host, Example);
        await using var scope = host.Services.CreateAsyncScope();
        var service = scope.ServiceProvider.GetRequiredService<ConfigurationTransferAppService>();
        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        var paths = scope.ServiceProvider.GetRequiredService<AgwDataPaths>();
        var skill = await db.Skills.AsNoTracking().SingleAsync(s => s.Name == "review-rules", Token);
        var path = Path.Combine(paths.Root, skill.ContentPath, "SKILL.md");
        var before = await File.ReadAllTextAsync(path, Token);
        var options = new ImportConfigurationOptions
        {
            Decisions = initial
                .Items.Where(i => i.Kind is "Skill" or "Model" or "Agentflow")
                .Select(i => new ImportDecision(i.Kind, i.Key, "overwrite", i.Id, null))
                .ToArray(),
        };
        var changed = await ParseAsync(
            Example.Replace("16384", "32768").Replace("Review the changes.", "Updated rules.")
        );
        var plan = await service.PreviewImportAsync(changed, options, null, Secrets(), Token);
        Assert.True(plan.Preview.CanApply, string.Join(", ", plan.Preview.Issues));
        Assert.Contains(
            plan.Preview.Issues,
            issue => !issue.Blocking && issue.Kind == "Model" && issue.Message.Contains("reviewer")
        );
        await db.Database.ExecuteSqlRawAsync(
            "CREATE TRIGGER reject_change BEFORE UPDATE ON agentflow BEGIN SELECT RAISE(ABORT, 'rejected'); END",
            Token
        );
        await Assert.ThrowsAsync<DbUpdateException>(() => service.ApplyAsync(plan, plan.Preview.PreviewVersion, Token));
        await using var verify = host.Services.CreateAsyncScope();
        var stored = verify.ServiceProvider.GetRequiredService<AgwDbContext>();
        Assert.Equal(16384, (await stored.Models.SingleAsync(Token)).MaxContextWindowTokens);
        Assert.Equal(
            skill.ContentPath,
            (await stored.Skills.SingleAsync(s => s.Name == "review-rules", Token)).ContentPath
        );
        Assert.Equal(before, await File.ReadAllTextAsync(path, Token));
    }

    [Fact]
    public async Task PreviewImportAsync_ReusedRemoteWithDifferentUrl_DoesNotContactSource()
    {
        using var user = SignIn("remote");
        await using var host = await ModuleCompositionTestHost.CreateAsync();
        await using var scope = host.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        var skill = new Skill
        {
            Id = Guid.CreateVersion7(),
            Name = "manual",
            Description = "Manual",
            Kind = SkillKind.Remote,
            RemoteUrl = "https://example.com/original",
        };
        db.Skills.Add(skill);
        await db.SaveChangesAsync(Token);
        var document = await ParseAsync(
            """
            apiVersion: agw/v1
            kind: Configuration
            skills:
              - {key: remote, name: manual, kind: Remote, remoteUrl: https://unreachable.invalid/manual}
            """
        );
        var service = scope.ServiceProvider.GetRequiredService<ConfigurationTransferAppService>();
        var plan = await service.PreviewImportAsync(document, new() { ConfirmRemote = true }, null, [], Token);
        Assert.True(plan.Preview.CanApply, string.Join(", ", plan.Preview.Issues));
        Assert.Empty(plan.Writes);
        Assert.Equal(skill.Id, Assert.Single(plan.Results).Id);
    }

    [Fact]
    public async Task PreviewImportAsync_StaleTargetVersion_RefusesChanges()
    {
        using var user = SignIn("concurrent");
        await using var host = await ModuleCompositionTestHost.CreateAsync();
        await using var scope = host.Services.CreateAsyncScope();
        var service = scope.ServiceProvider.GetRequiredService<ConfigurationTransferAppService>();
        var before = await service.PreviewImportAsync(await ParseAsync(Example), new(), null, Secrets(), Token);
        await ImportAsync(host, Example);
        var error = await Assert.ThrowsAsync<AgwException>(() =>
            service.ApplyAsync(before, before.Preview.PreviewVersion, Token)
        );
        Assert.Equal(ErrorCodes.ConfigurationTransferChanged.Code, error.Code);
    }

    [Fact]
    public async Task PreviewImportAsync_SelectionAndMissingMapping_DoNotWriteOrFetchExcludedResources()
    {
        using var user = SignIn("select");
        await using var host = await ModuleCompositionTestHost.CreateAsync();
        await using var scope = host.Services.CreateAsyncScope();
        var service = scope.ServiceProvider.GetRequiredService<ConfigurationTransferAppService>();
        var document = await ParseAsync(Example);
        document["skills"]!
            .AsArray()
            .Add(
                new JsonObject
                {
                    ["key"] = "remote",
                    ["kind"] = "Remote",
                    ["remoteUrl"] = "https://unreachable.invalid/skill",
                }
            );
        var options = new ImportConfigurationOptions { Selected = ["Agent/writer"] };
        var plan = await service.PreviewImportAsync(document, options, null, Secrets(), Token);
        Assert.True(plan.Preview.CanApply, string.Join(", ", plan.Preview.Issues));
        Assert.Equal(4, plan.Preview.Items.Count(i => i.Selected));
        var missing = await service.PreviewImportAsync(
            document,
            options with
            {
                Excluded = ["Provider/p"],
            },
            null,
            [],
            Token
        );
        Assert.False(missing.Preview.CanApply);
        Assert.Contains(missing.Preview.Issues, i => i.Reason == "missingDependency");
        await Assert.ThrowsAsync<AgwException>(() => service.ApplyAsync(plan, "stale", Token));
        Assert.Empty(await scope.ServiceProvider.GetRequiredService<AgwDbContext>().Agents.ToListAsync(Token));
    }

    [Theory]
    [InlineData("kind: Configuration\nkind: Configuration")]
    [InlineData("x: &value [a]\ny: *value")]
    [InlineData("x: !custom secret")]
    [InlineData("x: 1\n---\ny: 2")]
    public async Task ReadAsync_InvalidYaml_RejectsDocument(string yaml) =>
        await Assert.ThrowsAsync<AgwException>(() => ParseAsync(yaml));

    [Fact]
    public async Task PreviewImportAsync_SecretReferenceInPublicField_RejectsSubstitution()
    {
        using var user = SignIn("secret-scope");
        await using var host = await ModuleCompositionTestHost.CreateAsync();
        await using var scope = host.Services.CreateAsyncScope();
        var document = await ParseAsync(Example);
        document["agents"]![0]!["name"] = new JsonObject { ["secretRef"] = "team-key" };
        var service = scope.ServiceProvider.GetRequiredService<ConfigurationTransferAppService>();
        var error = await Assert.ThrowsAsync<AgwException>(() =>
            service.PreviewImportAsync(document, new(), null, Secrets(), Token)
        );
        Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
        Assert.DoesNotContain("private-provider-value", error.Message);
    }

    [Fact]
    public async Task Decrypt_WrongPasswordOrModifiedEndpoint_RejectsCredentials()
    {
        var document = await ParseAsync(Example);
        TransferEncryption.Encrypt(document, Secrets(), "password");
        Assert.Throws<AgwException>(() => TransferEncryption.Decrypt(document, "incorrect"));
        document["providers"]![0]!["endpoint"] = "https://different.example.com";
        Assert.Throws<AgwException>(() => TransferEncryption.Decrypt(document, "password"));
    }
}
