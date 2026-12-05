using System.Text.Json;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Turns;
using Agw.Shared.Exceptions;
using Agw.Shared.Utils;

namespace Agw.Agents.Tests;

public sealed class AgentflowNodeStatusSnapshotReaderTests
{
    [Fact]
    public void Read_MessagesFromEventLog_ReadsJsonElementProperties()
    {
        var envelope = CreateEnvelope(AgentRuntimeType.Agentflow);
        var interactionId = Guid.CreateVersion7().ToString("D");
        AgwMessage[] messages =
        [
            TurnMessageFactory.CreateStarted(envelope),
            CreateStatus("input", AgwAgentflowNodeStatus.Running),
            AgentflowMessageMapper.CreateNodeStatusMessage(
                "group",
                AgwAgentflowNodeStatus.Running,
                interactionId: null,
                "round-1",
                round: 1
            ),
            AgentflowMessageMapper.CreateNodeStatusMessage(
                "group",
                AgwAgentflowNodeStatus.Running,
                interactionId: null,
                "round-2",
                round: 2,
                activeMemberId: "review"
            ),
            new AgwMessage("text", "assistant", AiRole.Assistant, [new AgwTextContent { Content = "text" }]),
            CreateStatus("gate", AgwAgentflowNodeStatus.Waiting, interactionId),
        ];

        var snapshot = AgentflowNodeStatusSnapshotReader.Read(messages);
        var restored = AgentflowNodeStatusSnapshotReader.Read(
            messages.Select(message => JsonUtil.Deserialize<AgwMessage>(JsonUtil.Serialize(message))!)
        );

        Assert.NotNull(restored);
        Assert.NotNull(snapshot);
        Assert.Equal(envelope.TurnId, restored.TurnId);
        Assert.Equal(envelope.AgentId, restored.AgentflowId);
        Assert.Equal(3, restored.AgentflowRevision);
        Assert.Null(restored.Todo);
        Assert.Equal(snapshot.Statuses, restored.Statuses);
        Assert.Equal(
            [
                new("input", AgwAgentflowNodeStatus.Running, null),
                new("group", AgwAgentflowNodeStatus.Running, null) { Round = 1 },
                new("group", AgwAgentflowNodeStatus.Running, null) { Round = 2, ActiveMemberId = "review" },
                new("gate", AgwAgentflowNodeStatus.Waiting, interactionId),
            ],
            restored.Statuses
        );
    }

    [Fact]
    public void Read_OneOfTwoPendingRequestsIsAnswered_PreservesRemainingRequest()
    {
        var envelope = CreateEnvelope(AgentRuntimeType.Agentflow);
        var executionId = Guid.CreateVersion7();

        var snapshot = AgentflowNodeStatusSnapshotReader.Read([
            TurnMessageFactory.CreateStarted(envelope),
            CreateExecutionStatus(executionId, "waiting", ["first"], activationIndex: 0),
            CreateExecutionStatus(executionId, "waiting", ["second"], activationIndex: 0),
            CreateExecutionStatus(executionId, "running", ["first"], activationIndex: 0),
        ]);

        var execution = Assert.Single(Assert.IsType<AgentflowNodeStatusSnapshot>(snapshot).Executions);
        Assert.Equal("waiting", execution.Status);
        Assert.Equal(["second"], execution.InteractionIds);
    }

