using System.Diagnostics;
using System.Security.Claims;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Agents.Execution.Agentflows.Context;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Agentflows.Runtime;
using Agw.Agents.Execution.Agentflows.Turns;
using Agw.Agents.Execution.Agentflows.Workflows;
using Agw.Agents.Execution.Agents.Runtime;
using Agw.Agents.Execution.Agents.Sessions;
using Agw.Agents.Execution.Agents.Turns;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.Messaging;
using Agw.Agents.Execution.Runtimes;
using Agw.Agents.Execution.Summaries;
using Agw.Agents.Execution.Turns;
using Agw.Files;
using Agw.Projects.Contracts.History;
using Agw.Projects.Contracts.Runtime;
using Agw.Shared;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Repositories;
using Agw.Shared.Diagnostics;
using Agw.Shared.Exceptions;
using Agw.Shared.Runtime;
using Agw.Tools.Impl.ToolBlocks.Todo;
using Microsoft.Agents.AI;
using Microsoft.Agents.AI.Workflows;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using ChatMessage = Microsoft.Extensions.AI.ChatMessage;

namespace Agw.Agents.Tests;

[Collection(AgentflowExecutionTraceTestCollection.Name)]
public partial class AgentflowTurnExecutorTests : IDisposable
{
    private static readonly TestAgentDatabase AgentflowNodeModeDatabase = new();
    private readonly IDisposable _userScope;
    private readonly IDisposable _executionScope;

