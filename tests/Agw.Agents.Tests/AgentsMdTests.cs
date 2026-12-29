using System.Security.Claims;
using Agw.Agents.Execution.Agents.Composition;
using Agw.Agents.Execution.Agents.Context.Workspace;
using Agw.Agents.Execution.Agents.History;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Agents.Tools;
using Agw.Files.Abstracts;
using Agw.Projects.Application;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Agw.Shared.Runtime;
using Agw.Shared.Tooling;
using Agw.Tests;
using Agw.Tools.Abstractions.ToolBlocks;
using Agw.Tools.Impl.ToolBlocks.FileAccess;
using Agw.Tools.Runtime;
using Agw.Tools.ToolBlocks;
using Microsoft.Agents.AI;
using Microsoft.Agents.AI.Compaction;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using OllamaSharp;

#pragma warning disable MAAI001

namespace Agw.Agents.Tests;

public sealed class AgentsMdTests : IAsyncLifetime
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;
    private readonly string _root = Path.Combine(AppContext.BaseDirectory, "agents-md", Guid.NewGuid().ToString("N"));
    private readonly OllamaApiClient _client = new(
        new Uri("http://localhost:11434"),
        IsolatedTestConnections.OllamaModel ?? "qwen3:0.6b"
    );
    private ModuleCompositionTestHost _host = null!;
    private Project _project = null!;
    private ProjectWorkspaceSnapshot _snapshot = null!;
    private AgentsMdReader _reader = null!;
    private AgentsMdContext _context = null!;
    private ChatClientAgent _agent = null!;
    private AgentSession _session = null!;
    private string Workspace => Path.Combine(_root, "main");
    private string Extra => Path.Combine(Workspace, "another project");

    public async ValueTask InitializeAsync()
    {
        using var user = HistoryTestFixture.EnterUser();
        _host = await ModuleCompositionTestHost.CreateAsync();
        await using var scope = _host.Services.CreateAsyncScope();
        var project = new Project
        {
            Name = "instructions",
            Type = ProjectType.UserDefined,
            Workspace = Workspace,
            AdditionalDirectories = [new ProjectDirectory { Path = Extra }],
        };
        _project = Assert.IsType<Project>(
            await scope.ServiceProvider.GetRequiredService<IProjectAppService>().CreateAsync(project, null, null, null)
        );
        _snapshot = AgentRuntimeFactoryUtil.ApplyWorkspaceSnapshot(_project);
        _reader = new AgentsMdReader(
            _host.Services.GetRequiredService<IAgwFileSystemResolver>(),
            _project.Id,
            _snapshot,
            NullLogger.Instance
        );
        _context = new AgentsMdContext(_reader, 8192);
        _agent = new ChatClientAgent(_client);
        _session = await _agent.CreateSessionAsync(Token);
    }

    public async ValueTask DisposeAsync()
    {
        _client.Dispose();
        await _host.DisposeAsync();
        if (Directory.Exists(_root))
            Directory.Delete(_root, true);
    }

    [Fact]
    public async Task DiscoverAsync_NestedWorkspaceAndSibling_UsesOnlyMatchingChain()
    {
        using var user = HistoryTestFixture.EnterUser();
        await WriteAsync(Workspace, "root rules");
        await WriteAsync(Extra, "extra rules");
        await WriteAsync(Path.Combine(Extra, "src", "mobile"), "mobile rules");
        await WriteAsync(Path.Combine(Extra, "src", "server"), "server rules");
        var relative = Path.Combine("src", "mobile", "screens", "index.ts");
        var byId = _reader.ResolveDirectories(relative, _snapshot.AdditionalDirectories.Single().Id.ToString(), false);
        var byPath = _reader.ResolveDirectories(Path.Combine("another project", relative), null, false);
        Assert.Equal(byId, byPath);
        var state = new AgentsMdTurnState();
        await state.DiscoverAsync(_reader, byId, Token);
        var text = Render(state);
        Assert.Contains("extra rules", text);
        Assert.Contains("mobile rules", text);
        Assert.True(
            text.IndexOf("extra rules", StringComparison.Ordinal)
                < text.IndexOf("mobile rules", StringComparison.Ordinal)
        );
        Assert.DoesNotContain("root rules", text);
        Assert.DoesNotContain("server rules", text);
        Assert.Empty(state.Warnings);
        Assert.Empty(_reader.ResolveDirectories("../secret.txt", null, false));
        Assert.Empty(_reader.ResolveDirectories("secret.txt", Guid.NewGuid().ToString(), false));
    }

    [Fact]
    public async Task DiscoverInputAsync_NewTurnAndRestoredSession_RefreshesOnlyOnNewTurn()
    {
        using var user = HistoryTestFixture.EnterUser();
        await using var history = await HistoryTestFixture.CreateAsync();
        await WriteAsync(Workspace, "first version");
        await using (var turn = history.BeginTurn())
        {
            Bind(_session);
            await DiscoverAsync("inspect @src/index.ts");
            await WriteAsync(Workspace, "second version");
            await WriteAsync(Path.Combine(Workspace, "src"), "new rules");
            await WriteAsync(Path.Combine(Extra, "nested"), "just in time");
            var checkpoint = await _agent.SerializeSessionAsync(_session, cancellationToken: Token);
            _session = await _agent.DeserializeSessionAsync(checkpoint, cancellationToken: Token);
            Bind(_session);
            await DiscoverAsync($"inspect @src/index.ts @\"{Extra}/nested/a b.ts\"");
            var text = Render(AgentsMdTurnState.Read(_session)!);
            Assert.Contains("first version", text);
            Assert.Contains("just in time", text);
            Assert.DoesNotContain("new rules", text);
            Assert.DoesNotContain("second version", text);
        }
        await using var next = history.BeginTurn();
        await DiscoverAsync("inspect @src/index.ts");
        var updated = Render(AgentsMdTurnState.Read(_session)!);
        Assert.Contains("second version", updated);
        Assert.Contains("new rules", updated);
        Assert.DoesNotContain("just in time", updated);
    }

    [Theory]
    [InlineData("file_access_write")]
    [InlineData("file_access_delete")]
    [InlineData("file_access_replace")]
    [InlineData("file_access_replace_lines")]
    public async Task InvokeAsync_ParallelFirstWrites_RequiresAnotherModelRequest(string toolName)
    {
        using var user = HistoryTestFixture.EnterUser();
        await WriteAsync(Path.Combine(Workspace, "src"), "new rule");
        Bind(_session);
        await DiscoverAsync("update files");
        await using var tools = await FileToolsAsync();
        var provider = Assert.Single(tools.ContextProviders);
        var context = await provider.InvokingAsync(
            new AIContextProvider.InvokingContext(_agent, _session, new AIContext()),
            Token
        );
        var function = context.Tools!.OfType<AIFunction>().Single(tool => tool.Name == toolName);
        Assert.Equal("tool-block:file-access", AgwToolMetadataBinding.GetMetadata(function)?.Source);
        var first = Call(function, "one");
        var second = Call(function, "two");
        var state = AgentsMdTurnState.Read(_session)!;
        state.RecordCalls([first.CallContent, second.CallContent], state.Documents.Count);
        var handler = new ToolInvocationExceptionHandler(
            NullLogger<ToolInvocationExceptionHandler>.Instance,
            false,
            _context
        );
        var results = await Task.WhenAll(
            handler.InvokeAsync(first, Token).AsTask(),
            handler.InvokeAsync(second, Token).AsTask()
        );
        Assert.All(
            results,
            result =>
                Assert.Equal(
                    ErrorCodes.ProjectInstructionsReviewRequired.Code,
                    Assert.IsType<ToolExecutionErrorResult>(result).Code
                )
        );
        Assert.False(File.Exists(Path.Combine(Workspace, "src", "output.txt")));
        Assert.Contains("new rule", Render(state));
        var retry = Call(function, "three");
        state.RecordCalls([retry.CallContent], state.Documents.Count);
        var checkpoint = await _agent.SerializeSessionAsync(_session, cancellationToken: Token);
        Bind(await _agent.DeserializeSessionAsync(checkpoint, cancellationToken: Token));
        Assert.False(await _context.ShouldDeferAsync(retry, Token));
        Assert.True(await _context.ShouldDeferAsync(second, Token));
    }

    [Fact]
    public async Task PrepareRequest_OversizedAndUnavailableDocuments_WarnsOnceAndKeepsCompleteGuidance()
    {
        using var user = HistoryTestFixture.EnterUser();
        await WriteAsync(Workspace, "keep this");
        await WriteAsync(Path.Combine(Workspace, "src"), new string('a', 128 * 1024 + 1));
        await WriteAsync(Path.Combine(Workspace, "src", "lib"), new string('b', 128 * 1024));
        Bind(_session);
        await DiscoverAsync("inspect @src/lib/file.ts");
        var state = AgentsMdTurnState.Read(_session)!;
        Assert.Equal(128 * 1024, state.Documents.Last().Text!.Length);
        Assert.Contains("keep this", Render(state));
        Assert.DoesNotContain("bbbb", Render(state));
        Assert.Equal(2, state.Warnings.Count);
        Assert.Contains(state.Warnings, warning => warning.Contains("128 KiB"));
        Assert.Contains(state.Warnings, warning => warning.Contains("Insufficient model context"));
    }

    [Fact]
    public async Task DiscoverAsync_SymlinkOutsideWorkspace_DoesNotExposeTarget()
    {
        using var user = HistoryTestFixture.EnterUser();
        await WriteAsync(_root, "outside");
        File.CreateSymbolicLink(Path.Combine(Workspace, "AGENTS.md"), Path.Combine(_root, "AGENTS.md"));
        Bind(_session);
        await DiscoverAsync("inspect");
        var state = AgentsMdTurnState.Read(_session)!;
        Assert.Empty(Render(state));
        Assert.Single(state.Warnings);
    }

    [Fact]
    public async Task DiscoverInputAsync_DifferentUser_RejectsCachedInstructions()
    {
        using var user = HistoryTestFixture.EnterUser();
        await WriteAsync(Workspace, "private guidance");
        Bind(_session);
        await DiscoverAsync("inspect");
        using var otherUser = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "second-user")], "Test"))
        );
        var error = await Assert.ThrowsAsync<AgwException>(() => DiscoverAsync("inspect"));
        Assert.Equal(ErrorCodes.ResourceNotFound.Code, error.Code);
    }

    private static Task WriteAsync(string directory, string text)
    {
        Directory.CreateDirectory(directory);
        return File.WriteAllTextAsync(Path.Combine(directory, "AGENTS.md"), text, Token);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RunAsync_NoToolsOrAttachments_ProvidesGuidanceWithoutSavingItToHistory(bool streaming)
    {
        using var user = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        await using var capabilities = AgwAgentTestHost.Capabilities();
        await WriteAsync(Workspace, "review instructions");
        await WriteAsync(Path.Combine(Workspace, "src"), "local instructions");
        using var cancel = CancellationTokenSource.CreateLinkedTokenSource(Token);
        List<ChatMessage> outbound = [];
        using var model = new ChatClientBuilder(_client)
            .Use(
                (messages, _, _, token) =>
                {
                    outbound.AddRange(messages);
                    cancel.Cancel();
                    token.ThrowIfCancellationRequested();
                    return Task.CompletedTask;
                }
            )
            .Build();
        var agent = CreateAgent(fixture, capabilities, model);
        var session = await fixture.CreateSessionAsync(agent);
        await using (var turn = fixture.BeginTurn())
        {
            var input = new ChatMessage(ChatRole.User, "review @src/app.cs");
            await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
            {
                if (streaming)
                    await agent
                        .RunStreamingAsync([input], session, cancellationToken: cancel.Token)
                        .ToAgentResponseAsync(cancel.Token);
                else
                    await agent.RunAsync([input], session, cancellationToken: cancel.Token);
            });
        }
        var guidance = Assert.Single(outbound, message => message.Text.Contains("review instructions"));
        Assert.Contains("local instructions", guidance.Text);
        Assert.DoesNotContain(
            await fixture.ReadMessagesAsync(),
            message => message.Text.Contains("local instructions")
        );
    }

    private AIAgent CreateAgent(HistoryTestFixture fixture, AgentCapabilityComposition capabilities, IChatClient client)
    {
        var history = fixture.CreateProvider();
        var definition = new ResolvedAgentDefinition
        {
            Id = "guidance",
            Name = "Guidance",
            ModelId = _client.SelectedModel,
            CaptureMessageContent = false,
            ChatHistoryProvider = history,
            CompactionProvider = new CompactionProvider(
                ContextWindowCompactionPipeline.Create(10240, 2048),
                stateKey: "test.compaction"
            ),
            AgentsMd = _context,
            MaxOutputTokens = 2048,
        };
        return HistoryTestFixture.Record(
            client.AsAgwAgent(definition, capabilities, NullLoggerFactory.Instance, fixture.Services),
            history
        );
    }

    [Theory(Explicit = true)]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RunAsync_LocalModelWithoutTools_ReportsWarningAndContinues(bool streaming)
    {
        using var user = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        await using var capabilities = AgwAgentTestHost.Capabilities();
        await WriteAsync(Workspace, new string('x', 128 * 1024 + 1));
        var agent = CreateAgent(fixture, capabilities, _client);
        var session = await fixture.CreateSessionAsync(agent);
        await using var turn = fixture.BeginTurn();
        var input = new ChatMessage(ChatRole.User, "Reply only READY. /no_think");
        var response = streaming
            ? await agent.RunStreamingAsync([input], session, cancellationToken: Token).ToAgentResponseAsync(Token)
            : await agent.RunAsync([input], session, cancellationToken: Token);
        var warning = Assert.Single(response.Messages, ToolStateSnapshots.RequiresSeparatePersistence);
        Assert.Contains("AGENTS.md", warning.Text);
        Assert.Contains("128 KiB", warning.Text);
        Assert.Contains(response.Messages, message => message.Role == ChatRole.Assistant && message.Text.Length > 0);
    }

    [Theory(Explicit = true)]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RunAsync_LocalModel_SeesRootThenChildBeforeWriting(bool streaming)
    {
        using var user = HistoryTestFixture.EnterUser();
        await using var fixture = await HistoryTestFixture.CreateAsync();
        await using var tools = await FileToolsAsync();
        await using var capabilities = AgwAgentTestHost.Capabilities(tools);
        await WriteAsync(Workspace, "Every file must be UTF-8.");
        await WriteAsync(Path.Combine(Workspace, "src"), "Use ordinary plain text files.");
        var requests = new List<List<ChatMessage>>();
        var client = new ChatClientBuilder(_client)
            .ConfigureOptions(options => options.Temperature = 0)
            .Use(
                (messages, options, next, token) =>
                {
                    var input = messages.ToList();
                    requests.Add(input);
                    return next(input, options, token);
                }
            )
            .Build();
        var agent = CreateAgent(fixture, capabilities, client);
        var session = await fixture.CreateSessionAsync(agent);
        var message = new ChatMessage(
            ChatRole.User,
            "Call file_access_write with exactly two arguments: fileName=\"src/output.txt\" and content=\"READY\". "
                + "Omit directoryId. If the operation needs a review, read the new instructions and call "
                + "file_access_write again to complete the requested change. /no_think"
        );
        var target = Path.Combine(Workspace, "src/output.txt");
        await using (var turn = fixture.BeginTurn())
        {
            var first = await RunAsync(message);
            var review = await ApproveAsync(first);
            Assert.False(File.Exists(target));
            Assert.Contains(requests[0], m => m.Text.Contains("Every file must be UTF-8"));
            Assert.DoesNotContain(requests[0], m => m.Text.Contains("ordinary plain text"));
            Assert.Contains(requests[1], m => m.Text.Contains("ordinary plain text"));
            var results = requests[1].SelectMany(m => m.Contents).OfType<FunctionResultContent>();
            Assert.Contains(results, result => result.Result?.ToString()?.Contains("not executed") == true);
            if (Approvals(review).Any())
            {
                await ApproveAsync(review);
                Assert.Equal("READY", (await File.ReadAllTextAsync(target, Token)).Trim());
                return;
            }
        }

        // 模型可以等待用户确认。新一轮显式引用目标，让模型重新生成调用。
        // The model may wait for confirmation. Mention the target in a new turn and require a fresh call.
        await using var next = fixture.BeginTurn();
        var confirm = new ChatMessage(
            ChatRole.User,
            "Proceed with @src/output.txt now. Call file_access_write with fileName=\"src/output.txt\" "
                + "and content=\"READY\". Omit directoryId. /no_think"
        );
        var retry = await RunAsync(confirm);
        Assert.Contains(requests[^1], m => m.Text.Contains("ordinary plain text"));
        Assert.False(File.Exists(target));
        await ApproveAsync(retry);
        Assert.Equal("READY", (await File.ReadAllTextAsync(target, Token)).Trim());

        static IEnumerable<ToolApprovalRequestContent> Approvals(AgentResponse response) =>
            response.Messages.SelectMany(m => m.Contents).OfType<ToolApprovalRequestContent>();

        async Task<AgentResponse> ApproveAsync(AgentResponse response)
        {
            var approval = Assert.Single(Approvals(response));
            var checkpoint = await agent.SerializeSessionAsync(session, cancellationToken: Token);
            session = await agent.DeserializeSessionAsync(checkpoint, cancellationToken: Token);
            return await RunAsync(new ChatMessage(ChatRole.User, [approval.CreateResponse(true)]));
        }

        async Task<AgentResponse> RunAsync(ChatMessage input) =>
            streaming
                ? await agent.RunStreamingAsync([input], session, cancellationToken: Token).ToAgentResponseAsync(Token)
                : await agent.RunAsync([input], session, cancellationToken: Token);
    }

    private string Render(AgentsMdTurnState state)
    {
        var request = new List<ChatMessage>();
        _context.PrepareRequest(state, request, null);
        return string.Join("\n", request.Select(message => message.Text));
    }

    private Task DiscoverAsync(string text) =>
        _context.DiscoverInputAsync([new ChatMessage(ChatRole.User, text)], Token);

    private ValueTask<ToolContribution> FileToolsAsync()
    {
        var resolver = _host.Services.GetRequiredService<IAgwFileSystemResolver>();
        var registry = new ToolBlockRegistry([
            new FileAccessToolBlock(resolver),
            new FileReadonlyAccessToolBlock(resolver),
        ]);
        return registry.MaterializeAsync(
            [new FileAccessToolBlockDefinition()],
            ToolBlockScope.Agent,
            new ToolMaterializationContext
            {
                Project = _project,
                Agent = new Agent(),
                Workspace = Workspace,
                WorkspaceSnapshot = _snapshot,
                DefaultMode = "execute",
            },
            Token
        );
    }

    private static FunctionInvocationContext Call(AIFunction function, string id) =>
        new()
        {
            Function = function,
            CallContent = new FunctionCallContent(id, function.Name),
            Arguments = new AIFunctionArguments { ["fileName"] = "src/output.txt", ["content"] = "new file" },
        };

    private void Bind(AgentSession session) => RunContext.Set(new AgentRunContext(_agent, session, [], null));

    private abstract class RunContext : AIAgent
    {
        public static void Set(AgentRunContext context) => CurrentRunContext = context;
    }
}