    [Fact]
    public void Read_RepeatedNodeActivations_PreservesExecutionIdentityAndPendingRequests()
    {
        var envelope = CreateEnvelope(AgentRuntimeType.Agentflow);
        var firstExecutionId = Guid.CreateVersion7();
        var secondExecutionId = Guid.CreateVersion7();
        var snapshot = AgentflowNodeStatusSnapshotReader.Read([
            TurnMessageFactory.CreateStarted(envelope),
            CreateExecutionStatus(firstExecutionId, "waiting", ["request-first"], activationIndex: 0),
            CreateExecutionStatus(firstExecutionId, "running", ["request-first"], activationIndex: 0),
            CreateExecutionStatus(secondExecutionId, "waiting", ["request-second"], activationIndex: 1),
        ]);

        Assert.NotNull(snapshot);
        Assert.Collection(
            snapshot.Executions,
            first =>
            {
                Assert.Equal(firstExecutionId, first.ExecutionId);
                Assert.Equal("coder", first.NodeId);
                Assert.Equal(0, first.ActivationIndex);
                Assert.Equal("running", first.Status);
                Assert.Empty(first.InteractionIds);
            },
            second =>
            {
                Assert.Equal(secondExecutionId, second.ExecutionId);
                Assert.Equal("coder", second.NodeId);
                Assert.Equal(1, second.ActivationIndex);
                Assert.Equal("waiting", second.Status);
                Assert.Equal(["request-second"], second.InteractionIds);
            }
        );
    }

    [Fact]
    public void Read_ParallelAgentRuns_ProjectsActiveRunsInStartOrderFromBroadcastAndEventLog()
    {
        var envelope = CreateEnvelope(AgentRuntimeType.Agentflow);
        var firstSource = new AgentflowTodoSource("nested", "nested/review");
        var secondSource = new AgentflowTodoSource("nested", "nested/check");
        var firstItem = new AgentflowTodoItem(JsonSerializer.SerializeToElement(1), "Review", false);
        var secondItem = new AgentflowTodoItem(JsonSerializer.SerializeToElement("plan:1"), "Check", true)
        {
            Description = "Check the results",
        };
        AgwMessage[] messages =
        [
            TurnMessageFactory.CreateStarted(envelope),
            AgentflowTodoMessages.Create(AgentflowTodoMessages.Started, "old", firstSource),
            AgentflowTodoMessages.Create(AgentflowTodoMessages.Reset),
            AgentflowTodoMessages.Create(AgentflowTodoMessages.Started, "review", firstSource),
            AgentflowTodoMessages.Create(AgentflowTodoMessages.Started, "check", secondSource),
            AgentflowTodoMessages.Create(AgentflowTodoMessages.Updated, "check", secondSource, [secondItem]),
            AgentflowTodoMessages.Create(AgentflowTodoMessages.Updated, "old", firstSource, [firstItem]),
            AgentflowTodoMessages.Create(AgentflowTodoMessages.Updated, "review", firstSource, [firstItem]),
            CreateStatus("nested", AgwAgentflowNodeStatus.Running),
        ];
        var stamped = messages.Select((message, index) => TurnBroadcast.Stamp(message, envelope.TurnId, index + 1L));

        AssertSnapshot(AgentflowNodeStatusSnapshotReader.Read(stamped));
        AssertSnapshot(
            AgentflowNodeStatusSnapshotReader.Read(
                stamped.Select(message => JsonUtil.Deserialize<AgwMessage>(JsonUtil.Serialize(message))!)
            )
        );

        void AssertSnapshot(AgentflowNodeStatusSnapshot? snapshot)
        {
            Assert.NotNull(snapshot?.Todo);
            Assert.Equal(8, snapshot.Todo.ThroughSequence);
            Assert.Collection(
                snapshot.Todo.ActiveRuns,
                run =>
                {
                    Assert.Equal("review", run.RunId);
                    Assert.Equal(firstSource, run.Source);
                    Assert.Equal(1, Assert.Single(run.Items).Id.GetInt32());
                },
                run =>
                {
                    Assert.Equal("check", run.RunId);
                    Assert.Equal(secondSource, run.Source);
                    var item = Assert.Single(run.Items);
                    Assert.Equal("plan:1", item.Id.GetString());
                    Assert.Equal(secondItem.Description, item.Description);
                    Assert.True(item.IsComplete);
                }
            );
        }
    }

