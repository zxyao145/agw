using System.Runtime.CompilerServices;
using System.Text.Json;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Agents.Execution.Agentflows.Checkpoints.Durable;
using Agw.Agents.Execution.Agentflows.Workflows;
using Agw.Agents.Execution.Agents.Sessions;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.HumanInteraction;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.HumanInteraction.Durable.Contracts;
using Agw.Agents.Execution.HumanInteraction.Infrastructure.Maf;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Runtimes.Durable.Contracts;
using Agw.Projects.Application.History;
using Agw.Projects.Contracts.History;
using Agw.Projects.Contracts.Runtime;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Exceptions;
using Microsoft.Agents.AI;
using Microsoft.Agents.AI.Workflows;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging.Abstractions;

namespace Agw.Agents.Tests;

public partial class AgentflowTurnExecutorTests
{
    [Fact]
    public async Task ExecuteStreamingAsync_UpdatesAndOutput_PreservesOrder()
    {
        var agent = new ScriptedAgent(["first", "second"]);
        var fixture = CreateCharacterizationFixture([AgentflowNodeKind.Agent, AgentflowNodeKind.Output], _ => agent);

        var messages = await CollectAsync(
            fixture.Service.ExecuteStreamingAsync(fixture.Flow.Id, "input", TestContext.Current.CancellationToken)
        );

        Assert.Equal(["input", "first", "second", "firstsecond"], ConversationShapes(messages));
        Assert.Equal(1, agent.DisposeCount);
    }

    [Fact]
    public async Task ExecuteStreamingAsync_ThreeSequentialNodes_ReportsCompletedSuperstepsAsStepCount()
    {
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.Agent, AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            _ => new ScriptedAgent(["answer"])
        );

        await CollectAsync(
            fixture.Service.ExecuteStreamingAsync(fixture.Flow.Id, "input", TestContext.Current.CancellationToken)
        );

        // 用同一拓扑直接运行 MAF Workflow，数出完成的 Superstep 作为对照。
        // Run the same topology directly on MAF and count the completed Supersteps as the reference.
        var workflow = new AgentflowWorkflowCompiler(NullLogger<AgentflowWorkflowCompiler>.Instance)
            .Compile(
                fixture.Flow,
                AgentflowTurnTestHost.FirstRevision.RootRevision,
                fixture.Nodes,
                fixture.Edges.Queryable.ToList(),
                [],
                fixture
                    .Nodes.Where(node => node.Kind == AgentflowNodeKind.Agent)
                    .ToDictionary(node => node.NodeId, AIAgent (_) => new ScriptedAgent(["answer"]))
            )!
            .Workflow;
        await using var run = await InProcessExecution.RunStreamingAsync(
            workflow,
            new List<ChatMessage> { new(ChatRole.User, "input") },
            cancellationToken: TestContext.Current.CancellationToken
        );
        await run.TrySendMessageAsync(new TurnToken(emitEvents: true));
        var supersteps = 0;
        await foreach (var evt in run.WatchStreamAsync(TestContext.Current.CancellationToken))
            if (evt is SuperStepCompletedEvent)
                supersteps++;