    public AgentflowTurnExecutorTests()
    {
        _userScope = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], "test"))
        );
        // 进程内执行由 Host 建立执行作用域；Durable 分段在各自的分段作用域中执行。
        // In-process execution runs inside the Host execution scope; durable segments use their own segment scopes.
        _executionScope = ExecutionTestScopes
            .Scope(ExecutionTestScopes.Context(userId: "tester", runtimeType: AgentRuntimeType.Agentflow))
            .Push();
    }

    public void Dispose()
    {
        _executionScope.Dispose();
        _userScope.Dispose();
    }

    [Fact]
    public async Task ExecuteStreamingAsync_MissingAgentflow_ReportsNotFoundInsteadOfCompletingSilently()
    {
        var service = CreateTestHost(
            NullLogger<AgentflowCheckpointSupport>.Instance,
            new TestRepository<Agentflow>([], item => item.Id),
            new TestRepository<AgentflowNode>([], item => (item.AgentflowId, item.NodeId)),
            new TestRepository<AgentflowEdge>([], item => (item.AgentflowId, item.EdgeId)),
            new StubAgentRuntimeFactory(_ => null),
            new StubProviderSessionState(),
            new RecordingSummaryService()
        );
        using var userScope = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "user-a")], "test"))
        );

        var exception = await Assert.ThrowsAsync<AgwException>(async () =>
        {
            await foreach (
                var _ in service.ExecuteStreamingAsync(
                    Guid.CreateVersion7(),
                    "run",
                    TestContext.Current.CancellationToken
                )
            ) { }
        });

        Assert.Equal(ErrorCodes.ResourceNotFound.Code, exception.Code);
    }

    [Fact]
    public async Task ExecuteStreamingAsync_InvisibleProject_ReportsNotFoundInsteadOfCompletingSilently()
    {
        var agentflow = new Agentflow
        {
            Id = Guid.CreateVersion7(),
            Name = "owned-flow",
            CreateBy = "tester",
        };
        var service = CreateTestHost(
            NullLogger<AgentflowCheckpointSupport>.Instance,
            new TestRepository<Agentflow>([agentflow], item => item.Id),
            new TestRepository<AgentflowNode>([], item => (item.AgentflowId, item.NodeId)),
            new TestRepository<AgentflowEdge>([], item => (item.AgentflowId, item.EdgeId)),
            new StubAgentRuntimeFactory(_ => null),
            new StubProviderSessionState(),
            new RecordingSummaryService(),
            projectRuntimeFacade: new MissingProjectRuntimeFacade()
        );

        var exception = await Assert.ThrowsAsync<AgwException>(async () =>
        {
            await foreach (
                var _ in service.ExecuteStreamingAsync(
                    agentflow.Id,
                    "run",
                    TestContext.Current.CancellationToken,
                    projectId: Guid.CreateVersion7()
                )
            ) { }
        });

        Assert.Equal(ErrorCodes.ResourceNotFound.Code, exception.Code);
    }

    [Fact]
    public async Task ExecuteStreamingAsync_WithoutStableUserId_RejectsAuthentication()
    {
        _userScope.Dispose();
        var agentflow = new Agentflow
        {
            Id = Guid.CreateVersion7(),
            Name = "owned-flow",
            CreateBy = "tester",
        };
        var service = CreateTestHost(
            NullLogger<AgentflowCheckpointSupport>.Instance,
            new TestRepository<Agentflow>([agentflow], item => item.Id),
            new TestRepository<AgentflowNode>([], item => (item.AgentflowId, item.NodeId)),
            new TestRepository<AgentflowEdge>([], item => (item.AgentflowId, item.EdgeId)),
            new StubAgentRuntimeFactory(_ => null),
            new StubProviderSessionState(),
            new RecordingSummaryService()
        );

        var exception = await Assert.ThrowsAsync<AgwException>(async () =>
        {
            await foreach (
                var _ in service.ExecuteStreamingAsync(agentflow.Id, "run", TestContext.Current.CancellationToken)
            ) { }
        });

        Assert.Equal(ErrorCodes.AuthenticationRequired.Code, exception.Code);
    }

    [Fact]
    public async Task ExecuteAsync_ToolApprovalRequest_FailsUnattendedExecution()
    {
        var agentflow = new Agentflow
        {
            CreateBy = "tester",
            Id = Guid.CreateVersion7(),
            Name = "approval-flow",
        };
        var agentId = Guid.CreateVersion7();
        var nodes = new[]
        {
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "agent",
                Kind = AgentflowNodeKind.Agent,
                Name = "Worker",
                RelateId = agentId,
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "output",
                Kind = AgentflowNodeKind.Output,
            },
        };
        var edges = new[]
        {
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "agent-output",
                SourceNodeId = "agent",
                TargetNodeId = "output",
            },
        };
        var service = CreateTestHost(
            NullLogger<AgentflowCheckpointSupport>.Instance,
            new TestRepository<Agentflow>([agentflow], item => item.Id),
            new TestRepository<AgentflowNode>(nodes, item => (item.AgentflowId, item.NodeId)),
            new TestRepository<AgentflowEdge>(edges, item => (item.AgentflowId, item.EdgeId)),
            new StubAgentRuntimeFactory(_ => new ApprovalRequestAgent()),
            new StubProviderSessionState(),
            new RecordingSummaryService()
        );

        var messages = await service.ExecuteAsync(
            agentflow.Id,
            Guid.CreateVersion7(),
            "run",
            TestContext.Current.CancellationToken,
            Guid.CreateVersion7(),
            "unattended-context"
        );
        var error = Assert.Single(messages, message => MessageShape(message) == "workflow-error");
        Assert.Contains("unattended", ErrorText(error));
        Assert.Contains("run_shell", ErrorText(error));
    }

    [Theory]
    [InlineData("once")]
    [InlineData("always-tool")]
    [InlineData("always-arguments")]
    public async Task ExecuteStreamingAsync_ToolApprovalRequest_ResumesThroughWorkflowResponse(string approvalScope)
    {
        var agentflow = new Agentflow
        {
            CreateBy = "tester",
            Id = Guid.CreateVersion7(),
            Name = "approval-flow",
        };
        var agentId = Guid.CreateVersion7();
        var nodes = new[]
        {
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "agent",
                Kind = AgentflowNodeKind.Agent,
                Name = "Worker",
                RelateId = agentId,
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "output",
                Kind = AgentflowNodeKind.Output,
            },
        };
        var edges = new[]
        {
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "agent-output",
                SourceNodeId = "agent",
                TargetNodeId = "output",
            },
        };
        var service = CreateTestHost(
            NullLogger<AgentflowCheckpointSupport>.Instance,
            new TestRepository<Agentflow>([agentflow], item => item.Id),
            new TestRepository<AgentflowNode>(nodes, item => (item.AgentflowId, item.NodeId)),
            new TestRepository<AgentflowEdge>(edges, item => (item.AgentflowId, item.EdgeId)),
            new StubAgentRuntimeFactory(_ => new ApprovalRequestAgent()),
            new StubProviderSessionState(),
            new RecordingSummaryService()
        );
        var messages = new List<AgwMessage>();
        var handler = new DelayedApprovalHandler(approvalScope);

        await foreach (
            var message in service.ExecuteStreamingAsync(
                agentflow.Id,
                "run",
                TestContext.Current.CancellationToken,
                Guid.CreateVersion7(),
                "interactive-context",
                Guid.CreateVersion7(),
                handler
            )
        )
        {
            messages.Add(message);
        }

        Assert.IsType<ToolApprovalInteraction>(Assert.Single(handler.Requests));
        Assert.Contains(
            messages.SelectMany(message => message.Contents).OfType<AgwTextContent>(),
            content => content.Content == approvalScope
        );
    }

    [Fact]
    public async Task ExecuteStreamingAsync_AgentRuntimeCreationFails_DisposesPreviouslyCreatedRuntime()
    {
        var agentflow = new Agentflow
        {
            CreateBy = "tester",
            Id = Guid.CreateVersion7(),
            Name = "creation-failure",
        };
        var firstAgentId = Guid.CreateVersion7();
        var secondAgentId = Guid.CreateVersion7();
        var firstAgent = new TrackingAIAgent();
        var nodes = new[]
        {
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "first",
                Kind = AgentflowNodeKind.Agent,
                RelateId = firstAgentId,
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "second",
                Kind = AgentflowNodeKind.Agent,
                RelateId = secondAgentId,
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "output",
                Kind = AgentflowNodeKind.Output,
            },
        };
        var edges = new[]
        {
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "first-second",
                SourceNodeId = "first",
                TargetNodeId = "second",
            },
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "second-output",
                SourceNodeId = "second",
                TargetNodeId = "output",
            },
        };
        var service = CreateTestHost(
            NullLogger<AgentflowCheckpointSupport>.Instance,
            new TestRepository<Agentflow>([agentflow], item => item.Id),
            new TestRepository<AgentflowNode>(nodes, item => (item.AgentflowId, item.NodeId)),
            new TestRepository<AgentflowEdge>(edges, item => (item.AgentflowId, item.EdgeId)),
            new StubAgentRuntimeFactory(agentId => agentId == firstAgentId ? firstAgent : null),
            new StubProviderSessionState(),
            new RecordingSummaryService()
        );

        var sawWorkflowError = false;
        await foreach (
            var message in service.ExecuteStreamingAsync(agentflow.Id, "run", TestContext.Current.CancellationToken)
        )
        {
            if (IsMessageType(message.AdditionalProperties, AgwMessageTypes.WorkflowError))
            {
                sawWorkflowError = true;
                Assert.Contains(
                    "could not be created",
                    Assert.Single(message.Contents.OfType<AgwErrorContent>()).Content,
                    StringComparison.OrdinalIgnoreCase
                );
            }
        }
        Assert.True(sawWorkflowError);
        Assert.True(firstAgent.Disposed);
    }

    [Fact]
    public async Task ExecuteStreamingAsync_CheckpointMarker_EmitsNamedMafCheckpoint()
    {
        var agentflow = new Agentflow
        {
            CreateBy = "tester",
            Id = Guid.CreateVersion7(),
            Name = "checkpoint-flow",
        };
        var agentId = Guid.CreateVersion7();
        var nodes = new[]
        {
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "agent",
                Kind = AgentflowNodeKind.Agent,
                RelateId = agentId,
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "checkpoint",
                Kind = AgentflowNodeKind.CheckpointMarker,
                Name = "Fallback Name",
                ConfigJson = """{"checkpointName":"Review Ready"}""",
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "output",
                Kind = AgentflowNodeKind.Output,
            },
        };
        var edges = new[]
        {
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "agent-checkpoint",
                SourceNodeId = "agent",
                TargetNodeId = "checkpoint",
            },
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "checkpoint-output",
                SourceNodeId = "checkpoint",
                TargetNodeId = "output",
            },
        };
        var logger = new CapturingLogger<AgentflowCheckpointSupport>();
        var service = CreateTestHost(
            logger,
            new TestRepository<Agentflow>([agentflow], item => item.Id),
            new TestRepository<AgentflowNode>(nodes, item => (item.AgentflowId, item.NodeId)),
            new TestRepository<AgentflowEdge>(edges, item => (item.AgentflowId, item.EdgeId)),
            new StubAgentRuntimeFactory(agentId),
            new StubProviderSessionState(),
            new RecordingSummaryService()
        );

        await foreach (
            var _ in service.ExecuteStreamingAsync(
                agentflow.Id,
                "run",
                TestContext.Current.CancellationToken,
                taskId: Guid.CreateVersion7()
            )
        ) { }

        var checkpoint = Assert.Single(
            logger.Entries,
            entry => Equals(entry.GetProperty("CheckpointName"), "Review Ready")
        );
        Assert.Equal("checkpoint", checkpoint.GetProperty("CheckpointNodeId"));
        Assert.False(string.IsNullOrWhiteSpace(checkpoint.GetProperty("CheckpointId")?.ToString()));
    }

    [Fact]
    public async Task ExecuteStreamingAsync_CheckpointAfterToolApproval_EmitsOnce()
    {
        var agentflow = new Agentflow
        {
            CreateBy = "tester",
            Id = Guid.CreateVersion7(),
            Name = "checkpoint-approval-flow",
        };
        var agentId = Guid.CreateVersion7();
        var worker = new ApprovalRequestAgent();
        var nodes = new[]
        {
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "agent",
                Kind = AgentflowNodeKind.Agent,
                Name = "Worker",
                RelateId = agentId,
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "checkpoint",
                Kind = AgentflowNodeKind.CheckpointMarker,
                ConfigJson = """{"checkpointName":"Ready"}""",
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "output",
                Kind = AgentflowNodeKind.Output,
            },
        };
        var edges = new[]
        {
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "agent-checkpoint",
                SourceNodeId = "agent",
                TargetNodeId = "checkpoint",
            },
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "checkpoint-output",
                SourceNodeId = "checkpoint",
                TargetNodeId = "output",
            },
        };
        var logger = new CapturingLogger<AgentflowCheckpointSupport>();
        var service = CreateTestHost(
            logger,
            new TestRepository<Agentflow>([agentflow], item => item.Id),
            new TestRepository<AgentflowNode>(nodes, item => (item.AgentflowId, item.NodeId)),
            new TestRepository<AgentflowEdge>(edges, item => (item.AgentflowId, item.EdgeId)),
            new StubAgentRuntimeFactory(_ => worker),
            new StubProviderSessionState(),
            new RecordingSummaryService()
        );

        await foreach (
            var _ in service.ExecuteStreamingAsync(
                agentflow.Id,
                "run",
                TestContext.Current.CancellationToken,
                taskId: Guid.CreateVersion7(),
                interactionHandler: new DelayedApprovalHandler("once")
            )
        ) { }

        Assert.Single(logger.Entries, entry => Equals(entry.GetProperty("CheckpointName"), "Ready"));
    }

    [Fact]
    public async Task RunAsync_RuntimeSettings_ForwardsSessionEnvironmentVariables()
    {
        var agentflow = new Agentflow
        {
            CreateBy = "tester",
            Id = Guid.CreateVersion7(),
            Name = "environment-flow",
        };
        var agentId = Guid.CreateVersion7();
        var nodes = new[]
        {
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "agent",
                Kind = AgentflowNodeKind.Agent,
                Name = "Worker",
                RelateId = agentId,
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "output",
                Kind = AgentflowNodeKind.Output,
            },
        };
        var edges = new[]
        {
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "agent-output",
                SourceNodeId = "agent",
                TargetNodeId = "output",
            },
        };
        var agentRuntimeFactory = new StubAgentRuntimeFactory(agentId);
        var host = CreateTestHost(
            NullLogger<AgentflowCheckpointSupport>.Instance,
            new TestRepository<Agentflow>([agentflow], item => item.Id),
            new TestRepository<AgentflowNode>(nodes, item => (item.AgentflowId, item.NodeId)),
            new TestRepository<AgentflowEdge>(edges, item => (item.AgentflowId, item.EdgeId)),
            agentRuntimeFactory,
            new StubProviderSessionState(),
            new RecordingSummaryService()
        );
        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var task = new AgentExecutionTask
        {
            ProjectId = projectId,
            ProjectConversationId = conversationId,
            ContextId = "environment-context",
            TaskId = Guid.CreateVersion7(),
        };
        var settings = new ExecutionSettings(
            projectId,
            conversationId,
            new Dictionary<string, string> { ["SESSION_ONLY"] = "session" }
        );
        await using (
            var runtime = AgentflowRuntimeFactory.CreateRuntime(
                agentflow.Id,
                task,
                settings,
                deferHumanInteractions: false
            )
        )
        {
            await foreach (
                var _ in host.RunAsync(
                    runtime,
                    new TurnInput(new AgwUserInput { Contents = [new AgwTextContent { Content = "run" }] })
                    {
                        AgentflowSnapshot = AgentflowTurnTestHost.FirstRevision,
                    },
                    new DelayedApprovalHandler(),
                    TestContext.Current.CancellationToken
                )
            ) { }
        }

        Assert.NotNull(agentRuntimeFactory.LastEnvironmentVariables);
        Assert.Equal("session", agentRuntimeFactory.LastEnvironmentVariables["SESSION_ONLY"]);
        Assert.Equal(conversationId, agentRuntimeFactory.LastConversationId);
        Assert.All(agentRuntimeFactory.CreatedAgents, agent => Assert.True(agent.Disposed));
    }

    [Fact]
    public async Task CreateAiWorkflow_NestedWorkflow_DisposesNestedAgents()
    {
        var innerFlow = new Agentflow
        {
            CreateBy = "tester",
            Id = Guid.CreateVersion7(),
            Name = "inner",
        };
        var outerFlow = new Agentflow
        {
            CreateBy = "tester",
            Id = Guid.CreateVersion7(),
            Name = "outer",
        };
        var agentId = Guid.CreateVersion7();
        var nodes = new[]
        {
            new AgentflowNode
            {
                AgentflowId = innerFlow.Id,
                NodeId = "inner-agent",
                Kind = AgentflowNodeKind.Agent,
                RelateId = agentId,
            },
            new AgentflowNode
            {
                AgentflowId = innerFlow.Id,
                NodeId = "inner-output",
                Kind = AgentflowNodeKind.Output,
            },
            new AgentflowNode
            {
                AgentflowId = outerFlow.Id,
                NodeId = "nested",
                Kind = AgentflowNodeKind.WorkflowAsAgent,
                RelateId = innerFlow.Id,
            },
            new AgentflowNode
            {
                AgentflowId = outerFlow.Id,
                NodeId = "outer-output",
                Kind = AgentflowNodeKind.Output,
            },
        };
        var edges = new[]
        {
            new AgentflowEdge
            {
                AgentflowId = innerFlow.Id,
                EdgeId = "inner-output",
                SourceNodeId = "inner-agent",
                TargetNodeId = "inner-output",
            },
            new AgentflowEdge
            {
                AgentflowId = outerFlow.Id,
                EdgeId = "outer-output",
                SourceNodeId = "nested",
                TargetNodeId = "outer-output",
            },
        };
        var agentRuntimeService = new StubAgentRuntimeFactory(agentId);
        var service = CreateTestHost(
            NullLogger<AgentflowCheckpointSupport>.Instance,
            new TestRepository<Agentflow>([innerFlow, outerFlow], item => item.Id),
            new TestRepository<AgentflowNode>(nodes, item => (item.AgentflowId, item.NodeId)),
            new TestRepository<AgentflowEdge>(edges, item => (item.AgentflowId, item.EdgeId)),
            agentRuntimeService,
            new StubProviderSessionState(),
            new RecordingSummaryService()
        );

        var snapshot = new AgentflowRevisionSnapshot(1, [new(outerFlow.Id, 1, "nested", null, innerFlow.Id, 1)]);
        await using (
            var workflow = await service.CreateAiWorkflow(outerFlow.Id, snapshot, TestContext.Current.CancellationToken)
        )
        {
            Assert.NotNull(workflow);
        }
        Assert.Empty(agentRuntimeService.CreatedAgents);
    }

    [Fact]
    public async Task ExecuteStreamingAsync_ApprovalCancellation_DisposesWorkflowAgents()
    {
        var agentflow = new Agentflow
        {
            CreateBy = "tester",
            Id = Guid.CreateVersion7(),
            Name = "cancelled",
        };
        var agentId = Guid.CreateVersion7();
        var nodes = new[]
        {
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "human",
                Kind = AgentflowNodeKind.HumanGate,
                RoutingStrategy = AgentflowRoutingStrategy.Choice,
                ConfigJson = GateOptions(),
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "agent",
                Kind = AgentflowNodeKind.Agent,
                RelateId = agentId,
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "output",
                Kind = AgentflowNodeKind.Output,
            },
        };
        var edges = new[]
        {
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "human-agent",
                SourceNodeId = "human",
                TargetNodeId = "agent",
                ChoiceId = "choice-1",
            },
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "agent-output",
                SourceNodeId = "agent",
                TargetNodeId = "output",
            },
        };
        var agentRuntimeService = new StubAgentRuntimeFactory(agentId);
        var service = CreateTestHost(
            NullLogger<AgentflowCheckpointSupport>.Instance,
            new TestRepository<Agentflow>([agentflow], item => item.Id),
            new TestRepository<AgentflowNode>(nodes, item => (item.AgentflowId, item.NodeId)),
            new TestRepository<AgentflowEdge>(edges, item => (item.AgentflowId, item.EdgeId)),
            agentRuntimeService,
            new StubProviderSessionState(),
            new RecordingSummaryService()
        );
        using var cancellationSource = new CancellationTokenSource(TimeSpan.FromMilliseconds(100));

        await foreach (
            var _ in service.ExecuteStreamingAsync(
                agentflow.Id,
                "cancel",
                cancellationSource.Token,
                interactionHandler: new CancellingApprovalHandler()
            )
        ) { }

        Assert.All(agentRuntimeService.CreatedAgents, agent => Assert.True(agent.Disposed));
    }

    [Fact]
    public async Task ExecuteStreamingAsync_HumanGateApproved_EmitsHumanGateActivity()
    {
        var agentflow = new Agentflow
        {
            CreateBy = "tester",
            Id = Guid.CreateVersion7(),
            Name = "approval-flow",
        };
        var agentId = Guid.CreateVersion7();
        var nodes = new[]
        {
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "human",
                Kind = AgentflowNodeKind.HumanGate,
                Name = "Approval",
                RoutingStrategy = AgentflowRoutingStrategy.Choice,
                ConfigJson = GateOptions(),
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "agent",
                Kind = AgentflowNodeKind.Agent,
                Name = "Worker",
                RelateId = agentId,
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "output",
                Kind = AgentflowNodeKind.Output,
            },
        };
        var edges = new[]
        {
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "human-agent",
                SourceNodeId = "human",
                TargetNodeId = "agent",
                ChoiceId = "choice-1",
            },
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "agent-output",
                SourceNodeId = "agent",
                TargetNodeId = "output",
            },
        };
        var service = CreateTestHost(
            NullLogger<AgentflowCheckpointSupport>.Instance,
            new TestRepository<Agentflow>([agentflow], item => item.Id),
            new TestRepository<AgentflowNode>(nodes, item => (item.AgentflowId, item.NodeId)),
            new TestRepository<AgentflowEdge>(edges, item => (item.AgentflowId, item.EdgeId)),
            new StubAgentRuntimeFactory(agentId),
            new StubProviderSessionState(),
            new RecordingSummaryService()
        );
        using var activities = new AgentflowActivityCapture();
        var projectId = Guid.CreateVersion7();
        var taskId = Guid.CreateVersion7();

        await foreach (
            var _ in service.ExecuteStreamingAsync(
                agentflow.Id,
                "review this",
                TestContext.Current.CancellationToken,
                projectId,
                "context-approval",
                taskId,
                new DelayedApprovalHandler()
            )
        ) { }

        var activity = Assert.Single(
            activities.ForAgentflow(agentflow.Id),
            item => Equals(item.GetTagItem(AgwTelemetry.Attributes.NodeId), "human")
        );
        Assert.Equal("Approval", activity.GetTagItem(AgwTelemetry.Attributes.NodeName));
        Assert.Equal("HumanGate", activity.GetTagItem(AgwTelemetry.Attributes.NodeKind));
        Assert.Equal("succeeded", activity.GetTagItem(AgwTelemetry.Attributes.NodeStatus));
        Assert.Equal(ActivityStatusCode.Ok, activity.Status);
        Assert.Contains(
            "review this",
            Assert.IsType<string>(activity.GetTagItem(AgwTelemetry.Attributes.InputMessages)),
            StringComparison.Ordinal
        );
        Assert.True(activity.Duration >= TimeSpan.FromMilliseconds(10));
    }

    [Fact]
    public async Task ExecuteStreamingAsync_SummaryEnabledOutput_EmitsOneResult()
    {
        var agentId = Guid.CreateVersion7();
        var modelProviderId = Guid.CreateVersion7();
        var projectId = Guid.CreateVersion7();
        var agentflow = new Agentflow
        {
            CreateBy = "tester",
            Id = Guid.CreateVersion7(),
            Name = "summary-flow",
        };
        var nodes = new[]
        {
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "agent",
                Kind = AgentflowNodeKind.Agent,
                RelateId = agentId,
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "output",
                Kind = AgentflowNodeKind.Output,
                Instructions = "Keep it short.",
                SummaryModelProviderId = modelProviderId,
                ConfigJson = """{"enableSummary":true}""",
            },
        };
        var edges = new[]
        {
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "agent-output",
                SourceNodeId = "agent",
                TargetNodeId = "output",
            },
        };
        var summaryService = new RecordingSummaryService();
        var service = CreateTestHost(
            NullLogger<AgentflowCheckpointSupport>.Instance,
            new TestRepository<Agentflow>([agentflow], item => item.Id),
            new TestRepository<AgentflowNode>(nodes, item => (item.AgentflowId, item.NodeId)),
            new TestRepository<AgentflowEdge>(edges, item => (item.AgentflowId, item.EdgeId)),
            new StubAgentRuntimeFactory(agentId),
            new StubProviderSessionState(),
            summaryService
        );
        var messages = new List<AgwMessage>();

        await foreach (
            var message in service.ExecuteStreamingAsync(
                agentflow.Id,
                "workflow input",
                TestContext.Current.CancellationToken,
                projectId,
                "context-1",
                Guid.CreateVersion7(),
                resultOnly: true
            )
        )
        {
            messages.Add(message);
        }

        var flowResult = Assert.Single(
            messages,
            message =>
                message.AdditionalProperties?.TryGetValue("type", out var type) == true
                && string.Equals(type?.ToString(), "result", StringComparison.Ordinal)
        );
        Assert.False(flowResult.AdditionalProperties?.ContainsKey(AgentExecutionStatusMessage.ExecutionIdKey) == true);
        var call = Assert.Single(summaryService.Calls);
        Assert.Equal(modelProviderId, call.ModelProviderId);
        Assert.Equal(projectId, call.ProjectId);
        Assert.Equal("context-1", call.ContextId);
        Assert.Equal("Keep it short.", call.CustomInstructions);
        Assert.Equal(["done"], call.Messages.Select(message => message.Text));
    }

    [Theory]
    [InlineData("result", false, true)]
    [InlineData("result", true, false)]
    [InlineData("assistant", false, false)]
    public void FlowResultOnlyOutputMessage_OnlyKeepsFlowResult(string messageType, bool hasExecutionId, bool expected)
    {
        var properties = new AdditionalPropertiesDictionary { ["type"] = messageType };
        if (hasExecutionId)
            properties[AgentExecutionStatusMessage.ExecutionIdKey] = Guid.CreateVersion7().ToString("D");
        var message = new AgwMessage(
            Guid.CreateVersion7().ToString("D"),
            Agw.Shared.Constants.DefaultAgentAuthor,
            AiRole.Assistant,
            [new AgwTextContent { Content = "result" }],
            properties
        );

        Assert.Equal(expected, AgentflowTurnExecutor.IsFlowResultOnlyOutputMessage(message));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ExecuteStreamingAsync_AgentNodeSummarySetting_ControlsResult(bool enableSummary)
    {
        var agentId = Guid.CreateVersion7();
        var modelProviderId = Guid.CreateVersion7();
        var projectId = Guid.CreateVersion7();
        var agentflow = new Agentflow
        {
            CreateBy = "tester",
            Id = Guid.CreateVersion7(),
            Name = "agent-summary-flow",
        };
        var nodes = new[]
        {
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "agent",
                Kind = AgentflowNodeKind.Agent,
                RelateId = agentId,
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "output",
                Kind = AgentflowNodeKind.Output,
            },
        };
        var edges = new[]
        {
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "agent-output",
                SourceNodeId = "agent",
                TargetNodeId = "output",
            },
        };
        var summaryService = new RecordingSummaryService();
        var service = CreateTestHost(
            NullLogger<AgentflowCheckpointSupport>.Instance,
            new TestRepository<Agentflow>([agentflow], item => item.Id),
            new TestRepository<AgentflowNode>(nodes, item => (item.AgentflowId, item.NodeId)),
            new TestRepository<AgentflowEdge>(edges, item => (item.AgentflowId, item.EdgeId)),
            new StubAgentRuntimeFactory(agentId, enableSummary ? modelProviderId : null),
            new StubProviderSessionState(),
            summaryService
        );

        var messages = new List<AgwMessage>();
        await foreach (
            var message in service.ExecuteStreamingAsync(
                agentflow.Id,
                "workflow input",
                TestContext.Current.CancellationToken,
                projectId,
                "context-1",
                Guid.CreateVersion7()
            )
        )
        {
            messages.Add(message);
        }

        Assert.Equal(
            enableSummary ? 1 : 0,
            messages.Count(message => IsMessageType(message.AdditionalProperties, "result"))
        );
        if (enableSummary)
        {
            var call = Assert.Single(summaryService.Calls);
            Assert.Equal(modelProviderId, call.ModelProviderId);
            Assert.Equal(projectId, call.ProjectId);
            Assert.Equal("context-1", call.ContextId);
            Assert.Equal(["workflow input", "done"], call.Messages.Select(message => message.Text));
        }
        else
        {
            Assert.Empty(summaryService.Calls);
        }
    }

    [Fact]
    public async Task ExecuteStreamingAsync_ResultOnly_DoesNotPublishHiddenUpstreamNodeInput()
    {
        var firstAgentId = Guid.CreateVersion7();
        var secondAgentId = Guid.CreateVersion7();
        var projectId = Guid.CreateVersion7();
        var agentflow = new Agentflow
        {
            CreateBy = "tester",
            Id = Guid.CreateVersion7(),
            Name = "result-only-input-flow",
        };
        var nodes = new[]
        {
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "first",
                Kind = AgentflowNodeKind.Agent,
                RelateId = firstAgentId,
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "second",
                Kind = AgentflowNodeKind.Agent,
                RelateId = secondAgentId,
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "output",
                Kind = AgentflowNodeKind.Output,
            },
        };
        var edges = new[]
        {
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "first-second",
                SourceNodeId = "first",
                TargetNodeId = "second",
            },
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "second-output",
                SourceNodeId = "second",
                TargetNodeId = "output",
            },
        };
        var service = CreateTestHost(
            NullLogger<AgentflowCheckpointSupport>.Instance,
            new TestRepository<Agentflow>([agentflow], item => item.Id),
            new TestRepository<AgentflowNode>(nodes, item => (item.AgentflowId, item.NodeId)),
            new TestRepository<AgentflowEdge>(edges, item => (item.AgentflowId, item.EdgeId)),
            new StubAgentRuntimeFactory(_ => new TrackingAIAgent(), Guid.CreateVersion7()),
            new StubProviderSessionState(),
            new RecordingSummaryService()
        );
        var messages = new List<AgwMessage>();

        await foreach (
            var message in service.ExecuteStreamingAsync(
                agentflow.Id,
                "workflow input",
                TestContext.Current.CancellationToken,
                projectId,
                resultOnly: true
            )
        )
        {
            messages.Add(message);
        }

        Assert.Contains(
            messages,
            message =>
                message.Contents.OfType<AgwTextContent>().Any(content => content.Content == "summary")
                && message.AdditionalProperties?.TryGetValue(
                    ConversationHistoryMetadata.AgentflowInputKey,
                    out var value
                ) == true
                && string.Equals(value?.ToString(), bool.TrueString, StringComparison.OrdinalIgnoreCase)
        );
        Assert.DoesNotContain(
            messages,
            message =>
                message.Contents.OfType<AgwTextContent>().Any(content => content.Content == "done")
                && message.AdditionalProperties?.ContainsKey(ConversationHistoryMetadata.AgentflowInputKey) == true
        );
    }

    [Fact]
    public async Task ExecuteStreamingAsync_TodoToolBlock_WithoutToolInvocation_DoesNotPersistStateSnapshot()
    {
        var agentId = Guid.CreateVersion7();
        var projectId = Guid.CreateVersion7();
        var agentflow = new Agentflow
        {
            CreateBy = "tester",
            Id = Guid.CreateVersion7(),
            Name = "todo-flow",
        };
        var nodes = new[]
        {
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "agent",
                Kind = AgentflowNodeKind.Agent,
                RelateId = agentId,
            },
            new AgentflowNode
            {
                AgentflowId = agentflow.Id,
                NodeId = "output",
                Kind = AgentflowNodeKind.Output,
            },
        };
        var edges = new[]
        {
            new AgentflowEdge
            {
                AgentflowId = agentflow.Id,
                EdgeId = "agent-output",
                SourceNodeId = "agent",
                TargetNodeId = "output",
            },
        };
        var historyWriter = new RecordingConversationHistoryWriter();
        var service = CreateTestHost(
            NullLogger<AgentflowCheckpointSupport>.Instance,
            new TestRepository<Agentflow>([agentflow], item => item.Id),
            new TestRepository<AgentflowNode>(nodes, item => (item.AgentflowId, item.NodeId)),
            new TestRepository<AgentflowEdge>(edges, item => (item.AgentflowId, item.EdgeId)),
            new StubAgentRuntimeFactory(_ => new TrackingAIAgent(enableTodo: true)),
            new StubProviderSessionState(),
            new RecordingSummaryService(),
            conversationHistoryWriter: historyWriter
        );
        var messages = new List<AgwMessage>();

        await foreach (
            var message in service.ExecuteStreamingAsync(
                agentflow.Id,
                "workflow input",
                TestContext.Current.CancellationToken,
                projectId,
                "context-1",
                Guid.CreateVersion7()
            )
        )
        {
            messages.Add(message);
        }

        Assert.DoesNotContain(
            messages,
            message => IsMessageType(message.AdditionalProperties, AgwMessageTypes.ToolTodoSnapshot)
        );
        Assert.Empty(historyWriter.Calls);
    }

    [Fact]
    public void CreateWorkflowOutputMessages_ListOfChatMessages_ReturnsAgwMessages()
    {
        var output = new List<ChatMessage> { new(ChatRole.Assistant, "Bonjour") { AuthorName = "french-translator" } };

        var messages = AgentflowMessageMapper.CreateWorkflowOutputMessages(output);

        var message = Assert.Single(messages);
        Assert.Equal("french-translator", message.Author);
        var content = Assert.IsType<AgwTextContent>(Assert.Single(message.Contents));
        Assert.Equal("Bonjour", content.Content);
    }

    [Fact]
    public async Task ExecuteAsync_StringInput_PreservesDefaultUserAuthor()
    {
        var agent = new ScriptedAgent(["done"]);
        var fixture = CreateCharacterizationFixture([AgentflowNodeKind.Agent, AgentflowNodeKind.Output], _ => agent);
        var input = "Translate Hello World";

        await fixture.Service.ExecuteAsync(
            fixture.Flow.Id,
            Guid.CreateVersion7(),
            input,
            TestContext.Current.CancellationToken
        );

        var message = Assert.Single(Assert.Single(agent.Inputs));
        Assert.Equal(ChatRole.User, message.Role);
        Assert.Equal(Constants.DefaultInputAuthor, message.AuthorName);
        Assert.Equal(input, message.Text);
    }

    [Fact]
    public void CreateExecutionInputMessages_Handoff_PrependsContextAndStampsTargetCursor()
    {
        var agentflowId = Guid.CreateVersion7();
        var handoffMessage = new ChatMessage(ChatRole.Assistant, "approved plan");
        ConversationHandoffMetadata.MarkHandoffMessage(handoffMessage);
        var input = new AgwUserInput
        {
            MessageId = "current-input",
            Contents = [new AgwTextContent { Content = "start implementation" }],
        };

        var messages = AgwMessageUtil.CreateExecutionInputMessages(
            input,
            AgentRuntimeType.Agentflow,
            agentflowId,
            new ConversationHandoff([handoffMessage], 29)
        );

        Assert.Equal(["approved plan", "start implementation"], messages.Select(message => message.Text));
        var current = messages[1];
        Assert.Equal("current-input", current.MessageId);
        Assert.Equal(29L, current.AdditionalProperties![ConversationHandoffMetadata.ThroughSequenceKey]);
        var text = Assert.IsType<TextContent>(Assert.Single(current.Contents));
        Assert.Equal("agentflow", text.AdditionalProperties!["targetType"]);
        Assert.Equal(agentflowId.ToString("D"), text.AdditionalProperties["targetId"]);
    }

    [Fact]
    public async Task Workflow_WaitHandleApproval_InvokesAgentWithSameCallId()
    {
        var flow = new Agentflow { Id = Guid.CreateVersion7(), Name = "execution-wait" };
        var callId = $"agw_execution_wait:{Guid.CreateVersion7():N}";
        var agent = new ApprovalRequestAgent(AgentExecutionNodeAgent.WaitTool, callId);
        var compiler = new AgentflowWorkflowCompiler(NullLogger<AgentflowWorkflowCompiler>.Instance);
        var compilation = compiler.Compile(
            flow,
            1,
            [
                new AgentflowNode { NodeId = "agent", Kind = AgentflowNodeKind.Agent },
                new AgentflowNode { NodeId = "output", Kind = AgentflowNodeKind.Output },
            ],
            [
                new AgentflowEdge
                {
                    EdgeId = "agent-output",
                    SourceNodeId = "agent",
                    TargetNodeId = "output",
                },
            ],
            [],
            new Dictionary<string, AIAgent> { ["agent"] = agent }
        );
        Assert.NotNull(compilation);
        var token = TestContext.Current.CancellationToken;
        await using var run = await InProcessExecution.RunStreamingAsync(
            compilation.Workflow,
            new List<ChatMessage> { new(ChatRole.User, "run") },
            cancellationToken: token
        );
        await run.TrySendMessageAsync(new TurnToken(emitEvents: true));
        var requests = new List<string>();
        var output = new List<string>();
        await foreach (var evt in run.WatchStreamAsync(token))
        {
            Assert.IsNotType<WorkflowErrorEvent>(evt);
            if (evt is RequestInfoEvent request)
            {
                Assert.True(request.Request.TryGetDataAs<ToolApprovalRequestContent>(out var approval));
                requests.Add(approval!.ToolCall.CallId);
                await run.SendResponseAsync(request.Request.CreateResponse(approval.CreateResponse(approved: true)));
            }
            if (evt is WorkflowOutputEvent { Data: IEnumerable<ChatMessage> messages })
                output.AddRange(messages.Select(message => message.Text));
        }
        Assert.Equal([callId], requests);
        Assert.Equal(2, agent.RunCount);
        Assert.Contains("once", output);
    }

    [Fact]
    public async Task NestedWorkflow_HumanGate_PreservesOriginAndContinuesWithTheSelectedChoice()
    {
        var port = RequestPort.Create<List<ChatMessage>, List<ChatMessage>>("choose").BindAsExecutor();
        var check = RequestPort.Create<List<ChatMessage>, List<ChatMessage>>("check").BindAsExecutor();
        var child = new WorkflowBuilder(port).AddEdge(port, check).WithOutputFrom(check).Build();
        var nested = new AgentflowNodeScopedAgent(
            child.AsAIAgent(executionEnvironment: InProcessExecution.Lockstep, includeWorkflowOutputsInResponse: true),
            "child",
            "Child",
            instructions: null,
            sessionScope: null,
            isWorkflow: true
        ).BindAsExecutor(new AIAgentHostOptions());
        var middle = new WorkflowBuilder(nested).WithOutputFrom(nested).Build();
        var outer = new AgentflowNodeScopedAgent(
            middle.AsAIAgent(executionEnvironment: InProcessExecution.Lockstep, includeWorkflowOutputsInResponse: true),
            "parent",
            "Parent",
            instructions: null,
            sessionScope: null,
            isWorkflow: true
        ).BindAsExecutor(new AIAgentHostOptions());
        var workflow = new WorkflowBuilder(outer).WithOutputFrom(outer).Build();

        var token = TestContext.Current.CancellationToken;
        await using var run = await InProcessExecution.RunStreamingAsync(
            workflow,
            new List<ChatMessage> { new(ChatRole.User, "choose an option") },
            cancellationToken: token
        );
        await run.TrySendMessageAsync(new TurnToken(emitEvents: true));
        var requests = new List<AgentflowRequestOrigin>();
        await foreach (var evt in run.WatchStreamAsync(token))
        {
            Assert.IsNotType<WorkflowErrorEvent>(evt);
            if (evt is RequestInfoEvent request)
            {
                Assert.True(request.Request.TryGetDataAs<FunctionCallContent>(out var call));
                var origin = Assert.IsType<AgentflowRequestOrigin>(AgentflowRequestOrigin.Read(call));
                requests.Add(origin);
                var messages = AgentflowRequestOrigin.GetPayload<List<ChatMessage>>(call);
                if (origin.PortId == "choose")
                {
                    Assert.Equal("choose an option", Assert.Single(messages).Text);
                    messages = [.. messages, new(ChatRole.Assistant, "selected")];
                }
                else
                {
                    Assert.Equal("selected", messages.Last().Text);
                }
                await run.SendResponseAsync(
                    request.Request.CreateResponse(new FunctionResultContent(call.CallId, messages))
                );
            }
        }

        Assert.Equal(
            [new AgentflowRequestOrigin("parent/child/choose", "choose"), new("parent/child/check", "check")],
            requests
        );
    }

    private static string GateOptions(string? prompt = null) =>
        AgentflowDefinitionJson.WriteOptions(new HumanGateOptions(prompt, [new("choice-1", "Approve")], true));

    private static AgentflowTurnTestHost CreateTestHost(
        ILogger<AgentflowCheckpointSupport> logger,
        IRepository<Agentflow> agentflowRepository,
        IRepository<AgentflowNode> nodeRepository,
        IRepository<AgentflowEdge> edgeRepository,
        IAgentRuntimeFactory agentRuntimeFactory,
        IProviderSessionState providerSessionState,
        IAgentTurnSummaryService summaryService,
        AgentSessionStateStore? sessionStateStore = null,
        IConversationHistoryWriter? conversationHistoryWriter = null,
        AgentflowCheckpointStore? checkpointStore = null,
        IConversationHandoffProvider? conversationHandoffProvider = null,
        IProjectRuntimeFacade? projectRuntimeFacade = null,
        IProjectDefaultResolver? projectDefaults = null,
        IRepository<AgentflowBlockMember>? memberRepository = null,
        IConversationHistoryStore? historyStore = null,
        bool captureMessageContent = true
    )
    {
        if (agentRuntimeFactory is StubAgentRuntimeFactory stubAgentRuntimeFactory)
        {
            stubAgentRuntimeFactory.SetSummaryService(summaryService);
            stubAgentRuntimeFactory.SetProviderSessionState(providerSessionState);
        }

        foreach (var node in nodeRepository.Queryable.Where(node => node.AgentflowRevision == 0))
            node.AgentflowRevision = AgentflowTurnTestHost.FirstRevision.RootRevision;
        foreach (var edge in edgeRepository.Queryable.Where(edge => edge.AgentflowRevision == 0))
            edge.AgentflowRevision = AgentflowTurnTestHost.FirstRevision.RootRevision;

        var executionServices = new ServiceCollection();
        executionServices.AddLogging();
        var dataRoot = Path.Combine(Directory.GetCurrentDirectory(), ".scratch", "agentflow-tests");
        executionServices.AddSingleton(AgwDataPaths.Resolve(dataRoot, Directory.GetCurrentDirectory()));
        executionServices.AddFiles(new ConfigurationBuilder().Build());
        executionServices.AddScoped<IAgentsDbContext>(_ => AgentflowNodeModeDatabase.CreateContext());
        executionServices.AddScoped<IAgentflowNodeModeRequestStore, AgentflowNodeModeRequestStore>();
        executionServices.AddScoped<IAgentRuntimeFactory>(_ => agentRuntimeFactory);
        if (historyStore != null)
            executionServices.AddSingleton(historyStore);
        executionServices.AddScoped(_ => new AgentTurnExecutor(
            historyStore,
            sessionStateStore,
            conversationHandoffProvider,
            Options.Create(new AgwTelemetryOptions { CaptureMessageContent = captureMessageContent }),
            NullLogger<AgentTurnExecutor>.Instance,
            agentRuntimeFactory
        ));
        var executionServiceProvider = executionServices.BuildServiceProvider();

        var runtimeFactory = new AgentflowRuntimeFactory(
            new TestAgentflowDefinitionReader(agentflowRepository, nodeRepository, edgeRepository, memberRepository),
            agentRuntimeFactory,
            summaryService,
            providerSessionState,
            projectDefaults ?? new TestProjectDefaultResolver(),
            projectRuntimeFacade ?? new TestProjectRuntimeFacade(),
            NullLogger<AgentflowWorkflowCompiler>.Instance,
            sessionStateStore,
            conversationHistoryWriter,
            conversationHandoffProvider,
            services: executionServiceProvider.GetRequiredService<IServiceScopeFactory>()
        );
        var executor = new AgentflowTurnExecutor(
            runtimeFactory,
            new AgentflowCheckpointSupport(logger, checkpointStore),
            Options.Create(new AgwTelemetryOptions { CaptureMessageContent = captureMessageContent }),
            NullLogger<AgentflowTurnExecutor>.Instance,
            historyStore
        );
        return new AgentflowTurnTestHost(runtimeFactory, executor);
    }

    private sealed class TestAgentflowDefinitionReader : IAgentflowDefinitionReader
    {
        private readonly IRepository<Agentflow> _agentflows;
        private readonly IRepository<AgentflowNode> _nodes;
        private readonly IRepository<AgentflowEdge> _edges;
        private readonly IRepository<AgentflowBlockMember>? _members;

        public TestAgentflowDefinitionReader(
            IRepository<Agentflow> agentflows,
            IRepository<AgentflowNode> nodes,
            IRepository<AgentflowEdge> edges,
            IRepository<AgentflowBlockMember>? members = null
        )
        {
            _agentflows = agentflows;
            _nodes = nodes;
            _edges = edges;
            _members = members;
        }

        public Task<Agentflow?> FindVisibleAsync(
            Guid agentflowId,
            string ownerUserId,
            CancellationToken cancellationToken = default
        ) =>
            _agentflows.SingleOrDefaultAsync(
                agentflow => agentflow.Id == agentflowId && agentflow.CreateBy == ownerUserId,
                cancellationToken
            );

        public Task<IReadOnlyList<AgentflowNode>> ListNodesAsync(
            Guid agentflowId,
            int agentflowRevision,
            CancellationToken cancellationToken = default
        ) => _nodes.ListAsync(node => node.AgentflowId == agentflowId && node.AgentflowRevision == agentflowRevision);

        public Task<IReadOnlyList<AgentflowEdge>> ListEdgesAsync(
            Guid agentflowId,
            int agentflowRevision,
            CancellationToken cancellationToken = default
        ) => _edges.ListAsync(edge => edge.AgentflowId == agentflowId && edge.AgentflowRevision == agentflowRevision);

        public Task<IReadOnlyList<AgentflowBlockMember>> ListBlockMembersAsync(
            Guid agentflowId,
            int agentflowRevision,
            CancellationToken cancellationToken = default
        ) =>
            _members?.ListAsync(member =>
                member.AgentflowId == agentflowId && member.AgentflowRevision == agentflowRevision
            ) ?? Task.FromResult<IReadOnlyList<AgentflowBlockMember>>([]);
    }

    private sealed class TestProjectDefaultResolver : IProjectDefaultResolver
    {
        public Task<Guid?> ResolveDefaultProjectIdAsync(CancellationToken cancellationToken = default) =>
            Task.FromResult<Guid?>(ProjectDefaults.DefaultBuiltInId);

        public Task<Guid?> ResolveA2AProjectIdAsync(CancellationToken cancellationToken = default) =>
            Task.FromResult<Guid?>(ProjectDefaults.A2AId);
    }

    private sealed class TestProjectRuntimeFacade : IProjectRuntimeFacade
    {
        public Task<ProjectRuntimeSnapshot?> GetForCurrentUserAsync(
            Guid projectId,
            CancellationToken cancellationToken = default
        ) =>
            Task.FromResult<ProjectRuntimeSnapshot?>(
                new ProjectRuntimeSnapshot(
                    projectId,
                    "project",
                    null,
                    null,
                    [],
                    new Dictionary<string, string>(),
                    [],
                    [],
                    []
                )
            );

        public Task<string?> GetWorkspaceAsync(Guid projectId, CancellationToken cancellationToken = default) =>
            Task.FromResult<string?>(null);
    }

    private sealed class MissingProjectRuntimeFacade : IProjectRuntimeFacade
    {
        public Task<ProjectRuntimeSnapshot?> GetForCurrentUserAsync(
            Guid projectId,
            CancellationToken cancellationToken = default
        ) => Task.FromResult<ProjectRuntimeSnapshot?>(null);

        public Task<string?> GetWorkspaceAsync(Guid projectId, CancellationToken cancellationToken = default) =>
            Task.FromResult<string?>(null);
    }

    private sealed class DelayedApprovalHandler : IInteractionHandler
    {
        private readonly string _approvalScope;
        public List<InteractionRequest> Requests { get; } = [];

        public DelayedApprovalHandler(string approvalScope = "once")
        {
            _approvalScope = approvalScope;
        }

        public async ValueTask<InteractionResolution> ResolveAsync(
            InteractionRequest request,
            CancellationToken cancellationToken
        )
        {
            Requests.Add(request);
            await Task.Delay(20, cancellationToken);
            return new InteractionResolution.Resolved(
                InteractionTestData.Decision(request, true, "approved", _approvalScope)
            );
        }
    }

    private sealed class CancellingApprovalHandler : IInteractionHandler
    {
        public async ValueTask<InteractionResolution> ResolveAsync(
            InteractionRequest request,
            CancellationToken cancellationToken
        )
        {
            await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
            return new InteractionResolution.Resolved(InteractionTestData.Decision(request, true, null));
        }
    }

    private sealed class TestRepository<TEntity> : IRepository<TEntity>
        where TEntity : class
    {
        private readonly List<TEntity> _items;
        private readonly Func<TEntity, object> _getId;

        public TestRepository(IEnumerable<TEntity> items, Func<TEntity, object> getId)
        {
            _items = items.ToList();
            _getId = getId;
        }

        public int ListCallCount { get; private set; }

        public IQueryable<TEntity> Queryable => _items.AsQueryable();

        public Task<TEntity?> GetByIdAsync(object id) =>
            Task.FromResult(_items.FirstOrDefault(item => Equals(_getId(item), id)));

        public Task<TEntity?> SingleOrDefaultAsync(
            System.Linq.Expressions.Expression<Func<TEntity, bool>> predicate,
            CancellationToken cancellationToken = default
        ) => Task.FromResult(_items.AsQueryable().SingleOrDefault(predicate));

        public Task<IReadOnlyList<TEntity>> ListAsync(
            System.Linq.Expressions.Expression<Func<TEntity, bool>>? predicate = null,
            Func<IQueryable<TEntity>, IOrderedQueryable<TEntity>>? orderBy = null
        )
        {
            ListCallCount++;
            IQueryable<TEntity> query = _items.AsQueryable();
            if (predicate != null)
            {
                query = query.Where(predicate);
            }

            if (orderBy != null)
            {
                query = orderBy(query);
            }

            return Task.FromResult<IReadOnlyList<TEntity>>(query.ToList());
        }

        public Task<IReadOnlyList<TEntity>> ListAsync(
            System.Linq.Expressions.Expression<Func<TEntity, bool>>? predicate,
            Func<IQueryable<TEntity>, IOrderedQueryable<TEntity>>? orderBy,
            params System.Linq.Expressions.Expression<Func<TEntity, object>>[] includes
        ) => ListAsync(predicate, orderBy);

        public Task AddAsync(TEntity entity)
        {
            _items.Add(entity);
            return Task.CompletedTask;
        }

        public void Update(TEntity entity) { }

        public void Remove(TEntity entity) => _items.Remove(entity);

        public Task SaveChangesAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    }

    private sealed class StubAgentRuntimeFactory : IAgentRuntimeFactory
    {
        private readonly Guid _agentId;
        private readonly Func<Guid, AIAgent?>? _agentFactory;
        private readonly Guid? _summaryModelProviderId;
        private IAgentTurnSummaryService? _summaryService;
        private IProviderSessionState? _providerSessionState;

        public IReadOnlyDictionary<string, string>? LastEnvironmentVariables { get; private set; }

        public Guid LastConversationId { get; private set; }

        public List<TrackingAIAgent> CreatedAgents { get; } = [];

        public void SetSummaryService(IAgentTurnSummaryService summaryService) => _summaryService = summaryService;

        public void SetProviderSessionState(IProviderSessionState providerSessionState) =>
            _providerSessionState = providerSessionState;

        public StubAgentRuntimeFactory(Guid agentId, Guid? summaryModelProviderId = null)
        {
            _agentId = agentId;
            _summaryModelProviderId = summaryModelProviderId;
        }

        public StubAgentRuntimeFactory(Func<Guid, AIAgent?> agentFactory, Guid? summaryModelProviderId = null)
        {
            _agentFactory = agentFactory;
            _summaryModelProviderId = summaryModelProviderId;
        }

        public Agw.Agents.Contracts.Execution.AgwPermissionMode? LastPermissionMode { get; private set; }

        public Task<bool> IsRuntimeCurrentAsync(AgentRuntime runtime, CancellationToken cancellationToken = default) =>
            Task.FromResult(!runtime.IsDisposed);

        public Task<Microsoft.Agents.AI.AIAgent?> CreateMagenticManagerAgentAsync(
            Guid modelProviderId,
            string? instructions,
            CancellationToken cancellationToken = default
        ) => throw new NotSupportedException();

        public async Task<AgentRuntime?> CreateRuntimeAsync(
            Guid agentId,
            AgentExecutionTask task,
            ExecutionSettings settings,
            CancellationToken cancellationToken = default,
            AgentflowNodeSessionKey? nodeSessionKey = null
        )
        {
            LastPermissionMode = settings.PermissionMode;
            LastConversationId = task.ProjectConversationId;
            LastEnvironmentVariables = settings.EnvironmentVariables;
            AIAgent? agent = _agentFactory?.Invoke(agentId) ?? (agentId == _agentId ? new TrackingAIAgent() : null);
            if (agent == null)
                return null;
            if (agent is TrackingAIAgent trackingAgent)
                CreatedAgents.Add(trackingAgent);

            var session = await agent.CreateSessionAsync(cancellationToken).ConfigureAwait(false);
            var contextId = ContextIdUtil.ResolveContextId(task.ContextId);
            var historyProjectId = ProjectDefaults.GetDefaultProjectIdentifier(task.ProjectId);
            var providerSessionState =
                _providerSessionState
                ?? throw new InvalidOperationException("Provider session state was not assigned.");
            if (nodeSessionKey == null)
                providerSessionState.InitializeSessionState(session, contextId, historyProjectId);
            else
                providerSessionState.InitializeSessionState(
                    session,
                    contextId,
                    historyProjectId,
                    nodeSessionKey.HistoryScope,
                    nodeSessionKey.NodeName
                );
            var sessionScope = new AgentSessionStateScope(
                task.ProjectConversationId,
                task.ProjectId,
                ContextIdUtil.ResolveContextId(task.ContextId),
                agentId,
                nodeSessionKey?.SessionKey
            );
            return new AgentRuntime(
                NullLogger<AgentRuntime>.Instance,
                agent,
                session,
                task.ProjectId,
                task.ContextId,
                sessionStateScope: sessionScope,
                agentType: AgentType.System,
                enableSummary: _summaryModelProviderId.HasValue,
                summaryModelProviderId: _summaryModelProviderId,
                summaryService: _summaryService,
                engineKind: EngineKind.Maf
            );
        }

        public Task SetModeAsync(AgentRuntime runtime, string mode, CancellationToken cancellationToken = default) =>
            throw new NotImplementedException();
    }

    private sealed class TrackingAIAgent : DelegatingAIAgent, IAsyncDisposable
    {
        private readonly AgwTodoProvider? _todoProvider;

        public TrackingAIAgent(bool enableTodo = false, IChatClient? chatClient = null)
            : base(
                new ChatClientAgent(
                    chatClient ?? new StubChatClient(),
                    new ChatClientAgentOptions { Id = "tracking", Name = "tracking" }
                )
            )
        {
            _todoProvider = enableTodo ? new AgwTodoProvider() : null;
        }

        public bool Disposed { get; private set; }

        public override object? GetService(Type serviceType, object? serviceKey = null) =>
            base.GetService(serviceType, serviceKey) ?? _todoProvider?.GetService(serviceType, serviceKey);

        public ValueTask DisposeAsync()
        {
            Disposed = true;
            return ValueTask.CompletedTask;
        }
    }

    private sealed class StubChatClient : IChatClient
    {
        public void Dispose() { }

        public object? GetService(Type serviceType, object? serviceKey = null) =>
            serviceType.IsInstanceOfType(this) ? this : null;

        public Task<ChatResponse> GetResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            CancellationToken cancellationToken = default
        ) => Task.FromResult(new ChatResponse([new ChatMessage(ChatRole.Assistant, "done")]));

        public async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken = default
        )
        {
            await Task.Yield();
            yield return new ChatResponseUpdate(ChatRole.Assistant, "done");
        }
    }

    private sealed class ApprovalRequestAgent(string toolName = "run_shell", string callId = "call-1") : AIAgent
    {
        public int RunCount { get; private set; }

        protected override string? IdCore => "approval-agent";

        public override string? Name => "Approval Agent";

        protected override ValueTask<AgentSession> CreateSessionCoreAsync(CancellationToken cancellationToken) =>
            ValueTask.FromResult<AgentSession>(new ApprovalRequestSession());

        protected override ValueTask<System.Text.Json.JsonElement> SerializeSessionCoreAsync(
            AgentSession session,
            System.Text.Json.JsonSerializerOptions? jsonSerializerOptions,
            CancellationToken cancellationToken
        ) => ValueTask.FromResult(System.Text.Json.JsonSerializer.SerializeToElement(new { }, jsonSerializerOptions));

        protected override ValueTask<AgentSession> DeserializeSessionCoreAsync(
            System.Text.Json.JsonElement sessionState,
            System.Text.Json.JsonSerializerOptions? jsonSerializerOptions,
            CancellationToken cancellationToken
        ) => ValueTask.FromResult<AgentSession>(new ApprovalRequestSession());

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
            [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken = default
        )
        {
            RunCount++;
            await Task.Yield();
            var response = messages
                .SelectMany(message => message.Contents)
                .FirstOrDefault(content =>
                    content is ToolApprovalResponseContent or AlwaysApproveToolApprovalResponseContent
                );
            if (response != null)
            {
                var approvalScope = response switch
                {
                    AlwaysApproveToolApprovalResponseContent { AlwaysApproveTool: true } => "always-tool",
                    AlwaysApproveToolApprovalResponseContent { AlwaysApproveToolWithArguments: true } =>
                        "always-arguments",
                    ToolApprovalResponseContent single
                        when single.AdditionalProperties?.TryGetValue("Agw.ToolApproval.Grant", out var grant)
                            == true => grant?.ToString() == "AlwaysTool" ? "always-tool" : "always-arguments",
                    _ => "once",
                };
                yield return new AgentResponseUpdate(ChatRole.Assistant, approvalScope);
                yield break;
            }

            yield return new AgentResponseUpdate
            {
                Role = ChatRole.Assistant,
                Contents =
                [
                    new ToolApprovalRequestContent(
                        "approval-1",
                        new FunctionCallContent(callId, toolName, new Dictionary<string, object?>())
                    ),
                ],
            };
        }

        private sealed class ApprovalRequestSession : AgentSession;
    }

    private sealed class StubProviderSessionState : IProviderSessionState
    {
        public void InitializeSessionState(AgentSession session, string contextId, Guid projectId) { }

        public void InitializeSessionState(
            AgentSession session,
            string contextId,
            Guid projectId,
            string historyScope
        ) { }

        public bool TryGetProjectContext(AgentSession session, out Guid projectId, out string contextId)
        {
            projectId = default;
            contextId = string.Empty;
            return false;
        }
    }

    private sealed class RecordingConversationHistoryWriter : IConversationHistoryWriter
    {
        public List<HistoryCall> Calls { get; } = [];

        public Task AppendAsync(
            Guid projectId,
            string contextId,
            IReadOnlyList<ChatMessage> messages,
            CancellationToken cancellationToken = default
        )
        {
            Calls.Add(new HistoryCall(projectId, contextId, messages.ToList()));
            return Task.CompletedTask;
        }
    }

    private sealed record HistoryCall(Guid ProjectId, string ContextId, IReadOnlyList<ChatMessage> Messages);

    private static bool IsMessageType(AdditionalPropertiesDictionary? properties, string expectedType) =>
        properties?.TryGetValue("type", out var type) == true
        && string.Equals(type?.ToString(), expectedType, StringComparison.Ordinal);

    private sealed class RecordingSummaryService : IAgentTurnSummaryService
    {
        public List<SummaryCall> Calls { get; } = [];

        public Task<ChatMessage> CreateResultAsync(
            Guid modelProviderId,
            IReadOnlyList<ChatMessage> sourceMessages,
            Guid projectId,
            string contextId,
            string? customInstructions,
            CancellationToken cancellationToken = default
        )
        {
            Calls.Add(new SummaryCall(modelProviderId, sourceMessages, projectId, contextId, customInstructions));
            return Task.FromResult(AgentTurnSummaryService.CreateResultMessage("summary"));
        }
    }

    private sealed record SummaryCall(
        Guid ModelProviderId,
        IReadOnlyList<ChatMessage> Messages,
        Guid ProjectId,
        string ContextId,
        string? CustomInstructions
    );

    private sealed class CapturingLogger<T> : ILogger<T>
    {
        public List<LogEntry> Entries { get; } = [];

        public IDisposable? BeginScope<TState>(TState state)
            where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(
            LogLevel logLevel,
            EventId eventId,
            TState state,
            Exception? exception,
            Func<TState, Exception?, string> formatter
        )
        {
            var properties = state as IEnumerable<KeyValuePair<string, object?>> ?? [];
            Entries.Add(new LogEntry(properties.ToList()));
        }
    }

    private sealed record LogEntry(IReadOnlyList<KeyValuePair<string, object?>> Properties)
    {
        public object? GetProperty(string name) =>
            Properties.FirstOrDefault(property => string.Equals(property.Key, name, StringComparison.Ordinal)).Value;
    }
}