    [Fact]
    public void Read_FinishAfterTodoEvents_ReturnsNull()
    {
        var envelope = CreateEnvelope(AgentRuntimeType.Agentflow);
        var reset = TurnBroadcast.Stamp(AgentflowTodoMessages.Create(AgentflowTodoMessages.Reset), envelope.TurnId, 2);

        var snapshot = AgentflowNodeStatusSnapshotReader.Read([
            TurnMessageFactory.CreateStarted(envelope),
            reset,
            TurnMessageFactory.CreateFinished(envelope, AgwTurnStatus.Interrupted, 0, errorCode: null),
        ]);

        Assert.Null(snapshot);
    }

    [Fact]
    public void Read_AgentTurn_ReturnsNull()
    {
        var start = TurnMessageFactory.CreateStarted(CreateEnvelope(AgentRuntimeType.Agent));

        Assert.Null(AgentflowNodeStatusSnapshotReader.Read([start]));
    }

    [Fact]
    public void Read_FirstMessageIsNotTurnStart_Throws()
    {
        var status = CreateStatus("input", AgwAgentflowNodeStatus.Running);

        var exception = Assert.Throws<AgwException>(() => AgentflowNodeStatusSnapshotReader.Read([status]));

        Assert.Equal(ErrorCodes.AgentExecutionFailed.Code, exception.Code);
    }

    [Fact]
    public void Read_AgentflowTurnWithoutRevision_Throws()
    {
        var start = TurnMessageFactory.CreateStarted(CreateEnvelope(AgentRuntimeType.Agentflow));
        start.AdditionalProperties!.Remove(AgwMessageClassifier.AgentflowRevisionKey);

        var exception = Assert.Throws<AgwException>(() => AgentflowNodeStatusSnapshotReader.Read([start]));

        Assert.Equal(ErrorCodes.AgentExecutionFailed.Code, exception.Code);
    }

    [Theory]
    [InlineData(0)]
    [InlineData(-1)]
    [InlineData("invalid")]
    public void Read_AgentflowTurnWithInvalidRevision_Throws(object revision)
    {
        var start = TurnMessageFactory.CreateStarted(CreateEnvelope(AgentRuntimeType.Agentflow));
        start.AdditionalProperties![AgwMessageClassifier.AgentflowRevisionKey] = revision;

        var exception = Assert.Throws<AgwException>(() => AgentflowNodeStatusSnapshotReader.Read([start]));

        Assert.Equal(ErrorCodes.AgentExecutionFailed.Code, exception.Code);
    }

    private static TurnEnvelope CreateEnvelope(AgentRuntimeType type)
    {
        var turnId = Guid.CreateVersion7();
        return new(
            turnId,
            Guid.CreateVersion7(),
            Guid.CreateVersion7(),
            type,
            turnId.ToString("D"),
            type == AgentRuntimeType.Agentflow ? 3 : 0
        );
    }

    private static AgwMessage CreateStatus(string nodeId, string status, string? interactionId = null) =>
        AgentflowMessageMapper.CreateNodeStatusMessage(
            nodeId,
            status,
            interactionId,
            Guid.CreateVersion7().ToString("D")
        );

    private static AgwMessage CreateExecutionStatus(
        Guid executionId,
        string status,
        IReadOnlyList<string> interactionIds,
        int activationIndex
    ) =>
        new(
            Guid.CreateVersion7().ToString("N"),
            "system",
            AiRole.System,
            [],
            new Dictionary<string, object?>
            {
                ["type"] = AgwMessageTypes.AgentExecutionStatus,
                ["executionId"] = executionId.ToString("D"),
                ["nodeId"] = "coder",
                ["nodePath"] = "subflow/coder",
                ["nodeName"] = "Coder",
                ["activationIndex"] = activationIndex,
                ["agentId"] = Guid.CreateVersion7().ToString("D"),
                ["status"] = status,
                ["steerable"] = true,
                ["permissionMode"] = "alwaysAsk",
                ["interactionIds"] = interactionIds,
            }
        );
}
