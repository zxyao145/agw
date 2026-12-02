using System.Text.Json;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Agents.Execution.Agentflows.Checkpoints;
using Agw.Projects.Contracts.Execution;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Projects;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Tests;

public sealed class AgentflowCodexCheckpointLiveTests
{
    public static bool CanRunLive => CodexThreadForkLiveTests.CanRunLive;

    [Fact(SkipUnless = nameof(CanRunLive), Skip = "Set RunProviderSessionTests in test-data/codex-live.json.")]
    public async Task RestoreCheckpoint_AfterAnotherCodexTurn_ForksTheRealNodeThread()
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromMinutes(5));
        var token = timeout.Token;
        var liveOptions = Assert.IsType<CodexLiveTestOptions>(CodexLiveTestOptions.Current);
        using var user = ExternalAgentHarness.EnterUser();
        await using var harness = await ExternalAgentHarness.CreateAsync(CreateAgent(liveOptions), new());
        var flows = harness.Services.GetRequiredService<AgentflowAppService>();
        var checkpointOptions = new CheckpointMarkerOptions("After the first Codex turn");
        var flowDefinition = CreateFlow(harness.AgentId, checkpointOptions);

        Assert.Empty(await flows.ValidateAsync(null, "Codex checkpoint restore", flowDefinition, token));
        var flow = await flows.CreateAsync("Codex checkpoint restore", null, flowDefinition, token);
        await flows.PublishAsync(flow.Id, 1, token);

        var firstTurnId = await harness.StartTurnAsync(
            "Remember the code PINE-431. Reply with only READY.",
            agentId: flow.Id,
            runtimeType: AgentRuntimeType.Agentflow
        );
        await harness.WaitIdleAsync().WaitAsync(token);
        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(firstTurnId)).Status);
        var checkpointId = await harness.QueryAsync(db =>
            db.AgentflowCheckpoints.AsNoTracking()
                .Where(checkpoint => checkpoint.SourceTurnId == firstTurnId)
                .Select(checkpoint => checkpoint.Id)
                .SingleAsync(token)
        );
        var nodeSessionKey = AgentflowNodePathRules.SessionKey(flow.Id, "coder");
        var checkpointBinding = await ReadBindingAsync(harness, nodeSessionKey, token);
        var checkpointTurns = ReadProviderTurns(checkpointBinding);
        Assert.Single(checkpointTurns);

        var laterTurnId = await harness.StartTurnAsync(
            "Remember the code ORBIT-829. Reply with only READY.",
            agentId: flow.Id,
            runtimeType: AgentRuntimeType.Agentflow
        );
        await harness.WaitIdleAsync().WaitAsync(token);
        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(laterTurnId)).Status);
        var laterBinding = await ReadBindingAsync(harness, nodeSessionKey, token);
        Assert.Equal(checkpointBinding.ProviderSessionId, laterBinding.ProviderSessionId);
        Assert.Equal(2, ReadProviderTurns(laterBinding).Length);

        var snapshot = await harness
            .Services.GetRequiredService<AgentflowCheckpointStore>()
            .PrepareInProcessResumeAsync(
                checkpointId,
                harness.ProjectId,
                ExternalAgentHarness.ContextId,
                flow.Id,
                ExternalAgentHarness.UserId,
                token
            );
        var resumedTurnId = await harness.StartTurnAsync(
            string.Empty,
            agentId: flow.Id,
            runtimeType: AgentRuntimeType.Agentflow,
            resumeCheckpoint: snapshot
        );
        await harness.WaitIdleAsync().WaitAsync(token);

        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(resumedTurnId)).Status);
        var restoredBinding = await ReadBindingAsync(harness, nodeSessionKey, token);
        Assert.NotEqual(laterBinding.ProviderSessionId, restoredBinding.ProviderSessionId);
        var retainedTurns = ReadProviderTurns(restoredBinding);
        Assert.Equal(checkpointTurns[0].ProviderTurnId, Assert.Single(retainedTurns).ProviderTurnId);
        Assert.Equal(checkpointTurns[0].ExecutionId, retainedTurns[0].ExecutionId);
    }

    private static Agent CreateAgent(CodexLiveTestOptions liveOptions) =>
        new()
        {
            Type = AgentType.External,
            ExternalAgentKind = EngineKind.Codex,
            Name = "codex-checkpoint",
            DisplayName = "Codex checkpoint",
            Extra = JsonSerializer.Serialize(
                new
                {
                    codexOptions = new
                    {
                        codexPathOverride = CodexAppServerFixture.ExecutablePath(liveOptions.CodexPath),
                    },
                    threadOptions = new
                    {
                        model = liveOptions.Model,
                        sandboxMode = "readOnly",
                        skipGitRepoCheck = true,
                        approvalPolicy = "never",
                    },
                }
            ),
        };

    private static AgentflowDefinition CreateFlow(Guid agentId, CheckpointMarkerOptions checkpointOptions) =>
        new(
            [
                new AgentflowNode
                {
                    NodeId = "input",
                    Kind = AgentflowNodeKind.Input,
                    RoutingStrategy = AgentflowRoutingStrategy.FanOut,
                },
                new AgentflowNode
                {
                    NodeId = "coder",
                    Kind = AgentflowNodeKind.Agent,
                    RelateId = agentId,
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
                    EdgeId = "input-coder",
                    SourceNodeId = "input",
                    TargetNodeId = "coder",
                },
                new AgentflowEdge
                {
                    EdgeId = "coder-checkpoint",
                    SourceNodeId = "coder",
                    TargetNodeId = "checkpoint",
                },
                new AgentflowEdge
                {
                    EdgeId = "checkpoint-output",
                    SourceNodeId = "checkpoint",
                    TargetNodeId = "output",
                },
            ],
            [],
            new Dictionary<string, AgentflowNodeOptions> { ["checkpoint"] = checkpointOptions },
            new Dictionary<string, IReadOnlyList<AgentflowConditionRule>>()
        );

    private static Task<ProjectConversationBinding> ReadBindingAsync(
        ExternalAgentHarness harness,
        string nodeSessionKey,
        CancellationToken cancellationToken
    ) =>
        harness.QueryAsync(db =>
            db.ProjectConversationBindings.AsNoTracking()
                .SingleAsync(
                    binding =>
                        binding.ProjectConversationId == harness.ConversationId
                        && binding.AgentId == harness.AgentId
                        && binding.AgentflowNodeId == nodeSessionKey
                        && binding.IsActive,
                    cancellationToken
                )
        );

    private static ProjectProviderTurn[] ReadProviderTurns(ProjectConversationBinding binding) =>
        JsonSerializer.Deserialize<ProjectProviderTurn[]>(binding.ProviderTurnsJson!, JsonSerializerOptions.Web) ?? [];
}
