using System.Text.Json;
using Agw.Events;
using Agw.Files.Abstracts;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Agw.Tools.Abstractions.Generated;
using Agw.Tools.Generated;
using Agw.Tools.Impl.ContextualTools.Shell;
using Agw.Tools.Impl.ContextualTools.WebSearch;
using Agw.Tools.Impl.ToolBlocks.Todo;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace Agw.Tools.Tests;

public class ToolRegistryServiceTests : IClassFixture<ToolRuntimeFixture>
{
    private readonly ToolRuntimeFixture _extensionRuntime;

    public ToolRegistryServiceTests(ToolRuntimeFixture extensionRuntime)
    {
        _extensionRuntime = extensionRuntime;
    }

    private static ServiceCollection CreateToolServices()
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddHttpClient();
        return services;
    }

    [Fact]
    public void GetCatalog_RegisteredTools_DescribesModelParametersAndSharedMembers()
    {
        using var workspace = ProjectWorkspaceAccessTestServices.Create();
        var services = CreateToolServices();
        services.AddSingleton<IConfiguration>(new ConfigurationBuilder().Build());
        services.AddSingleton(TimeProvider.System);
        services.AddSingleton(workspace.GetRequiredService<IAgwFileSystemResolver>());
        services.AddSingleton(workspace.GetRequiredService<IProjectWorkspaceAccess>());
        using var provider = services.BuildServiceProvider();
        var registry = new ToolRegistryService(
            NullLogger<ToolRegistryService>.Instance,
            provider,
            _extensionRuntime.Catalog,
            discoverAllToolKinds: true
        );
        var catalog = registry.GetCatalog();
        Assert.Equal(2, Assert.Single(catalog, entry => entry.Name == "file_access_read").ToolBlocks.Count);
        Assert.True(Assert.Single(catalog, entry => entry.Name == "ask_user_question").AllowInPlanMode);
        Assert.True(Assert.Single(catalog, entry => entry.Name == "web_search").AllowInPlanMode);
        Assert.False(Assert.Single(catalog, entry => entry.Name == "run_shell").AllowInPlanMode);
        foreach (var item in catalog)
        {
            var detail = registry.GetDetail(item.Name)!;
            Assert.Equal(item.AllowInPlanMode, detail.AllowInPlanMode);
            Assert.True(detail.InputSchema.HasValue, item.Name);
            Assert.True(detail.OutputSchema.HasValue, item.Name);
            Assert.DoesNotContain("cancellationToken", detail.InputSchema.Value.GetRawText());
        }
        var questions = registry.GetDetail("ask_user_question")!.InputSchema!.Value.GetProperty("properties");
        Assert.Equal("questions", Assert.Single(questions.EnumerateObject()).Name);
        Assert.True(
            registry
                .GetDetail("run_shell")!
                .InputSchema!.Value.GetProperty("properties")
                .TryGetProperty("command", out _)
        );
        Assert.Null(registry.GetDetail("missing"));
    }

    [Fact]
    public async Task CreateAIFunction_ProjectScopedDeclaration_RequiresAndBindsProject()
    {
        // Arrange
        using var services = CreateToolServices().BuildServiceProvider();
        var registry = new ToolRegistryService(
            NullLogger<ToolRegistryService>.Instance,
            services,
            _extensionRuntime.Catalog
        );
        registry.RegisterTool(new ProjectScopedTestTool());
        var projectId = Guid.CreateVersion7();

        // Act
        var tool = Assert.IsAssignableFrom<AIFunction>(registry.CreateAIFunction("web_search", projectId));
        var result = await tool.InvokeAsync(new AIFunctionArguments(), TestContext.Current.CancellationToken);
        var error = Assert.Throws<AgwException>(() => registry.CreateAIFunction("web_search"));

        // Assert
        Assert.Equal(projectId.ToString(), result?.ToString());
        Assert.Equal(ErrorCodes.InvalidParam.Code, error.Code);
        Assert.Equal(AgwToolPermission.ReadOnly, AgwToolMetadataBinding.GetMetadata(tool)?.RequiredPermission);
        Assert.Equal(tool.JsonSchema.GetRawText(), registry.GetDetail("web_search")!.InputSchema!.Value.GetRawText());
    }

    private sealed class ProjectScopedTestTool : IProjectScopedAgwTool
    {
        public string Name => "web_search";
        public AgwToolPermission RequiredPermission => AgwToolPermission.ReadOnly;

        public AITool ToAITool(Guid projectId) => AIFunctionFactory.Create(() => projectId.ToString(), Name);
    }

    [Fact]
    public void CreateAIFunction_ForRegisteredParameterObjectTool_ExposesFlattenedParameterSchema()
    {
        var tool = CreateDiffFunction();
        var schemaText = tool.JsonSchema.GetRawText();

        Assert.Contains("before", schemaText);
        Assert.Contains("after", schemaText);
        Assert.DoesNotContain("toolParams", schemaText);
    }

    [Fact]
    public void Catalog_DeclaredPermissions_DerivesConfirmationMetadata()
    {
        // Arrange
        using var serviceProvider = CreateToolServices().BuildServiceProvider();
        var registry = new ToolRegistryService(
            NullLogger<ToolRegistryService>.Instance,
            serviceProvider,
            _extensionRuntime.Catalog
        );

        // Act
        var diff = registry.GetTool("diff");
        var gitClone = registry.GetTool("git_clone");

        // Assert
        Assert.Equal(AgwToolPermission.None, diff?.RequiredPermission);
        Assert.False(diff?.RequiresConfirmation);
        Assert.Equal(AgwToolPermission.Write, gitClone?.RequiredPermission);
        Assert.True(gitClone?.RequiresConfirmation);
    }

    [Fact]
    public void RegisterTool_MutableInstanceState_IsRejected()
    {
        // Arrange
        using var serviceProvider = CreateToolServices().BuildServiceProvider();
        var registry = new ToolRegistryService(
            NullLogger<ToolRegistryService>.Instance,
            serviceProvider,
            _extensionRuntime.Catalog
        );

        // Act
        var exception = Assert.Throws<AgwException>(() => registry.RegisterTool(new MutableTool()));

        // Assert
        Assert.Contains("must be stateless", exception.Message);
        Assert.Contains("_invocationCount", exception.Message);
    }

    [Fact]
    public void CreateAIFunction_AttributeWriteTool_RequiresApprovalAtRuntime()
    {
        // Arrange
        using var serviceProvider = CreateToolServices().BuildServiceProvider();
        var registry = new ToolRegistryService(
            NullLogger<ToolRegistryService>.Instance,
            serviceProvider,
            _extensionRuntime.Catalog
        );

        // Act
        var function = Assert.IsAssignableFrom<AIFunction>(registry.CreateAIFunction("git_clone"));

        // Assert
        Assert.NotNull(function.GetService<ApprovalRequiredAIFunction>());
        Assert.Equal(AgwToolPermission.Write, function.GetService<AgwToolMetadata>()?.RequiredPermission);
    }

    [Fact]
    public async Task InvokeAsync_ForRegisteredParameterObjectTool_AcceptsFlattenedArguments()
    {
        var tool = CreateDiffFunction();
        var arguments = new AIFunctionArguments(
            new Dictionary<string, object?> { ["before"] = "line 1", ["after"] = "line 2" }
        );

        var result = await tool.InvokeAsync(arguments, TestContext.Current.CancellationToken);
        var resultJson = Assert.IsType<JsonElement>(result);

        Assert.Contains("- line 1", resultJson.GetProperty("result").GetString());
        Assert.Contains("+ line 2", resultJson.GetProperty("result").GetString());
    }

    [Fact]
    public async Task MaterializeAsync_IndependentTools_MarksOnlyTrustedPlanToolsAllowed()
    {
        await using var serviceProvider = CreateToolServices().BuildServiceProvider();
        var registry = new ToolRegistryService(
            NullLogger<ToolRegistryService>.Instance,
            serviceProvider,
            _extensionRuntime.Catalog
        );

        await using var contribution = await registry.MaterializeAsync(
            [
                new AskUserQuestionToolDefinition(),
                new DiffToolDefinition(),
                new GitCloneToolDefinition(),
                new WebFetchToolDefinition(),
            ],
            CreateMaterializationContext(),
            TestContext.Current.CancellationToken
        );

        Assert.Equal(
            ["ask_user_question", "diff", "web_fetch"],
            contribution.PlanModeAllowedToolNames.Order(StringComparer.Ordinal)
        );
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task WebSearchMaterialization_LocalOrHosted_MarksToolAllowedInPlan(bool hosted)
    {
        await using var serviceProvider = CreateToolServices().BuildServiceProvider();
        var registry = new ToolRegistryService(
            NullLogger<ToolRegistryService>.Instance,
            serviceProvider,
            extensionGenerations: _extensionRuntime.Catalog,
            contextualTools: [new WebSearchContextualTool(serviceProvider.GetRequiredService<IHttpClientFactory>())]
        );
        var context = CreateMaterializationContext();
        context = new ToolMaterializationContext
        {
            Agent = context.Agent,
            Project = context.Project,
            Workspace = context.Workspace,
            DefaultMode = context.DefaultMode,
            SupportsHostedWebSearch = hosted,
        };

        await using var contribution = await registry.MaterializeAsync(
            [new WebSearchToolDefinition()],
            context,
            TestContext.Current.CancellationToken
        );

        Assert.Equal(["web_search"], contribution.PlanModeAllowedToolNames);
        var tool = Assert.Single(contribution.Tools);
        Assert.Equal(AgwToolPermission.ReadOnly, AgwToolMetadataBinding.GetMetadata(tool)?.RequiredPermission);
        if (hosted)
        {
            Assert.IsType<HostedWebSearchTool>(tool);
        }
    }

    [Fact]
    public async Task ObsoleteContextualToolAndToolBlock_AreFilteredAndUnavailable()
    {
        await using var serviceProvider = CreateToolServices().BuildServiceProvider();
#pragma warning disable CS0618
        var toolBlockRegistry = new ToolBlockRegistry([new ObsoleteTodoToolBlock()]);
        var registry = new ToolRegistryService(
            NullLogger<ToolRegistryService>.Instance,
            serviceProvider,
            extensionGenerations: _extensionRuntime.Catalog,
            contextualTools: [new ObsoleteWebSearchContextualTool()],
            toolBlockRegistry: toolBlockRegistry
        );
#pragma warning restore CS0618

        Assert.False(registry.ToolExists(ToolDefinitionNames.WebSearch));
        Assert.Null(registry.GetTool(ToolDefinitionNames.WebSearch));
        Assert.Null(registry.GetTool(ToolBlockNames.Todo));
        Assert.DoesNotContain(
            registry.GetAllTools(),
            tool => tool.Name is ToolDefinitionNames.WebSearch or ToolBlockNames.Todo
        );

        var contextualException = await Assert.ThrowsAsync<AgwException>(async () =>
            await registry.MaterializeAsync(
                [new WebSearchToolDefinition()],
                CreateMaterializationContext(),
                TestContext.Current.CancellationToken
            )
        );
        Assert.Equal(
            $"Tool '{ToolDefinitionNames.WebSearch}' is obsolete and unavailable.",
            contextualException.Message
        );

        var toolBlockException = await Assert.ThrowsAsync<AgwException>(async () =>
            await toolBlockRegistry.MaterializeAsync(
                [new TodoToolBlockDefinition()],
                ToolBlockScope.Agent,
                CreateMaterializationContext(),
                TestContext.Current.CancellationToken
            )
        );
        Assert.Equal($"Tool Block '{ToolBlockNames.Todo}' is obsolete and unavailable.", toolBlockException.Message);
    }

    [Fact]
    public void GetAllTools_ReturnsToolsAndToolBlocksInOneCatalog()
    {
        var services = CreateToolServices();
        using var serviceProvider = services.BuildServiceProvider();
        var toolBlockRegistry = new ToolBlockRegistry([new TodoToolBlock()]);
        var registry = new ToolRegistryService(
            NullLogger<ToolRegistryService>.Instance,
            serviceProvider,
            extensionGenerations: _extensionRuntime.Catalog,
            contextualTools: [new WebSearchContextualTool(serviceProvider.GetRequiredService<IHttpClientFactory>())],
            toolBlockRegistry: toolBlockRegistry
        );

        var webSearch = Assert.Single(registry.GetAllTools(), item => item.Name == "web_search");
        var todo = Assert.Single(registry.GetAllTools(), item => item.Name == ToolBlockNames.Todo);

        Assert.Equal(ToolCatalogItemKind.Tool, webSearch.Kind);
        Assert.Equal(ToolCatalogItemKind.ToolBlock, todo.Kind);
        Assert.Contains("todos_add", todo.MemberToolNames);
    }

    [Fact]
    public async Task MaterializeAsync_ToolBlockMemberSelectedDirectly_ThrowsClearError()
    {
        var services = CreateToolServices();
        using var serviceProvider = services.BuildServiceProvider();
        var registry = new ToolRegistryService(
            NullLogger<ToolRegistryService>.Instance,
            serviceProvider,
            extensionGenerations: _extensionRuntime.Catalog,
            contextualTools: Array.Empty<IContextualTool>(),
            toolBlockRegistry: new ToolBlockRegistry([new TodoToolBlock()])
        );

        var exception = await Assert.ThrowsAsync<AgwException>(async () =>
            await registry.MaterializeAsync(
                [new TestToolDefinition("todos_add")],
                CreateMaterializationContext(),
                TestContext.Current.CancellationToken
            )
        );

        Assert.Contains("belongs to Tool Block 'todo'", exception.Message);
    }

    [Fact]
    public void ValidateDefinitionCoverage_AllDeclaredDefinitionsHaveExecutableImplementations()
    {
        var services = CreateToolServices();
        services.AddTools(new ConfigurationBuilder().Build()).AddEvents(runWorkers: false);
        using var workspaceServices = ProjectWorkspaceAccessTestServices.Create();
        using var serviceProvider = services.BuildServiceProvider();
        var contextualTools = new IContextualTool[]
        {
            new WebSearchContextualTool(serviceProvider.GetRequiredService<IHttpClientFactory>()),
            new ShellContextualTool(
                new ConfigurationBuilder().Build(),
                workspaceServices.GetRequiredService<IProjectWorkspaceAccess>()
            ),
        };
        var toolBlocks = ToolBlockDefinitionNames
            .All.Select(static name => new DefinitionCoverageToolBlock(name))
            .ToArray();
        var registry = new ToolRegistryService(
            NullLogger<ToolRegistryService>.Instance,
            serviceProvider,
            extensionGenerations: _extensionRuntime.Catalog,
            contextualTools: contextualTools,
            toolBlockRegistry: new ToolBlockRegistry(toolBlocks),
            generatedToolCatalog: serviceProvider.GetRequiredService<AgwGeneratedToolCatalog>(),
            generatedToolTypes: serviceProvider.GetServices<AgwToolCatalogType>().Select(entry => entry.Type)
        );

        registry.ValidateDefinitionCoverage();
        Assert.Null(registry.GetTool(ToolDefinitionNames.Extension));
        Assert.DoesNotContain(registry.GetAllTools(), tool => tool.Name == ToolDefinitionNames.Extension);
    }

    private AIFunction CreateDiffFunction()
    {
        var services = CreateToolServices();
        using var sp = services.BuildServiceProvider();

        var registry = new ToolRegistryService(NullLogger<ToolRegistryService>.Instance, sp, _extensionRuntime.Catalog);
        return Assert.IsAssignableFrom<AIFunction>(registry.CreateAIFunction("diff"));
    }

    private static ToolMaterializationContext CreateMaterializationContext(
        string workspace = "/workspace",
        IReadOnlyDictionary<string, string>? environmentVariables = null
    )
    {
        var project = new Project { Id = Guid.CreateVersion7(), Workspace = workspace };
        return new ToolMaterializationContext
        {
            Agent = new Agent { Id = Guid.CreateVersion7() },
            Project = project,
            Workspace = project.Workspace,
            DefaultMode = "plan",
            EnvironmentVariables = environmentVariables ?? new Dictionary<string, string>(),
        };
    }

    private sealed record TestToolDefinition : ToolDefinition<EmptyToolOptions>
    {
        private readonly string _name;

        public TestToolDefinition(string name)
        {
            _name = name;
        }

        public override string GetDefinitionName() => _name;
    }

    [Fact]
    public async Task MaterializeAsync_ContextualExecuteTool_RequiresApprovalAtRuntime()
    {
        // Arrange
        using var workspaceServices = ProjectWorkspaceAccessTestServices.Create();
        await using var serviceProvider = CreateToolServices().BuildServiceProvider();
        var registry = new ToolRegistryService(
            NullLogger<ToolRegistryService>.Instance,
            serviceProvider,
            extensionGenerations: _extensionRuntime.Catalog,
            contextualTools:
            [
                new ShellContextualTool(
                    new ConfigurationBuilder().Build(),
                    workspaceServices.GetRequiredService<IProjectWorkspaceAccess>()
                ),
            ]
        );
        var workspace = Path.Combine(
            AppContext.BaseDirectory,
            ".scratch",
            "tool-registry",
            Guid.CreateVersion7().ToString("N")
        );
        var context = CreateMaterializationContext(
            workspace,
            new Dictionary<string, string> { ["PATH"] = Environment.GetEnvironmentVariable("PATH")! }
        );
        try
        {
            // Act
            await using var contribution = await registry.MaterializeAsync(
                [new RunShellToolDefinition()],
                context,
                TestContext.Current.CancellationToken
            );

            // Assert
            var function = Assert.IsAssignableFrom<AIFunction>(Assert.Single(contribution.Tools));
            Assert.NotNull(function.GetService<ApprovalRequiredAIFunction>());
            Assert.Equal(AgwToolPermission.Execute, function.GetService<AgwToolMetadata>()?.RequiredPermission);
        }
        finally
        {
            Directory.Delete(workspace, recursive: true);
        }
    }

    private sealed class MutableTool : IAgwTool
    {
        private int _invocationCount;

        public string Name => "mutable_test";

        public AgwToolPermission RequiredPermission => AgwToolPermission.None;

        public AITool ToAITool() =>
            AIFunctionFactory.Create(
                (Func<int>)(() => ++_invocationCount),
                new AIFunctionFactoryOptions { Name = Name }
            );
    }

    private sealed class DefinitionCoverageToolBlock : IToolBlock
    {
        public DefinitionCoverageToolBlock(string name)
        {
            Descriptor = new ToolBlockDescriptor(name, name, name, ToolBlockScope.Agent | ToolBlockScope.Project, []);
        }

        public ToolBlockDescriptor Descriptor { get; }

        public ValueTask<ToolContribution> MaterializeAsync(
            ToolBlockDefinition definition,
            ToolMaterializationContext context,
            CancellationToken cancellationToken
        ) => ValueTask.FromResult(new ToolContribution());
    }

    [Obsolete("Test obsolete Contextual Tool")]
    private sealed class ObsoleteWebSearchContextualTool : IContextualTool
    {
        public string Name => ToolDefinitionNames.WebSearch;

        public string Category => "Test";

        public AgwToolPermission RequiredPermission => AgwToolPermission.ReadOnly;

        public ValueTask<ToolContribution> MaterializeAsync(
            ToolDefinition definition,
            ToolMaterializationContext context,
            CancellationToken cancellationToken
        ) => throw new InvalidOperationException("Obsolete Contextual Tool must not be materialized.");
    }

    [Obsolete("Test obsolete Tool Block")]
    private sealed class ObsoleteTodoToolBlock : IToolBlock
    {
        public ToolBlockDescriptor Descriptor { get; } =
            new(
                ToolBlockNames.Todo,
                "Obsolete Todo",
                "Test obsolete Tool Block.",
                ToolBlockScope.Agent | ToolBlockScope.Project,
                [new("obsolete_todo", AgwToolPermission.None)]
            );

        public ValueTask<ToolContribution> MaterializeAsync(
            ToolBlockDefinition definition,
            ToolMaterializationContext context,
            CancellationToken cancellationToken
        ) => throw new InvalidOperationException("Obsolete Tool Block must not be materialized.");
    }
}
