using System.Collections.Concurrent;
using System.Net;
using System.Text.Json;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Runtimes.Durable;
using Agw.Agents.Tests.A2A;
using Agw.Agents.Tests.Acp;
using Agw.Projects.Contracts;
using Agw.Projects.Contracts.Execution;
using Agw.Providers.Contracts;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Data.Entities.Providers;
using Agw.Shared.Tooling;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using static Agw.Agents.Tests.A2A.A2ARemoteAgentExecutionTests;
using static Agw.Agents.Tests.A2A.A2ARemoteAgentStreamingTests;

namespace Agw.Agents.Tests;

public sealed partial class AgentflowConsistencyAcceptanceTests
{
    public static bool CanRunCodexLive => CodexThreadForkLiveTests.CanRunLive;

    [Theory(SkipUnless = nameof(CanRunCodexLive), Skip = "Set RunProviderSessionTests in test-data/codex-live.json.")]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RunTurn_FirstUseOfConfiguredCodexThread_PersistsBindingAndProviderTurn(bool asNode)
    {
        var token = TestContext.Current.CancellationToken;
        var options = Assert.IsType<CodexLiveTestOptions>(CodexLiveTestOptions.Current);
        using var user = ExternalAgentHarness.EnterUser();
        await using var origin = await ExternalAgentHarness.CreateAsync(CreateAgent(null), new());
        var initialTurn = await origin.RunTurnAsync("Remember the code WREN-267. Reply with only READY.");
        Assert.Equal(ProjectConversationTurnStatus.Completed, (await origin.ReadTurnAsync(initialTurn)).Status);
        var initial = await origin.QueryAsync(db =>
            db.ProjectConversationBindings.SingleAsync(row => row.ProjectConversationId == origin.ConversationId, token)
        );
        await origin.RebuildCoordinatorAsync();
        await using var resume = await ExternalAgentHarness.CreateAsync(CreateAgent(initial.ProviderSessionId), new());
        Assert.False(
            await resume.QueryAsync(db =>
                db.ProjectConversationBindings.AnyAsync(
                    row => row.ProjectConversationId == resume.ConversationId,
                    token
                )
            )
        );
        var targetId = asNode ? await CreateFlowAsync(resume.Services, resume.AgentId, "node", token) : resume.AgentId;

        var turnId = await resume.StartTurnAsync(
            "What code did I ask you to remember? Reply with exactly the code.",
            agentId: targetId,
            runtimeType: asNode ? AgentRuntimeType.Agentflow : AgentRuntimeType.Agent
        );
        await resume.WaitIdleAsync();

        Assert.Equal(ProjectConversationTurnStatus.Completed, (await resume.ReadTurnAsync(turnId)).Status);
        Assert.Contains(resume.ReadMessages(turnId), message => HasText(message, "WREN-267"));
        var binding = await resume.QueryAsync(db =>
            db.ProjectConversationBindings.SingleAsync(row => row.ProjectConversationId == resume.ConversationId, token)
        );
        Assert.Equal(initial.ProviderSessionId, binding.ProviderSessionId);
        Assert.True(binding.IsActive);
        Assert.Equal(asNode, !string.IsNullOrEmpty(binding.AgentflowNodeId));
        var providerTurn = Assert.Single(
            JsonSerializer.Deserialize<ProjectProviderTurn[]>(binding.ProviderTurnsJson!, JsonSerializerOptions.Web)!
        );
        Assert.False(string.IsNullOrWhiteSpace(providerTurn.ProviderTurnId));
        if (!asNode)
            Assert.Equal(turnId, providerTurn.ExecutionId);

        Agent CreateAgent(string? threadId) =>
            new()
            {
                Type = AgentType.External,
                ExternalAgentKind = EngineKind.Codex,
                Name = "configured-codex-thread",
                DisplayName = "Configured Codex Thread",
                Extra = JsonSerializer.Serialize(
                    new
                    {
                        threadId,
                        isResume = threadId is not null,
                        codexOptions = new
                        {
                            codexPathOverride = CodexAppServerFixture.ExecutablePath(options.CodexPath),
                        },
                        threadOptions = new
                        {
                            model = options.Model,
                            sandboxMode = "readOnly",
                            skipGitRepoCheck = true,
                            approvalPolicy = "never",
                        },
                    }
                ),
            };
    }

