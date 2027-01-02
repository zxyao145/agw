using System.Security.Claims;
using System.Text.Json.Nodes;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Contracts.Catalog;
using Agw.Agents.Definitions.Facades;
using Agw.Auth.Application;
using Agw.Auth.Contracts;
using Agw.Infrastructure.Configuration;
using Agw.Infrastructure.Data;
using Agw.Infrastructure.Data.Interceptors;
using Agw.Infrastructure.Skills;
using Agw.Shared.Contracts;
using Agw.Shared.Contracts.ConfigurationTransfer;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Abstractions;
using Agw.Shared.Data.Entities.Skills;
using Agw.Shared.Exceptions;
using Agw.Shared.Runtime;
using Agw.Skills.Application;
using Agw.Skills.Application.Persistence;
using Agw.Skills.Contracts.ConfigurationTransfer;
using Medallion.Threading.Postgres;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Agw.Skills.Tests;

public class SkillTransferFacadeTests
{
    [Theory]
    [InlineData(false, false, false)]
    [InlineData(false, false, true)]
    [InlineData(false, true, false)]
    [InlineData(false, true, true)]
    [InlineData(true, false, false)]
    [InlineData(true, false, true)]
    [InlineData(true, true, false)]
    [InlineData(true, true, true)]
    public async Task FinishAsync_TransactionOutcome_RestoresOrKeepsContent(bool rolling, bool commit, bool uncertain)
    {
        using var user = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], "Test"))
        );
        var token = TestContext.Current.CancellationToken;
        await using var fixture = await Fixture.CreateAsync(rolling, token);
        var id = Guid.CreateVersion7();
        await fixture.ImportAsync(Write(id, false, "Original instructions"), true, false, token);
        await fixture.ImportAsync(Write(id, true, "Updated instructions"), commit, uncertain, token);

        await using var scope = fixture.Services.CreateAsyncScope();
        var facade = scope.ServiceProvider.GetRequiredService<ISkillTransferFacade>();
        var entry = Assert.Single(await facade.ReadSelectedAsync(new HashSet<Guid> { id }, token));
        var file = Assert.IsType<JsonObject>(Assert.Single(Assert.IsType<JsonArray>(entry.Data["files"])));
        Assert.Contains(commit ? "Updated instructions" : "Original instructions", file["text"]!.GetValue<string>());
        Assert.Empty(
            Directory.EnumerateFileSystemEntries(
                fixture.Paths.SkillsDirectory,
                "*.backup-*",
                SearchOption.AllDirectories
            )
        );
        Assert.Single(Directory.EnumerateDirectories(fixture.Paths.SkillsDirectory));
        Assert.Empty(Directory.EnumerateFileSystemEntries(fixture.Paths.TempDirectory));
    }

    [Fact]
    public async Task ReadSelectedAsync_UnselectedMissingContent_DoesNotReadIt()
    {
        using var user = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], "Test"))
        );
        var token = TestContext.Current.CancellationToken;
        await using var fixture = await Fixture.CreateAsync(true, token);
        var id = Guid.CreateVersion7();
        await fixture.ImportAsync(Write(id, false, "Instructions"), true, false, token);
        await using var scope = fixture.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        db.Skills.Add(
            new Skill
            {
                Id = Guid.CreateVersion7(),
                Name = "missing",
                Description = "Description",
                Kind = Agw.Skills.Contracts.SkillKind.Local,
                ContentPath = "skills/missing",
                CreateBy = "tester",
            }
        );
        await db.SaveChangesAsync(token);
        var facade = scope.ServiceProvider.GetRequiredService<ISkillTransferFacade>();
        Assert.Equal(2, (await facade.ReadAsync(false, token)).Count);
        Assert.Single(await facade.ReadSelectedAsync(new HashSet<Guid> { id }, token));
    }

    [Fact]
    public async Task ValidateAsync_RemoteWithoutConfirmation_DoesNotFetch()
    {
        using var user = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], "Test"))
        );
        var token = TestContext.Current.CancellationToken;
        await using var fixture = await Fixture.CreateAsync(true, token);
        await using var scope = fixture.Services.CreateAsyncScope();
        var facade = scope.ServiceProvider.GetRequiredService<ISkillTransferFacade>();
        var write = new TransferWrite(
            "Skill",
            Guid.CreateVersion7(),
            new JsonObject { ["kind"] = "Remote", ["remoteUrl"] = "https://unreachable.invalid/skill.zip" },
            false
        );
        await facade.ValidateAsync([write], token);
        Assert.Null(write.ContentVersion);
        await using var locks = await facade.AcquireAsync([write], token);
        await Assert.ThrowsAsync<AgwException>(() => facade.ApplyAsync([write], locks.Token));
        await facade.FinishAsync(false, token);
    }

    [Fact]
    public async Task ValidateAsync_ConfirmedRemote_FetchesOnceAndPersistsDefinition()
    {
        using var user = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], "Test"))
        );
        var token = TestContext.Current.CancellationToken;
        using var archive = SkillTestArchives.CreateArchive().OpenReadStream();
        using var bytes = new MemoryStream();
        await archive.CopyToAsync(bytes, token);
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        await using var server = builder.Build();
        var requests = 0;
        server.MapGet(
            "/skill.zip",
            () =>
            {
                Interlocked.Increment(ref requests);
                return Results.Bytes(bytes.ToArray(), "application/zip");
            }
        );
        await server.StartAsync(token);
        var address = server
            .Services.GetRequiredService<IServer>()
            .Features.Get<IServerAddressesFeature>()!
            .Addresses.Single();
        await using var fixture = await Fixture.CreateAsync(true, token);
        await using var scope = fixture.Services.CreateAsyncScope();
        var facade = scope.ServiceProvider.GetRequiredService<ISkillTransferFacade>();
        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        var write = new TransferWrite(
            "Skill",
            Guid.CreateVersion7(),
            new JsonObject { ["kind"] = "Remote", ["remoteUrl"] = address + "/skill.zip" },
            false
        )
        {
            ConfirmRemote = true,
        };
        await facade.ValidateAsync([write], token);
        await facade.ValidateAsync([write], token);
        Assert.Equal(1, requests);
        Assert.Equal("test-skill", write.Data["name"]!.GetValue<string>());
        Assert.Equal("description", write.Data["description"]!.GetValue<string>());
        Assert.NotNull(write.ContentVersion);
        await using var locks = await facade.AcquireAsync([write], token);
        await using (var transaction = await db.Database.BeginTransactionAsync(locks.Token))
        {
            await facade.ApplyAsync([write], locks.Token);
            await transaction.CommitAsync(locks.Token);
        }
        await facade.FinishAsync(true, token);
        Assert.Equal(1, requests);
        Assert.NotNull(await db.RemoteSkillCaches.SingleOrDefaultAsync(item => item.SkillId == write.Id, token));
        await server.StopAsync(token);
    }

    [Fact]
    public async Task ReadSelectedAsync_SymbolicLink_Rejects()
    {
        if (OperatingSystem.IsWindows())
            return;
        using var user = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], "Test"))
        );
        var token = TestContext.Current.CancellationToken;
        await using var fixture = await Fixture.CreateAsync(true, token);
        var id = Guid.CreateVersion7();
        await fixture.ImportAsync(Write(id, false, "Instructions"), true, false, token);
        await using var scope = fixture.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        var skill = await db.Skills.AsNoTracking().SingleAsync(item => item.Id == id, token);
        var target = Path.Combine(fixture.Paths.Root, skill.ContentPath, "linked.md");
        File.CreateSymbolicLink(target, Path.Combine(fixture.Paths.Root, skill.ContentPath, "SKILL.md"));
        var facade = scope.ServiceProvider.GetRequiredService<ISkillTransferFacade>();
        await Assert.ThrowsAsync<AgwException>(() => facade.ReadSelectedAsync(new HashSet<Guid> { id }, token));
    }

    [Fact]
    public async Task AcquireAsync_InterruptedRollingPublication_RecoversBeforeNextTransfer()
    {
        using var user = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], "Test"))
        );
        var token = TestContext.Current.CancellationToken;
        await using var fixture = await Fixture.CreateAsync(true, token);
        var write = Write(Guid.CreateVersion7(), false, "Interrupted");
        await using (var previous = fixture.Services.CreateAsyncScope())
        {
            var facade = previous.ServiceProvider.GetRequiredService<ISkillTransferFacade>();
            await facade.ValidateAsync([write], token);
            await using var locks = await facade.AcquireAsync([write], token);
            var db = previous.ServiceProvider.GetRequiredService<AgwDbContext>();
            await using var tx = await db.Database.BeginTransactionAsync(token);
            await facade.ApplyAsync([write], token);
            await tx.RollbackAsync(token);
        }
        Assert.Single(Directory.EnumerateFiles(fixture.Paths.SkillsDirectory, "SKILL.md", SearchOption.AllDirectories));
        await fixture.ImportAsync(Write(Guid.CreateVersion7(), false, "Retry"), true, false, token);
        var file = Assert.Single(
            Directory.EnumerateFiles(fixture.Paths.SkillsDirectory, "SKILL.md", SearchOption.AllDirectories)
        );
        Assert.Contains("Retry", await File.ReadAllTextAsync(file, token));
    }

    [Fact]
    public async Task AcquireLocalDirectoryAsync_CommittedRollingBackup_CompletesRecovery()
    {
        using var user = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], "Test"))
        );
        var token = TestContext.Current.CancellationToken;
        await using var fixture = await Fixture.CreateAsync(true, token);
        var id = Guid.CreateVersion7();
        await fixture.ImportAsync(Write(id, false, "Instructions"), true, false, token);
        await using var scope = fixture.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
        var skill = await db.Skills.AsNoTracking().SingleAsync(item => item.Id == id, token);
        var directory = Path.Combine(fixture.Paths.Root, skill.ContentPath);
        var marker = $"{directory}.backup-{skill.Extra.ContentRevision!.Value:N}";
        await File.WriteAllBytesAsync(marker, [], token);
        var service = scope.ServiceProvider.GetRequiredService<SkillAppService>();
        await using var lease = Assert.IsAssignableFrom<Agw.Skills.Contracts.ILocalSkillDirectoryLease>(
            await service.AcquireLocalDirectoryAsync(id, token)
        );
        Assert.Equal(directory, lease.Path);
        Assert.False(File.Exists(marker));
    }

    private static TransferWrite Write(Guid id, bool overwrite, string instructions) =>
        new(
            "Skill",
            id,
            new JsonObject
            {
                ["kind"] = "Local",
                ["name"] = "sample",
                ["description"] = "Description",
                ["files"] = new JsonArray(
                    new JsonObject
                    {
                        ["path"] = "SKILL.md",
                        ["text"] = $"---\nname: sample\ndescription: Description\n---\n{instructions}\n",
                    }
                ),
            },
            overwrite
        );

    private sealed class Fixture : IAsyncDisposable
    {
        private readonly SqliteConnection _connection;
        public ServiceProvider Services { get; }
        public AgwDataPaths Paths { get; }

        private Fixture(SqliteConnection connection, ServiceProvider services, AgwDataPaths paths)
        {
            _connection = connection;
            Services = services;
            Paths = paths;
        }

        public static async Task<Fixture> CreateAsync(bool rolling, CancellationToken token)
        {
            var root = Path.Combine(AppContext.BaseDirectory, ".skill-test-data", Guid.CreateVersion7().ToString("N"));
            var paths = AgwDataPaths.Resolve(root, root);
            paths.EnsureCreated();
            var connection = new SqliteConnection("Data Source=:memory:");
            await connection.OpenAsync(token);
            var services = new ServiceCollection();
            services.AddLogging();
            services.AddSingleton(paths);
            services.AddSingleton(TimeProvider.System);
            services.AddSingleton<IUserInfoService, UserInfoService>();
            services.AddSingleton<ICurrentUser>(provider => provider.GetRequiredService<IUserInfoService>());
            services.AddSingleton<IApplicationLock>(InMemoryApplicationLock.Shared);
            services.AddDbContext<AgwDbContext>(options =>
                options
                    .UseSqlite(connection)
                    .AddInterceptors(
                        new EntityCreatorInterceptor(new AuditUser(), TimeProvider.System),
                        new EntityModifierInterceptor(new AuditUser(), TimeProvider.System)
                    )
            );
            services.AddScoped<ISkillsDbContext>(provider => provider.GetRequiredService<AgwDbContext>());
            services.AddScoped<IAgentsDbContext>(provider => provider.GetRequiredService<AgwDbContext>());
            services.AddScoped<IAgentReferenceFacade, AgentCatalogFacade>();
            services.AddSingleton<IRemoteSkillRefreshLock>(provider => new RemoteSkillRefreshLockRouter(
                provider.GetRequiredService<IOptionsMonitor<DatabaseSettings>>(),
                provider.GetRequiredService<IOptionsMonitor<DistributedLockSettings>>(),
                (_, connectionString) => new PostgresDistributedSynchronizationProvider(connectionString),
                provider.GetRequiredService<ILogger<RemoteSkillRefreshLockRouter>>()
            ));
            var configuration = new ConfigurationBuilder()
                .AddInMemoryCollection([new("Skill:RollingUpdate", rolling.ToString())])
                .Build();
            services.AddSkills(configuration);
            var provider = services.BuildServiceProvider();
            await using var scope = provider.CreateAsyncScope();
            await scope.ServiceProvider.GetRequiredService<AgwDbContext>().Database.EnsureCreatedAsync(token);
            return new Fixture(connection, provider, paths);
        }

        public async Task ImportAsync(TransferWrite write, bool commit, bool uncertain, CancellationToken token)
        {
            await using var scope = Services.CreateAsyncScope();
            var facade = scope.ServiceProvider.GetRequiredService<ISkillTransferFacade>();
            var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
            await facade.ValidateAsync([write], token);
            await using var locks = await facade.AcquireAsync([write], token);
            await using (var transaction = await db.Database.BeginTransactionAsync(locks.Token))
            {
                await facade.ApplyAsync([write], locks.Token);
                if (commit)
                    await transaction.CommitAsync(locks.Token);
                else
                    await transaction.RollbackAsync(locks.Token);
            }
            await facade.FinishAsync(uncertain ? null : commit, CancellationToken.None);
        }

        public async ValueTask DisposeAsync()
        {
            await Services.DisposeAsync();
            await _connection.DisposeAsync();
            Directory.Delete(Paths.Root, recursive: true);
        }

        private sealed class AuditUser : IEntityAuditUserIdProvider
        {
            public string GetUserId() => UserInfoUtil.RequiredUserId;
        }
    }
}
