using System.Text;
using System.Text.Json;
using Agw.Agents.Contracts.Execution;
using Agw.Agents.Contracts.Messages;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Agents.Execution.Commands.Hitl;
using Agw.Agents.Execution.Inbound.Connections;
using Agw.Agents.Execution.Inbound.Facades;
using Agw.Agents.Execution.Runtimes;
using Agw.Agents.Execution.Runtimes.Durable;
using Agw.Agents.Execution.Turns;
using Agw.Events.Application;
using Agw.Events.Contracts;
using Agw.Events.Contracts.Transport;
using Agw.Events.Infrastructure.Delivery;
using Agw.Events.Infrastructure.Dispatch;
using Agw.Infrastructure.Data;
using Agw.Providers.Contracts;
using Agw.Setup.Services;
using Agw.Shared.Contracts.Events;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Events;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Data.Entities.Providers;
using Agw.Shared.Tooling;
using Agw.Tests;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Npgsql;

namespace Agw.Agents.Tests;

public sealed class EventAgentflowQuestionTests
{
    private const string Instructions = """
        Call ask_user_question using this object as its arguments:
        {"questions":[{"question":"Which database?","header":"Database","multiSelect":false,
          "options":[{"label":"PostgreSQL","description":"Use a database server."},
                     {"label":"SQLite","description":"Use a local file."}]}]}
        Once the tool returns the answer, state the selected option in plain text.
        """;

    public static bool OllamaEnabled => IsolatedTestConnections.OllamaModel is not null;