    [Theory(SkipUnless = nameof(CanRunCodexLive), Skip = "Set RunProviderSessionTests in test-data/codex-live.json.")]
    [InlineData("standalone", "answer")]
    [InlineData("node", "answer")]
    [InlineData("node", "cancel")]
    [InlineData("node", "disabled")]
    public async Task RunTurn_CodexNativeQuestion_RespectsInteractionAndFeatureSetting(string position, string scenario)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(45));
        var token = timeout.Token;
        using var user = ExternalAgentHarness.EnterUser();
        var disabled = scenario == "disabled";
        var liveOptions = Assert.IsType<CodexLiveTestOptions>(CodexLiveTestOptions.Current);
        var config = new Dictionary<string, bool>();
        if (disabled)
            config["features.default_mode_request_user_input"] = false;
        await using var harness = await ExternalAgentHarness.CreateAsync(
            new Agent
            {
                Type = AgentType.External,
                ExternalAgentKind = EngineKind.Codex,
                Name = "codex-questions",
                DisplayName = "Codex Questions",
                Extra = JsonSerializer.Serialize(
                    new
                    {
                        codexOptions = new
                        {
                            codexPathOverride = CodexAppServerFixture.ExecutablePath(liveOptions.CodexPath),
                            config,
                        },
                        threadOptions = new
                        {
                            model = liveOptions.Model,
                            sandboxMode = "readOnly",
                            approvalPolicy = "never",
                            skipGitRepoCheck = true,
                        },
                    }
                ),
            },
            new()
        );
        var standalone = position == "standalone";
        var targetId = standalone
            ? harness.AgentId
            : await CreateFlowAsync(harness.Services, harness.AgentId, position, token);
        var turnId = await harness.StartTurnAsync(
            "Use the native request_user_input tool, if available. Ask exactly one question with header Token, "
                + "question Which fixture token should we use?, id token, and options Token A and Token B, each with a short description. "
                + "After any reply or cancellation, or if the tool is unavailable, respond with only QUESTION_DONE.",
            agentId: targetId,
            runtimeType: standalone ? AgentRuntimeType.Agent : AgentRuntimeType.Agentflow
        );

        if (!disabled)
        {
            var request = await WaitForInteractionAsync<UserInputInteraction>(harness, turnId, token);
            Assert.Equal("questions", request.InputKind);
            Assert.Equal("request_user_input", request.Source.ToolName);
            Assert.Equal(standalone ? null : "agent", request.Source.NodePath);
            var question = Assert.Single(request.Payload.GetProperty("questions").EnumerateArray());
            Assert.Equal("token", question.GetProperty("id").GetString());
            var options = question.GetProperty("options").EnumerateArray().ToArray();
            Assert.Equal(2, options.Length);
            var cancelled = scenario == "cancel";
            Assert.True(
                await harness.SubmitResponseAsync(
                    new UserInputResponse
                    {
                        InteractionId = request.InteractionId,
                        Cancelled = cancelled,
                        ResponseData = cancelled
                            ? null
                            : JsonSerializer.SerializeToElement(
                                new
                                {
                                    answers = new Dictionary<string, string>
                                    {
                                        [question.GetProperty("question").GetString()!] = options[0]
                                            .GetProperty("label")
                                            .GetString()!,
                                    },
                                }
                            ),
                    }
                )
            );
        }

        await harness.WaitIdleAsync().WaitAsync(token);
        var messages = harness.ReadMessages(turnId);
        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(turnId)).Status);
        if (disabled)
            Assert.DoesNotContain(messages, AgwMessageClassifier.IsInteractionRequest);
        Assert.Contains(messages, message => HasText(message, "QUESTION_DONE"));
    }

    [Theory]
    [InlineData("standalone", null, false)]
    [InlineData("node", "agent", false)]
    [InlineData("concurrent", "block.member", false)]
    [InlineData("nested", "nested/agent", false)]
    [InlineData("standalone", null, true)]
    [InlineData("node", "agent", true)]
    public async Task RunTurn_SystemAgentAsksTwoQuestionsAtEveryPosition_ContinuesAfterBothAnswers(
        string position,
        string? nodePath,
        bool distributed
    )
    {
        var postgres = distributed ? DurableTestConnections.PostgresConnectionString : null;
        Assert.SkipWhen(distributed && postgres is null, "Requires the isolated PostgreSQL test database.");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(60));
        var token = timeout.Token;
        using var user = ExternalAgentHarness.EnterUser();
        await using var endpoint = await StartAsync(ScriptedAgentHandler.Echo());
        await using var harness = await ExternalAgentHarness.CreateAsync(endpoint, postgres: postgres);
        var requests = new ConcurrentQueue<JsonElement>();
        await using var model = await StartQuestionModelAsync(requests, token);
        var agentId = await CreateQuestionAgentAsync(harness, model.Urls.Single(), token, enableSummary: true);
        var targetId = nodePath is null ? agentId : await CreateFlowAsync(harness.Services, agentId, position, token);
        var runtimeType = nodePath is null ? AgentRuntimeType.Agent : AgentRuntimeType.Agentflow;
        var turnId = await harness.StartTurnAsync("ask both questions", agentId: targetId, runtimeType: runtimeType);

        UserInputInteraction[] pending;
        while (
            (
                pending = (await ReadMessagesAsync())
                    .Where(AgwMessageClassifier.IsInteractionRequest)
                    .Select(InteractionTestData.Read)
                    .OfType<UserInputInteraction>()
                    .ToArray()
            ).Length < 2
        )
        {
            await Task.Delay(TimeSpan.FromMilliseconds(25), token);
        }
        Assert.Equal(2, pending.Length);
        Assert.All(pending, request => Assert.Equal(nodePath, request.Source.NodePath));
        Assert.NotNull(Assert.Single(pending.Select(request => request.Source.ExecutionId).Distinct()));
        Assert.Single(requests);

        await AnswerAsync(pending.Single(request => request.Source.CallId == "question-color"), "Color?", "Blue");
        Assert.Single(requests);
        await AnswerAsync(pending.Single(request => request.Source.CallId == "question-shape"), "Shape?", "Square");
        if (distributed)
        {
            var leases = harness.Services.GetRequiredService<IDurableExecutionLeases>();
            var lease = await leases.TryClaimAsync(turnId, "question-summary", TimeSpan.FromSeconds(30), token);
            Assert.NotNull(lease);
            await harness
                .Services.GetRequiredService<DurableExecutionCoordinator>()
                .RunLeasedSegmentAsync(lease, token);
        }
        else
            await harness.WaitIdleAsync();
        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(turnId)).Status);
        var final = requests.ElementAt(1);
        var toolResults = final
            .GetProperty("messages")
            .EnumerateArray()
            .Where(message => message.GetProperty("role").GetString() == "tool")
            .ToArray();
        Assert.Equal(2, toolResults.Length);
        Assert.Contains(toolResults, message => message.GetRawText().Contains("Blue", StringComparison.Ordinal));
        Assert.Contains(toolResults, message => message.GetRawText().Contains("Square", StringComparison.Ordinal));
        var summaryRequest = Assert.Single(requests.Skip(2));
        var content = summaryRequest.GetProperty("messages")[1].GetProperty("content");
        var transcript =
            content.ValueKind == JsonValueKind.String
                ? content.GetString()!
                : content[0].GetProperty("text").GetString()!;
        Assert.Contains("ask both questions", transcript);
        Assert.Equal(2, transcript.Split("Tool result ask_user_question (question-color):").Length);
        Assert.Equal(2, transcript.Split("Tool result ask_user_question (question-shape):").Length);
        Assert.Contains("\"answer\":\"Blue\"", transcript);
        Assert.Contains("\"answer\":\"Square\"", transcript);
        Assert.Contains("Both answers received.", transcript);
        var messages = await ReadMessagesAsync();
        Assert.Contains(messages, message => HasText(message, "Both answers received."));
        Assert.Contains(messages, message => IsResult(message) && HasText(message, "Summary of both answers."));

        async Task<IReadOnlyList<AgwMessage>> ReadMessagesAsync() =>
            distributed ? await harness.ReadDurableMessagesAsync(turnId) : harness.ReadMessages(turnId);

        async Task AnswerAsync(UserInputInteraction request, string question, string answer)
        {
            var response = new UserInputResponse
            {
                InteractionId = request.InteractionId,
                Cancelled = false,
                ResponseData = JsonSerializer.SerializeToElement(
                    new { answers = new Dictionary<string, string> { [question] = answer } }
                ),
            };
            if (distributed)
                await harness
                    .Services.GetRequiredService<DurableExecutionCoordinator>()
                    .SubmitHumanResponseAsync(new(turnId, response), ExternalAgentHarness.UserId, token);
            else
                Assert.True(await harness.SubmitResponseAsync(response));
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RunTurn_ResultOnly_DeclinesQuestionsAndStreamsCopiedResult(bool asNode)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(25));
        var token = timeout.Token;
        using var user = ExternalAgentHarness.EnterUser();
        await using var endpoint = await StartAsync(ScriptedAgentHandler.Echo());
        await using var harness = await ExternalAgentHarness.CreateAsync(endpoint);
        var requests = new ConcurrentQueue<JsonElement>();
        await using var model = await StartQuestionModelAsync(requests, token);
        var agentId = await CreateQuestionAgentAsync(harness, model.Urls.Single(), token);
        var targetId = asNode ? await CreateFlowAsync(harness.Services, agentId, "node", token) : agentId;
        var turnId = await harness.StartTurnAsync(
            "ask both questions",
            agentId: targetId,
            runtimeType: asNode ? AgentRuntimeType.Agentflow : AgentRuntimeType.Agent,
            resultOnly: true
        );
        await harness.WaitIdleAsync().WaitAsync(token);

        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(turnId)).Status);
        var output = harness.ReadMessages(turnId);
        Assert.DoesNotContain(output, AgwMessageClassifier.IsInteractionRequest);
        Assert.All(output, message => Assert.True(ResultOnlyMessageSink.ShouldWrite(message)));
        var result = Assert.Single(output, AgwMessageClassifier.IsResult);
        var sourceId = Guid.Parse(
            result.AdditionalProperties![AgwMessageClassifier.ResultSourceMessageIdKey]!.ToString()!
        );
        var history = await harness.ReadHistoryAsync();
        var source = Assert.Single(history, row => row.Id == sourceId);
        Assert.Equal(turnId, source.TurnId);
        var continuation = Assert.Single(requests.Skip(1));
        Assert.Equal(
            2,
            continuation
                .GetProperty("messages")
                .EnumerateArray()
                .Count(message =>
                    message.GetProperty("role").GetString() == "tool"
                    && message
                        .GetProperty("content")
                        .ToString()
                        .Contains("cancelled", StringComparison.OrdinalIgnoreCase)
                )
        );
    }

    [Theory]
    [InlineData("standalone")]
    [InlineData("node")]
    [InlineData("concurrent")]
    [InlineData("nested")]
    public async Task RunTurn_AcpWithoutResumeOrLoadAtEveryPosition_ReusesTheLiveSession(string position)
    {
        using var user = AcpAgentHarness.EnterUser();
        await using var agent = await AcpAgentHarness.ScenarioAsync(
            new
            {
                turns = new[]
                {
                    AcpAgentHarness.Turn(AcpAgentHarness.Text("first")),
                    AcpAgentHarness.Turn(AcpAgentHarness.Text("second")),
                },
            }
        );
        var harness = agent.Runtime;
        var targetId =
            position == "standalone"
                ? harness.AgentId
                : await CreateFlowAsync(harness.Services, harness.AgentId, position, AcpAgentHarness.Ct);
        var runtimeType = position == "standalone" ? AgentRuntimeType.Agent : AgentRuntimeType.Agentflow;

        var first = await harness.StartTurnAsync("first prompt", agentId: targetId, runtimeType: runtimeType);
        await harness.WaitIdleAsync();
        await agent.AssertCompletedAsync(first);
        Assert.Contains(harness.ReadMessages(first), message => HasText(message, "first"));

        var second = await harness.StartTurnAsync("second prompt", agentId: targetId, runtimeType: runtimeType);
        await harness.WaitIdleAsync();
        await agent.AssertCompletedAsync(second);
        Assert.Contains(harness.ReadMessages(second), message => HasText(message, "second"));

        Assert.Single(agent.Events("start"));
        Assert.Single(agent.Requests("session/new"));
        Assert.Empty(agent.Requests("session/load"));
        Assert.Empty(agent.Requests("session/resume"));
        var prompts = agent.Requests("session/prompt");
        Assert.Equal(2, prompts.Count);
        Assert.Single(prompts.Select(request => request.GetProperty("sessionId").GetString()).Distinct());
    }

    [Theory]
    [InlineData("standalone", null)]
    [InlineData("node", "agent")]
    [InlineData("concurrent", "block.member")]
    [InlineData("nested", "nested/agent")]
    public async Task Reply_A2AAtEveryPosition_UsesTheSameTurnAndRemoteTask(string position, string? nodePath)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(20));
        var token = timeout.Token;
        using var user = ExternalAgentHarness.EnterUser();
        await using var server = await StartAsync(A2ARemoteAgentTurnRecoveryTests.InputRequiredHandler());
        await using var harness = await ExternalAgentHarness.CreateAsync(server);
        var agentId = harness.AgentId;
        var targetId =
            position == "standalone" ? agentId : await CreateFlowAsync(harness.Services, agentId, position, token);
        var turnId = await harness.StartTurnAsync(
            "ask",
            agentId: targetId,
            runtimeType: position == "standalone" ? AgentRuntimeType.Agent : AgentRuntimeType.Agentflow
        );
        var request = await WaitForInteractionAsync<UserInputInteraction>(harness, turnId, token);
        Assert.Equal("reply", request.InputKind);
        Assert.Equal(nodePath, request.Source.NodePath);
        Assert.NotNull(request.Source.ExecutionId);
        Assert.Equal(nodePath == null, request.Source.ExecutionId == turnId);
        var initial = A2ARemoteAgentTestClient.ReadInput(Assert.Single(server.Requests, item => item.Method == "POST"));
        Assert.Null(initial.TaskId);
        Assert.True(
            await harness.SubmitResponseAsync(
                new UserInputResponse
                {
                    InteractionId = request.InteractionId,
                    Cancelled = false,
                    ResponseData = JsonSerializer.SerializeToElement(
                        new { input = TurnPersistenceTestKit.CreateInput("Paris") }
                    ),
                }
            )
        );
        await harness.WaitIdleAsync();

        var turn = await harness.ReadTurnAsync(turnId);
        Assert.True(
            turn.Status == ProjectConversationTurnStatus.Completed,
            string.Join("\n", harness.ReadMessages(turnId).TakeLast(20).Select(message => message.Serialize()))
        );
        var requests = server
            .Requests.Where(item => item.PathAndQuery.EndsWith("/message:stream", StringComparison.Ordinal))
            .ToArray();
        var reply = A2ARemoteAgentTestClient.ReadInput(requests[^1]);
        Assert.Equal(2, requests.Length);
        Assert.NotNull(reply.ContextId);
        Assert.NotNull(reply.TaskId);
        Assert.Contains(harness.ReadMessages(turnId), message => HasText(message, "done"));
    }

    [Fact]
    public async Task GetAsync_WithoutProjectId_UsesDefaultProjectModeToolBlock()
    {
        var token = TestContext.Current.CancellationToken;
        using var user = ExternalAgentHarness.EnterUser();
        await using var server = await StartAsync(ScriptedAgentHandler.Echo());
        await using var harness = await ExternalAgentHarness.CreateAsync(server);
        var agentId = Guid.CreateVersion7();
        await harness.QueryAsync(db =>
        {
            db.Agents.Add(
                new Agent
                {
                    Id = agentId,
                    Name = "system",
                    Type = AgentType.System,
                }
            );
            db.Projects.Add(
                new Project
                {
                    Id = Guid.CreateVersion7(),
                    Name = ProjectDefaults.DefaultBuiltInName,
                    Type = ProjectType.DefaultBuiltIn,
                    Tools = [new ToolBlockValue { Definition = new ModeToolBlockDefinition() }],
                }
            );
            return db.SaveChangesAsync(token);
        });
        var flowId = await CreateFlowAsync(harness.Services, agentId, "node", token);
        var input = harness.Services.GetRequiredService<ExecutionInputService>();

        var capabilities = await input.GetAsync(AgentRuntimeType.Agentflow, flowId, token);

        var node = Assert.Single(capabilities.AgentNodes);
        Assert.Equal(agentId, node.AgentId);
        Assert.True(node.SupportsMode);
        Assert.Equal(ModeToolBlockDefinition.ExecuteModeName, node.DefaultMode);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task AgentflowTurn_A2AOnlyNodes_MissingWorkspace_CompletesWithoutCreatingDirectory(bool distributed)
    {
        var postgres = distributed ? DurableTestConnections.PostgresConnectionString : null;
        Assert.SkipWhen(distributed && postgres is null, "Requires the isolated PostgreSQL test database.");
        var token = TestContext.Current.CancellationToken;
        using var user = ExternalAgentHarness.EnterUser();
        await using var server = await StartAsync(ScriptedAgentHandler.Echo());
        await using var harness = await ExternalAgentHarness.CreateAsync(
            server,
            createWorkspace: false,
            postgres: postgres
        );
        var flowId = await CreateFlowAsync(harness.Services, harness.AgentId, "node", token);

        var turnId = await harness.StartTurnAsync(
            "hello remote",
            agentId: flowId,
            runtimeType: AgentRuntimeType.Agentflow
        );
        await harness.WaitIdleAsync();

        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(turnId)).Status);
        var messages = distributed ? await harness.ReadDurableMessagesAsync(turnId) : harness.ReadMessages(turnId);
        Assert.Contains(messages, message => IsResult(message) && HasText(message, "hello remote"));
        Assert.False(Directory.Exists(harness.WorkspacePath));
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    public async Task RunTurn_NestedGateAndCheckpoint_ContinuesWithTheChoiceAndPersistsMarkerPath(
        bool distributed,
        bool resultOnly
    )
    {
        var postgres = distributed ? DurableTestConnections.PostgresConnectionString : null;
        Assert.SkipWhen(distributed && postgres is null, "Requires the isolated PostgreSQL test database.");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(60));
        var token = timeout.Token;
        using var user = ExternalAgentHarness.EnterUser();
        await using var endpoint = await StartAsync(ScriptedAgentHandler.Echo());
        await using var harness = await ExternalAgentHarness.CreateAsync(endpoint, postgres: postgres);
        var flows = harness.Services.GetRequiredService<AgentflowAppService>();
        var gateOptions = new HumanGateOptions("Continue?", [new("continue", "Continue")], false);
        var markerOptions = new CheckpointMarkerOptions("After approval");
        var child = await SaveAsync(
            "Nested gate and checkpoint",
            [
                new AgentflowNode
                {
                    NodeId = "gate",
                    Kind = AgentflowNodeKind.HumanGate,
                    RoutingStrategy = AgentflowRoutingStrategy.Choice,
                    ConfigJson = AgentflowDefinitionJson.WriteOptions(gateOptions),
                },
                new AgentflowNode
                {
                    NodeId = "marker",
                    Kind = AgentflowNodeKind.CheckpointMarker,
                    ConfigJson = AgentflowDefinitionJson.WriteOptions(markerOptions),
                },
                new AgentflowNode
                {
                    NodeId = "agent",
                    Kind = AgentflowNodeKind.Agent,
                    RelateId = harness.AgentId,
                },
            ],
            [
                new AgentflowEdge
                {
                    EdgeId = "gate-marker",
                    SourceNodeId = "gate",
                    TargetNodeId = "marker",
                    ChoiceId = "continue",
                },
                new AgentflowEdge
                {
                    EdgeId = "marker-agent",
                    SourceNodeId = "marker",
                    TargetNodeId = "agent",
                },
            ],
            new Dictionary<string, AgentflowNodeOptions> { ["gate"] = gateOptions, ["marker"] = markerOptions }
        );
        var parent = await SaveAsync(
            "Parent of nested gate and checkpoint",
            [
                new AgentflowNode
                {
                    NodeId = "nested",
                    Kind = AgentflowNodeKind.WorkflowAsAgent,
                    RelateId = child,
                },
            ],
            [],
            new Dictionary<string, AgentflowNodeOptions>()
        );
        var turnId = await harness.StartTurnAsync(
            "nested approval fixture",
            agentId: parent,
            runtimeType: AgentRuntimeType.Agentflow,
            resultOnly: resultOnly
        );
        var gate = distributed
            ? Assert.Single(
                (await harness.ReadDurableMessagesAsync(turnId))
                    .Where(AgwMessageClassifier.IsInteractionRequest)
                    .Select(InteractionTestData.Read)
                    .OfType<WorkflowGateInteraction>()
            )
            : await WaitForInteractionAsync<WorkflowGateInteraction>(harness, turnId, token);
        Assert.Equal("nested/gate", gate.Source.NodePath);
        Assert.Equal("Continue?", gate.Prompt);
        var decision = new WorkflowGateDecision
        {
            InteractionId = gate.InteractionId,
            Approved = true,
            ChoiceId = "continue",
        };

        if (distributed)
        {
            var coordinator = harness.Services.GetRequiredService<DurableExecutionCoordinator>();
            await coordinator.SubmitHumanResponseAsync(new(turnId, decision), ExternalAgentHarness.UserId, token);
            var leases = harness.Services.GetRequiredService<IDurableExecutionLeases>();
            var lease = await leases.TryClaimAsync(turnId, "nested-resume", TimeSpan.FromSeconds(30), token);
            Assert.NotNull(lease);
            await coordinator.RunLeasedSegmentAsync(lease, token);
        }
        else
        {
            Assert.True(await harness.SubmitResponseAsync(decision));
            await harness.WaitIdleAsync().WaitAsync(token);
        }

        var messages = distributed ? await harness.ReadDurableMessagesAsync(turnId) : harness.ReadMessages(turnId);
        var turn = await harness.ReadTurnAsync(turnId);
        Assert.True(
            turn.Status == ProjectConversationTurnStatus.Completed,
            $"Turn ended with {turn.Status} ({turn.ErrorCode}). "
                + string.Join(
                    " ",
                    messages
                        .SelectMany(message => message.Contents)
                        .OfType<AgwErrorContent>()
                        .Select(error => error.Content)
                )
        );
        Assert.Contains(
            endpoint.Requests,
            request => request.PathAndQuery.EndsWith("/message:stream", StringComparison.Ordinal)
        );
        var checkpointCount = await harness.QueryAsync(db =>
            db.AgentflowCheckpoints.CountAsync(checkpoint => checkpoint.SourceTurnId == turnId, token)
        );
        Assert.Equal(1, checkpointCount);
        var marker = Assert.Single(
            messages,
            message => AgwMessageClassifier.GetMessageType(message) == AgwMessageTypes.AgentflowCheckpoint
        );
        Assert.Equal("nested/marker", marker.AdditionalProperties!["nodePath"]?.ToString());
        Assert.Contains(messages, message => IsResult(message) && HasText(message, "nested approval fixture"));

        async Task<Guid> SaveAsync(
            string name,
            IReadOnlyList<AgentflowNode> middleNodes,
            IReadOnlyList<AgentflowEdge> middleEdges,
            IReadOnlyDictionary<string, AgentflowNodeOptions> options
        )
        {
            var definition = new AgentflowDefinition(
                [
                    new AgentflowNode
                    {
                        NodeId = "input",
                        Kind = AgentflowNodeKind.Input,
                        RoutingStrategy = AgentflowRoutingStrategy.FanOut,
                    },
                    .. middleNodes,
                    new AgentflowNode { NodeId = "output", Kind = AgentflowNodeKind.Output },
                ],
                [
                    new AgentflowEdge
                    {
                        EdgeId = "from-input",
                        SourceNodeId = "input",
                        TargetNodeId = middleNodes[0].NodeId,
                    },
                    .. middleEdges,
                    new AgentflowEdge
                    {
                        EdgeId = "to-output",
                        SourceNodeId = middleNodes[^1].NodeId,
                        TargetNodeId = "output",
                    },
                ],
                [],
                options,
                new Dictionary<string, IReadOnlyList<AgentflowConditionRule>>()
            );
            Assert.Empty(await flows.ValidateAsync(null, name, definition, token));
            var flow = await flows.CreateAsync(name, null, definition, token);
            await flows.PublishAsync(flow.Id, 1, token);
            return flow.Id;
        }
    }

    [Fact]
    public async Task RestoreCheckpoint_WaitingA2ANode_RequestsAReplyForANewRemoteTask()
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(30));
        var token = timeout.Token;
        using var user = ExternalAgentHarness.EnterUser();
        await using var server = await StartAsync(A2ARemoteAgentTurnRecoveryTests.InputRequiredHandler());
        await using var harness = await ExternalAgentHarness.CreateAsync(server);
        var flowId = await CreateCheckpointQuestionFlowAsync(harness, harness.AgentId, token);
        var turnId = await harness.StartTurnAsync("ask", agentId: flowId, runtimeType: AgentRuntimeType.Agentflow);
        var original = await WaitForInteractionAsync<UserInputInteraction>(harness, turnId, token);
        var gate = await WaitForInteractionAsync<WorkflowGateInteraction>(harness, turnId, token);
        Assert.True(
            await harness.SubmitResponseAsync(
                new WorkflowGateDecision
                {
                    InteractionId = gate.InteractionId,
                    Approved = true,
                    ChoiceId = "save",
                }
            )
        );

        Guid? checkpoint;
        while (
            !(
                checkpoint = await harness.QueryAsync(db =>
                    db.AgentflowCheckpoints.Where(item => item.SourceTurnId == turnId)
                        .Select(item => (Guid?)item.Id)
                        .SingleOrDefaultAsync(token)
                )
            ).HasValue
        )
        {
            await Task.Delay(TimeSpan.FromMilliseconds(25), token);
        }
        harness.Interrupt();
        await harness.WaitIdleAsync();
        Assert.Equal(ProjectConversationTurnStatus.Interrupted, (await harness.ReadTurnAsync(turnId)).Status);
        var abandonedTask = Assert.Single(server.CanceledTaskIds);

        var snapshot = await harness
            .Services.GetRequiredService<AgentflowCheckpointStore>()
            .PrepareInProcessResumeAsync(
                checkpoint.Value,
                harness.ProjectId,
                ExternalAgentHarness.ContextId,
                flowId,
                ExternalAgentHarness.UserId,
                token
            );
        var saved = Assert.Single(snapshot.Checkpoint.RecoveryPoints);
        Assert.Equal(original.Source.ExecutionId, saved.ExecutionId);
        var resumedId = await harness.StartTurnAsync(
            string.Empty,
            agentId: flowId,
            runtimeType: AgentRuntimeType.Agentflow,
            resumeCheckpoint: snapshot
        );
        var resumed = await WaitForInteractionAsync<UserInputInteraction>(harness, resumedId, token);
        Assert.Equal(original.Source.NodePath, resumed.Source.NodePath);
        Assert.NotEqual(original.Source.ExecutionId, resumed.Source.ExecutionId);
        Assert.NotEqual(original.InteractionId, resumed.InteractionId);
        Assert.True(
            await harness.SubmitResponseAsync(
                new UserInputResponse
                {
                    InteractionId = resumed.InteractionId,
                    Cancelled = false,
                    ResponseData = JsonSerializer.SerializeToElement(
                        new { input = TurnPersistenceTestKit.CreateInput("Paris") }
                    ),
                }
            )
        );
        await harness.WaitIdleAsync();
        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(resumedId)).Status);
        var sends = server
            .Requests.Where(item => item.PathAndQuery.EndsWith("/message:stream", StringComparison.Ordinal))
            .Select(A2ARemoteAgentTestClient.ReadInput)
            .ToArray();
        Assert.Equal(3, sends.Length);
        Assert.Null(sends[1].TaskId);
        Assert.NotNull(sends[2].TaskId);
        Assert.NotEqual(abandonedTask, sends[2].TaskId);
    }

    [Fact]
    public async Task RestoreCheckpoint_DistributedWaitResumes_IncludesSourceTurnInSummary()
    {
        var postgres = DurableTestConnections.PostgresConnectionString;
        Assert.SkipWhen(postgres is null, "Requires the isolated PostgreSQL test database.");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(60));
        var token = timeout.Token;
        using var user = ExternalAgentHarness.EnterUser();
        await using var endpoint = await StartAsync(ScriptedAgentHandler.Echo());
        await using var harness = await ExternalAgentHarness.CreateAsync(endpoint, postgres: postgres);
        var requests = new ConcurrentQueue<JsonElement>();
        await using var model = await StartQuestionModelAsync(requests, token, sequential: true);
        var agentId = await CreateQuestionAgentAsync(harness, model.Urls.Single(), token, enableSummary: true);
        var flowId = await CreateCheckpointQuestionFlowAsync(harness, agentId, token);
        var coordinator = harness.Services.GetRequiredService<DurableExecutionCoordinator>();
        var checkpoint = await RecordWaitingQuestionCheckpointAsync(harness, flowId, token);

        var resumed = Guid.CreateVersion7();
        var snapshot = await coordinator.ResumeCheckpointAsync(
            checkpoint,
            resumed,
            harness.ProjectId,
            ExternalAgentHarness.ContextId,
            flowId,
            ExternalAgentHarness.UserId,
            token
        );
        Assert.NotNull(Assert.Single(snapshot.Checkpoint.RecoveryPoints).InstanceCheckpoint);
        await RunQuestionSegmentAsync(harness, resumed, token);
        var restoredQuestion = Assert.Single(
            (await ReadDurableInteractionsAsync(harness, resumed)).OfType<UserInputInteraction>()
        );
        Assert.Equal("question-shape", restoredQuestion.Source.CallId);
        await AnswerDurableQuestionAsync(coordinator, resumed, restoredQuestion, "Shape?", "Square", token);
        await RunQuestionSegmentAsync(harness, resumed, token);

        await AssertCheckpointSummaryAsync(harness, resumed, requests);
    }

    private static async Task AssertCheckpointSummaryAsync(
        ExternalAgentHarness harness,
        Guid resumed,
        IEnumerable<JsonElement> requests
    )
    {
        var turn = await harness.ReadTurnAsync(resumed);
        var errors = (await harness.ReadDurableMessagesAsync(resumed))
            .SelectMany(message => message.Contents)
            .OfType<AgwErrorContent>()
            .Select(error => error.Content);
        Assert.True(
            turn.Status == ProjectConversationTurnStatus.Completed,
            $"{turn.Status} ({turn.ErrorCode}): {string.Join("; ", errors)}"
        );
        var summaryRequest = Assert.Single(
            requests,
            request => !request.TryGetProperty("stream", out var stream) || !stream.GetBoolean()
        );
        var transcript = summaryRequest.GetProperty("messages")[1].GetProperty("content").ToString();
        Assert.Contains("checkpoint source input", transcript);
        Assert.Contains("Color?", transcript);
        Assert.Contains("Shape?", transcript);
        Assert.Contains("Blue", transcript);
        Assert.Contains("Square", transcript);
        Assert.Equal(2, transcript.Split("Tool result ask_user_question (question-color):").Length);
        Assert.Equal(2, transcript.Split("Tool result ask_user_question (question-shape):").Length);
        Assert.Contains("Both answers received.", transcript);
    }

    private static async Task<Guid> RecordWaitingQuestionCheckpointAsync(
        ExternalAgentHarness harness,
        Guid flowId,
        CancellationToken token
    )
    {
        var coordinator = harness.Services.GetRequiredService<DurableExecutionCoordinator>();
        var source = await harness.StartTurnAsync(
            "checkpoint source input",
            agentId: flowId,
            runtimeType: AgentRuntimeType.Agentflow
        );
        var pending = await ReadDurableInteractionsAsync(harness, source);
        var question = Assert.Single(pending.OfType<UserInputInteraction>());
        await AnswerDurableQuestionAsync(coordinator, source, question, "Color?", "Blue", token);
        await RunQuestionSegmentAsync(harness, source, token);
        Assert.Contains(
            (await ReadDurableInteractionsAsync(harness, source)).OfType<UserInputInteraction>(),
            request => request.Source.CallId == "question-shape"
        );
        var decision = new WorkflowGateDecision
        {
            InteractionId = Assert.Single(pending.OfType<WorkflowGateInteraction>()).InteractionId,
            Approved = true,
            ChoiceId = "save",
        };
        Assert.True(
            await coordinator.SubmitHumanResponseAsync(new(source, decision), ExternalAgentHarness.UserId, token)
        );
        await RunQuestionSegmentAsync(harness, source, token);
        var checkpoint = await harness.QueryAsync(db =>
            db.AgentflowCheckpoints.Where(item => item.SourceTurnId == source)
                .Select(item => item.Id)
                .SingleAsync(token)
        );
        Assert.True(
            await coordinator.InterruptAsync(source, ExternalAgentHarness.UserId, "test checkpoint restore", token)
        );
        return checkpoint;
    }

    private static async Task RunQuestionSegmentAsync(
        ExternalAgentHarness harness,
        Guid turnId,
        CancellationToken token
    )
    {
        var leases = harness.Services.GetRequiredService<IDurableExecutionLeases>();
        var lease = await leases.TryClaimAsync(turnId, "restore-question-summary", TimeSpan.FromSeconds(30), token);
        Assert.NotNull(lease);
        await harness.Services.GetRequiredService<DurableExecutionCoordinator>().RunLeasedSegmentAsync(lease, token);
    }

    private static async Task<InteractionRequest[]> ReadDurableInteractionsAsync(
        ExternalAgentHarness harness,
        Guid turnId
    ) =>
        (await harness.ReadDurableMessagesAsync(turnId))
            .Where(AgwMessageClassifier.IsInteractionRequest)
            .Select(InteractionTestData.Read)
            .ToArray();

    private static async Task AnswerDurableQuestionAsync(
        DurableExecutionCoordinator coordinator,
        Guid turnId,
        UserInputInteraction request,
        string question,
        string answer,
        CancellationToken token
    )
    {
        var response = new UserInputResponse
        {
            InteractionId = request.InteractionId,
            Cancelled = false,
            ResponseData = JsonSerializer.SerializeToElement(
                new { answers = new Dictionary<string, string> { [question] = answer } }
            ),
        };
        Assert.True(
            await coordinator.SubmitHumanResponseAsync(new(turnId, response), ExternalAgentHarness.UserId, token)
        );
    }

    private static async Task<Guid> CreateCheckpointQuestionFlowAsync(
        ExternalAgentHarness harness,
        Guid agentId,
        CancellationToken token
    )
    {
        var flows = harness.Services.GetRequiredService<AgentflowAppService>();
        var gateOptions = new HumanGateOptions("Save?", [new("save", "Save")], false);
        var checkpointOptions = new CheckpointMarkerOptions("Before reply");
        var definition = new AgentflowDefinition(
            [
                new AgentflowNode
                {
                    NodeId = "input",
                    Kind = AgentflowNodeKind.Input,
                    RoutingStrategy = AgentflowRoutingStrategy.FanOut,
                },
                new AgentflowNode
                {
                    NodeId = "agent",
                    Kind = AgentflowNodeKind.Agent,
                    RelateId = agentId,
                },
                new AgentflowNode
                {
                    NodeId = "gate",
                    Kind = AgentflowNodeKind.HumanGate,
                    RoutingStrategy = AgentflowRoutingStrategy.Choice,
                    ConfigJson = AgentflowDefinitionJson.WriteOptions(gateOptions),
                },
                new AgentflowNode
                {
                    NodeId = "checkpoint",
                    Kind = AgentflowNodeKind.CheckpointMarker,
                    ConfigJson = AgentflowDefinitionJson.WriteOptions(checkpointOptions),
                },
                new AgentflowNode { NodeId = "output", Kind = AgentflowNodeKind.Output },
            ],
            [
                new AgentflowEdge
                {
                    EdgeId = "ask",
                    SourceNodeId = "input",
                    TargetNodeId = "agent",
                },
                new AgentflowEdge
                {
                    EdgeId = "choose",
                    SourceNodeId = "input",
                    TargetNodeId = "gate",
                },
                new AgentflowEdge
                {
                    EdgeId = "save",
                    SourceNodeId = "gate",
                    TargetNodeId = "checkpoint",
                    ChoiceId = "save",
                },
                new AgentflowEdge
                {
                    EdgeId = "agent-output",
                    SourceNodeId = "agent",
                    TargetNodeId = "output",
                },
                new AgentflowEdge
                {
                    EdgeId = "checkpoint-output",
                    SourceNodeId = "checkpoint",
                    TargetNodeId = "output",
                },
            ],
            [],
            new Dictionary<string, AgentflowNodeOptions> { ["gate"] = gateOptions, ["checkpoint"] = checkpointOptions },
            new Dictionary<string, IReadOnlyList<AgentflowConditionRule>>()
        );
        Assert.Empty(await flows.ValidateAsync(null, "Concurrent checkpoint", definition, token));
        var flow = await flows.CreateAsync("Concurrent checkpoint", null, definition, token);
        await flows.PublishAsync(flow.Id, 1, token);
        return flow.Id;
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task InterruptAsync_A2AReplyHasNotReachedRemote_CancelsTaskAndClosesInstance(bool answered)
    {
        var postgres = DurableTestConnections.PostgresConnectionString;
        Assert.SkipWhen(postgres is null, "Requires the isolated PostgreSQL test database.");
        var token = TestContext.Current.CancellationToken;
        using var user = ExternalAgentHarness.EnterUser();
        await using var endpoint = await StartAsync(A2ARemoteAgentTurnRecoveryTests.InputRequiredHandler());
        await using var harness = await ExternalAgentHarness.CreateAsync(endpoint, postgres: postgres);
        var agentflowId = await CreateFlowAsync(harness.Services, harness.AgentId, "node", token);
        var turnId = await harness.StartTurnAsync("ask", agentId: agentflowId, runtimeType: AgentRuntimeType.Agentflow);
        var messages = await harness.ReadDurableMessagesAsync(turnId);
        var request = Assert.IsType<UserInputInteraction>(
            InteractionTestData.Read(Assert.Single(messages, AgwMessageClassifier.IsInteractionRequest))
        );
        Assert.Equal("reply", request.InputKind);
        var task = await harness.ReadSessionAsync();
        var coordinator = harness.Services.GetRequiredService<DurableExecutionCoordinator>();
        if (answered)
        {
            var response = new UserInputResponse
            {
                InteractionId = request.InteractionId,
                Cancelled = false,
                ResponseData = JsonSerializer.SerializeToElement(
                    new { input = TurnPersistenceTestKit.CreateInput("Paris") }
                ),
            };
            await coordinator.SubmitHumanResponseAsync(new(turnId, response), ExternalAgentHarness.UserId, token);
        }

        Assert.True(await coordinator.InterruptAsync(turnId, ExternalAgentHarness.UserId, "test interrupt", token));

        Assert.Equal(task.TaskId, Assert.Single(endpoint.CanceledTaskIds));
        Assert.Equal(ProjectConversationTurnStatus.Interrupted, (await harness.ReadTurnAsync(turnId)).Status);
        Assert.Single(
            endpoint.Requests,
            request => request.PathAndQuery.EndsWith("/message:stream", StringComparison.Ordinal)
        );
        var instance = await harness.QueryAsync(db =>
            db.DurableExecutionInstances.SingleAsync(
                row => row.TurnId == turnId && row.Id == request.Source.ExecutionId,
                token
            )
        );
        Assert.Equal(DurableInstanceStatus.Closed, instance.Status);
    }

    private static async Task<T> WaitForInteractionAsync<T>(
        ExternalAgentHarness harness,
        Guid turnId,
        CancellationToken token
    )
        where T : InteractionRequest
    {
        while (true)
        {
            var messages = harness.ReadMessages(turnId);
            var request = messages
                .Where(AgwMessageClassifier.IsInteractionRequest)
                .Select(InteractionTestData.Read)
                .OfType<T>()
                .SingleOrDefault();
            if (request is not null)
                return request;
            if (messages.Any(AgwMessageClassifier.IsTurnFinished))
            {
                var turn = await harness.ReadTurnAsync(turnId);
                var errors = messages.SelectMany(message => message.Contents).OfType<AgwErrorContent>();
                Assert.Fail(
                    $"Turn ended with status {turn.Status} and error {turn.ErrorCode} before requesting {typeof(T).Name}. "
                        + string.Join("\n", errors.Select(error => error.Content))
                );
            }
            await Task.Delay(TimeSpan.FromMilliseconds(25), token);
        }
    }

    private static async Task<Guid> CreateQuestionAgentAsync(
        ExternalAgentHarness harness,
        string endpoint,
        CancellationToken token,
        bool enableSummary = false
    )
    {
        var agentId = Guid.CreateVersion7();
        await harness.QueryAsync(db =>
        {
            var relation = new ModelProviderRelation
            {
                Id = Guid.CreateVersion7(),
                Model = new AgwAiModel { Id = Guid.CreateVersion7(), Name = "question-model" },
                Provider = new Provider
                {
                    Id = Guid.CreateVersion7(),
                    Name = "question-provider",
                    Endpoint = endpoint,
                    ProviderType = ProviderType.OpenAIChatCompletions,
                    AuthConfigs = [new ProviderAuthConfig { ApiKey = "test-key" }],
                },
            };
            db.ModelProviders.Add(relation);
            db.Agents.Add(
                new Agent
                {
                    Id = agentId,
                    Name = "question-agent",
                    DisplayName = "Question Agent",
                    ModelProviderId = relation.Id,
                    EnableSummary = enableSummary,
                    Tools = [new ToolValue { Definition = new AskUserQuestionToolDefinition() }],
                }
            );
            return db.SaveChangesAsync(token);
        });
        return agentId;
    }

    private static async Task<WebApplication> StartQuestionModelAsync(
        ConcurrentQueue<JsonElement> requests,
        CancellationToken token,
        bool sequential = false
    )
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.ConfigureKestrel(options => options.Listen(IPAddress.Loopback, 0));
        builder.Logging.ClearProviders();
        var app = builder.Build();
        app.MapPost(
            "/chat/completions",
            async context =>
            {
                using var payload = await JsonDocument.ParseAsync(
                    context.Request.Body,
                    cancellationToken: context.RequestAborted
                );
                var request = payload.RootElement;
                requests.Enqueue(request.Clone());
                if (!request.TryGetProperty("stream", out var stream) || !stream.GetBoolean())
                {
                    await context.Response.WriteAsJsonAsync(
                        new
                        {
                            id = "summary",
                            @object = "chat.completion",
                            created = 1,
                            model = "question-model",
                            choices = new[]
                            {
                                new
                                {
                                    index = 0,
                                    finish_reason = "stop",
                                    message = new { role = "assistant", content = "Summary of both answers." },
                                },
                            },
                        },
                        context.RequestAborted
                    );
                    return;
                }
                var answerCount = request
                    .GetProperty("messages")
                    .EnumerateArray()
                    .Count(message => message.GetProperty("role").GetString() == "tool");
                var calls = (sequential, answerCount) switch
                {
                    (false, 0) => new[]
                    {
                        Question(0, "question-color", "Color?", "Color", "Blue", "Red"),
                        Question(1, "question-shape", "Shape?", "Shape", "Square", "Circle"),
                    },
                    (true, 0) => [Question(0, "question-color", "Color?", "Color", "Blue", "Red")],
                    (true, 1) => [Question(0, "question-shape", "Shape?", "Shape", "Square", "Circle")],
                    _ => [],
                };
                var answered = calls.Length == 0;
                object delta = answered
                    ? new { role = "assistant", content = "Both answers received." }
                    : new { role = "assistant", tool_calls = calls };
                var chunk = JsonSerializer.Serialize(
                    new
                    {
                        id = answered ? "answer" : "questions",
                        @object = "chat.completion.chunk",
                        created = 1,
                        model = "question-model",
                        choices = new[]
                        {
                            new
                            {
                                index = 0,
                                finish_reason = answered ? "stop" : "tool_calls",
                                delta,
                            },
                        },
                    }
                );
                context.Response.ContentType = "text/event-stream";
                await context.Response.WriteAsync($"data: {chunk}\n\ndata: [DONE]\n\n", context.RequestAborted);
            }
        );
        await app.StartAsync(token);
        return app;

        static object Question(int index, string id, string question, string header, string first, string second) =>
            new
            {
                index,
                id,
                type = "function",
                function = new
                {
                    name = ToolDefinitionNames.AskUserQuestion,
                    arguments = JsonSerializer.Serialize(
                        new
                        {
                            questions = new[]
                            {
                                new
                                {
                                    question,
                                    header,
                                    options = new[]
                                    {
                                        new { label = first, description = first },
                                        new { label = second, description = second },
                                    },
                                },
                            },
                        }
                    ),
                },
            };
    }

    private static async Task<Guid> CreateFlowAsync(
        IServiceProvider services,
        Guid agentId,
        string position,
        CancellationToken cancellationToken
    )
    {
        var flows = services.GetRequiredService<AgentflowAppService>();
        if (position == "nested")
        {
            var inner = await CreateFlowAsync(services, agentId, "node", cancellationToken);
            return await SaveAsync(
                new AgentflowNode
                {
                    NodeId = "nested",
                    Kind = AgentflowNodeKind.WorkflowAsAgent,
                    RelateId = inner,
                },
                []
            );
        }
        if (position == "concurrent")
        {
            return await SaveAsync(
                new AgentflowNode { NodeId = "block", Kind = AgentflowNodeKind.ConcurrentBlock },
                [
                    new AgentflowBlockMember
                    {
                        NodeId = "block",
                        MemberId = "member",
                        Name = "Member",
                        Kind = AgentflowNodeKind.Agent,
                        RelateId = agentId,
                    },
                ]
            );
        }
        return await SaveAsync(
            new AgentflowNode
            {
                NodeId = "agent",
                Kind = AgentflowNodeKind.Agent,
                RelateId = agentId,
            },
            []
        );

        async Task<Guid> SaveAsync(AgentflowNode worker, IReadOnlyList<AgentflowBlockMember> members)
        {
            var flow = await flows.CreateAsync(
                $"Acceptance {position}",
                null,
                new AgentflowDefinition(
                    [
                        new AgentflowNode
                        {
                            NodeId = "input",
                            Kind = AgentflowNodeKind.Input,
                            RoutingStrategy = AgentflowRoutingStrategy.FanOut,
                        },
                        worker,
                        new AgentflowNode { NodeId = "output", Kind = AgentflowNodeKind.Output },
                    ],
                    [
                        new AgentflowEdge
                        {
                            EdgeId = "in",
                            SourceNodeId = "input",
                            TargetNodeId = worker.NodeId,
                        },
                        new AgentflowEdge
                        {
                            EdgeId = "out",
                            SourceNodeId = worker.NodeId,
                            TargetNodeId = "output",
                        },
                    ],
                    members
                ),
                cancellationToken
            );
            await flows.PublishAsync(flow.Id, 1, cancellationToken);
            return flow.Id;
        }
    }
}
