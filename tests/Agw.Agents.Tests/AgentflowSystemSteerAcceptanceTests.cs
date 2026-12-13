using System.Collections.Concurrent;
using System.Net;
using System.Text.Json;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Contracts.Execution;
using Agw.Agents.Contracts.Messages;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Agents.Execution.Agentflows.Context;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Runtimes.Contracts;
using Agw.Agents.Execution.Runtimes.Durable;
using Agw.Agents.Execution.Runtimes.InProcess;
using Agw.Agents.Tests.A2A;
using Agw.Projects.Application.History;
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
using static Agw.Agents.Tests.A2A.A2ARemoteAgentStreamingTests;

namespace Agw.Agents.Tests;

public sealed class AgentflowSystemSteerAcceptanceTests
{
    private const string TargetSteerText = "Continue by checking the updated requirement.";
    private const string TargetFinalText = "target final after steer";
    private const string QuestionAnswer = "PostgreSQL";
    private const string QuestionFinalText = "question answer and steer received";

    public static bool PostgresEnabled => DurableTestConnections.PostgresConnectionString is not null;

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RunTurn_SystemAgentSteer_OnlyTargetNodeReceivesItAndDownstreamSeesItsFinalResponse(
        bool resultOnly
    )
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(25));
        var token = timeout.Token;
        using var user = ExternalAgentHarness.EnterUser();
        await using var model = await StartSteerModelAsync(token);
        await using var server = await StartAsync(ScriptedAgentHandler.Echo());
        await using var harness = await ExternalAgentHarness.CreateAsync(server);

        var agentIds = new Dictionary<string, Guid>(StringComparer.Ordinal)
        {
            ["target"] = Guid.CreateVersion7(),
            ["other"] = Guid.CreateVersion7(),
            ["downstream"] = Guid.CreateVersion7(),
        };
        await SeedParallelAgentsAsync(harness, model.Endpoint, agentIds, targetTool: null, token);

        var flowId = await CreateParallelFlowAsync(harness.Services, agentIds, token);
        var turnId = await harness.StartTurnAsync(
            "start parallel work",
            agentId: flowId,
            runtimeType: AgentRuntimeType.Agentflow,
            resultOnly: resultOnly
        );
        await model.TargetFirstRequestStarted.WaitAsync(token);
        var targetExecutionId = await WaitForExecutionIdAsync(harness, turnId, "target", token);
        var activeTurn = Assert.IsType<ActiveTurn>(harness.TurnHost?.ActiveTurn);
        var executions = Assert.IsType<AgentExecutionRegistry>(activeTurn.Executions);
        executions.Offer(
            targetExecutionId,
            Guid.CreateVersion7(),
            new AgwUserInput { Contents = [new AgwTextContent { Content = TargetSteerText }] }
        );
        model.ReleaseBlockedResponse();

        await harness.WaitIdleAsync().WaitAsync(token);
        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(turnId)).Status);

        var targetRequests = model.Requests("target-model");
        Assert.Equal(2, targetRequests.Count);
        Assert.DoesNotContain(TargetSteerText, MessageText(targetRequests[0]));
        Assert.Contains(TargetSteerText, MessageText(targetRequests[1]));
        Assert.DoesNotContain(TargetSteerText, MessageText(Assert.Single(model.Requests("other-model"))));
        Assert.DoesNotContain(
            TargetSteerText,
            string.Join("\n", model.Requests("downstream-model").Select(MessageText))
        );
        Assert.Contains(TargetFinalText, MessageText(Assert.Single(model.Requests("downstream-model"))));
        var messages = harness.ReadMessages(turnId);
        if (resultOnly)
        {
            Assert.All(messages, message => Assert.True(ResultOnlyMessageSink.ShouldWrite(message)));
            Assert.DoesNotContain(messages, message => message.Role == AiRole.User);
        }
        else
            Assert.Contains(
                messages,
                message =>
                    message.Role == AiRole.User
                    && message
                        .AdditionalProperties?.GetValueOrDefault(ConversationHistoryMetadata.AgentflowInputKey)
                        ?.ToString() == bool.TrueString
                    && HasText(message, TargetFinalText)
            );
        Assert.Contains(
            messages,
            message => AgwMessageClassifier.GetMessageType(message) == AgwMessageTypes.SteerDelivered
        );
        Assert.Contains(
            await harness.ReadHistoryAsync(),
            row => row.TurnId == turnId && row.ToChatMessage()?.Text == TargetSteerText
        );
        Assert.Contains(messages, message => HasText(message, "downstream saw target final"));
    }

    [Theory]
    [InlineData(false, ProjectConversationTurnStatus.Interrupted)]
    [InlineData(true, ProjectConversationTurnStatus.Failed)]
    public async Task RunTurn_EndsWhileNodeWaitsForApproval_ClosesInstanceAndReturnsSteer(
        bool failOtherBranch,
        ProjectConversationTurnStatus expectedStatus
    )
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(25));
        var token = timeout.Token;
        using var user = ExternalAgentHarness.EnterUser();
        await using var model = await StartSteerModelAsync(token, requestTargetApproval: true);
        await using var server = await StartAsync(ScriptedAgentHandler.Echo());
        await using var harness = await ExternalAgentHarness.CreateAsync(server);
        var agents = new Dictionary<string, Guid>(StringComparer.Ordinal)
        {
            ["target"] = Guid.CreateVersion7(),
            ["other"] = Guid.CreateVersion7(),
            ["downstream"] = Guid.CreateVersion7(),
        };
        await SeedParallelAgentsAsync(harness, model.Endpoint, agents, new RunShellToolDefinition(), token);
        var flowId = await CreateParallelFlowAsync(harness.Services, agents, token);
        var turnId = await harness.StartTurnAsync(
            "start parallel work",
            permission: AgwPermissionMode.AlwaysAsk,
            agentId: flowId,
            runtimeType: AgentRuntimeType.Agentflow
        );
        var request = await WaitForInteractionAsync<ToolApprovalInteraction>(harness, turnId, token);
        var executionId = Assert.IsType<Guid>(request.Source.ExecutionId);
        var turn = Assert.IsType<ActiveTurn>(harness.TurnHost?.ActiveTurn);
        var executions = Assert.IsType<AgentExecutionRegistry>(turn.Executions);
        var steerId = Guid.CreateVersion7();
        executions.Offer(
            executionId,
            steerId,
            new AgwUserInput { Contents = [new AgwTextContent { Content = TargetSteerText }] }
        );

        if (failOtherBranch)
            model.ReleaseBlockedResponse();
        else
            harness.Interrupt();
        await harness.WaitIdleAsync().WaitAsync(token);

        Assert.Equal(expectedStatus, (await harness.ReadTurnAsync(turnId)).Status);
        Assert.True(executions.Find(executionId).Closed);
        Assert.Empty(turn.GetPendingInteractionIds());
        var messages = harness.ReadMessages(turnId);
        var returned = Assert.Single(
            messages,
            message => AgwMessageClassifier.GetMessageType(message) == AgwMessageTypes.SteerReturned
        );
        Assert.Equal(steerId.ToString("D"), returned.AdditionalProperties?["steerId"]?.ToString());
        Assert.True(AgwMessageClassifier.IsTurnFinished(messages[^1]));
    }

    [Theory(SkipUnless = nameof(PostgresEnabled), Skip = "Requires the isolated PostgreSQL test database.")]
    [Trait("Category", "Postgres")]
    [InlineData(AgwPermissionMode.AllowSameArguments, ApprovalScope.Once, false)]
    [InlineData(AgwPermissionMode.AllowSameArguments, ApprovalScope.AlwaysArguments, false)]
    [InlineData(AgwPermissionMode.AllowSameArguments, ApprovalScope.AlwaysTool, false)]
    [InlineData(AgwPermissionMode.AlwaysAsk, ApprovalScope.AlwaysTool, true)]
    public async Task RunTurn_DurableSystemAgentApproval_PersistsNormalizedScope(
        AgwPermissionMode permission,
        ApprovalScope submittedScope,
        bool expectsSecondApproval
    )
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(45));
        var token = timeout.Token;
        using var user = ExternalAgentHarness.EnterUser();
        await using var model = await StartSteerModelAsync(token, requestTargetApproval: true, targetApprovalCount: 2);
        await using var endpoint = await StartAsync(ScriptedAgentHandler.Echo());
        await using var harness = await ExternalAgentHarness.CreateAsync(
            endpoint,
            postgres: DurableTestConnections.PostgresConnectionString
        );
        var agentId = Guid.CreateVersion7();
        var agents = new Dictionary<string, Guid>(StringComparer.Ordinal) { ["target"] = agentId };
        await SeedParallelAgentsAsync(harness, model.Endpoint, agents, new RunShellToolDefinition(), token);
        var flowId = await CreateSingleAgentFlowAsync(harness.Services, agentId, token);
        var turnId = await harness.StartTurnAsync(
            "run the same shell command twice",
            permission,
            flowId,
            AgentRuntimeType.Agentflow
        );
        var coordinator = harness.Services.GetRequiredService<DurableExecutionCoordinator>();
        var firstRequest = await WaitForDurableInteractionAsync<ToolApprovalInteraction>(harness, turnId, token);
        Assert.Equal("run_shell", firstRequest.Source.ToolName);
        Assert.Equal("agent", firstRequest.Source.NodePath);
        Assert.Equal(
            DurableExecutionStatus.WaitingForHuman,
            (await coordinator.GetStatusAsync(turnId, ExternalAgentHarness.UserId, token)).Status
        );

        await coordinator.SubmitHumanResponseAsync(
            new(
                turnId,
                new ToolApprovalDecision
                {
                    InteractionId = firstRequest.InteractionId,
                    Approved = true,
                    Scope = submittedScope,
                }
            ),
            ExternalAgentHarness.UserId,
            token
        );
        await RunNextDurableSegmentAsync(harness, coordinator, turnId, token);

        if (expectsSecondApproval)
        {
            var secondRequest = await WaitForDurableInteractionAsync<ToolApprovalInteraction>(
                harness,
                turnId,
                token,
                firstRequest.InteractionId
            );
            Assert.NotEqual(firstRequest.InteractionId, secondRequest.InteractionId);
            Assert.Equal(
                DurableExecutionStatus.WaitingForHuman,
                (await coordinator.GetStatusAsync(turnId, ExternalAgentHarness.UserId, token)).Status
            );
            await coordinator.SubmitHumanResponseAsync(
                new(
                    turnId,
                    new ToolApprovalDecision
                    {
                        InteractionId = secondRequest.InteractionId,
                        Approved = true,
                        Scope = ApprovalScope.Once,
                    }
                ),
                ExternalAgentHarness.UserId,
                token
            );
            await RunNextDurableSegmentAsync(harness, coordinator, turnId, token);
        }

        Assert.Equal(
            DurableExecutionStatus.Completed,
            (await coordinator.GetStatusAsync(turnId, ExternalAgentHarness.UserId, token)).Status
        );
        Assert.Equal(3, model.Requests("target-model").Count);
        Assert.Contains(
            await harness.ReadDurableMessagesAsync(turnId),
            message => HasText(message, "target final without steer")
        );
    }

    private static Task SeedParallelAgentsAsync(
        ExternalAgentHarness harness,
        string endpoint,
        IReadOnlyDictionary<string, Guid> agents,
        ToolDefinition? targetTool,
        CancellationToken token
    ) =>
        harness.QueryAsync(db =>
        {
            foreach (var (name, agentId) in agents)
            {
                var relation = new ModelProviderRelation
                {
                    Id = Guid.CreateVersion7(),
                    Model = new AgwAiModel { Id = Guid.CreateVersion7(), Name = $"{name}-model" },
                    Provider = new Provider
                    {
                        Id = Guid.CreateVersion7(),
                        Name = $"{name}-provider",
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
                        Name = $"{name}-agent",
                        DisplayName = name,
                        Type = AgentType.System,
                        ModelProviderId = relation.Id,
                        Tools =
                            name == "target" && targetTool is not null
                                ? [new ToolValue { Definition = targetTool }]
                                : [],
                    }
                );
            }
            return db.SaveChangesAsync(token);
        });

    [Fact]
    public async Task RunTurn_SystemAgentSteerWhileWaitingForQuestion_IsDeliveredAfterTheAnswer()
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(25));
        var token = timeout.Token;
        using var user = ExternalAgentHarness.EnterUser();
        await using var model = await StartSteerModelAsync(token, askTargetQuestion: true);
        await using var server = await StartAsync(ScriptedAgentHandler.Echo());
        await using var harness = await ExternalAgentHarness.CreateAsync(server);

        var agentId = Guid.CreateVersion7();
        await harness.QueryAsync(db =>
        {
            var relation = new ModelProviderRelation
            {
                Id = Guid.CreateVersion7(),
                Model = new AgwAiModel { Id = Guid.CreateVersion7(), Name = "target-model" },
                Provider = new Provider
                {
                    Id = Guid.CreateVersion7(),
                    Name = "target-provider",
                    Endpoint = model.Endpoint,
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
                    Type = AgentType.System,
                    ModelProviderId = relation.Id,
                    Tools = [new ToolValue { Definition = new AskUserQuestionToolDefinition() }],
                }
            );
            return db.SaveChangesAsync(token);
        });

        var flowId = await CreateSingleAgentFlowAsync(harness.Services, agentId, token);
        var turnId = await harness.StartTurnAsync(
            "ask one question and continue",
            agentId: flowId,
            runtimeType: AgentRuntimeType.Agentflow
        );
        var request = await WaitForInteractionAsync<UserInputInteraction>(harness, turnId, token);
        Assert.Equal("questions", request.InputKind);
        Assert.Equal(ToolDefinitionNames.AskUserQuestion, request.Source.ToolName);
        Assert.Equal("agent", request.Source.NodePath);
        var executionId = Assert.IsType<Guid>(request.Source.ExecutionId);

        var activeTurn = Assert.IsType<ActiveTurn>(harness.TurnHost?.ActiveTurn);
        var executions = Assert.IsType<AgentExecutionRegistry>(activeTurn.Executions);
        executions.Offer(
            executionId,
            Guid.CreateVersion7(),
            new AgwUserInput { Contents = [new AgwTextContent { Content = TargetSteerText }] }
        );
        Assert.Single(model.Requests("target-model"));
        Assert.True(
            await harness.SubmitResponseAsync(
                new UserInputResponse
                {
                    InteractionId = request.InteractionId,
                    Cancelled = false,
                    ResponseData = JsonSerializer.SerializeToElement(
                        new { answers = new Dictionary<string, string> { ["Which database?"] = QuestionAnswer } }
                    ),
                }
            )
        );

        await harness.WaitIdleAsync().WaitAsync(token);
        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(turnId)).Status);
        var targetRequests = model.Requests("target-model");
        Assert.Equal(2, targetRequests.Count);
        Assert.Contains(TargetSteerText, MessageText(targetRequests[1]));
        Assert.Contains(QuestionAnswer, MessageText(targetRequests[1]));
        Assert.Contains(harness.ReadMessages(turnId), message => HasText(message, QuestionFinalText));
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires the isolated PostgreSQL test database.")]
    [Trait("Category", "Postgres")]
    public async Task RunTurn_DurableSystemAgentSteerWhileWaitingForQuestion_ResumesTheSameExecution()
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(40));
        var token = timeout.Token;
        using var user = ExternalAgentHarness.EnterUser();
        await using var model = await StartSteerModelAsync(token, askTargetQuestion: true);
        await using var server = await StartAsync(ScriptedAgentHandler.Echo());
        await using var harness = await ExternalAgentHarness.CreateAsync(
            server,
            postgres: DurableTestConnections.PostgresConnectionString
        );

        var agentId = Guid.CreateVersion7();
        await harness.QueryAsync(db =>
        {
            var relation = new ModelProviderRelation
            {
                Id = Guid.CreateVersion7(),
                Model = new AgwAiModel { Id = Guid.CreateVersion7(), Name = "target-model" },
                Provider = new Provider
                {
                    Id = Guid.CreateVersion7(),
                    Name = "target-provider",
                    Endpoint = model.Endpoint,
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
                    Type = AgentType.System,
                    ModelProviderId = relation.Id,
                    Tools = [new ToolValue { Definition = new AskUserQuestionToolDefinition() }],
                }
            );
            return db.SaveChangesAsync(token);
        });

        var flowId = await CreateSingleAgentFlowAsync(harness.Services, agentId, token);
        var turnId = await harness.StartTurnAsync(
            "ask one question and continue",
            agentId: flowId,
            runtimeType: AgentRuntimeType.Agentflow
        );
        var messages = await harness.ReadDurableMessagesAsync(turnId);
        var request = Assert.IsType<UserInputInteraction>(
            InteractionTestData.Read(Assert.Single(messages.Where(AgwMessageClassifier.IsInteractionRequest)))
        );
        Assert.Equal("questions", request.InputKind);
        Assert.Equal(ToolDefinitionNames.AskUserQuestion, request.Source.ToolName);
        Assert.Equal("agent", request.Source.NodePath);
        var executionId = Assert.IsType<Guid>(request.Source.ExecutionId);
        var coordinator = harness.Services.GetRequiredService<DurableExecutionCoordinator>();
        var waitingStatus = await coordinator.GetStatusAsync(turnId, ExternalAgentHarness.UserId, token);
        Assert.Equal(DurableExecutionStatus.WaitingForHuman, waitingStatus.Status);
        Assert.Equal(request.InteractionId, Assert.Single(waitingStatus.PendingInteractions).InteractionId);
        var waitingInstance = await harness.QueryAsync(db =>
            db.DurableExecutionInstances.AsNoTracking()
                .SingleAsync(instance => instance.TurnId == turnId && instance.Id == executionId, token)
        );
        Assert.Equal(DurableInstanceStatus.Open, waitingInstance.Status);
        Assert.Single(model.Requests("target-model"));

        await coordinator.SteerAsync(
            turnId,
            ExternalAgentHarness.UserId,
            harness.ConversationId,
            Guid.CreateVersion7(),
            new AgwUserInput { Contents = [new AgwTextContent { Content = TargetSteerText }] },
            token,
            executionId
        );
        Assert.Single(model.Requests("target-model"));
        await coordinator.SubmitHumanResponseAsync(
            new(
                turnId,
                new UserInputResponse
                {
                    InteractionId = request.InteractionId,
                    Cancelled = false,
                    ResponseData = JsonSerializer.SerializeToElement(
                        new { answers = new Dictionary<string, string> { ["Which database?"] = QuestionAnswer } }
                    ),
                }
            ),
            ExternalAgentHarness.UserId,
            token
        );
        Assert.Equal(
            DurableExecutionStatus.Resuming,
            (await coordinator.GetStatusAsync(turnId, ExternalAgentHarness.UserId, token)).Status
        );
        await RunNextDurableSegmentAsync(harness, coordinator, turnId, token);

        var completedTurn = await harness.ReadTurnAsync(turnId);
        var durableMessages = await harness.ReadDurableMessagesAsync(turnId);
        var targetRequests = model.Requests("target-model");
        Assert.True(
            completedTurn.Status == ProjectConversationTurnStatus.Completed,
            $"Turn status was {completedTurn.Status} with error {completedTurn.ErrorCode}. "
                + $"Model calls: {targetRequests.Count}. "
                + string.Join("\n", durableMessages.TakeLast(10).Select(message => message.Serialize()))
        );
        Assert.Equal(
            DurableExecutionStatus.Completed,
            (await coordinator.GetStatusAsync(turnId, ExternalAgentHarness.UserId, token)).Status
        );
        Assert.Equal(2, targetRequests.Count);
        Assert.Contains(TargetSteerText, MessageText(targetRequests[1]));
        Assert.Contains(QuestionAnswer, MessageText(targetRequests[1]));
        Assert.Contains(durableMessages, message => HasText(message, QuestionFinalText));
        var resumedInstance = await harness.QueryAsync(db =>
            db.DurableExecutionInstances.AsNoTracking()
                .SingleAsync(instance => instance.TurnId == turnId && instance.Id == executionId, token)
        );
        Assert.Equal(waitingInstance.Id, resumedInstance.Id);
        Assert.Equal(DurableInstanceStatus.Closed, resumedInstance.Status);
        var statuses = durableMessages
            .Where(message => AgwMessageClassifier.GetMessageType(message) == AgwMessageTypes.AgentExecutionStatus)
            .Where(message =>
                message.AdditionalProperties?[AgentExecutionStatusMessage.ExecutionIdKey]?.ToString()
                == executionId.ToString()
            )
            .Select(message => message.AdditionalProperties?[AgwMessageClassifier.StatusKey]?.ToString())
            .ToArray();
        Assert.Contains(AgwAgentflowNodeStatus.Waiting, statuses);
        Assert.Contains(AgwAgentflowNodeStatus.Running, statuses);
        Assert.Contains(AgwAgentflowNodeStatus.Completed, statuses);
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires the isolated PostgreSQL test database.")]
    [Trait("Category", "Postgres")]
    public async Task RunTurn_AnswerWhileParallelBranchIsRunning_ResumesNodeInSameSegment()
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(40));
        var token = timeout.Token;
        using var user = ExternalAgentHarness.EnterUser();
        await using var model = await StartSteerModelAsync(token, askTargetQuestion: true, holdOtherResponse: true);
        await using var endpoint = await StartAsync(ScriptedAgentHandler.Echo());
        await using var harness = await ExternalAgentHarness.CreateAsync(
            endpoint,
            postgres: DurableTestConnections.PostgresConnectionString
        );
        var agentIds = new Dictionary<string, Guid>(StringComparer.Ordinal)
        {
            ["target"] = Guid.CreateVersion7(),
            ["other"] = Guid.CreateVersion7(),
            ["downstream"] = Guid.CreateVersion7(),
        };
        await SeedParallelAgentsAsync(harness, model.Endpoint, agentIds, new AskUserQuestionToolDefinition(), token);
        var flowId = await CreateParallelFlowAsync(harness.Services, agentIds, token);
        var coordinator = harness.Services.GetRequiredService<DurableExecutionCoordinator>();
        var execution = harness.StartTurnAsync(
            "ask while the other branch runs",
            agentId: flowId,
            runtimeType: AgentRuntimeType.Agentflow
        );
        try
        {
            await model.TargetFirstRequestStarted.WaitAsync(token);
            var turnId = await harness.QueryAsync(db =>
                db.ProjectConversationTurns.Where(turn => turn.ProjectConversationId == harness.ConversationId)
                    .Select(turn => turn.Id)
                    .SingleAsync(token)
            );
            UserInputInteraction? request;
            do
            {
                var messages = await harness.ReadDurableMessagesAsync(turnId);
                request = messages
                    .Where(AgwMessageClassifier.IsInteractionRequest)
                    .Select(InteractionTestData.Read)
                    .OfType<UserInputInteraction>()
                    .SingleOrDefault();
                if (request is null)
                    await Task.Delay(TimeSpan.FromMilliseconds(50), token);
            } while (request is null);
            Assert.Equal("target", request.Source.NodePath);
            var before = await coordinator.GetStatusAsync(turnId, ExternalAgentHarness.UserId, token);
            Assert.Equal(DurableExecutionStatus.Running, before.Status);
            await coordinator.SteerAsync(
                turnId,
                ExternalAgentHarness.UserId,
                harness.ConversationId,
                Guid.CreateVersion7(),
                new AgwUserInput { Contents = [new AgwTextContent { Content = TargetSteerText }] },
                token,
                request.Source.ExecutionId
            );
            await coordinator.SubmitHumanResponseAsync(
                new(
                    turnId,
                    new UserInputResponse
                    {
                        InteractionId = request.InteractionId,
                        Cancelled = false,
                        ResponseData = JsonSerializer.SerializeToElement(
                            new { answers = new Dictionary<string, string> { ["Which database?"] = QuestionAnswer } }
                        ),
                    }
                ),
                ExternalAgentHarness.UserId,
                token
            );
            while (model.Requests("target-model").Count < 2)
                await Task.Delay(TimeSpan.FromMilliseconds(50), token);
            var modelRequest = Assert.Single(model.Requests("target-model").Skip(1));
            Assert.Contains(QuestionAnswer, MessageText(modelRequest));
            Assert.Contains(TargetSteerText, MessageText(modelRequest));
            var during = await coordinator.GetStatusAsync(turnId, ExternalAgentHarness.UserId, token);
            Assert.Equal(DurableExecutionStatus.Running, during.Status);
            Assert.Equal(
                0,
                await harness.QueryAsync(db =>
                    db.DurableExecutions.Where(record => record.Id == turnId)
                        .Select(record => record.SegmentIndex)
                        .SingleAsync(token)
                )
            );
            Assert.False(execution.IsCompleted);
        }
        finally
        {
            model.ReleaseBlockedResponse();
        }
        var completedTurnId = await execution.WaitAsync(token);
        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(completedTurnId)).Status);
        Assert.Contains(
            await harness.ReadDurableMessagesAsync(completedTurnId),
            message => HasText(message, QuestionFinalText)
        );
    }

    private static async Task<Guid> CreateParallelFlowAsync(
        IServiceProvider services,
        IReadOnlyDictionary<string, Guid> agentIds,
        CancellationToken token
    )
    {
        var flows = services.GetRequiredService<AgentflowAppService>();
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
                    NodeId = "target",
                    Kind = AgentflowNodeKind.Agent,
                    RelateId = agentIds["target"],
                },
                new AgentflowNode
                {
                    NodeId = "other",
                    Kind = AgentflowNodeKind.Agent,
                    RelateId = agentIds["other"],
                },
                new AgentflowNode
                {
                    NodeId = "downstream",
                    Kind = AgentflowNodeKind.Agent,
                    RelateId = agentIds["downstream"],
                },
                new AgentflowNode { NodeId = "output", Kind = AgentflowNodeKind.Output },
            ],
            [
                Edge("input-target", "input", "target"),
                Edge("input-other", "input", "other"),
                Edge("target-downstream", "target", "downstream", isFanInBarrier: true),
                Edge("other-downstream", "other", "downstream", isFanInBarrier: true),
                Edge("downstream-output", "downstream", "output"),
            ],
            []
        );
        var flow = await flows.CreateAsync("Parallel System Steer", null, definition, token);
        await flows.PublishAsync(flow.Id, 1, token);
        return flow.Id;
    }

    private static async Task<Guid> CreateSingleAgentFlowAsync(
        IServiceProvider services,
        Guid agentId,
        CancellationToken token
    )
    {
        var flows = services.GetRequiredService<AgentflowAppService>();
        var definition = new AgentflowDefinition(
            [
                new AgentflowNode { NodeId = "input", Kind = AgentflowNodeKind.Input },
                new AgentflowNode
                {
                    NodeId = "agent",
                    Kind = AgentflowNodeKind.Agent,
                    RelateId = agentId,
                },
                new AgentflowNode { NodeId = "output", Kind = AgentflowNodeKind.Output },
            ],
            [Edge("input-agent", "input", "agent"), Edge("agent-output", "agent", "output")],
            []
        );
        var flow = await flows.CreateAsync("System Question Steer", null, definition, token);
        await flows.PublishAsync(flow.Id, 1, token);
        return flow.Id;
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
                Assert.Fail("The turn finished before the System Agent requested an interaction.");
            await Task.Delay(TimeSpan.FromMilliseconds(25), token);
        }
    }

    private static async Task<T> WaitForDurableInteractionAsync<T>(
        ExternalAgentHarness harness,
        Guid turnId,
        CancellationToken token,
        string? excludedInteractionId = null
    )
        where T : InteractionRequest
    {
        while (true)
        {
            var messages = await harness.ReadDurableMessagesAsync(turnId);
            var request = messages
                .Where(AgwMessageClassifier.IsInteractionRequest)
                .Select(InteractionTestData.Read)
                .OfType<T>()
                .FirstOrDefault(item => item.InteractionId != excludedInteractionId);
            if (request is not null)
                return request;
            if (messages.Any(AgwMessageClassifier.IsTurnFinished))
                Assert.Fail("The durable turn finished before the System Agent requested an interaction.");
            await Task.Delay(TimeSpan.FromMilliseconds(25), token);
        }
    }

    private static async Task RunNextDurableSegmentAsync(
        ExternalAgentHarness harness,
        DurableExecutionCoordinator coordinator,
        Guid turnId,
        CancellationToken token
    )
    {
        var lease = await harness
            .Services.GetRequiredService<IDurableExecutionLeases>()
            .TryClaimAsync(turnId, "agentflow-system-steer-test", TimeSpan.FromSeconds(30), token);
        Assert.NotNull(lease);
        await coordinator.RunLeasedSegmentAsync(lease, token);
    }

    private static AgentflowEdge Edge(string id, string source, string target, bool isFanInBarrier = false) =>
        new()
        {
            EdgeId = id,
            SourceNodeId = source,
            TargetNodeId = target,
            IsFanInBarrier = isFanInBarrier,
        };

    private static async Task<Guid> WaitForExecutionIdAsync(
        ExternalAgentHarness harness,
        Guid turnId,
        string nodePath,
        CancellationToken token
    )
    {
        while (true)
        {
            var executionId = harness
                .ReadMessages(turnId)
                .Select(message => message.AdditionalProperties)
                .Where(properties => properties?.GetValueOrDefault("nodePath")?.ToString() == nodePath)
                .Select(properties => properties!.GetValueOrDefault("executionId")?.ToString())
                .Select(value => Guid.TryParse(value, out var id) ? id : Guid.Empty)
                .FirstOrDefault(id => id != Guid.Empty);
            if (executionId != Guid.Empty)
                return executionId;
            await Task.Delay(TimeSpan.FromMilliseconds(25), token);
        }
    }

    private static async Task<SteerModelServer> StartSteerModelAsync(
        CancellationToken token,
        bool askTargetQuestion = false,
        bool requestTargetApproval = false,
        int targetApprovalCount = 1,
        bool holdOtherResponse = false
    )
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.ConfigureKestrel(options => options.Listen(IPAddress.Loopback, 0));
        builder.Logging.ClearProviders();
        var app = builder.Build();
        var requests = new ConcurrentDictionary<string, ConcurrentQueue<JsonElement>>(StringComparer.Ordinal);
        var targetStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseTarget = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var targetCalls = 0;

        app.MapPost(
            "/chat/completions",
            async context =>
            {
                using var payload = await JsonDocument.ParseAsync(
                    context.Request.Body,
                    cancellationToken: context.RequestAborted
                );
                var request = payload.RootElement.Clone();
                var model = request.GetProperty("model").GetString()!;
                requests.GetOrAdd(model, _ => new ConcurrentQueue<JsonElement>()).Enqueue(request);
                if (requestTargetApproval && model == "other-model")
                {
                    await releaseTarget.Task.WaitAsync(context.RequestAborted);
                    context.Response.StatusCode = StatusCodes.Status400BadRequest;
                    await context.Response.WriteAsJsonAsync(
                        new { error = new { message = "Model rejected the request.", type = "invalid_request_error" } },
                        context.RequestAborted
                    );
                    return;
                }
                var callIndex = model == "target-model" ? Interlocked.Increment(ref targetCalls) - 1 : 0;
                object delta;
                var finishReason = "stop";
                if (requestTargetApproval && model == "target-model" && callIndex < targetApprovalCount)
                {
                    finishReason = "tool_calls";
                    delta = new
                    {
                        role = "assistant",
                        tool_calls = new[]
                        {
                            new
                            {
                                index = 0,
                                id = $"approval-{callIndex}",
                                type = "function",
                                function = new
                                {
                                    name = ToolDefinitionNames.RunShell,
                                    arguments = """{"command":"pwd"}""",
                                },
                            },
                        },
                    };
                }
                else if (askTargetQuestion && model == "target-model" && callIndex == 0)
                {
                    targetStarted.TrySetResult();
                    finishReason = "tool_calls";
                    delta = new
                    {
                        role = "assistant",
                        tool_calls = new[]
                        {
                            new
                            {
                                index = 0,
                                id = "question-database",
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
                                                    question = "Which database?",
                                                    header = "Database",
                                                    id = "database",
                                                    options = new[]
                                                    {
                                                        new { label = QuestionAnswer, description = "Use PostgreSQL" },
                                                        new { label = "SQLite", description = "Use SQLite" },
                                                    },
                                                },
                                            },
                                        }
                                    ),
                                },
                            },
                        },
                    };
                }
                else
                {
                    string response;
                    if (model == "target-model" && callIndex == 0)
                    {
                        targetStarted.TrySetResult();
                        await releaseTarget.Task.WaitAsync(context.RequestAborted);
                        response = "target initial response";
                    }
                    else if (model == "target-model")
                    {
                        var messages = MessageText(request);
                        response = askTargetQuestion
                            ? messages.Contains(TargetSteerText, StringComparison.Ordinal)
                            && messages.Contains(QuestionAnswer, StringComparison.Ordinal)
                                ? QuestionFinalText
                                : "question resume missed the answer or Steer"
                            : messages.Contains(TargetSteerText, StringComparison.Ordinal)
                                ? TargetFinalText
                                : "target final without steer";
                    }
                    else if (model == "other-model")
                    {
                        if (holdOtherResponse)
                            await releaseTarget.Task.WaitAsync(context.RequestAborted);
                        response = "other final response";
                    }
                    else if (model == "downstream-model")
                    {
                        response = MessageText(request).Contains(TargetFinalText, StringComparison.Ordinal)
                            ? "downstream saw target final"
                            : "downstream missed target final";
                    }
                    else
                    {
                        throw new InvalidOperationException($"Unexpected model '{model}'.");
                    }

                    delta = new { role = "assistant", content = response };
                }

                var chunk = JsonSerializer.Serialize(
                    new
                    {
                        id = $"{model}-{callIndex}",
                        @object = "chat.completion.chunk",
                        created = 1,
                        model,
                        choices = new[]
                        {
                            new
                            {
                                index = 0,
                                finish_reason = finishReason,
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
        return new SteerModelServer(app, requests, targetStarted, releaseTarget);
    }

    private static string MessageText(JsonElement request) =>
        string.Join(
            "\n",
            request
                .GetProperty("messages")
                .EnumerateArray()
                .Select(message =>
                {
                    if (!message.TryGetProperty("content", out var content))
                        return string.Empty;
                    if (content.ValueKind == JsonValueKind.String)
                        return content.GetString() ?? string.Empty;
                    if (content.ValueKind != JsonValueKind.Array)
                        return string.Empty;
                    return string.Join(
                        "\n",
                        content
                            .EnumerateArray()
                            .Select(item =>
                                item.TryGetProperty("text", out var text)
                                    ? text.GetString() ?? string.Empty
                                    : string.Empty
                            )
                    );
                })
        );

    private static bool HasText(AgwMessage message, string expected) =>
        message
            .Contents.OfType<AgwTextContent>()
            .Any(content => content.Content?.Contains(expected, StringComparison.Ordinal) == true);

    private sealed class SteerModelServer(
        WebApplication app,
        ConcurrentDictionary<string, ConcurrentQueue<JsonElement>> requests,
        TaskCompletionSource targetFirstRequestStarted,
        TaskCompletionSource releaseTargetFirstRequest
    ) : IAsyncDisposable
    {
        public IReadOnlyList<JsonElement> Requests(string model) => requests.GetValueOrDefault(model)?.ToArray() ?? [];

        public Task TargetFirstRequestStarted => targetFirstRequestStarted.Task;

        public void ReleaseBlockedResponse() => releaseTargetFirstRequest.TrySetResult();

        public ValueTask DisposeAsync() => app.DisposeAsync();

        public string Endpoint => app.Urls.Single();
    }
}