    [Theory(SkipUnless = nameof(OllamaEnabled), Skip = "Set Model in .scratch/ollama-tests.json for local Ollama.")]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ProcessAsync_EventAgentflowQuestion_ResumesOriginalTurnAndPublishesCompletion(bool distributed)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromMinutes(2));
        var token = timeout.Token;
        using var user = ExternalAgentHarness.EnterUser();
        using var application = new HostBuilder().Build();
        await using var host = await ModuleCompositionTestHost.CreateAsync(
            settings: distributed ? CreateDistributedSettings() : null,
            addExecutionTransport: true,
            configureServices: services =>
            {
                services.AddSignalR();
                services.AddSingleton(application.Services.GetRequiredService<IHostApplicationLifetime>());
                if (distributed)
                    services.AddSingleton<DurableSegmentScheduler>().AddSingleton<DistributedExecutionWorker>();
            }
        );
        await using var scope = host.Services.CreateAsyncScope();
        var services = scope.ServiceProvider;
        var db = services.GetRequiredService<AgwDbContext>();
        var passwordHash = services
            .GetRequiredService<IPasswordHasher<object>>()
            .HashPassword(new object(), Guid.CreateVersion7().ToString("N"));
        await services.GetRequiredService<IInitializationStateStore>().PersistAsync(passwordHash, token);
        var background = services.GetRequiredService<BackgroundExecutionHost>();
        var worker = distributed ? services.GetRequiredService<DistributedExecutionWorker>() : null;
        try
        {
            await background.StartAsync(token);
            if (worker is not null)
                await worker.StartAsync(token);
            var projectId = await SubmitDeliveryAsync(services, db, token);
            await AnswerInOriginalConversationAsync(services, db, projectId, token);
        }
        finally
        {
            await background.StopAsync(CancellationToken.None);
            if (worker is not null)
                await worker.StopAsync(CancellationToken.None);
            if (distributed)
                await db.Database.EnsureDeletedAsync(CancellationToken.None);
        }
    }

    private static async Task<Guid> SubmitDeliveryAsync(
        IServiceProvider services,
        AgwDbContext db,
        CancellationToken token
    )
    {
        var project = new Project
        {
            Id = Guid.CreateVersion7(),
            Name = "Question project",
            Workspace = AppContext.BaseDirectory,
        };
        db.Projects.Add(project);
        var agent = CreateQuestionAgent();
        db.Agents.Add(agent);
        await db.SaveChangesAsync(token);
        var flowId = await CreateFlowAsync(services, agent.Id, token);
        await services
            .GetRequiredService<IEventJobFacade>()
            .CreateAsync(
                new EventJobDefinition
                {
                    Name = "event-question",
                    Enabled = true,
                    TargetKind = EventJobTargetKind.Agentflow,
                    AgentId = flowId,
                    ProjectId = project.Id,
                    Instructions = "Ask me to choose the database using your question tool. /no_think",
                    Schedule = new EventJobSchedule
                    {
                        Kind = "Once",
                        At = TimeProvider.System.GetUtcNow().AddMinutes(-1),
                    },
                },
                token
            );
        var scheduleId = await db.EventSchedules.Select(row => row.Id).SingleAsync(token);
        var transport = services.GetRequiredService<IEventTransport>();

        Assert.True(await services.GetRequiredService<EventScheduleRunner>().RunAsync(scheduleId, token));
        await services
            .GetRequiredService<EventDispatcher>()
            .DispatchAsync(
                await ModuleCompositionTestHost.ReadTransportDeliveryAsync(transport, EventTopics.Accepted),
                token
            );
        await services
            .GetRequiredService<EventDeliveryProcessor>()
            .ProcessAsync(
                await ModuleCompositionTestHost.ReadTransportDeliveryAsync(transport, EventTopics.Delivery),
                token
            );
        return project.Id;
    }

    private static async Task AnswerInOriginalConversationAsync(
        IServiceProvider services,
        AgwDbContext db,
        Guid projectId,
        CancellationToken token
    )
    {
        var delivery = await db.EventDeliveries.AsNoTracking().SingleAsync(token);
        var turnId = Assert.IsType<Guid>(delivery.TurnId);
        var conversation = await db
            .ProjectConversations.AsNoTracking()
            .SingleAsync(row => row.ProjectId == projectId, token);
        var output = services
            .GetRequiredService<ITurnOutputSource>()
            .ReadAsync(turnId, ExternalAgentHarness.UserId, 0, token);
        await using var messages = output.GetAsyncEnumerator(token);
        var request = await ReadQuestionAsync(messages);
        var question = Assert.Single(request.Payload.GetProperty("questions").EnumerateArray());
        var questionText = Assert.IsType<string>(question.GetProperty("question").GetString());

        Assert.Equal(ToolDefinitionNames.AskUserQuestion, request.Source.ToolName);
        Assert.Equal(EventDeliveryState.WaitingExecution, delivery.State);
        var completionId = $"{turnId:D}:completed";
        Assert.False(await db.Events.AnyAsync(row => row.CeId == completionId, token));

        var sink = new TurnBroadcast(turnId, ExternalAgentHarness.UserId, TimeProvider.System);
        await using var connection = services
            .GetRequiredService<ExecutionConnectionContextFactory>()
            .Create(ExternalAgentHarness.UserId, sink, token);
        await connection.ApplySettingsAsync(new ExecutionSettings(projectId, conversation.Id), token);
        await connection.SubmitHumanDecisionAsync(
            new HumanResponseCommand(
                new UserInputResponse
                {
                    InteractionId = request.InteractionId,
                    Cancelled = false,
                    ResponseData = JsonSerializer.SerializeToElement(
                        new { answers = new Dictionary<string, string> { [questionText] = "SQLite" } }
                    ),
                },
                turnId
            ),
            token
        );

        while (await messages.MoveNextAsync())
        {
            var message = messages.Current.Message;
            Assert.False(
                AgwMessageClassifier.IsInteractionRequest(message),
                "The Agentflow asked again after the answer."
            );
            Assert.Null(message.Contents.OfType<AgwErrorContent>().FirstOrDefault());
        }

        var transport = services.GetRequiredService<IEventTransport>();
        await using var accepted = transport
            .ConsumeAsync(EventTopics.Accepted, "event-question-test", token)
            .GetAsyncEnumerator(token);
        Assert.True(await accepted.MoveNextAsync());
        await using var dispatchScope = services.CreateAsyncScope();
        await dispatchScope
            .ServiceProvider.GetRequiredService<EventDispatcher>()
            .DispatchAsync(accepted.Current, token);
        var execution = await db.BackgroundExecutions.AsNoTracking().SingleAsync(token);
        Assert.Equal(turnId, execution.Id);
        Assert.Equal(conversation.Id, execution.ConversationId);
        Assert.Equal(AgentExecutionState.Completed, execution.State);
        var turn = await db.ProjectConversationTurns.AsNoTracking().SingleAsync(token);
        Assert.Equal(turnId, turn.Id);
        Assert.Equal(conversation.Id, turn.ProjectConversationId);
        Assert.Equal(ProjectConversationTurnStatus.Completed, turn.Status);
        var completion = await db
            .Events.AsNoTracking()
            .SingleAsync(row => row.Type == EventBuiltInSources.ExecutionCompletedType, token);
        Assert.Equal(completionId, completion.CeId);
        Assert.Equal(
            EventDeliveryState.Succeeded,
            await db.EventDeliveries.Select(row => row.State).SingleAsync(token)
        );
    }

    private static async Task<UserInputInteraction> ReadQuestionAsync(IAsyncEnumerator<TurnBroadcastEntry> messages)
    {
        var response = new StringBuilder();
        while (await messages.MoveNextAsync())
        {
            var message = messages.Current.Message;
            if (AgwMessageClassifier.IsInteractionRequest(message))
                return Assert.IsType<UserInputInteraction>(InteractionTestData.Read(message));
            var error = message.Contents.OfType<AgwErrorContent>().FirstOrDefault();
            Assert.Null(error);
            if (message.Role == AiRole.Assistant)
                foreach (var text in message.Contents.OfType<AgwTextContent>())
                    response.Append(text.Content);
            Assert.False(
                AgwMessageClassifier.IsTurnFinished(message),
                $"The Agentflow finished before asking its question. Response: {response}"
            );
        }
        throw new Xunit.Sdk.XunitException("The Agentflow did not ask a question.");
    }

    private static Agent CreateQuestionAgent() =>
        new()
        {
            Id = Guid.CreateVersion7(),
            Name = "event-question-agent",
            DisplayName = "Event Question Agent",
            Type = AgentType.System,
            ReasoningEffort = AgentReasoningEffort.None,
            SystemPrompt = Instructions,
            Tools = [new ToolValue { Definition = new AskUserQuestionToolDefinition() }],
            ModelProvider = new ModelProviderRelation
            {
                Id = Guid.CreateVersion7(),
                Model = new AgwAiModel
                {
                    Id = Guid.CreateVersion7(),
                    Name = IsolatedTestConnections.OllamaModel!,
                    MaxContextWindowTokens = 8192,
                    MaxOutputTokens = 2048,
                },
                Provider = new Provider
                {
                    Id = Guid.CreateVersion7(),
                    Name = "Local Ollama",
                    ProviderType = ProviderType.OpenAIChatCompletions,
                    Endpoint = "http://localhost:11434/v1",
                    AuthConfigs = [new ProviderAuthConfig { ApiKey = "ollama" }],
                },
            },
        };

    private static async Task<Guid> CreateFlowAsync(IServiceProvider services, Guid agentId, CancellationToken token)
    {
        var flows = services.GetRequiredService<AgentflowAppService>();
        var definition = new AgentflowDefinition(
            [
                new AgentflowNode { NodeId = "input", Kind = AgentflowNodeKind.Input },
                new AgentflowNode
                {
                    NodeId = "ask",
                    Kind = AgentflowNodeKind.Agent,
                    RelateId = agentId,
                },
                new AgentflowNode { NodeId = "output", Kind = AgentflowNodeKind.Output },
            ],
            [
                new AgentflowEdge
                {
                    EdgeId = "input-ask",
                    SourceNodeId = "input",
                    TargetNodeId = "ask",
                },
                new AgentflowEdge
                {
                    EdgeId = "ask-output",
                    SourceNodeId = "ask",
                    TargetNodeId = "output",
                },
            ],
            []
        );
        var flow = await flows.CreateAsync("Event Question", null, definition, token);
        await flows.PublishAsync(flow.Id, 1, token);
        return flow.Id;
    }

    private static Dictionary<string, string?> CreateDistributedSettings()
    {
        var connectionString = IsolatedTestConnections.Postgres;
        if (string.IsNullOrWhiteSpace(connectionString))
            Assert.Skip("Set ConnectionString in .scratch/postgres-tests.json for Distributed execution.");
        var database = new NpgsqlConnectionStringBuilder(connectionString)
        {
            Database = $"agw_event_question_test_{Guid.CreateVersion7():N}",
            Pooling = false,
        };
        return new Dictionary<string, string?>
        {
            ["Database:Provider"] = "postgres",
            ["Database:ConnectionString"] = database.ConnectionString,
            ["Execution:Provider"] = "Distributed",
        };
    }
}
