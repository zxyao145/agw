using System.Diagnostics;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.Diagnostics;
using Agw.Agents.Execution.HumanInteraction.InProcess;
using Agw.Agents.Execution.Inbound.Connections;
using Agw.Agents.Execution.Runtimes.Contracts;
using Agw.Agents.Execution.Turns;
using Agw.Infrastructure.ExecutionTraces;
using Agw.Projects.Application.Persistence;
using Agw.Projects.Contracts.History;
using Agw.Shared.Diagnostics;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Tests;

[Collection(AgentflowExecutionTraceTestCollection.Name)]
public sealed class ExecutionTraceActivityCollectorTests
{
    [Fact]
    public async Task StopAsync_TurnWithSegmentsUsingPersistedTraceParent_WritesCompleteTraceWithoutOtlp()
    {
        var token = TestContext.Current.CancellationToken;
        await using var kit = await TurnPersistenceTestKit.CreateAsync(configure: services =>
            services.AddDatabaseExecutionTraceCollection().AddDatabaseExecutionTraceReader().AddExecutionTraceWriter()
        );
        using var collector = ActivatorUtilities.CreateInstance<ExecutionTraceActivityCollector>(kit.Services);
        await collector.StartAsync(token);

        using var user = TurnPersistenceTestKit.EnterUser();
        var accepted = await AcceptTurnAsync(kit, token);
        var parent = Assert.IsType<ActivityContext>(AgwTelemetry.ParseTraceParent(accepted.TraceParent));
        await RecordSegmentAsync(kit, accepted, parent, 0, token);
        await RecordSegmentAsync(kit, accepted, parent, 1, token);
        var record = new TurnRecord(
            kit.Services.GetRequiredService<IServiceScopeFactory>(),
            accepted.TurnId,
            null,
            null
        );
        await record.FinishAsync(ConversationTurnStatus.Completed, 2, null, token);

        await collector.StopAsync(token);

        var reader = kit.ResolveScoped<IExecutionTraceReader>();
        var result = await reader.ReadAsync(parent.TraceId.ToHexString(), token);
        Assert.Equal(ExecutionTraceDataState.Available, result.State);
        AssertPersistedTrace(result.Spans, parent);
    }

    [Fact]
    public async Task StopAsync_DuplicateActivityTags_PersistsTheFirstValueAndTheEvent()
    {
        var token = TestContext.Current.CancellationToken;
        await using var kit = await TurnPersistenceTestKit.CreateAsync(configure: services =>
            services.AddDatabaseExecutionTraceCollection().AddDatabaseExecutionTraceReader().AddExecutionTraceWriter()
        );
        using var collector = ActivatorUtilities.CreateInstance<ExecutionTraceActivityCollector>(kit.Services);
        await collector.StartAsync(token);
        using var user = TurnPersistenceTestKit.EnterUser();
        var accepted = await AcceptTurnAsync(kit, token);
        var parent = Assert.IsType<ActivityContext>(AgwTelemetry.ParseTraceParent(accepted.TraceParent));
        await RecordSegmentAsync(
            kit,
            accepted,
            parent,
            0,
            token,
            segment =>
            {
                segment.AddTag("test.tag", "first").AddTag("test.tag", "second");
                var tags = new ActivityTagsCollection { { "test.tag", "first" } };
                segment.AddEvent(new ActivityEvent("test.event", tags: tags));
            }
        );
        await collector.StopAsync(token);

        var reader = kit.ResolveScoped<IExecutionTraceReader>();
        var result = await reader.ReadAsync(parent.TraceId.ToHexString(), token);
        var span = Assert.Single(result.Spans, candidate => candidate.Name == "invoke_agent Trace test agent");
        Assert.Equal("first", span.Attributes["test.tag"].GetString());
        var recordedEvent = Assert.Single(span.Events, item => item.Name == "test.event");
        Assert.Equal("first", recordedEvent.Attributes["test.tag"].GetString());
    }