        var outcome = fixture.Service.LastScope!.Outcome!;
        Assert.Equal(Agw.Agents.Execution.Turns.TurnOutcomeStatus.Completed, outcome.Status);
        Assert.True(supersteps > 3);
        Assert.Equal(supersteps, outcome.StepCount);
    }

    [Fact]
    public async Task ExecuteAsync_UpdatesAndOutput_ReturnsMessageStream()
    {
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            _ => new ScriptedAgent(["first", "second"])
        );

        var messages = await fixture.Service.ExecuteAsync(
            fixture.Flow.Id,
            Guid.CreateVersion7(),
            "input",
            TestContext.Current.CancellationToken,
            contextId: " context "
        );

        Assert.Equal(["input", "first", "second", "firstsecond"], ConversationShapes(messages));
    }

    [Fact]
    public async Task ExecuteStreamingAsync_WorkflowFailure_EmitsErrorAndDisposes()
    {
        var agent = new ScriptedAgent([], fail: true);
        var fixture = CreateCharacterizationFixture([AgentflowNodeKind.Agent, AgentflowNodeKind.Output], _ => agent);

        var messages = await CollectAsync(
            fixture.Service.ExecuteStreamingAsync(fixture.Flow.Id, "input", TestContext.Current.CancellationToken)
        );

        Assert.Equal(["input", "workflow-error"], ConversationShapes(messages));
        Assert.Equal(
            "scripted failure",
            ErrorText(Assert.Single(messages, message => MessageShape(message) == "workflow-error"))
        );
        Assert.Equal(1, agent.DisposeCount);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ExecuteStreamingAsync_HumanGateRejectedOrUnavailable_StopsBeforeAgent(bool unavailable)
    {
        var agent = new ScriptedAgent(["must not run"]);
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.HumanGate, AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            _ => agent
        );

        var messages = await CollectAsync(
            fixture.Service.ExecuteStreamingAsync(
                fixture.Flow.Id,
                "input",
                TestContext.Current.CancellationToken,
                interactionHandler: unavailable ? null : new FixedApprovalHandler(false)
            )
        );

        Assert.Equal(
            unavailable ? ["input", "human-gate-unavailable"] : ["input", "human-gate-rejected"],
            ConversationShapes(messages)
        );
        Assert.Empty(agent.Inputs);
        Assert.Equal(1, agent.DisposeCount);
    }

    [Fact]
    public async Task ExecuteStreamingAsync_HumanGateApproved_PreservesRequestPayloadAndSequence()
    {
        var agent = new ScriptedAgent(["done"]);
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.HumanGate, AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            _ => agent
        );
        fixture.Nodes[0].ConfigJson =
            """{"humanPrompt":" Approve now ","choices":[{"choiceId":"choice-1","label":"Approve"}],"allowResponseText":true}""";

        var handler = new FixedApprovalHandler(true, " accepted ");
        var messages = await CollectAsync(
            fixture.Service.ExecuteStreamingAsync(
                fixture.Flow.Id,
                "input",
                TestContext.Current.CancellationToken,
                interactionHandler: handler
            )
        );

        Assert.Equal(["input", "done", "done"], ConversationShapes(messages));
        var gate = Assert.IsType<WorkflowGateInteraction>(Assert.Single(handler.Requests));
        Assert.Equal("Approve now", gate.Prompt);
        Assert.Equal("choice-1", Assert.Single(gate.Choices).ChoiceId);
        Assert.True(gate.AllowResponseText);
        Assert.Equal("input", gate.InputPreview);
        Assert.Single(agent.Inputs);
    }

    [Fact]
    public async Task ExecuteStreamingAsync_ToolApprovalWithoutChannel_EmitsUnavailable()
    {
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            _ => new ApprovalRequestAgent()
        );

        var messages = await CollectAsync(
            fixture.Service.ExecuteStreamingAsync(fixture.Flow.Id, "input", TestContext.Current.CancellationToken)
        );

        Assert.Equal(["input", "", "tool-approval-unavailable"], ConversationShapes(messages));
        var unavailable = Assert.Single(messages, message => MessageShape(message) == "tool-approval-unavailable");
        Assert.Equal("approval-1", unavailable.AdditionalProperties!["providerRequestId"]);
    }

    [Fact]
    public async Task ExecuteStreamingAsync_ConsumerStopsEarly_AwaitsAgentDisposal()
    {
        var agent = new ScriptedAgent(["first", "second"]);
        var fixture = CreateCharacterizationFixture([AgentflowNodeKind.Agent, AgentflowNodeKind.Output], _ => agent);

        await using (
            var enumerator = fixture
                .Service.ExecuteStreamingAsync(fixture.Flow.Id, "input", TestContext.Current.CancellationToken)
                .GetAsyncEnumerator(TestContext.Current.CancellationToken)
        )
        {
            Assert.True(await MoveNextConversationMessageAsync(enumerator));
            Assert.Equal("input", MessageShape(enumerator.Current));
            Assert.True(await MoveNextConversationMessageAsync(enumerator));
            Assert.Equal("first", MessageShape(enumerator.Current));
        }

        Assert.Equal(1, agent.DisposeCount);
    }

    [Fact]
    public async Task ExecuteDurableSegmentAsync_FirstSegment_CompletesWithoutTerminalMessage()
    {
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            _ => new ScriptedAgent(["first", "second"])
        );
        var manifest = CreateManifest(fixture.Flow.Id);
        var sink = new RecordingSegmentSink();

        var result = await fixture.Service.ExecuteDurableSegmentInScopeAsync(
            manifest,
            new(manifest.TurnId, 0, [], null),
            sink,
            TestContext.Current.CancellationToken
        );

        Assert.Equal(DurableExecutionSegmentStatus.Completed, result.Status);
        Assert.Equal(manifest.TurnId, result.TurnId);
        Assert.Equal(0, result.SegmentIndex);
        Assert.Equal(["input", "first", "second", "firstsecond"], ConversationShapes(sink.Messages));
        Assert.Empty(result.PendingInteractions);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ExecuteDurableSegmentAsync_HumanGateCheckpoint_RestoresPersistedResponse(bool approved)
    {
        var fixture = CreateCharacterizationFixture([
            AgentflowNodeKind.HumanGate,
            AgentflowNodeKind.Agent,
            AgentflowNodeKind.Output,
        ]);
        var manifest = CreateManifest(fixture.Flow.Id);
        var sink = new RecordingSegmentSink();
        var waiting = await fixture.Service.ExecuteDurableSegmentInScopeAsync(
            manifest,
            new(manifest.TurnId, 0, [], null),
            sink,
            TestContext.Current.CancellationToken
        );
        Assert.Equal(DurableExecutionSegmentStatus.WaitingForHuman, waiting.Status);
        Assert.Equal(["input"], ConversationShapes(sink.Messages));
        var request = Assert.Single(waiting.PendingInteractions);
        Assert.NotNull(waiting.Checkpoint);
        var checkpoint = DurableExecutionJson.DeserializeRequired<DurableAgentflowCheckpoint>(
            DurableExecutionJson.Serialize(waiting.Checkpoint),
            "checkpoint"
        );
        var response = CreateResponse(manifest, request, approved);

        var result = await fixture.Service.ExecuteDurableSegmentInScopeAsync(
            manifest,
            new(manifest.TurnId, 1, [response], checkpoint),
            sink,
            TestContext.Current.CancellationToken
        );

        Assert.Equal(DurableExecutionSegmentStatus.Completed, result.Status);
        Assert.Equal(1, result.SegmentIndex);
        Assert.Equal(
            approved ? ["input", "done", "done"] : ["input", "human-gate-rejected"],
            ConversationShapes(sink.Messages)
        );
        Assert.All(fixture.Agents.CreatedAgents, agent => Assert.True(agent.Disposed));
    }

    [Theory]
    [InlineData("once")]
    [InlineData("always-tool")]
    [InlineData("always-arguments")]
    public async Task ExecuteDurableSegmentAsync_ToolApproval_RestoresApprovalScope(string approvalScope)
    {
        await using var history = await HistoryTestFixture.CreateAsync(ConversationHistoryWriteMode.TurnEnd);
        var agents = new List<ApprovalRequestAgent>();
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            _ =>
            {
                var agent = new ApprovalRequestAgent();
                agents.Add(agent);
                return HistoryTestFixture.Record(agent, history.CreateProvider(EngineKind.ACP));
            },
            providerSessionState: history.SessionState,
            agentSummaryModelProviderId: Guid.CreateVersion7(),
            historyStore: history.Store
        );
        var manifest = CreateManifest(fixture.Flow.Id);
        manifest = manifest with
        {
            Task = manifest.Task with
            {
                ProjectId = history.ProjectId,
                ProjectConversationId = history.ConversationId,
                ContextId = HistoryTestFixture.ContextId,
            },
        };
        var sink = new RecordingSegmentSink();
        var waiting = await fixture.Service.ExecuteDurableSegmentInScopeAsync(
            manifest,
            new(manifest.TurnId, 0, [], null),
            sink,
            TestContext.Current.CancellationToken
        );
        Assert.Equal(DurableExecutionSegmentStatus.WaitingForHuman, waiting.Status);
        Assert.NotNull(waiting.Checkpoint);
        Assert.DoesNotContain(sink.Messages, AgwMessageClassifier.IsResult);
        Assert.DoesNotContain(
            sink.Messages,
            message =>
                AgwMessageClassifier.GetMessageType(message) == AgwMessageTypes.AgentflowNodeStatus
                && message.AdditionalProperties?.GetValueOrDefault(AgwMessageClassifier.NodeIdKey)?.ToString()
                    == "node-1"
        );
        var request = Assert.Single(waiting.PendingInteractions);
        var response = CreateResponse(manifest, request, true, approvalScope);

        var result = await fixture.Service.ExecuteDurableSegmentInScopeAsync(
            manifest,
            new(manifest.TurnId, 1, [response], waiting.Checkpoint),
            sink,
            TestContext.Current.CancellationToken
        );

        Assert.Equal(DurableExecutionSegmentStatus.Completed, result.Status);
        Assert.Equal(2, agents.Count);
        Assert.Equal(1, agents[0].RunCount);
        Assert.Equal(1, agents[1].RunCount);
        Assert.Equal(
            ["input", approvalScope, "result"],
            sink.Messages.Where(message => message.Contents.Count > 0).Select(MessageShape)
        );
        var nodeResult = Assert.Single(sink.Messages, AgwMessageClassifier.IsResult);
        Assert.Equal("node-0", nodeResult.AdditionalProperties![AgwMessageClassifier.NodePathKey]?.ToString());
        Assert.Contains(
            await history.ReadAsync(),
            row =>
                row.HistoryScope == $"agentflow:{fixture.Flow.Id:N}:node:node-0"
                && row.ToChatMessage()?.Text == approvalScope
        );
        Assert.All(
            sink.Messages.Where(message => message.Contents.Count == 0 && !IsAgentflowExecutionStatus(message)),
            message => Assert.Equal(AiRole.Assistant, message.Role)
        );
        Assert.DoesNotContain(
            sink.Messages,
            message => MessageShape(message).StartsWith("turn-", StringComparison.Ordinal)
        );
        Assert.Equal("approval-1", request.Source.ProviderRequestId);
    }

    [Fact]
    public async Task ExecuteDurableSegmentAsync_ResolvedRequestNotRestored_ReturnsFailureAfterOutput()
    {
        var fixture = CreateCharacterizationFixture([AgentflowNodeKind.Agent, AgentflowNodeKind.Output]);
        var manifest = CreateManifest(fixture.Flow.Id);
        var sink = new RecordingSegmentSink();
        var request = InteractionTestData.Gate("unmatched", "missing", prompt: "unused");

        var result = await fixture.Service.ExecuteDurableSegmentInScopeAsync(
            manifest,
            new(manifest.TurnId, 0, [CreateResponse(manifest, request, true)], null),
            sink,
            TestContext.Current.CancellationToken
        );

        Assert.Equal(DurableExecutionSegmentStatus.Failed, result.Status);
        Assert.Equal("Agentflow did not restore human request 'unmatched'.", result.ErrorMessage);
        Assert.Equal(["input", "done", "done", ""], ConversationShapes(sink.Messages));
        Assert.Equal(result.ErrorMessage, ErrorText(sink.Messages[^1]));
    }

    [Fact]
    public async Task ExecuteDurableSegmentAsync_MissingCheckpoint_ReturnsFailureAndReleasesAgents()
    {
        var fixture = CreateCharacterizationFixture([AgentflowNodeKind.Agent, AgentflowNodeKind.Output]);
        var manifest = CreateManifest(fixture.Flow.Id);
        var sink = new RecordingSegmentSink();

        var result = await fixture.Service.ExecuteDurableSegmentInScopeAsync(
            manifest,
            new(manifest.TurnId, 1, [], null),
            sink,
            TestContext.Current.CancellationToken
        );

        Assert.Equal(DurableExecutionSegmentStatus.Failed, result.Status);
        Assert.Equal("Agentflow checkpoint could not be found.", result.ErrorMessage);
        Assert.Equal(result.ErrorMessage, ErrorText(Assert.Single(sink.Messages)));
        Assert.All(fixture.Agents.CreatedAgents, agent => Assert.True(agent.Disposed));
    }

    [Fact]
    public async Task ExecuteDurableSegmentAsync_WorkflowFailure_EmitsErrorWithoutTerminalEvent()
    {
        var agent = new ScriptedAgent([], fail: true);
        var fixture = CreateCharacterizationFixture([AgentflowNodeKind.Agent, AgentflowNodeKind.Output], _ => agent);
        var manifest = CreateManifest(fixture.Flow.Id);
        var sink = new RecordingSegmentSink();

        var result = await fixture.Service.ExecuteDurableSegmentInScopeAsync(
            manifest,
            new(manifest.TurnId, 0, [], null),
            sink,
            TestContext.Current.CancellationToken
        );

        Assert.Equal(DurableExecutionSegmentStatus.Failed, result.Status);
        Assert.Equal(["input", "workflow-error"], ConversationShapes(sink.Messages));
        Assert.Equal("scripted failure", result.ErrorMessage);
        Assert.Equal(
            result.ErrorMessage,
            ErrorText(Assert.Single(sink.Messages, message => MessageShape(message) == "workflow-error"))
        );
        Assert.Equal(1, agent.DisposeCount);
    }

    [Theory]
    [InlineData(true, true)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    public async Task ExecuteDurableSegmentAsync_ParallelHumanGates_RestoresEveryResponse(
        bool firstApproved,
        bool secondApproved
    )
    {
        var fixture = await CreateParallelGateFixtureAsync();
        var manifest = CreateManifest(fixture.Flow.Id);
        var sink = new RecordingSegmentSink();
        var waiting = await fixture.Service.ExecuteDurableSegmentInScopeAsync(
            manifest,
            new(manifest.TurnId, 0, [], null),
            sink,
            TestContext.Current.CancellationToken
        );
        Assert.Equal(DurableExecutionSegmentStatus.WaitingForHuman, waiting.Status);
        Assert.Equal(2, waiting.PendingInteractions.Count);
        Assert.Equal(["input"], ConversationShapes(sink.Messages));

        var result = await fixture.Service.ExecuteDurableSegmentInScopeAsync(
            manifest,
            new(
                manifest.TurnId,
                1,
                waiting
                    .PendingInteractions.Select(
                        (request, index) =>
                            CreateResponse(manifest, request, index == 0 ? firstApproved : secondApproved)
                    )
                    .ToArray(),
                waiting.Checkpoint
            ),
            sink,
            TestContext.Current.CancellationToken
        );

        Assert.Equal(DurableExecutionSegmentStatus.Completed, result.Status);
        Assert.Empty(result.PendingInteractions);
        Assert.Equal(
            firstApproved && secondApproved ? 0 : 1,
            sink.Messages.Count(message => MessageShape(message) == "human-gate-rejected")
        );
        Assert.DoesNotContain(
            sink.Messages,
            message => MessageShape(message).StartsWith("turn-", StringComparison.Ordinal)
        );
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Execution_ForeignFlow_UsesSameMissingBehavior(bool durable)
    {
        var fixture = CreateCharacterizationFixture([AgentflowNodeKind.Agent, AgentflowNodeKind.Output]);
        fixture.Flow.CreateBy = "someone-else";
        if (durable)
        {
            var manifest = CreateManifest(fixture.Flow.Id);
            var result = await fixture.Service.ExecuteDurableSegmentInScopeAsync(
                manifest,
                new(manifest.TurnId, 0, [], null),
                new RecordingSegmentSink(),
                TestContext.Current.CancellationToken
            );
            Assert.Equal(DurableExecutionSegmentStatus.Failed, result.Status);
            Assert.Equal("The Agentflow was not found.", result.ErrorMessage);
        }
        else
        {
            var error = await Assert.ThrowsAsync<AgwException>(() =>
                fixture.Service.ExecuteAsync(
                    fixture.Flow.Id,
                    Guid.CreateVersion7(),
                    "input",
                    TestContext.Current.CancellationToken
                )
            );
            Assert.Equal(ErrorCodes.ResourceNotFound.Code, error.Code);
            Assert.Null(
                await fixture.Service.CreateAiWorkflow(
                    fixture.Flow.Id,
                    AgentflowTurnTestHost.FirstRevision,
                    TestContext.Current.CancellationToken
                )
            );
        }
        Assert.Empty(fixture.Agents.CreatedAgents);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ExecuteAsync_FullAccess_ApprovesToolAndContinues(bool distributed)
    {
        // 节点 Agent 与 System Agent 一样经过审批批次层；FullAccess 的自动批准不产生可复用授权。
        // The node Agent goes through the approval batch layer like a System Agent; FullAccess approvals create no reusable grant.
        var agent = new ApprovalRequestAgent();
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            _ => new MafApprovalBatchAgent(
                agent,
                new HumanInteractionContextAccessor(new AgentExecutionContextAccessor()),
                []
            )
        );
        if (distributed)
        {
            var manifest = CreateManifest(fixture.Flow.Id);
            manifest = manifest with
            {
                Settings = manifest.Settings with
                {
                    PermissionMode = AgwPermissionMode.FullAccess,
                    HumanInteractionPolicy = HumanInteractionPolicy.Reject,
                },
            };
            var sink = new RecordingSegmentSink();

            var result = await fixture.Service.ExecuteDurableSegmentInScopeAsync(
                manifest,
                new(manifest.TurnId, 0, [], null),
                sink,
                TestContext.Current.CancellationToken
            );

            Assert.Equal(DurableExecutionSegmentStatus.Completed, result.Status);
            Assert.Empty(result.PendingInteractions);
            Assert.Contains(sink.Messages, message => MessageShape(message) == "once");
        }
        else
        {
            using var fullAccess = FullAccessScope().Push();
            var messages = await fixture.Service.ExecuteAsync(
                fixture.Flow.Id,
                Guid.CreateVersion7(),
                "input",
                TestContext.Current.CancellationToken
            );

            Assert.Contains(messages, message => MessageShape(message) == "once");
        }
        Assert.Equal(2, agent.RunCount);
        Assert.Equal(AgwPermissionMode.FullAccess, fixture.Agents.LastPermissionMode);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ExecuteAsync_FullAccess_RejectsHumanGate(bool distributed)
    {
        var agent = new ScriptedAgent(["must not execute"]);
        var fixture = CreateCharacterizationFixture(
            [AgentflowNodeKind.HumanGate, AgentflowNodeKind.Agent, AgentflowNodeKind.Output],
            _ => agent
        );
        if (distributed)
        {
            var manifest = CreateManifest(fixture.Flow.Id);
            manifest = manifest with
            {
                Settings = manifest.Settings with
                {
                    PermissionMode = AgwPermissionMode.FullAccess,
                    HumanInteractionPolicy = HumanInteractionPolicy.Reject,
                },
            };

            var result = await fixture.Service.ExecuteDurableSegmentInScopeAsync(
                manifest,
                new(manifest.TurnId, 0, [], null),
                new RecordingSegmentSink(),
                TestContext.Current.CancellationToken
            );

            Assert.Equal(DurableExecutionSegmentStatus.Failed, result.Status);
            Assert.Empty(result.PendingInteractions);
            Assert.Contains("unattended", result.ErrorMessage);
        }
        else
        {
            using var fullAccess = FullAccessScope().Push();
            var error = await Assert.ThrowsAsync<AgwException>(() =>
                fixture.Service.ExecuteAsync(
                    fixture.Flow.Id,
                    Guid.CreateVersion7(),
                    "input",
                    TestContext.Current.CancellationToken
                )
            );
            Assert.Contains("unattended", error.Message);
        }
        Assert.Empty(agent.Inputs);
    }

    private static ExecutionScope FullAccessScope() =>
        ExecutionTestScopes.Scope(
            ExecutionTestScopes.Context(
                userId: "tester",
                runtimeType: AgentRuntimeType.Agentflow,
                permissionMode: AgwPermissionMode.FullAccess
            )
        );

    private static CharacterizationFixture CreateCharacterizationFixture(
        AgentflowNodeKind[] kinds,
        Func<Guid, AIAgent?>? agentFactory = null,
        AgentflowCheckpointStore? checkpointStore = null,
        AgentSessionStateStore? sessionStateStore = null,
        IProviderSessionState? providerSessionState = null,
        IProjectDefaultResolver? projectDefaults = null,
        IProjectRuntimeFacade? projectRuntimeFacade = null,
        Guid? agentSummaryModelProviderId = null,
        IConversationHistoryStore? historyStore = null
    )
    {
        var flow = new Agentflow
        {
            Id = Guid.CreateVersion7(),
            Name = "characterization",
            CreateBy = "tester",
        };
        var agentId = Guid.CreateVersion7();
        var nodes = kinds
            .Select(
                (kind, index) =>
                    new AgentflowNode
                    {
                        AgentflowId = flow.Id,
                        NodeId = $"node-{index}",
                        Name = $"Node {index}",
                        Kind = kind,
                        RelateId = kind == AgentflowNodeKind.Agent ? agentId : null,
                        RoutingStrategy =
                            kind == AgentflowNodeKind.HumanGate
                                ? AgentflowRoutingStrategy.Choice
                                : AgentflowRoutingStrategy.Direct,
                        ConfigJson =
                            kind == AgentflowNodeKind.HumanGate ? GateOptions() : AgentflowDefinitionJson.EmptyOptions,
                    }
            )
            .ToArray();
        nodes =
        [
            .. nodes,
            new AgentflowNode
            {
                AgentflowId = flow.Id,
                NodeId = "input",
                Kind = AgentflowNodeKind.Input,
            },
        ];
        var edges = Enumerable
            .Range(0, kinds.Length - 1)
            .Select(index => new AgentflowEdge
            {
                AgentflowId = flow.Id,
                EdgeId = $"edge-{index}",
                SourceNodeId = nodes[index].NodeId,
                TargetNodeId = nodes[index + 1].NodeId,
                ChoiceId = nodes[index].Kind == AgentflowNodeKind.HumanGate ? "choice-1" : null,
            })
            .ToList();
        edges.Add(
            new AgentflowEdge
            {
                AgentflowId = flow.Id,
                EdgeId = "input-first",
                SourceNodeId = "input",
                TargetNodeId = "node-0",
            }
        );
        var agents =
            agentFactory == null
                ? new StubAgentRuntimeFactory(agentId, agentSummaryModelProviderId)
                : new StubAgentRuntimeFactory(agentFactory, agentSummaryModelProviderId);
        var edgeRepository = new TestRepository<AgentflowEdge>(edges, edge => edge.EdgeId);
        var nodeRepository = new TestRepository<AgentflowNode>(nodes, node => node.NodeId);
        var service = CreateTestHost(
            NullLogger<AgentflowCheckpointSupport>.Instance,
            new TestRepository<Agentflow>([flow], item => item.Id),
            nodeRepository,
            edgeRepository,
            agents,
            providerSessionState ?? new StubProviderSessionState(),
            new RecordingSummaryService(),
            sessionStateStore: sessionStateStore,
            checkpointStore: checkpointStore,
            projectDefaults: projectDefaults,
            projectRuntimeFacade: projectRuntimeFacade,
            historyStore: historyStore
        );
        return new CharacterizationFixture(flow, nodes, nodeRepository, edgeRepository, agents, service);
    }

    private sealed record CharacterizationFixture(
        Agentflow Flow,
        AgentflowNode[] Nodes,
        TestRepository<AgentflowNode> NodeRepository,
        TestRepository<AgentflowEdge> Edges,
        StubAgentRuntimeFactory Agents,
        AgentflowTurnTestHost Service
    );

    private static DurableExecutionManifest CreateManifest(Guid flowId) =>
        new()
        {
            TurnId = Guid.CreateVersion7(),
            UserId = "tester",
            AgentId = flowId,
            AgentType = AgentRuntimeType.Agentflow,
            AgentflowRevision = AgentflowTurnTestHost.FirstRevision.RootRevision,
            AgentflowDependencies = AgentflowTurnTestHost.FirstRevision.Dependencies,
            Input = new AgwUserInput { Author = "user", Contents = [new AgwTextContent { Content = "input" }] },
            Task = new DurableProjectTaskSnapshot
            {
                TaskId = Guid.CreateVersion7(),
                ProjectId = Guid.CreateVersion7(),
                ProjectConversationId = Guid.CreateVersion7(),
                ContextId = "context",
            },
            Settings = new DurableExecutionSettings { EnvironmentVariables = [], Resume = false },
        };

    private static DurableResolvedInteraction CreateResponse(
        DurableExecutionManifest manifest,
        InteractionRequest request,
        bool approved,
        string approvalScope = "once"
    ) => new(request, InteractionTestData.Decision(request, approved, " accepted ", approvalScope));

    private static async Task<List<AgwMessage>> CollectAsync(IAsyncEnumerable<AgwMessage> stream)
    {
        var messages = new List<AgwMessage>();
        await foreach (var message in stream)
            messages.Add(message);
        return messages;
    }

    private static IEnumerable<string> ConversationShapes(IEnumerable<AgwMessage> messages) =>
        messages.Where(message => !IsAgentflowExecutionStatus(message)).Select(MessageShape);

    private static bool IsAgentflowExecutionStatus(AgwMessage message) =>
        AgwMessageClassifier.GetMessageType(message)
            is AgwMessageTypes.AgentflowNodeStatus
                or AgwMessageTypes.AgentflowTodo;

    private static async Task<bool> MoveNextConversationMessageAsync(IAsyncEnumerator<AgwMessage> enumerator)
    {
        while (await enumerator.MoveNextAsync())
        {
            if (!IsAgentflowExecutionStatus(enumerator.Current))
                return true;
        }

        return false;
    }

    private static string MessageShape(AgwMessage message) =>
        message.AdditionalProperties?.TryGetValue("type", out var type) == true
            ? type?.ToString() ?? ""
            : string.Concat(message.Contents.OfType<AgwTextContent>().Select(content => content.Content));

    private static string? ErrorText(AgwMessage message) =>
        Assert.IsType<AgwErrorContent>(Assert.Single(message.Contents)).Content;

    private sealed class RecordingSegmentSink : IExecutionMessageSink
    {
        public List<AgwMessage> Messages { get; } = [];

        public async ValueTask WriteAsync(AgwMessage message, CancellationToken cancellationToken)
        {
            await Task.Yield();
            cancellationToken.ThrowIfCancellationRequested();
            Messages.Add(message);
        }
    }

    private sealed class FixedApprovalHandler : IInteractionHandler
    {
        private readonly bool _approved;
        private readonly string? _text;
        public List<InteractionRequest> Requests { get; } = [];

        public FixedApprovalHandler(bool approved, string? text = null)
        {
            _approved = approved;
            _text = text;
        }

        public async ValueTask<InteractionResolution> ResolveAsync(
            InteractionRequest request,
            CancellationToken cancellationToken
        )
        {
            Requests.Add(request);
            await Task.Delay(20, cancellationToken);
            return new InteractionResolution.Resolved(InteractionTestData.Decision(request, _approved, _text));
        }
    }

    private sealed class ScriptedAgent : AIAgent, IAsyncDisposable
    {
        private readonly IReadOnlyList<string> _fragments;
        private readonly bool _fail;
        private readonly bool _failOnDispose;

        public ScriptedAgent(IReadOnlyList<string> fragments, bool fail = false, bool failOnDispose = false)
        {
            _fragments = fragments;
            _fail = fail;
            _failOnDispose = failOnDispose;
        }

        protected override string IdCore => "scripted";
        public override string Name => "scripted";
        public int DisposeCount { get; private set; }
        public List<List<ChatMessage>> Inputs { get; } = [];

        protected override ValueTask<AgentSession> CreateSessionCoreAsync(CancellationToken cancellationToken) =>
            ValueTask.FromResult<AgentSession>(new ScriptedSession());

        protected override ValueTask<JsonElement> SerializeSessionCoreAsync(
            AgentSession session,
            JsonSerializerOptions? jsonSerializerOptions,
            CancellationToken cancellationToken
        ) => ValueTask.FromResult(JsonSerializer.SerializeToElement(new { }, jsonSerializerOptions));

        protected override ValueTask<AgentSession> DeserializeSessionCoreAsync(
            JsonElement sessionState,
            JsonSerializerOptions? jsonSerializerOptions,
            CancellationToken cancellationToken
        ) => ValueTask.FromResult<AgentSession>(new ScriptedSession());

        protected override Task<AgentResponse> RunCoreAsync(
            IEnumerable<ChatMessage> messages,
            AgentSession? session,
            AgentRunOptions? options,
            CancellationToken cancellationToken
        ) => throw new NotSupportedException();

        protected override async IAsyncEnumerable<AgentResponseUpdate> RunCoreStreamingAsync(
            IEnumerable<ChatMessage> messages,
            AgentSession? session,
            AgentRunOptions? options,
            [EnumeratorCancellation] CancellationToken cancellationToken
        )
        {
            Inputs.Add(messages.ToList());
            await Task.Yield();
            if (_fail)
                throw new InvalidOperationException("scripted failure");
            foreach (var fragment in _fragments)
            {
                cancellationToken.ThrowIfCancellationRequested();
                yield return new AgentResponseUpdate(ChatRole.Assistant, fragment)
                {
                    MessageId = "scripted-message",
                    AuthorName = Name,
                };
            }
        }

        public async ValueTask DisposeAsync()
        {
            await Task.Yield();
            DisposeCount++;
            if (_failOnDispose)
                throw new InvalidOperationException("cleanup failed");
        }

        private sealed class ScriptedSession : AgentSession;
    }
}
