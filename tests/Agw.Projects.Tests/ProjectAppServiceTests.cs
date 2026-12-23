using System.Security.Claims;
using Agw.Files;
using Agw.Files.Abstracts;
using Agw.Infrastructure.Data;
using Agw.Infrastructure.Data.Interceptors;
using Agw.Infrastructure.Repositories;
using Agw.Integrations.Application.Facades;
using Agw.Projects.Application.Persistence;
using Agw.Projects.Domain.Behaviors;
using Agw.Projects.Domain.Services;
using Agw.Shared.Configuration;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Integrations;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Data.Entities.Skills;
using Agw.Shared.Exceptions;
using Agw.Shared.Runtime;
using Agw.Skills.Application.Facades;
using Agw.Skills.Contracts;
using Agw.Testing;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Projects.Tests;

public class ProjectAppServiceTests : IDisposable
{
    private readonly IDisposable _userScope = UserInfoUtil.Push(
        new ClaimsPrincipal(
            new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], authenticationType: "Test")
        )
    );

    public void Dispose() => _userScope.Dispose();

    [Fact]
    public async Task UpdateIconAsync_OnlyOwnerCanSetAndClearIcon_PreservesOtherSettings()
    {
        var token = TestContext.Current.CancellationToken;
        await using var scope = await ProjectAppServiceTestScope.CreateAsync(token);
        var project = CreateProject("Icon");
        project.ExtraSetting = """{"mode":"thorough"}""";
        var created = await scope.Service.CreateAsync(project, null, null, null);
        Assert.NotNull(created);
        Assert.Null(created.Icon);

        Assert.True(await scope.Service.UpdateIconAsync(created.Id, "folder-git-2", token));
        scope.UserInfo.UserId = "other-user";
        Assert.False(await scope.Service.UpdateIconAsync(created.Id, "terminal", token));
        scope.UserInfo.UserId = "tester";
        var listed = Assert.Single(await scope.Service.ListForCurrentUserAsync());
        Assert.Equal("folder-git-2", listed.Icon);
        Assert.Equal("Icon", listed.Name);
        Assert.Equal("""{"mode":"thorough"}""", listed.ExtraSetting);

        Assert.True(await scope.Service.UpdateIconAsync(created.Id, null, token));
        await using var db = scope.CreateDbContext();
        Assert.Null((await db.Projects.SingleAsync(item => item.Id == created.Id, token)).Icon);
    }

    [Theory]
    [InlineData("")]
    [InlineData("Folder Git")]
    [InlineData("folder--git")]
    [InlineData("../icon.svg")]
    [InlineData("abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefghijklm")]
    public void SetIcon_InvalidName_RejectsWithoutChangingIcon(string icon)
    {
        var project = CreateProject("Icon");
        project.Icon = "terminal";
        Assert.Throws<AgwException>(() => new ProjectBehavior(project).SetIcon(icon));
        Assert.Equal("terminal", project.Icon);
    }

    [Fact]
    public async Task UpdateAsync_AdditionalDirectories_PreserveIdentityUntilPathChanges()
    {
        var token = TestContext.Current.CancellationToken;
        var root = CreateScratchRoot("project-directories");
        try
        {
            var first = Directory.CreateDirectory(Path.Combine(root, "first")).FullName;
            var second = Directory.CreateDirectory(Path.Combine(root, "second")).FullName;
            await using var scope = await ProjectAppServiceTestScope.CreateAsync(token);
            var project = CreateProject("Directories");
            project.Workspace = Path.Combine(root, "primary");
            project.AdditionalDirectories = [new ProjectDirectory { Path = first }];
            var created = (await scope.Service.CreateAsync(project, null, null, null))!;
            var original = Assert.Single(created.AdditionalDirectories);
            Assert.NotEqual(Guid.Empty, original.Id);

            // Old clients omit the new field; a normal update must preserve it.
            await scope.Service.UpdateAsync(created.Id, item => item.Description = "legacy update", null, null, null);
            await using (var db = scope.CreateDbContext())
            {
                Assert.Equal(
                    original,
                    Assert.Single(
                        (await db.Projects.SingleAsync(item => item.Id == created.Id, token)).AdditionalDirectories
                    )
                );
            }
            var normalized = (
                await scope.Service.UpdateAsync(
                    created.Id,
                    item =>
                        item.AdditionalDirectories = [
                            original with
                            {
                                Path = first + Path.DirectorySeparatorChar + ".",
                            },
                        ],
                    null,
                    null,
                    null
                )
            )!;
            Assert.Equal(original.Id, Assert.Single(normalized.AdditionalDirectories).Id);
            Assert.Equal(first, normalized.AdditionalDirectories[0].Path);
            var replaced = (
                await scope.Service.UpdateAsync(
                    created.Id,
                    item => item.AdditionalDirectories = [original with { Path = second }],
                    null,
                    null,
                    null
                )
            )!;
            var replacedDirectory = Assert.Single(replaced.AdditionalDirectories);
            Assert.NotEqual(original.Id, replacedDirectory.Id);
            var added = Path.Combine(root, "added");
            var extended = (
                await scope.Service.UpdateAsync(
                    created.Id,
                    item => item.AdditionalDirectories = [replacedDirectory, new ProjectDirectory { Path = added }],
                    null,
                    null,
                    null
                )
            )!;
            Assert.Equal(replacedDirectory, extended.AdditionalDirectories[0]);
            Assert.NotEqual(Guid.Empty, extended.AdditionalDirectories[1].Id);
            Assert.True(Directory.Exists(added));
            Directory.Delete(second, recursive: true);
            Directory.Delete(added, recursive: true);
            var recreated = (
                await scope.Service.UpdateAsync(
                    created.Id,
                    item => item.AdditionalDirectories = extended.AdditionalDirectories.ToList(),
                    null,
                    null,
                    null
                )
            )!;
            Assert.Equal(extended.AdditionalDirectories, recreated.AdditionalDirectories);
            Assert.True(Directory.Exists(second));
            Assert.True(Directory.Exists(added));
            var cleared = (
                await scope.Service.UpdateAsync(created.Id, item => item.AdditionalDirectories = [], null, null, null)
            )!;
            Assert.Empty(cleared.AdditionalDirectories);
            Assert.True(Directory.Exists(first));
            Assert.True(Directory.Exists(second));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public async Task CreateAsync_MissingAdditionalDirectory_CreatesDirectory()
    {
        var root = CreateScratchRoot("project-validation");
        try
        {
            await using var scope = await ProjectAppServiceTestScope.CreateAsync(TestContext.Current.CancellationToken);
            var missing = Path.Combine(root, "missing");
            var project = CreateProject("Directories");
            project.Workspace = root;
            project.AdditionalDirectories = [new ProjectDirectory { Path = missing }];

            var created = await scope.Service.CreateAsync(project, null, null, null);

            Assert.NotNull(created);
            Assert.Equal(missing, Assert.Single(created.AdditionalDirectories).Path);
            Assert.True(Directory.Exists(missing));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Theory]
    [InlineData("primary")]
    [InlineData("duplicate")]
    [InlineData("relative")]
    [InlineData("invalid")]
    public async Task CreateAsync_InvalidAdditionalDirectory_RejectsConfiguration(string scenario)
    {
        var root = CreateScratchRoot("project-validation");
        try
        {
            await using var scope = await ProjectAppServiceTestScope.CreateAsync(TestContext.Current.CancellationToken);
            var extra = Directory.CreateDirectory(Path.Combine(root, "extra")).FullName;
            var project = CreateProject("Directories");
            project.Workspace = root;
            project.AdditionalDirectories = scenario switch
            {
                "primary" => [new ProjectDirectory { Path = root + "/." }],
                "duplicate" => [new ProjectDirectory { Path = extra }, new ProjectDirectory { Path = extra + "/." }],
                "relative" => [new ProjectDirectory { Path = "relative/path" }],
                _ => [new ProjectDirectory { Path = root + "\0" }],
            };
            var exception = await Assert.ThrowsAsync<AgwException>(() =>
                scope.Service.CreateAsync(project, null, null, null)
            );
            Assert.Equal(ErrorCodes.InvalidParam.Code, exception.Code);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public async Task ProjectFileSystemConfigurationProvider_WhenCanceled_StopsBeforeLookup()
    {
        await using var scope = await ProjectAppServiceTestScope.CreateAsync(TestContext.Current.CancellationToken);
        IProjectFileSystemConfigurationProvider provider = new ProjectFileSystemConfigurationProvider(
            scope.Service,
            scope.UserInfo,
            scope.OwnershipCache
        );

        await Assert.ThrowsAsync<OperationCanceledException>(() =>
            provider.GetAsync(Guid.CreateVersion7(), new CancellationToken(canceled: true))
        );
    }

    [Fact]
    public async Task ProjectFileSystemConfigurationProvider_WhenProjectExists_ReturnsWorkspaceOnly()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        var workspace = Path.Combine(Path.GetTempPath(), "agw-project-tests", Guid.CreateVersion7().ToString("N"));
        try
        {
            await using var scope = await ProjectAppServiceTestScope.CreateAsync(cancellationToken);
            var project = CreateProject("Project A");
            project.Workspace = workspace;
            project.ExtraSetting = "{\"fileStorage\":{\"type\":\"local\"}}";
            var created = await scope.Service.CreateAsync(project, null, null, null);
            IProjectFileSystemConfigurationProvider provider = new ProjectFileSystemConfigurationProvider(
                scope.Service,
                scope.UserInfo,
                scope.OwnershipCache
            );
            var configuration = await provider.GetAsync(created!.Id, cancellationToken);

            Assert.NotNull(configuration);
            Assert.Equal(project.Name, configuration.Name);
            Assert.Equal(project.Workspace, configuration.Workspace);
        }
        finally
        {
            if (Directory.Exists(workspace))
            {
                Directory.Delete(workspace, recursive: true);
            }
        }
    }

    [Fact]
    public async Task UpdateAsync_WhenWorkspaceChanges_InvalidatesFileSystemCache()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(connection)
            .AddInterceptors(
                new EntityCreatorInterceptor(new TestAuditUserIdProvider(), TimeProvider.System),
                new EntityModifierInterceptor(new TestAuditUserIdProvider(), TimeProvider.System)
            )
            .UseSnakeCaseNamingConvention()
            .Options;
        await using var dbContext = new AgwDbContext(options);
        await dbContext.Database.EnsureCreatedAsync(cancellationToken);
        var cache = new RecordingFileSystemCacheInvalidator();
        var service = CreateService(dbContext, fileSystemCache: cache);
        var project = await service.CreateAsync(CreateProject("Project A"), null, null, null);
        var workspace = Path.Combine(Path.GetTempPath(), "agw-project-tests", Guid.CreateVersion7().ToString("N"));

        try
        {
            var updated = await service.UpdateAsync(project!.Id, item => item.Workspace = workspace, null, null, null);

            Assert.NotNull(updated);
            Assert.Equal([project.Id], cache.InvalidatedProjectIds);
        }
        finally
        {
            if (Directory.Exists(workspace))
            {
                Directory.Delete(workspace, recursive: true);
            }
        }
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    public async Task UpdateAsync_WhenWorkspaceIsBlank_RejectsUpdate(string? workspace)
    {
        await using var scope = await ProjectAppServiceTestScope.CreateAsync(TestContext.Current.CancellationToken);
        var project = await scope.Service.CreateAsync(CreateProject("Project A"), null, null, null);

        var exception = await Assert.ThrowsAsync<AgwException>(() =>
            scope.Service.UpdateAsync(project!.Id, item => item.Workspace = workspace, null, null, null)
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, exception.Code);
    }

    [Fact]
    public async Task CreateAsync_RelationIdsContainInvalidValues_ThrowsInvalidParam()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var scope = await ProjectAppServiceTestScope.CreateAsync(cancellationToken);

        var exception = await Assert.ThrowsAsync<AgwException>(() =>
            scope.Service.CreateAsync(
                CreateProject("Project A"),
                [scope.FirstMcpToolServerId, scope.FirstMcpToolServerId, Guid.Empty, Guid.CreateVersion7()],
                [scope.FirstSkillId, scope.FirstSkillId, Guid.Empty, Guid.CreateVersion7()],
                [scope.FirstConnectionId, scope.FirstConnectionId, Guid.Empty, Guid.CreateVersion7()]
            )
        );

        Assert.Equal(ErrorCodes.InvalidParam.Code, exception.Code);
    }

    [Fact]
    public async Task UpdateAsync_WhenRelationIdsChange_ReplacesExistingRelations()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var scope = await ProjectAppServiceTestScope.CreateAsync(cancellationToken);
        var created = await scope.Service.CreateAsync(
            CreateProject("Project A"),
            [scope.FirstMcpToolServerId],
            [scope.FirstSkillId],
            [scope.FirstConnectionId]
        );

        var updated = await scope.Service.UpdateAsync(
            created!.Id,
            project => project.Description = "Updated",
            [scope.SecondMcpToolServerId],
            [scope.SecondSkillId],
            [scope.SecondConnectionId]
        );

        Assert.NotNull(updated);
        await using var assertContext = scope.CreateDbContext();
        Assert.Equal(
            [scope.SecondMcpToolServerId],
            await assertContext
                .ProjectMcpToolServers.Select(relation => relation.McpToolServerId)
                .ToArrayAsync(cancellationToken)
        );
        Assert.Equal(
            [scope.SecondSkillId],
            await assertContext
                .ProjectSkillRelations.Select(relation => relation.SkillId)
                .ToArrayAsync(cancellationToken)
        );
        Assert.Equal(
            [scope.SecondConnectionId],
            await assertContext
                .ProjectConnectionRelations.Select(relation => relation.ConnectionId)
                .ToArrayAsync(cancellationToken)
        );
    }

    [Fact]
    public async Task UpdateAsync_WhenRelationIdsAreNull_PreservesExistingRelations()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var scope = await ProjectAppServiceTestScope.CreateAsync(cancellationToken);
        var created = await scope.Service.CreateAsync(
            CreateProject("Project A"),
            [scope.FirstMcpToolServerId],
            [scope.FirstSkillId],
            [scope.FirstConnectionId]
        );

        var updated = await scope.Service.UpdateAsync(
            created!.Id,
            project => project.Description = "Updated",
            null,
            null,
            null
        );

        Assert.NotNull(updated);
        await using var assertContext = scope.CreateDbContext();
        Assert.Equal(
            scope.FirstMcpToolServerId,
            await assertContext
                .ProjectMcpToolServers.Select(relation => relation.McpToolServerId)
                .SingleAsync(cancellationToken)
        );
        Assert.Equal(
            scope.FirstSkillId,
            await assertContext
                .ProjectSkillRelations.Select(relation => relation.SkillId)
                .SingleAsync(cancellationToken)
        );
        Assert.Equal(
            scope.FirstConnectionId,
            await assertContext
                .ProjectConnectionRelations.Select(relation => relation.ConnectionId)
                .SingleAsync(cancellationToken)
        );
    }

    [Fact]
    public async Task UpdateAsync_WhenRelationIdsAreExplicitlyEmpty_ClearsExistingRelations()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var scope = await ProjectAppServiceTestScope.CreateAsync(cancellationToken);
        var created = await scope.Service.CreateAsync(
            CreateProject("Project A"),
            [scope.FirstMcpToolServerId],
            [scope.FirstSkillId],
            [scope.FirstConnectionId]
        );

        var updated = await scope.Service.UpdateAsync(
            created!.Id,
            project => project.Description = "Updated",
            [],
            [],
            []
        );

        Assert.NotNull(updated);
        await using var assertContext = scope.CreateDbContext();
        Assert.False(await assertContext.ProjectMcpToolServers.AnyAsync(cancellationToken));
        Assert.False(await assertContext.ProjectSkillRelations.AnyAsync(cancellationToken));
        Assert.False(await assertContext.ProjectConnectionRelations.AnyAsync(cancellationToken));
    }

    [Fact]
    public async Task UpdateAsync_NullCapabilityArguments_PreservesExistingRelations()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var scope = await ProjectAppServiceTestScope.CreateAsync(cancellationToken);
        var created = await scope.Service.CreateAsync(
            CreateProject("Project A"),
            [scope.FirstMcpToolServerId],
            [scope.FirstSkillId],
            [scope.FirstConnectionId]
        );

        var updated = await scope.Service.UpdateAsync(
            created!.Id,
            project => project.Description = "Updated",
            null,
            null,
            null
        );

        Assert.NotNull(updated);
        await using var assertContext = scope.CreateDbContext();
        Assert.Equal(
            scope.FirstMcpToolServerId,
            await assertContext
                .ProjectMcpToolServers.Select(relation => relation.McpToolServerId)
                .SingleAsync(cancellationToken)
        );
        Assert.Equal(
            scope.FirstSkillId,
            await assertContext
                .ProjectSkillRelations.Select(relation => relation.SkillId)
                .SingleAsync(cancellationToken)
        );
        Assert.Equal(
            scope.FirstConnectionId,
            await assertContext
                .ProjectConnectionRelations.Select(relation => relation.ConnectionId)
                .SingleAsync(cancellationToken)
        );
    }

    [Fact]
    public async Task UpdateAsync_WhenRelationIdsAreUnchanged_KeepsExistingRelations()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var scope = await ProjectAppServiceTestScope.CreateAsync(cancellationToken);
        var created = await scope.Service.CreateAsync(
            CreateProject("Project A"),
            [scope.FirstMcpToolServerId],
            [scope.FirstSkillId],
            [scope.FirstConnectionId]
        );

        var updated = await scope.Service.UpdateAsync(
            created!.Id,
            project => project.Description = "Updated",
            [scope.FirstMcpToolServerId],
            [scope.FirstSkillId],
            [scope.FirstConnectionId]
        );

        Assert.NotNull(updated);
        AssertProjectRelations(updated, scope.FirstMcpToolServerId, scope.FirstSkillId, scope.FirstConnectionId);
    }

    [Fact]
    public async Task ListAndGetAsync_WhenProjectHasRelations_ReturnEagerLoadedRelations()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var scope = await ProjectAppServiceTestScope.CreateAsync(cancellationToken);
        var created = await scope.Service.CreateAsync(
            CreateProject("Project A"),
            [scope.FirstMcpToolServerId],
            [scope.FirstSkillId],
            [scope.FirstConnectionId]
        );

        var listed = Assert.Single(await scope.Service.ListAsync());
        var fetched = await scope.Service.GetAsync(created!.Id);

        AssertProjectRelations(listed, scope.FirstMcpToolServerId, scope.FirstSkillId, scope.FirstConnectionId);
        Assert.NotNull(fetched);
        AssertProjectRelations(fetched, scope.FirstMcpToolServerId, scope.FirstSkillId, scope.FirstConnectionId);
    }

    [Fact]
    public async Task UserScopedRelations_ForeignUserCannotViewProjectAndOwnerUpdatePreservesForeignRows()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var scope = await ProjectAppServiceTestScope.CreateAsync(cancellationToken);
        var project = await scope.Service.CreateAsync(
            CreateProject("Shared project"),
            null,
            null,
            [scope.FirstConnectionId]
        );
        var foreignConnectionId = Guid.CreateVersion7();
        await using (var seedContext = scope.CreateDbContext())
        {
            using var foreignUserScope = UserInfoUtil.Push(
                new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "other-user")], "Test"))
            );
            seedContext.Connections.Add(
                new Connection
                {
                    Id = foreignConnectionId,
                    PluginId = "github",
                    ConnectorId = "github-cloud",
                    AuthSchemeId = "oauth",
                    DisplayName = "Foreign GitHub",
                    Alias = "foreign-github",
                    CreateBy = "other-user",
                }
            );
            seedContext.ProjectConnectionRelations.Add(
                new ProjectConnectionRelation { ProjectId = project!.Id, ConnectionId = foreignConnectionId }
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        var ownView = await scope.Service.GetForCurrentUserAsync(project!.Id);
        scope.UserInfo.UserId = "other-user";
        var foreignView = await scope.Service.GetForCurrentUserAsync(project.Id);
        scope.UserInfo.UserId = "tester";
        await scope.Service.UpdateAsync(
            project.Id,
            item => item.Description = "Updated",
            null,
            null,
            [scope.SecondConnectionId]
        );

        Assert.NotNull(ownView);
        Assert.Equal(scope.FirstConnectionId, Assert.Single(ownView.ProjectConnectionRelations).ConnectionId);
        Assert.Null(foreignView);
        await using var assertContext = scope.CreateDbContext();
        using var systemScope = UserInfoUtil.PushSystemScope();
        Assert.Equal(
            new[] { foreignConnectionId, scope.SecondConnectionId }.OrderBy(id => id),
            (
                await assertContext
                    .ProjectConnectionRelations.Select(relation => relation.ConnectionId)
                    .ToListAsync(cancellationToken)
            ).OrderBy(id => id)
        );
    }

    [Fact]
    public async Task DeleteAsync_WhenProjectHasRelations_CascadeDeletesRelationsAndPreservesUsage()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var scope = await ProjectAppServiceTestScope.CreateAsync(cancellationToken);
        var created = await scope.Service.CreateAsync(
            CreateProject("Project A"),
            [scope.FirstMcpToolServerId],
            [scope.FirstSkillId],
            [scope.FirstConnectionId]
        );
        await using (var usageContext = scope.CreateDbContext())
        {
            usageContext.AgentUsages.Add(
                new AgentUsage
                {
                    Id = Guid.CreateVersion7(),
                    ProjectId = created!.Id,
                    ContextId = "context-1",
                    AgentName = "planner",
                    UserId = "tester",
                    RecordedAt = TimeProvider.System.GetUtcNow(),
                    TotalTokenCount = 10,
                }
            );
            await usageContext.SaveChangesAsync(cancellationToken);
        }

        var deleted = await scope.Service.DeleteAsync(created.Id);

        Assert.True(deleted);
        await using var assertContext = scope.CreateDbContext();
        Assert.False(await assertContext.ProjectMcpToolServers.AnyAsync(cancellationToken));
        Assert.False(await assertContext.ProjectSkillRelations.AnyAsync(cancellationToken));
        Assert.False(await assertContext.ProjectConnectionRelations.AnyAsync(cancellationToken));
        Assert.Equal(
            created.Id,
            Assert.Single(await assertContext.AgentUsages.ToListAsync(cancellationToken)).ProjectId
        );
    }

    [Fact]
    public async Task DeleteAsync_WhenDeletionCoordinatorRejects_DoesNotInvalidateFileSystemCache()
    {
        // Arrange
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(TestContext.Current.CancellationToken);
        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(connection)
            .AddInterceptors(
                new EntityCreatorInterceptor(new TestAuditUserIdProvider(), TimeProvider.System),
                new EntityModifierInterceptor(new TestAuditUserIdProvider(), TimeProvider.System)
            )
            .UseSnakeCaseNamingConvention()
            .Options;
        await using var dbContext = new AgwDbContext(options);
        await dbContext.Database.EnsureCreatedAsync(TestContext.Current.CancellationToken);
        var cache = new RecordingFileSystemCacheInvalidator();
        var service = CreateService(
            dbContext,
            fileSystemCache: cache,
            deletionCoordinator: new RejectingProjectDeletionCoordinator()
        );
        var project = await service.CreateAsync(CreateProject("Project A"), null, null, null);

        // Act
        var deleted = await service.DeleteAsync(project!.Id);

        // Assert
        Assert.False(deleted);
        Assert.Empty(cache.InvalidatedProjectIds);
        Assert.NotNull(await service.GetForCurrentUserAsync(project.Id));
    }

    [Fact]
    public async Task DeleteAsync_AfterOwnershipVerified_ProviderReturnsNoOwner()
    {
        // Arrange
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var scope = await ProjectAppServiceTestScope.CreateAsync(cancellationToken);
        var created = (await scope.Service.CreateAsync(CreateProject("Project A"), null, null, null))!;
        IProjectFileSystemConfigurationProvider provider = new ProjectFileSystemConfigurationProvider(
            scope.Service,
            scope.UserInfo,
            scope.OwnershipCache
        );
        Assert.Equal(scope.UserInfo.UserId, await provider.GetOwnerUserIdAsync(created.Id, cancellationToken));

        // Act
        var deleted = await scope.Service.DeleteAsync(created.Id);

        // Assert
        Assert.True(deleted);
        Assert.Null(await provider.GetOwnerUserIdAsync(created.Id, cancellationToken));
    }

    [Fact]
    public async Task CreateAsync_WhenWorkspaceDoesNotExist_CreatesWorkspaceDirectory()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        var tempRoot = CreateScratchRoot("missing-workspace");
        var workspace = Path.Combine(tempRoot, "workspace");

        try
        {
            await using var connection = new SqliteConnection("Data Source=:memory:");
            await connection.OpenAsync(cancellationToken);

            var options = new DbContextOptionsBuilder<AgwDbContext>()
                .UseSqlite(connection)
                .AddInterceptors(
                    new EntityCreatorInterceptor(new TestAuditUserIdProvider(), TimeProvider.System),
                    new EntityModifierInterceptor(new TestAuditUserIdProvider(), TimeProvider.System)
                )
                .UseSnakeCaseNamingConvention()
                .Options;

            await using (var setupContext = new AgwDbContext(options))
            {
                await setupContext.Database.EnsureCreatedAsync(cancellationToken);
            }

            await using var dbContext = new AgwDbContext(options);
            var service = CreateService(dbContext);

            var created = await service.CreateAsync(
                new Project
                {
                    Name = "Project A",
                    Type = ProjectType.UserDefined,
                    Workspace = workspace,
                },
                null,
                null,
                null
            );

            Assert.NotNull(created);
            Assert.True(Directory.Exists(workspace));
        }
        finally
        {
            if (Directory.Exists(tempRoot))
            {
                Directory.Delete(tempRoot, recursive: true);
            }
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task CreateAsync_BlankWorkspace_PersistsAndCreatesConfiguredDefault(bool isolationEnabled)
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        var root = CreateScratchRoot("project-default-workspace");
        var home = Path.Combine(root, "home");
        var paths = AgwDataPaths.Resolve(Path.Combine(root, "data"), home);
        try
        {
            await using var connection = new SqliteConnection("Data Source=:memory:");
            await connection.OpenAsync(cancellationToken);
            var options = new DbContextOptionsBuilder<AgwDbContext>()
                .UseSqlite(connection)
                .AddInterceptors(
                    new EntityCreatorInterceptor(new TestAuditUserIdProvider(), TimeProvider.System),
                    new EntityModifierInterceptor(new TestAuditUserIdProvider(), TimeProvider.System)
                )
                .UseSnakeCaseNamingConvention()
                .Options;
            await using var context = new AgwDbContext(options);
            await context.Database.EnsureCreatedAsync(cancellationToken);
            var service = CreateService(
                context,
                workspaceOptions: new ProjectWorkspaceOptions { IsolationEnabled = isolationEnabled },
                dataPaths: paths
            );

            var created = await service.CreateAsync(
                new Project
                {
                    Name = "Demo Project: Alpha?",
                    Type = ProjectType.UserDefined,
                    Workspace = "  ",
                },
                null,
                null,
                null
            );

            Assert.NotNull(created);
            var expectedWorkspace = isolationEnabled
                ? Path.Combine(home, ".agw", "projects", created.Id.ToString("N"))
                : Path.Combine(home, ".agw", "Demo_Project_Alpha");
            Assert.Equal(Path.GetFullPath(expectedWorkspace), created.Workspace);
            Assert.True(Path.IsPathFullyQualified(created.Workspace!));
            Assert.True(Directory.Exists(expectedWorkspace));
            Assert.Equal(
                expectedWorkspace,
                await context
                    .Projects.Where(project => project.Id == created.Id)
                    .Select(project => project.Workspace)
                    .SingleAsync(cancellationToken)
            );
        }
        finally
        {
            if (Directory.Exists(root))
                Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public async Task CreateAndUpdateAsync_DefaultProject_PreservesProtectionAndPersistsAudit()
    {
        // Arrange
        var cancellationToken = TestContext.Current.CancellationToken;
        var root = Path.Combine(Path.GetTempPath(), $"agw-project-audit-{Guid.CreateVersion7():N}");
        var createdAt = new DateTimeOffset(2026, 9, 5, 1, 0, 0, TimeSpan.Zero);
        var clock = new TestTimeProvider(createdAt);
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(connection)
            .AddInterceptors(
                new EntityCreatorInterceptor(new TestAuditUserIdProvider(), clock),
                new EntityModifierInterceptor(new TestAuditUserIdProvider(), clock)
            )
            .Options;
        try
        {
            await using var context = new AgwDbContext(options);
            await context.Database.EnsureCreatedAsync(cancellationToken);
            var service = CreateService(context);

            // Act
            var project = await service.CreateAsync(
                new Project
                {
                    Name = "default-built-in",
                    Type = ProjectType.DefaultBuiltIn,
                    Workspace = root,
                },
                null,
                null,
                null
            );

            // Assert
            Assert.NotNull(project);
            Assert.Equal("tester", project.CreateBy);
            Assert.Equal(createdAt, project.CreateTime);
            for (var update = 1; update <= 2; update++)
            {
                context.ChangeTracker.Clear();
                var updatedAt = createdAt.AddMinutes(update);
                clock.SetUtcNow(updatedAt);
                var updated = await service.UpdateAsync(
                    project.Id,
                    current => current.Description = "updated",
                    null,
                    null,
                    null
                );
                Assert.NotNull(updated);
                Assert.Equal("tester", updated.CreateBy);
                Assert.Equal(createdAt, updated.CreateTime);
                Assert.Equal("tester", updated.UpdateBy);
                Assert.Equal(updatedAt, updated.UpdateTime);
            }

            Assert.Null(await service.UpdateAsync(project.Id, current => current.Name = "renamed", null, null, null));
            Assert.Null(
                await service.UpdateAsync(
                    project.Id,
                    current => current.Type = ProjectType.UserDefined,
                    null,
                    null,
                    null
                )
            );
            Assert.False(await service.DeleteAsync(project.Id));
            context.ChangeTracker.Clear();
            var persisted = await context.Projects.SingleAsync(cancellationToken);
            Assert.Equal("default-built-in", persisted.Name);
            Assert.Equal(ProjectType.DefaultBuiltIn, persisted.Type);
            Assert.Equal(root, persisted.Workspace);
        }
        finally
        {
            if (Directory.Exists(root))
                Directory.Delete(root, recursive: true);
        }
    }

    private static ProjectAppService CreateService(
        AgwDbContext dbContext,
        TestUserInfoService? userInfo = null,
        IProjectFileSystemCacheInvalidator? fileSystemCache = null,
        IProjectDeletionCoordinator? deletionCoordinator = null,
        ProjectWorkspaceOptions? workspaceOptions = null,
        AgwDataPaths? dataPaths = null,
        ProjectOwnershipCache? ownershipCache = null
    )
    {
        userInfo ??= new TestUserInfoService();
        workspaceOptions ??= new ProjectWorkspaceOptions();
        dataPaths ??= AgwDataPaths.Resolve(
            Path.Combine(AppContext.BaseDirectory, ".scratch", "project-app-service-data"),
            Path.Combine(AppContext.BaseDirectory, ".scratch", "project-app-service-home")
        );
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(
                new Dictionary<string, string?>
                {
                    [$"{ProjectWorkspaceOptions.SectionName}:IsolationEnabled"] =
                        workspaceOptions.IsolationEnabled.ToString(),
                }
            )
            .Build();
        var services = new ServiceCollection();
        services.AddSingleton(dataPaths);
        services.AddFiles(configuration);
        services.AddProjects(configuration);
        using var provider = services.BuildServiceProvider();
        var workspaceAccess = provider.GetRequiredService<IProjectWorkspaceAccess>();

        return new ProjectAppService(
            dbContext,
            new ProjectResourceBindingDomainService(
                new TestAgentCatalogFacade(new EfRepository<McpServer>(dbContext)),
                new SkillReferenceFacade(dbContext, userInfo),
                new ConnectionReferenceFacade(dbContext, userInfo)
            ),
            deletionCoordinator ?? TestProjectPersistence.CreateDeletionCoordinator(dbContext),
            new ProjectResolver(dbContext, userInfo),
            userInfo,
            dataPaths,
            workspaceAccess,
            ownershipCache ?? TestProjectOwnershipCache.Create(TimeProvider.System),
            fileSystemCache
        );
    }

    private static Project CreateProject(string name) =>
        new()
        {
            Name = name,
            Type = ProjectType.UserDefined,
            Workspace = Path.GetTempPath(),
        };

    private static string CreateScratchRoot(string name) =>
        Directory
            .CreateDirectory(
                Path.Combine(AppContext.BaseDirectory, ".scratch", name, Guid.CreateVersion7().ToString("N"))
            )
            .FullName;

    private static void AssertProjectRelations(Project project, Guid mcpToolServerId, Guid skillId, Guid connectionId)
    {
        Assert.Equal(mcpToolServerId, Assert.Single(project.ProjectMcpToolServers).McpToolServerId);
        Assert.Equal(skillId, Assert.Single(project.ProjectSkillRelations).SkillId);
        Assert.Equal(connectionId, Assert.Single(project.ProjectConnectionRelations).ConnectionId);
    }

    private sealed class RecordingFileSystemCacheInvalidator : IProjectFileSystemCacheInvalidator
    {
        public List<Guid> InvalidatedProjectIds { get; } = [];

        public void Invalidate(Guid projectId) => InvalidatedProjectIds.Add(projectId);
    }

    private sealed class RejectingProjectDeletionCoordinator : IProjectDeletionCoordinator
    {
        public Task<bool> ClearConversationRecordsAsync(
            ProjectConversationDeletionTarget target,
            CancellationToken cancellationToken = default
        ) => Task.FromResult(false);

        public Task<bool> DeleteConversationAsync(
            ProjectConversationDeletionTarget target,
            CancellationToken cancellationToken = default
        ) => Task.FromResult(false);

        public Task<bool> DeleteAllConversationsAsync(
            ProjectDeletionTarget target,
            CancellationToken cancellationToken = default
        ) => Task.FromResult(false);

        public Task<bool> DeleteProjectAsync(
            ProjectDeletionTarget target,
            CancellationToken cancellationToken = default
        ) => Task.FromResult(false);
    }

    private sealed class ProjectAppServiceTestScope : IAsyncDisposable
    {
        private readonly SqliteConnection _connection;
        private readonly DbContextOptions<AgwDbContext> _options;
        private readonly AgwDbContext _dbContext;

        private ProjectAppServiceTestScope(
            SqliteConnection connection,
            DbContextOptions<AgwDbContext> options,
            AgwDbContext dbContext
        )
        {
            _connection = connection;
            _options = options;
            _dbContext = dbContext;
            UserInfo = new TestUserInfoService();
            OwnershipCache = TestProjectOwnershipCache.Create(TimeProvider.System);
            Service = CreateService(dbContext, UserInfo, ownershipCache: OwnershipCache);
        }

        public ProjectAppService Service { get; }
        public TestUserInfoService UserInfo { get; }
        public ProjectOwnershipCache OwnershipCache { get; }
        public Guid FirstMcpToolServerId { get; } = Guid.CreateVersion7();
        public Guid SecondMcpToolServerId { get; } = Guid.CreateVersion7();
        public Guid FirstSkillId { get; } = Guid.CreateVersion7();
        public Guid SecondSkillId { get; } = Guid.CreateVersion7();
        public Guid FirstConnectionId { get; } = Guid.CreateVersion7();
        public Guid SecondConnectionId { get; } = Guid.CreateVersion7();

        public static async Task<ProjectAppServiceTestScope> CreateAsync(CancellationToken cancellationToken)
        {
            var connection = new SqliteConnection("Data Source=:memory:;Foreign Keys=True");
            await connection.OpenAsync(cancellationToken);
            var options = new DbContextOptionsBuilder<AgwDbContext>()
                .UseSqlite(connection)
                .AddInterceptors(
                    new EntityCreatorInterceptor(new TestAuditUserIdProvider(), TimeProvider.System),
                    new EntityModifierInterceptor(new TestAuditUserIdProvider(), TimeProvider.System)
                )
                .UseSnakeCaseNamingConvention()
                .Options;
            var dbContext = new AgwDbContext(options);
            await dbContext.Database.EnsureCreatedAsync(cancellationToken);
            var scope = new ProjectAppServiceTestScope(connection, options, dbContext);
            dbContext.McpToolServers.AddRange(
                new McpServer
                {
                    Id = scope.FirstMcpToolServerId,
                    Name = "MCP 1",
                    CreateBy = "tester",
                },
                new McpServer
                {
                    Id = scope.SecondMcpToolServerId,
                    Name = "MCP 2",
                    CreateBy = "tester",
                }
            );
            dbContext.Skills.AddRange(
                new Skill
                {
                    Id = scope.FirstSkillId,
                    Name = "skill-1",
                    Description = "Skill 1",
                    ContentPath = "/skills/1",
                    Kind = SkillKind.Local,
                    CreateBy = "tester",
                },
                new Skill
                {
                    Id = scope.SecondSkillId,
                    Name = "skill-2",
                    Description = "Skill 2",
                    ContentPath = "/skills/2",
                    Kind = SkillKind.Local,
                    CreateBy = "tester",
                }
            );
            dbContext.Connections.AddRange(
                new Connection
                {
                    Id = scope.FirstConnectionId,
                    PluginId = "github",
                    ConnectorId = "github-cloud",
                    AuthSchemeId = "oauth",
                    DisplayName = "Work GitHub",
                    Alias = "work-github",
                    CreateBy = "tester",
                },
                new Connection
                {
                    Id = scope.SecondConnectionId,
                    PluginId = "github",
                    ConnectorId = "github-cloud",
                    AuthSchemeId = "oauth",
                    DisplayName = "Personal GitHub",
                    Alias = "personal-github",
                    CreateBy = "tester",
                }
            );
            await dbContext.SaveChangesAsync(cancellationToken);
            return scope;
        }

        public AgwDbContext CreateDbContext() => new(_options);

        public async ValueTask DisposeAsync()
        {
            await _dbContext.DisposeAsync();
            await _connection.DisposeAsync();
        }
    }
}
