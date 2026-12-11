using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Xunit;

namespace Agw.Architecture.Tests;

public sealed partial class BackendArchitectureTests
{
    [Fact]
    public void PersistenceOwnership_ContainsEveryTableEntityExactlyOnce()
    {
        // Arrange
        var entitiesRoot = Path.Combine(GetServerRoot(), "Agw.Data", "Entities");

        // Act
        var tableEntities = Directory
            .EnumerateFiles(entitiesRoot, "*.cs", SearchOption.AllDirectories)
            .Select(File.ReadAllText)
            .Where(source => source.Contains("[Table(", StringComparison.Ordinal))
            .Select(source => TableEntityClassRegex().Match(source))
            .Where(static match => match.Success)
            .Select(match => match.Groups["entity"].Value)
            .OrderBy(static entity => entity, StringComparer.Ordinal)
            .ToArray();

        // Assert
        Assert.Equal(EntityOwners.Keys.OrderBy(static entity => entity, StringComparer.Ordinal), tableEntities);
    }

    [Fact]
    public void ModuleDbContextInterfaces_DbSetsMatchPersistenceOwnership()
    {
        // Arrange
        var serverRoot = GetServerRoot();
        var sourceFiles = GetSourceFiles(serverRoot).ToArray();

        foreach (var (contextType, owner) in ModuleDbContextOwners)
        {
            // Act
            var contextSource = Assert.Single(
                sourceFiles,
                path => File.ReadAllText(path).Contains($"interface {contextType}", StringComparison.Ordinal)
            );
            var actualEntities = ModuleDbSetRegex()
                .Matches(File.ReadAllText(contextSource))
                .Select(match => match.Groups["entity"].Value)
                .OrderBy(static entity => entity, StringComparer.Ordinal)
                .ToArray();
            var expectedEntities = EntityOwners
                .Where(pair => pair.Value == owner)
                .Select(static pair => pair.Key)
                .OrderBy(static entity => entity, StringComparer.Ordinal)
                .ToArray();

            // Assert
            Assert.Equal(owner, GetOwningModule(serverRoot, contextSource));
            Assert.Equal(expectedEntities, actualEntities);
        }
    }

    [Fact]
    public void EventsDbContextInterface_DeclaresOnlyDbSetProperties()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        var eventsRoot = Path.Combine(GetServerRoot(), "Agw.Events", "Application", "Persistence");
        var source = File.ReadAllText(Path.Combine(eventsRoot, "IEventsDbContext.cs"));
        var context = CSharpSyntaxTree
            .ParseText(source, cancellationToken: cancellationToken)
            .GetRoot(cancellationToken)
            .DescendantNodes()
            .OfType<InterfaceDeclarationSyntax>()
            .Single(declaration => declaration.Identifier.ValueText == "IEventsDbContext");

