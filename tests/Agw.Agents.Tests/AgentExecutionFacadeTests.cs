using System.Security.Claims;
using Agw.Agents.Contracts.Catalog;
using Agw.Agents.Execution.Inbound.Facades;
using Agw.Agents.Execution.Runtimes.InProcess;
using Agw.Projects.Contracts.Execution;
using Agw.Projects.Contracts.Runtime;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Tests;

public sealed class AgentExecutionFacadeTests : IAsyncLifetime
{
    private readonly TestAgentDatabase _database = new();
    private readonly InProcessCoordinatorTestKit _kit = new();
    private TurnPersistenceTestKit _persistence = null!;

    public async ValueTask InitializeAsync() => _persistence = await TurnPersistenceTestKit.CreateAsync();

    public async ValueTask DisposeAsync()
    {
        _database.Dispose();
        await _persistence.DisposeAsync();
    }

    [Theory]
    [InlineData(null)]
    [InlineData(AgentExecutionPermissionMode.FullAccess)]
    public async Task ExecuteStreamingAsync_InProcess_RunsTurnAndRestoresUserContext(
        AgentExecutionPermissionMode? permissionMode
    )
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        var agentId = await AddAgentAsync("owner", cancellationToken);
        var facade = CreateInProcessFacade();
        var turnId = Guid.CreateVersion7();
        var previousUser = new ClaimsPrincipal(
            new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner")], "Test")
        );
        UserInfoUtil.Current = previousUser;
        try
        {
            var messages = new List<AgwMessage>();
            await foreach (
                var executionEvent in facade.ExecuteStreamingAsync(
                    await SeedAsync(CreateRequest(turnId, agentId, permissionMode: permissionMode)),
                    cancellationToken
                )
            )
            {
                messages.Add(executionEvent.Message);
            }

            var finished = Assert.Single(messages, AgwMessageClassifier.IsTurnFinished);
            Assert.Equal("completed", finished.AdditionalProperties!["status"]);
            Assert.Contains(
                messages,
                message => message.Contents.OfType<AgwTextContent>().Any(content => content.Content == "done")
            );
            Assert.Equal(
                Agw.Shared.Data.Entities.Projects.ProjectConversationTurnStatus.Completed,
                (await _persistence.ReadTurnAsync(turnId)).Status
            );
            var execution = Assert.Single(_kit.Runtimes.TurnContexts);
            Assert.Equal("owner", execution.UserId);
            Assert.Equal(turnId, execution.TurnId);
            Assert.Equal(permissionMode == null ? null : AgwPermissionMode.FullAccess, execution.PermissionMode);
            Assert.Same(previousUser, UserInfoUtil.Current);
            Assert.True(Assert.Single(_kit.Runtimes.Created).IsDisposed);
        }
        finally
        {
            UserInfoUtil.Current = null;
        }
    }

    [Fact]
    public async Task ExecuteAcceptedAsync_InteractiveBackgroundRun_WaitsForApprovalInOriginalConversation()
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(10));
        var token = timeout.Token;
        var agentId = await AddAgentAsync("owner", token);
        _kit.Runtimes.RequestsApproval = true;
        var facade = CreateInProcessFacade();
        var request = await SeedAsync(
            CreateRequest(
                Guid.CreateVersion7(),
                agentId,
                HumanInteractionPolicy.Allow,
                AgentExecutionPermissionMode.AlwaysAsk
            )
        );
        var accepted = await facade.AcceptBackgroundAsync(request, token);
        var run = facade.ExecuteAcceptedAsync(accepted, token);
        var output = new InProcessTurnOutputSource(_persistence.Broadcasts);
        await foreach (var entry in output.ReadAsync(request.TurnId, request.OwnerUserId, 0, token))
        {
            if (!AgwMessageClassifier.IsInteractionRequest(entry.Message))
                continue;

            Assert.False(run.IsCompleted);
            var approval = Assert.IsType<ToolApprovalInteraction>(InteractionTestData.Read(entry.Message));
            var target = _persistence.InProcessTurns.FindConversation(
                request.Task.ProjectConversationId,
                request.OwnerUserId
            );
            Assert.NotNull(target?.ActiveTurn);
            Assert.True(
                await target.ActiveTurn.TrySubmitHumanResponseAsync(
                    new ToolApprovalDecision
                    {
                        InteractionId = approval.InteractionId,
                        Approved = true,
                        Scope = ApprovalScope.Once,
                    },
                    token
                )
            );
        }

        var result = await run;
        Assert.Equal(AgentExecutionState.Completed, result.State);
        Assert.Single(result.Messages, AgwMessageClassifier.IsInteractionRequest);
        Assert.Equal(2, _kit.Runtimes.TurnContexts.Count);
    }

    [Fact]
    public async Task ExecuteStreamingAsync_InProcessApprovalWithoutPermission_FailsUnattendedExecution()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        var agentId = await AddAgentAsync("owner", cancellationToken);
        _kit.Runtimes.RequestsApproval = true;
        var facade = CreateInProcessFacade();
        var events = new List<AgentExecutionEvent>();

        var exception = await Assert.ThrowsAsync<AgwException>(async () =>
        {
            await foreach (
                var item in facade.ExecuteStreamingAsync(
                    await SeedAsync(CreateRequest(Guid.CreateVersion7(), agentId, HumanInteractionPolicy.Reject)),
                    cancellationToken
                )
            )
            {
                events.Add(item);
            }
        });

        Assert.Equal(ErrorCodes.AgentExecutionFailed.Code, exception.Code);
        Assert.Contains("unattended", exception.Message, StringComparison.OrdinalIgnoreCase);
        var finished = Assert.Single(events, item => AgwMessageClassifier.IsTurnFinished(item.Message));
        Assert.Equal("failed", finished.Message.AdditionalProperties!["status"]);
        Assert.DoesNotContain(events, item => AgwMessageClassifier.IsTurnStart(item.Message));
    }

    [Fact]
    public async Task ExecuteStreamingAsync_InProcessAllowPolicy_StillUsesUnattendedRules()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        var agentId = await AddAgentAsync("owner", cancellationToken);
        _kit.Runtimes.RequestsApproval = true;
        var facade = CreateInProcessFacade();

        var messages = new List<AgwMessage>();
        await foreach (
            var executionEvent in facade.ExecuteStreamingAsync(
                await SeedAsync(
                    CreateRequest(
                        Guid.CreateVersion7(),
                        agentId,
                        HumanInteractionPolicy.Allow,
                        AgentExecutionPermissionMode.FullAccess
                    )
                ),
                cancellationToken
            )
        )
        {
            messages.Add(executionEvent.Message);
        }

        var finished = Assert.Single(messages, AgwMessageClassifier.IsTurnFinished);
        Assert.Equal("completed", finished.AdditionalProperties!["status"]);
        Assert.Equal(2, _kit.Runtimes.TurnContexts.Count);
    }

    private AgentExecutionFacade CreateInProcessFacade() =>
        new(
            _persistence.CreateAcceptance(projectTasks: null, new WorkspaceProjects()),
            new AlwaysOwnedAgentCatalog(),
            _persistence.ResolveScoped<Agw.Projects.Contracts.History.IConversationTurnStore>(),
            _kit.CreateFactory(
                new Agw.Agents.Execution.Context.ExecutionContextFactory(_database.Context),
                _persistence
            )
        );

    /// <summary>
    /// 写入请求任务所属的项目与对话，受理事务按真实规则校验它们。
    /// Writes the project and conversation of the request's task so the acceptance transaction checks them by the real rules.
    /// </summary>
    private async Task<AgentExecutionRequest> SeedAsync(AgentExecutionRequest request)
    {
        await _persistence.SeedConversationAsync(
            new AgentExecutionTask
            {
                TaskId = request.Task.TaskId,
                ProjectId = request.Task.ProjectId,
                ProjectConversationId = request.Task.ProjectConversationId,
                ContextId = request.Task.ContextId,
            },
            request.OwnerUserId
        );
        return request;
    }

    private async Task<Guid> AddAgentAsync(string owner, CancellationToken cancellationToken)
    {
        var agentId = Guid.CreateVersion7();
        using (UserInfoUtil.PushSystemScope())
        {
            _database.Context.Agents.Add(
                new Agw.Shared.Data.Entities.Agents.Agent
                {
                    Id = agentId,
                    Name = $"agent-{agentId:N}",
                    CreateBy = owner,
                }
            );
            await _database.Context.SaveChangesAsync(cancellationToken);
        }
        await _persistence.SeedAgentAsync(agentId, owner);
        return agentId;
    }

    private static AgentExecutionRequest CreateRequest(
        Guid turnId,
        Guid agentId,
        HumanInteractionPolicy policy = HumanInteractionPolicy.Allow,
        AgentExecutionPermissionMode? permissionMode = null
    ) =>
        new(
            turnId,
            "owner",
            new AgentTarget(AgentTargetKind.Agent, agentId),
            new ProjectTaskSnapshot(
                turnId,
                Guid.CreateVersion7(),
                Guid.CreateVersion7(),
                "context",
                "Task",
                ProjectTaskStatus.Running,
                null,
                DateTimeOffset.UtcNow,
                null,
                null
            ),
            new AgwUserInput
            {
                MessageId = turnId.ToString("D"),
                Author = "user",
                Contents = [new AgwTextContent { Content = "run" }],
            },
            HumanInteractionPolicy: policy,
            PermissionMode: permissionMode
        );

    internal sealed class WorkspaceProjects : IProjectRuntimeFacade
    {
        public Task<ProjectRuntimeSnapshot?> GetForCurrentUserAsync(
            Guid projectId,
            CancellationToken cancellationToken = default
        ) =>
            Task.FromResult<ProjectRuntimeSnapshot?>(
                new ProjectRuntimeSnapshot(
                    projectId,
                    "project",
                    AppContext.BaseDirectory,
                    null,
                    [],
                    new Dictionary<string, string>(),
                    [],
                    [],
                    []
                )
            );

        public Task<string?> GetWorkspaceAsync(Guid projectId, CancellationToken cancellationToken = default) =>
            Task.FromResult<string?>(AppContext.BaseDirectory);
    }

    internal sealed class AlwaysOwnedAgentCatalog : IAgentCatalogFacade
    {
        public Task<IReadOnlyList<AgentDescriptor>> ListDiscoverableAsync(
            CancellationToken cancellationToken = default
        ) => Task.FromResult<IReadOnlyList<AgentDescriptor>>([]);

        public Task<AgentDescriptor?> FindDiscoverableByNameAsync(
            string name,
            CancellationToken cancellationToken = default
        ) => Task.FromResult<AgentDescriptor?>(null);

        public Task<IReadOnlySet<Guid>> FilterExistingMcpServerIdsAsync(
            IReadOnlyCollection<Guid> serverIds,
            CancellationToken cancellationToken = default
        ) => Task.FromResult<IReadOnlySet<Guid>>(serverIds.ToHashSet());

        public Task<bool> IsOwnedTargetAsync(
            AgentRuntimeType type,
            Guid id,
            string ownerUserId,
            CancellationToken cancellationToken = default
        ) => Task.FromResult(true);

        public Task<AgentCatalogMetrics> GetMetricsAsync(CancellationToken cancellationToken = default) =>
            Task.FromResult(new AgentCatalogMetrics(0, 0));
    }
}