    private static async Task<ExecutionRequest> AcceptTurnAsync(
        TurnPersistenceTestKit kit,
        CancellationToken cancellationToken
    )
    {
        var task = await kit.SeedConversationAsync();
        var agentId = Guid.CreateVersion7();
        var turnId = Guid.CreateVersion7();
        await kit.SeedAgentAsync(agentId);
        var acceptance = kit.CreateAcceptance(projectTasks: null, kit.CreateProjectRuntime());
        var request = new TurnAcceptanceRequest(
            TurnPersistenceTestKit.UserId,
            turnId,
            new ExecutionTarget(agentId, AgentRuntimeType.Agent),
            task.ProjectConversationId,
            TurnPersistenceTestKit.CreateInput("persisted trace input"),
            TurnPersistenceTestKit.CreateSettings(task.ProjectId, task.ProjectConversationId),
            Stream: true
        )
        {
            Task = task,
        };
        var accepted = await acceptance.AcceptAsync(request, cancellationToken);
        var replay = await acceptance.AcceptAsync(request, cancellationToken);
        Assert.False(replay.Created);
        return accepted.Request;
    }

    private static async Task RecordSegmentAsync(
        TurnPersistenceTestKit kit,
        ExecutionRequest request,
        ActivityContext parent,
        int segmentIndex,
        CancellationToken cancellationToken,
        Action<Activity>? enrich = null
    )
    {
        var contexts = new ExecutionContextFactory(kit.ResolveScoped<IAgentsDbContext>());
        var context = await contexts.CreateAsync(
            new ExecutionContextRequest(
                request.UserId,
                request.TurnId,
                request.Target.AgentType,
                request.Target.AgentId,
                request.Task,
                request.WorkspaceSnapshot,
                request.Settings.PermissionMode,
                request.Settings.PermissionVersion,
                ExecutionProvider.Distributed
            ),
            cancellationToken
        );
        var scope = ExecutionScope.Create(
            context,
            request.Task.TaskId,
            new TurnBroadcast(request.TurnId, request.UserId, kit.Clock),
            new InMemoryPendingInteractionSet(context.PermissionMode)
        );
        using var segment = Assert.IsType<Activity>(
            ExecutionActivities.StartSegment(scope, parent, "invoke_agent", "Trace test agent", segmentIndex)
        );
        Assert.Null(segment.Parent);
        enrich?.Invoke(segment);
        scope.Telemetry.BeginInvocation(segment, captureMessageContent: true);
        scope.Telemetry.RecordInvocationInput(request.Input);
        scope.AdvanceStep();
        scope.Telemetry.EndInvocation(ExecutionTelemetry.OutcomeCompleted, failure: null);
    }

    private static void AssertPersistedTrace(IReadOnlyList<ExecutionTraceSpan> spans, ActivityContext parent)
    {
        Assert.Equal(6, spans.Count);
        var root = Assert.Single(spans, span => span.Name == AgwTelemetry.TurnSpanName);
        var finish = Assert.Single(spans, span => span.Name == AgwTelemetry.TurnFinishSpanName);
        Assert.Equal(parent.SpanId.ToHexString(), root.SpanId);
        Assert.Equal(root.SpanId, finish.ParentSpanId);
        Assert.Contains("persisted trace input", root.Attributes[AgwTelemetry.Attributes.InputMessages].GetString());
        for (var index = 0; index < 2; index++)
        {
            var segment = Assert.Single(
                spans,
                span =>
                    span.Name == "invoke_agent Trace test agent"
                    && span.Attributes[AgwTelemetry.Attributes.SegmentIndex].GetInt32() == index
            );
            Assert.Equal(root.SpanId, segment.ParentSpanId);
            Assert.Contains(
                "persisted trace input",
                segment.Attributes[AgwTelemetry.Attributes.InputMessages].GetString()
            );
            var step = Assert.Single(spans, span => span.ParentSpanId == segment.SpanId);
            Assert.Equal("step 1", step.Name);
        }
    }
}