        Assert.All(
            context.Members,
            member =>
            {
                var property = Assert.IsType<PropertyDeclarationSyntax>(member);
                var type = Assert.IsType<GenericNameSyntax>(property.Type);
                Assert.Equal("DbSet", type.Identifier.ValueText);
            }
        );
    }

    [Fact]
    public void ModuleSource_DoesNotReferenceForeignModuleDbContextInterfaces()
    {
        // Arrange
        var serverRoot = GetServerRoot();

        // Act
        var violations = GetSourceFiles(serverRoot)
            .SelectMany(path =>
            {
                var project = GetOwningModule(serverRoot, path);
                return ModuleDbContextReferenceRegex()
                    .Matches(File.ReadAllText(path))
                    .Select(match => match.Groups["context"].Value)
                    .Distinct(StringComparer.Ordinal)
                    .Where(context => project != "Agw.Infrastructure" && ModuleDbContextOwners[context] != project)
                    .Select(context =>
                        $"{NormalizePath(Path.GetRelativePath(serverRoot, path))}: {project} references {context} owned by {ModuleDbContextOwners[context]}"
                    );
            })
            .OrderBy(static violation => violation, StringComparer.Ordinal)
            .ToArray();

        // Assert
        Assert.Empty(violations);
    }

    [Fact]
    public void OnlyAgwDbContext_ImplementsMultipleModuleDbContextInterfaces()
    {
        // Arrange
        var serverRoot = GetServerRoot();

        // Act
        var implementations = GetSourceFiles(serverRoot)
            .Select(path => new { Path = path, Match = ClassBaseListRegex().Match(File.ReadAllText(path)) })
            .Where(static item => item.Match.Success)
            .Select(item => new
            {
                item.Path,
                Count = ModuleDbContextReferenceRegex()
                    .Matches(item.Match.Groups["bases"].Value)
                    .Select(match => match.Groups["context"].Value)
                    .Distinct(StringComparer.Ordinal)
                    .Count(),
            })
            .Where(static item => item.Count > 1)
            .Select(item => NormalizePath(Path.GetRelativePath(serverRoot, item.Path)))
            .OrderBy(static path => path, StringComparer.Ordinal)
            .ToArray();

        // Assert
        Assert.Equal(["Agw.Infrastructure/Data/AgwDbContext.cs"], implementations);
    }

    [Fact]
    public void ContractsProjects_DoNotReferencePersistenceInterfacesOrTypes()
    {
        // Arrange
        var serverRoot = GetServerRoot();
        var contractProjects = Directory
            .EnumerateDirectories(serverRoot, "*.Contracts", SearchOption.TopDirectoryOnly)
            .ToArray();

        // Act
        var violations = contractProjects
            .SelectMany(project => GetSourceFiles(project))
            .SelectMany(path => FindMatches(serverRoot, path, ForbiddenContractsPersistenceRegex()))
            .OrderBy(static violation => violation, StringComparer.Ordinal)
            .ToArray();

        // Assert
        Assert.Empty(violations);
    }

    [Fact]
    public void ModuleSource_RawPersistenceAccessMatchesExactInventory()
    {
        // Arrange
        var serverRoot = GetServerRoot();
        var sources = RawPersistenceProjects
            .SelectMany(module => GetSourceFiles(Path.Combine(serverRoot, module)))
            .ToDictionary(path => NormalizePath(Path.GetRelativePath(serverRoot, path)), File.ReadAllText);

        // Act
        var violations = FindRawPersistenceViolations(sources, RawPersistenceAccessInventory);

        // Assert
        Assert.Empty(violations);
    }

    private static string[] FindRawPersistenceViolations(
        IReadOnlyDictionary<string, string> sources,
        IReadOnlyDictionary<string, (int DbContext, int Repository)> expected
    )
    {
        var actual = sources
            .Where(pair => ShouldScanRawPersistenceSource(pair.Key, pair.Value))
            .ToDictionary(pair => pair.Key, pair => CountRawPersistenceAccess(pair.Value), StringComparer.Ordinal)
            .Where(pair => pair.Value != (0, 0))
            .ToDictionary(pair => pair.Key, pair => pair.Value, StringComparer.Ordinal);
        var violations = actual
            .Keys.Union(expected.Keys, StringComparer.Ordinal)
            .Where(path => !actual.ContainsKey(path) || !expected.ContainsKey(path) || actual[path] != expected[path])
            .Select(path =>
                $"{path}: expected {expected.GetValueOrDefault(path)}, actual {actual.GetValueOrDefault(path)}. Update the exact inventory when repaying persistence debt."
            )
            .ToList();

        foreach (var (path, source) in sources.Where(pair => ShouldScanRawPersistenceSource(pair.Key, pair.Value)))
        {
            foreach (Match alias in PersistenceTypeAliasRegex().Matches(source))
            {
                if (RawPersistenceAccessRegex().IsMatch(alias.Groups["target"].Value))
                {
                    violations.Add(
                        $"{path}: raw persistence alias '{alias.Groups["alias"].Value}' hides the concrete dependency."
                    );
                }
            }
        }

        return violations.Order(StringComparer.Ordinal).ToArray();
    }

    private static (int DbContext, int Repository) CountRawPersistenceAccess(string source)
    {
        var matches = RawPersistenceAccessRegex().Matches(source);
        return (
            matches.Count(match => match.Groups["context"].Success),
            matches.Count(match => match.Groups["repository"].Success)
        );
    }

    private static bool ShouldScanRawPersistenceSource(string path, string source) =>
        !HasPathSegment(path, "bin")
        && !HasPathSegment(path, "obj")
        && !path.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase)
        && !path.EndsWith(".g.i.cs", StringComparison.OrdinalIgnoreCase)
        && !path.EndsWith(".generated.cs", StringComparison.OrdinalIgnoreCase)
        && !source.Contains("<auto-generated", StringComparison.OrdinalIgnoreCase);

    [Fact]
    public void UserScopeFilter_Bypass_IsRestrictedToApprovedInfrastructurePaths()
    {
        var serverRoot = GetServerRoot();
        var allowed = new HashSet<string>(
            [
                "Agw.Infrastructure/Auth/EfApiTokenCredentialReader.cs",
                // Verified OIDC identities and proof-bound desktop grants cross the auth boundary.
                "Agw.Infrastructure/Auth/EfOidcIdentityStore.cs",
                "Agw.Infrastructure/Settings/EfSettingsPersistence.cs",
                "Agw.Infrastructure/Projects/ProjectDeletionCoordinator.cs",
                "Agw.Infrastructure/Projects/ProjectOwnershipQueries.cs",
                "Agw.Infrastructure/Agents/ExecutionTraceWriter.cs",
                "Agw.Infrastructure/Agents/AgentDeletionCoordinator.cs",
                "Agw.Infrastructure/Agents/BackgroundExecutionPersistence.cs",
                "Agw.Infrastructure/Agents/BackgroundExecutionCompletionTransaction.cs",
                "Agw.Infrastructure/Events/EventRecordRecovery.cs",
                "Agw.Infrastructure/Events/EventWebhookSourceLookup.cs",
                "Agw.Infrastructure/Notifications/NotificationDispatchStore.cs",
                "Agw.Extensions.Sdk.EntityFrameworkCore/ExtensionDbContext.cs",
                "Agw.Infrastructure/Data/UserScopeModelBuilderExtensions.cs",
            ],
            StringComparer.Ordinal
        );

        var violations = GetSourceFiles(serverRoot)
            .Where(path => UsesUserScopeBypass(File.ReadAllText(path)))
            .Select(path => NormalizePath(Path.GetRelativePath(serverRoot, path)))
            .Where(path => !allowed.Contains(path))
            .OrderBy(static path => path, StringComparer.Ordinal)
            .ToArray();

        Assert.Empty(violations);
    }

    [Theory]
    [InlineData("context.Records.IgnoreQueryFilters().ToList();", true)]
    [InlineData("context.Records.IgnoreUserScope().ToList();", true)]
    [InlineData("nameof(EntityFrameworkQueryableExtensions.IgnoreQueryFilters)", false)]
    [InlineData("// IgnoreQueryFilters\nvar name = \"IgnoreUserScope\";", false)]
    public void UsesUserScopeBypass_ParsedSource_DetectsCalls(string source, bool expected) =>
        Assert.Equal(expected, UsesUserScopeBypass(source));

    private static bool UsesUserScopeBypass(string source) =>
        CSharpSyntaxTree
            .ParseText(source)
            .GetRoot()
            .DescendantNodes()
            .OfType<InvocationExpressionSyntax>()
            .Any(invocation =>
                (
                    invocation.Expression switch
                    {
                        MemberAccessExpressionSyntax member => member.Name.Identifier.ValueText,
                        SimpleNameSyntax name => name.Identifier.ValueText,
                        _ => null,
                    }
                )
                    is "IgnoreUserScope"
                        or "IgnoreQueryFilters"
            );

    [Fact]
    public void UserScopeSystemScope_Usage_IsRestrictedToTrustedSchedulers()
    {
        var serverRoot = GetServerRoot();
        var allowed = new HashSet<string>(
            [
                "Agw.Agents.Execution/Runtimes/Durable/DistributedExecutionWorker.cs",
                "Agw.Agents.Execution/Runtimes/Durable/DurableExecutionCoordinator.cs",
                "Agw.Agents.Execution/Persistence/Durable/DurableExecutionStore.cs",
                "Agw.Auth/Contracts/UserInfoUtil.cs",
                "Agw.Infrastructure/Data/DbSeeder.cs",
                "Agw.Infrastructure/Auth/SettingsServerAuthStatePersistence.cs",
                "Agw.Infrastructure/Agents/DurableExecutionScopeMaintenance.cs",
                "Agw.Events/Infrastructure/Sources/EventSourceScanService.cs",
                "Agw.Events/Infrastructure/Dispatch/EventDispatcher.cs",
                "Agw.Events/Infrastructure/Delivery/EventDeliveryProcessor.cs",
                "Agw.Events/Infrastructure/Scheduling/EventScheduleHostedService.cs",
            ],
            StringComparer.Ordinal
        );

        var violations = GetSourceFiles(serverRoot)
            .Where(path => File.ReadAllText(path).Contains("PushSystemScope", StringComparison.Ordinal))
            .Select(path => NormalizePath(Path.GetRelativePath(serverRoot, path)))
            .Where(path => !allowed.Contains(path))
            .OrderBy(static path => path, StringComparer.Ordinal)
            .ToArray();

        Assert.Empty(violations);
    }

    [Fact]
    public void UserOwnedApplicationAndProtocolCode_IsFailClosed()
    {
        var serverRoot = GetServerRoot();
        var violations = GetSourceFiles(serverRoot)
            .Where(path => IsUserOwnedApplicationOrProtocolPath(serverRoot, path))
            .SelectMany(path =>
            {
                var source = File.ReadAllText(path);
                return FailOpenUserScopeRegex()
                    .Matches(source)
                    .Select(_ => NormalizePath(Path.GetRelativePath(serverRoot, path)));
            })
            .Distinct(StringComparer.Ordinal)
            .OrderBy(static path => path, StringComparer.Ordinal)
            .ToArray();

        Assert.Empty(violations);
    }

    [Fact]
    public void UserOwnedApplicationServices_RequireCurrentUserDependency()
    {
        var serverRoot = GetServerRoot();
        var violations = GetSourceFiles(serverRoot)
            .Where(path => IsUserOwnedApplicationOrProtocolPath(serverRoot, path))
            .Where(path => OptionalCurrentUserRegex().IsMatch(File.ReadAllText(path)))
            .Select(path => NormalizePath(Path.GetRelativePath(serverRoot, path)))
            .OrderBy(static path => path, StringComparer.Ordinal)
            .ToArray();

        Assert.Empty(violations);
    }

    [Fact]
    public void UserOwnedExecutionCode_DoesNotFallBackToUnscopedOrAdministratorOwner()
    {
        var serverRoot = GetServerRoot();
        var executionRoot = Path.Combine(serverRoot, "Agw.Agents.Execution");
        var violations = GetSourceFiles(executionRoot)
            .Where(path => ExecutionOwnerFallbackRegex().IsMatch(File.ReadAllText(path)))
            .Select(path => NormalizePath(Path.GetRelativePath(serverRoot, path)))
            .OrderBy(static path => path, StringComparer.Ordinal)
            .ToArray();

        Assert.Empty(violations);
    }

    private static bool IsUserOwnedApplicationOrProtocolPath(string serverRoot, string path)
    {
        var relativePath = NormalizePath(Path.GetRelativePath(serverRoot, path));
        return relativePath.StartsWith("Agw.A2A/", StringComparison.Ordinal)
            || relativePath.StartsWith("Agw.Tools/", StringComparison.Ordinal)
            || relativePath.StartsWith("Agw.Agents/Definitions/", StringComparison.Ordinal)
            || relativePath.Contains("/Application/", StringComparison.Ordinal)
            || relativePath.Contains("/Controllers/", StringComparison.Ordinal)
            || relativePath.Contains("/Api/", StringComparison.Ordinal);
    }

    private static readonly IReadOnlyDictionary<string, string> ModuleDbContextOwners = new Dictionary<string, string>(
        StringComparer.Ordinal
    )
    {
        ["IAgentsDbContext"] = "Agw.Agents",
        ["IAuthDbContext"] = "Agw.Auth",
        ["IEventsDbContext"] = "Agw.Events",
        ["ISettingsDbContext"] = "Agw.Settings",
        ["IIntegrationsDbContext"] = "Agw.Integrations",
        ["INotificationsDbContext"] = "Agw.Notifications",
        ["IProjectsDbContext"] = "Agw.Projects",
        ["IProvidersDbContext"] = "Agw.Providers",
        ["ISkillsDbContext"] = "Agw.Skills",
        ["IToolsDbContext"] = "Agw.Tools",
    };

    private static readonly string[] RawPersistenceProjects =
    [
        "Agw.Agents",
        "Agw.Agents.Execution",
        "Agw.Auth",
        "Agw.Events",
        "Agw.Extensions",
        "Agw.Integrations",
        "Agw.Jobs",
        "Agw.Notifications",
        "Agw.Projects",
        "Agw.Providers",
        "Agw.Setup",
        "Agw.Settings",
        "Agw.Skills",
        "Agw.Tools",
    ];

    // Preserve the original lexical counting rules, including comments, so a scanner change cannot claim debt repayment.
    // Values are (concrete context, generic repository); repaid files disappear instead of retaining reusable capacity.
    private static readonly IReadOnlyDictionary<string, (int DbContext, int Repository)> RawPersistenceAccessInventory =
        new Dictionary<string, (int DbContext, int Repository)>(StringComparer.Ordinal);

    [GeneratedRegex(@"\[Table\([^\]]+\)\][\s\S]*?\bclass\s+(?<entity>[A-Za-z_][A-Za-z0-9_]*)\b")]
    private static partial Regex TableEntityClassRegex();

    [GeneratedRegex(@"\bDbSet\s*<\s*(?<entity>[A-Za-z_][A-Za-z0-9_]*)\s*>")]
    private static partial Regex ModuleDbSetRegex();

    [GeneratedRegex(
        @"\b(?<context>I(?:Agents|Auth|Events|Integrations|Notifications|Projects|Providers|Settings|Skills|Tools)DbContext)\b"
    )]
    private static partial Regex ModuleDbContextReferenceRegex();

    [GeneratedRegex(@"\bclass\s+[A-Za-z_][A-Za-z0-9_]*\s*:\s*(?<bases>[^\{]+)\{")]
    private static partial Regex ClassBaseListRegex();

    [GeneratedRegex(
        @"\b(?:Microsoft\.EntityFrameworkCore|Agw\.Shared\.Data|IModuleDbContext|I(?:Agents|Auth|Events|Integrations|Notifications|Projects|Providers|Settings|Skills|Tools)DbContext)\b"
    )]
    private static partial Regex ForbiddenContractsPersistenceRegex();

    [GeneratedRegex(@"(?<context>\b(?:AgwDbContext|DbContext)\b)|(?<repository>\bIRepository\s*<)")]
    private static partial Regex RawPersistenceAccessRegex();

    [GeneratedRegex(@"\busing\s+(?<alias>[A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?<target>[^;]+);")]
    private static partial Regex PersistenceTypeAliasRegex();

    [GeneratedRegex(
        @"ownerUserId\s*==\s*null\s*\|\||!UserInfoUtil\.IsContextActive\s*\|\||\?\?\s*Constants\.AdminUserId"
    )]
    private static partial Regex FailOpenUserScopeRegex();

    [GeneratedRegex(@"\b(?:IUserInfoService|ICurrentUser)\?")]
    private static partial Regex OptionalCurrentUserRegex();

    [GeneratedRegex(@"ownerUserId\s*==\s*null\s*\|\||\?\?\s*Constants\.AdminUserId")]
    private static partial Regex ExecutionOwnerFallbackRegex();
}
