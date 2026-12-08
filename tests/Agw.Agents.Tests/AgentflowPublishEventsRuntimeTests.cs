using System.Diagnostics;
using System.Security.Claims;
using System.Text.Json;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Agents.Execution.Agentflows.Context;
using Agw.Agents.Execution.Agentflows.Publishing;
using Agw.Agents.Execution.Agentflows.Runtime;
using Agw.Agents.Execution.Agentflows.Turns;
using Agw.Agents.Execution.Agentflows.Workflows;
using Agw.Agents.Execution.Agents.Middleware.ModelInput;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.HumanInteraction.InProcess;
using Agw.Agents.Execution.Persistence.Durable;
using Agw.Agents.Execution.Runtimes;
using Agw.Agents.Execution.Turns;
using Agw.Events.Contracts;
using Agw.Infrastructure.Data;
using Agw.Projects.Application.History;
using Agw.Providers.Contracts;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Data.Entities.Providers;
using Agw.Shared.Exceptions;
using Agw.Tests;
using Microsoft.Agents.AI.Workflows;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using OpenAI;

namespace Agw.Agents.Tests;

public sealed class AgentflowPublishEventsRuntimeTests
{
    private const string UserId = "publish-events-owner";

    public static bool CanRunLocalOllama => OllamaLiveTestOptions.Current is { RunAgentflowPublishEventsTests: true };

    [Theory]
    [InlineData(true, true, true)]
    [InlineData(true, false, false)]
    [InlineData(false, true, false)]
    public void SelectResponseFormat_OpenAiClient_UsesJsonModeForResponsesWithGeneratedData(
        bool useResponses,
        bool generateData,
        bool expectJsonMode
    )
    {
        const string model = "schema-test-model";
        var endpoint = new Uri("https://api.openai.com/v1");
        var openAi = new OpenAIClient("local-schema-test");
#pragma warning disable OPENAI001
        using var chatClient = useResponses
            ? OpenAiResponsesPromptCachingChatClient.CreateForSummary(
                openAi.GetResponsesClient().AsIChatClient(model),
                endpoint,
                model
            )
            : openAi.GetChatClient(model).AsIChatClient();
#pragma warning restore OPENAI001
        string[] fields = generateData ? ["subject", "data"] : ["subject"];
        var schema = PublishEventsResponseSchema.Create(fields);

        var format = AgentflowPublishEventsModelGenerator.SelectResponseFormat(chatClient, fields, schema);

        var jsonFormat = Assert.IsType<ChatResponseFormatJson>(format);
        Assert.Equal(expectJsonMode ? null : schema.JsonSchema.GetRawText(), jsonFormat.Schema?.GetRawText());
    }

    [Theory]
    [InlineData("""{"custom":[true,2,null]}""", JsonValueKind.Object)]
    [InlineData("""["issue",42,{"open":true}]""", JsonValueKind.Array)]
    [InlineData("\"{\\\"count\\\":2}\"", JsonValueKind.String)]
    [InlineData("-2.75e3", JsonValueKind.Number)]
    [InlineData("true", JsonValueKind.True)]
    [InlineData("false", JsonValueKind.False)]
    [InlineData("null", JsonValueKind.Null)]
    public void Parse_GeneratedData_PreservesEachNativeJsonType(string data, JsonValueKind kind)
    {
        var schema = PublishEventsResponseSchema.Create(["subject", "data"]);
        var response = $$"""
            {"events":[{"subject":"Issue 42","data":{{data}}}]}
            """;
        using var expected = JsonDocument.Parse(data);

        var result = Assert.Single(PublishEventsResponseParser.Parse(response, schema));

        Assert.Equal("Issue 42", result.Subject);
        Assert.Equal(kind, result.Data.ValueKind);
        Assert.True(JsonElement.DeepEquals(expected.RootElement, result.Data));
    }

    [Fact]
    public void Parse_ValidGeneratedBatch_PreservesNativeJsonAndNull()
    {
        var schema = PublishEventsResponseSchema.Create(["type", "tags", "data"]);

        var result = PublishEventsResponseParser.Parse(
            """
            {"events":[{"type":"build.finished","tags":["build"],"data":null},{"type":"build.finished","tags":[],"data":{"count":2}}]}
            """,
            schema
        );

        Assert.Equal(2, result.Count);
        Assert.Equal("build.finished", result[0].Type);
        Assert.Equal(["build"], result[0].Tags);
        Assert.Equal(JsonValueKind.Null, result[0].Data.ValueKind);
        Assert.Equal(2, result[1].Data.GetProperty("count").GetInt32());
    }

    [Fact]
    public void Parse_EmptyGeneratedBatch_AllowsZeroEvents()
    {
        var schema = PublishEventsResponseSchema.Create(["summary"]);

        var result = PublishEventsResponseParser.Parse("""{"events":[]}""", schema);

        Assert.Empty(result);
    }

    [Theory]
    [InlineData("""{"events":[{}]}""")]
    [InlineData("""{"events":[{"summary":7}]}""")]
    [InlineData("""{"events":[{"summary":"ok","type":"build.finished"}]}""")]
    [InlineData("""{"events":[{"summary":"first","summary":"second"}]}""")]
    [InlineData("[]")]
    public void Parse_InvalidGeneratedBatch_ThrowsAgentExecutionFailed(string response)
    {
        var schema = PublishEventsResponseSchema.Create(["summary"]);

        var exception = Assert.Throws<AgwException>(() => PublishEventsResponseParser.Parse(response, schema));

        Assert.Equal(ErrorCodes.AgentExecutionFailed.Code, exception.Code);
    }

    [Fact]
    public void Parse_BatchOverLimit_ThrowsAgentExecutionFailed()
    {
        var schema = PublishEventsResponseSchema.Create(["summary"]);
        var response = JsonSerializer.Serialize(
            new { events = Enumerable.Repeat(new { summary = "done" }, IUserEventPublisher.MaxBatchSize + 1) }
        );

        var exception = Assert.Throws<AgwException>(() => PublishEventsResponseParser.Parse(response, schema));

        Assert.Equal(ErrorCodes.AgentExecutionFailed.Code, exception.Code);
    }

    [Fact]
    public async Task Execute_FixedFields_PublishesOnceForRetryAndForwardsMessagesAndTurnToken()
    {
        using var user = PushUser();
        await using var host = await ModuleCompositionTestHost.CreateAsync(outboxEnabled: true);
        var cancellationToken = TestContext.Current.CancellationToken;
        var parent = await PublishParentEventAsync(host.Services, cancellationToken);
        var options = new PublishEventsOptions(
            new PublishEventsFixedFields
            {
                Type = "build.finished",
                Scope = "release",
                Summary = "Deployment completed.",
                Tags = ["build", "release"],
                DataJson = """{"ok":true,"attempt":1}""",
            },
            [],
            ModelProviderId: null
        );
        var workflow = CompileWorkflow(host.Services.GetRequiredService<IServiceScopeFactory>(), options);
        var turnId = Guid.CreateVersion7();
        var context = CreateContext(Guid.CreateVersion7(), Guid.CreateVersion7(), turnId, parent.EventId);

        var firstRun = await RunWorkflowAsync(workflow, context, "Keep this input.", cancellationToken);
        var retriedRun = await RunWorkflowAsync(workflow, context, "Keep this input.", cancellationToken);

        AssertForwarded(firstRun, "Keep this input.");
        AssertForwarded(retriedRun, "Keep this input.");
        await using var queryScope = host.Services.CreateAsyncScope();
        var events = await queryScope
            .ServiceProvider.GetRequiredService<AgwDbContext>()
            .Events.AsNoTracking()
            .Where(item => item.ParentEventId == parent.EventId)
            .ToListAsync(cancellationToken);
        var published = Assert.Single(events);
        Assert.Equal(UserId, published.CreateBy);
        Assert.Equal("build.finished", published.Type);
        Assert.Equal("release", published.Scope);
        Assert.Equal("Deployment completed.", published.Summary);
        Assert.Equal(parent.EventId, published.ParentEventId);
        Assert.Equal(1, published.Hops);
        Assert.Equal("application/json", published.CeDataContentType);
        using var data = JsonDocument.Parse(published.CeData!);
        Assert.True(data.RootElement.GetProperty("ok").GetBoolean());
        Assert.Equal(1, data.RootElement.GetProperty("attempt").GetInt32());
    }

    [Theory]
    [InlineData(null, 1, true)]
    [InlineData("""{"events":[]}""", 0, false)]
    [InlineData(
        """{"events":[{"subject":"first","data":null},{"subject":"second","data":{"attempts":[1,true]}}]}""",
        2,
        false
    )]
    public async Task Execute_PublishedBatch_StreamsAndPersistsCloudEvents(
        string? recordedResponse,
        int expectedCount,
        bool useTrace
    )
    {
        using var user = PushUser();
        await using var host = await ModuleCompositionTestHost.CreateAsync(outboxEnabled: true);
        var cancellationToken = TestContext.Current.CancellationToken;
        var context = CreateContext(Guid.CreateVersion7(), Guid.CreateVersion7(), Guid.CreateVersion7(), null);
        await using var services = host.Services.CreateAsyncScope();
        var db = services.ServiceProvider.GetRequiredService<AgwDbContext>();
        db.Projects.Add(
            new Project
            {
                Id = context.ProjectId,
                Name = "Event results",
                Workspace = AppContext.BaseDirectory,
            }
        );
        db.ProjectConversations.Add(
            new ProjectConversation
            {
                Id = context.ProjectConversationId,
                ProjectId = context.ProjectId,
                ContextId = context.ContextId,
                Title = "Event results",
            }
        );
        var flowId = context.TurnTargetId;
        db.Agentflows.Add(
            new Agentflow
            {
                Id = flowId,
                Name = "Event results",
                LatestRevision = 1,
                PublishedRevision = 1,
            }
        );
        db.AgentflowRevisions.Add(new AgentflowRevision { AgentflowId = flowId, Revision = 1 });
        var publish = Node("publish", AgentflowNodeKind.PublishEvents, flowId);
        publish.Name = "Publish Events";
        publish.ConfigJson = AgentflowDefinitionJson.WriteOptions(
            new PublishEventsOptions(
                new PublishEventsFixedFields
                {
                    Type = "build.finished",
                    Scope = "release",
                    Summary = "发布完成",
                },
                recordedResponse is null ? [] : ["subject", "data"],
                recordedResponse is null ? null : await SeedOllamaProviderAsync(db, cancellationToken)
            )
        );
        db.AgentflowNodes.AddRange(
            Node("input", AgentflowNodeKind.Input, flowId),
            publish,
            Node("clear", AgentflowNodeKind.ClearMessages, flowId)
        );
        db.AgentflowEdges.AddRange(
            Edge("input-publish", "input", "publish", flowId),
            Edge("publish-clear", "publish", "clear", flowId)
        );
        await db.SaveChangesAsync(cancellationToken);

        var durable = recordedResponse is null
            ? default
            : await SeedDurableGuardAsync(host.Services, context, cancellationToken);
        using var ownership = durable.Ownership;
        var execution = CreateWorkflowExecutionScope(context, durable.Guard);
        if (recordedResponse is not null)
        {
            var call = RecordedFlowModelCall.BeginForNodePath(
                CreateWorkflowExecutionScope(context, durable.Guard),
                "publish"
            );
            Assert.NotNull(call);
            await call.RecordAsync(recordedResponse, cancellationToken);
        }

        await using var runtime = AgentflowRuntimeFactory.CreateRuntime(
            flowId,
            new AgentExecutionTask
            {
                TaskId = execution.ExecutionId,
                ProjectId = context.ProjectId,
                ProjectConversationId = context.ProjectConversationId,
                ContextId = context.ContextId,
            },
            new ExecutionSettings(context.ProjectId, context.ProjectConversationId),
            deferHumanInteractions: false
        );
        var input = new TurnInput(AgentflowRuntimeFactory.CreateUserInput("Publish the events."))
        {
            AgentflowSnapshot = new AgentflowRevisionSnapshot(1, []),
        };
        var turns = services.ServiceProvider.GetRequiredService<AgentflowTurnExecutor>();
        using var publishActivity = useTrace
            ? new Activity("publish-events").SetIdFormat(ActivityIdFormat.W3C).Start()
            : null;
        var messages = await turns
            .RunAsync(execution, runtime, input, cancellationToken)
            .ToListAsync(cancellationToken);
        publishActivity?.Stop();

        var published = await db.Events.AsNoTracking().ToListAsync(cancellationToken);
        Assert.Equal(expectedCount, published.Count);
        var result = Assert.Single(messages, AgwMessageClassifier.IsResult);
        Assert.Equal(AiRole.Assistant, result.Role);
        Assert.Equal("markdown", result.AdditionalProperties?[AgwMessageClassifier.ResultFormatKey]);
        Assert.Equal("publish", result.AdditionalProperties?[AgwMessageClassifier.NodeIdKey]);
        var text = Assert.IsType<AgwTextContent>(Assert.Single(result.Contents)).Content;
        Assert.NotNull(text);
        const string openingFence = "```json\n";
        const string closingFence = "\n```";
        Assert.StartsWith(openingFence, text);
        Assert.EndsWith(closingFence, text);
        using var json = JsonDocument.Parse(text[openingFence.Length..^closingFence.Length]);
        var events = json.RootElement.EnumerateArray().ToArray();
        Assert.Equal(expectedCount, events.Length);
        if (expectedCount == 2)
            Assert.Equal(["first", "second"], events.Select(item => item.GetProperty("subject").GetString()));
        foreach (var item in events)
        {
            var persisted = Assert.Single(published, evt => evt.CeId == item.GetProperty("id").GetString());
            Assert.Equal("1.0", item.GetProperty("specversion").GetString());
            Assert.Equal(persisted.CeSource, item.GetProperty("source").GetString());
            Assert.Equal(persisted.CeTime, item.GetProperty("time").GetDateTimeOffset());
            Assert.Equal(persisted.Type, item.GetProperty("type").GetString());
            Assert.Equal(persisted.Scope, item.GetProperty("scope").GetString());
            Assert.Equal(persisted.ChainId, item.GetProperty("chainid").GetGuid());
            Assert.Equal(persisted.Hops, item.GetProperty("hops").GetInt32());
            if (publishActivity is not null)
            {
                Assert.True(ActivityContext.TryParse(persisted.TraceParent, null, out var trace));
                Assert.Equal(publishActivity.TraceId, trace.TraceId);
            }
            if (persisted.TraceParent is null)
                Assert.False(item.TryGetProperty("traceparent", out _));
            else
                Assert.Equal(persisted.TraceParent, item.GetProperty("traceparent").GetString());
            Assert.False(item.TryGetProperty("agweventid", out _));
            if (persisted.CeData is { } data)
            {
                using var persistedData = JsonDocument.Parse(data);
                Assert.True(JsonElement.DeepEquals(persistedData.RootElement, item.GetProperty("data")));
            }
            else
            {
                Assert.False(item.TryGetProperty("data", out _));
            }
        }

        using var retryActivity = new Activity("retry-publish-events").SetIdFormat(ActivityIdFormat.W3C).Start();
        var retried = await turns
            .RunAsync(CreateWorkflowExecutionScope(context, durable.Guard), runtime, input, cancellationToken)
            .ToListAsync(cancellationToken);
        var retriedResult = Assert.Single(retried, AgwMessageClassifier.IsResult);
        Assert.Equal(result.MessageId, retriedResult.MessageId);
        Assert.Equal(text, Assert.IsType<AgwTextContent>(Assert.Single(retriedResult.Contents)).Content);
        Assert.Equal(expectedCount, await db.Events.CountAsync(cancellationToken));

        var history = await db
            .ProjectConversationChatHistories.AsNoTracking()
            .SingleAsync(
                item => item.TurnId == context.TurnId && item.Purpose == ConversationMessagePurpose.Result,
                cancellationToken
            );
        Assert.Equal(result.MessageId, history.Id.ToString());
        var savedResult = Assert.IsType<ChatMessage>(history.ToChatMessage());
        Assert.Equal(text, savedResult.Text);
        Assert.Equal("markdown", savedResult.AdditionalProperties?[AgwMessageClassifier.ResultFormatKey]?.ToString());
    }

    [Fact(
        SkipUnless = nameof(CanRunLocalOllama),
        Skip = "Set RunAgentflowPublishEventsTests in test-data/ollama-live.json."
    )]
    public async Task Execute_GeneratedFields_UsesOwnedLocalOllamaAndPublishesStructuredBatch()
    {
        using var user = PushUser();
        await using var host = await ModuleCompositionTestHost.CreateAsync(outboxEnabled: true);
        var cancellationToken = TestContext.Current.CancellationToken;
        var projectId = Guid.CreateVersion7();
        Guid modelProviderId;
        await using (var seedScope = host.Services.CreateAsyncScope())
        {
            var db = seedScope.ServiceProvider.GetRequiredService<AgwDbContext>();
            db.Projects.Add(
                new Project
                {
                    Id = projectId,
                    Name = "publishEvents Ollama",
                    Workspace = AppContext.BaseDirectory,
                    CreateBy = UserId,
                }
            );
            modelProviderId = await SeedOllamaProviderAsync(db, cancellationToken);
            await db.SaveChangesAsync(cancellationToken);
        }

        var options = new PublishEventsOptions(
            new PublishEventsFixedFields
            {
                Type = "deployment.report",
                Scope = "release",
                Subject = "release 123",
            },
            ["summary", "data"],
            modelProviderId
        );
        var workflow = CompileWorkflow(
            host.Services.GetRequiredService<IServiceScopeFactory>(),
            options,
            "Produce exactly one event. Summarize that release 123 deployed successfully. Include a JSON data object with status set to succeeded."
        );
        var turnId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var context = CreateContext(projectId, Guid.CreateVersion7(), turnId, parentEventId: null) with
        {
            ProjectConversationId = conversationId,
        };
        var durable = await SeedDurableGuardAsync(host.Services, context, cancellationToken);
        using var ownership = durable.Ownership;
        var input = "Release 123 deployed successfully. Produce one deployment report.";
        var workflowEvents = await RunWorkflowAsync(workflow, context, input, cancellationToken, durable.Guard);
        AssertForwarded(workflowEvents, input);

        await using var verifyScope = host.Services.CreateAsyncScope();
        var verify = verifyScope.ServiceProvider.GetRequiredService<AgwDbContext>();
        var published = await verify
            .Events.AsNoTracking()
            .Where(item => item.CreateBy == UserId && item.Type == "deployment.report")
            .ToListAsync(cancellationToken);
        Assert.InRange(published.Count, 1, IUserEventPublisher.MaxBatchSize);
        var firstEventId = Assert.Single(published).Id;

        var retriedWorkflowEvents = await RunWorkflowAsync(workflow, context, input, cancellationToken, durable.Guard);
        AssertForwarded(retriedWorkflowEvents, input);
        var replayedEvents = await verify
            .Events.AsNoTracking()
            .Where(item => item.CreateBy == UserId && item.Type == "deployment.report")
            .ToListAsync(cancellationToken);
        Assert.Equal(published.Count, replayedEvents.Count);
        Assert.Equal(firstEventId, Assert.Single(replayedEvents).Id);

        var modelCalls = await verify
            .DurableExecutionFlowModelCalls.AsNoTracking()
            .Where(item => item.TurnId == turnId)
            .ToListAsync(cancellationToken);
        Assert.Single(modelCalls);
        Assert.All(
            published,
            item =>
            {
                Assert.Equal("release", item.Scope);
                Assert.Equal("release 123", item.Subject);
                Assert.False(string.IsNullOrWhiteSpace(item.Summary));
                using var data = JsonDocument.Parse(item.CeData!);
                Assert.Equal(JsonValueKind.Object, data.RootElement.ValueKind);
            }
        );
        var usage = await verify
            .AgentUsages.AsNoTracking()
            .Where(item => item.ProjectId == projectId && item.TurnId == turnId)
            .ToListAsync(cancellationToken);
        var generatedUsage = Assert.Single(usage);
        Assert.Equal("$publish_events", generatedUsage.AgentName);
    }

    private static async Task<(IExecutionWriteGuard Guard, CancellationTokenSource Ownership)> SeedDurableGuardAsync(
        IServiceProvider services,
        AgentExecutionContext context,
        CancellationToken cancellationToken
    )
    {
        await using (var scope = services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AgwDbContext>();
            db.DurableExecutions.Add(
                new DurableExecutionRecord
                {
                    Id = context.TurnId,
                    UserId = context.UserId,
                    CreateBy = context.UserId,
                    UpdateBy = context.UserId,
                    ProjectId = context.ProjectId,
                    ProjectConversationId = context.ProjectConversationId,
                    ScopeBackfilled = true,
                    ManifestJson = "{}",
                    StateChangedAt = services.GetRequiredService<TimeProvider>().GetUtcNow(),
                    StateVersion = Guid.CreateVersion7(),
                }
            );
            await db.SaveChangesAsync(cancellationToken);
        }

        var leases = services.GetRequiredService<IDurableExecutionLeases>();
        var lease = await leases.TryClaimAsync(
            context.TurnId,
            "publish-events-test",
            TimeSpan.FromMinutes(5),
            cancellationToken
        );
        Assert.NotNull(lease);
        var ownership = new CancellationTokenSource();
        return (leases.CreateGuard(lease, ownership), ownership);
    }

    private static IDisposable PushUser() =>
        UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, UserId)], "test"))
        );

    private static async Task<EventPublishResult> PublishParentEventAsync(
        IServiceProvider services,
        CancellationToken cancellationToken
    )
    {
        await using var scope = services.CreateAsyncScope();
        var results = await scope
            .ServiceProvider.GetRequiredService<IUserEventPublisher>()
            .PublishAsync([new UserEventPublishItem { Type = "build.started" }], null, cancellationToken);
        return Assert.Single(results);
    }

    private static async Task<Guid> SeedOllamaProviderAsync(AgwDbContext db, CancellationToken cancellationToken)
    {
        var modelProviderId = Guid.CreateVersion7();
        var modelId = Guid.CreateVersion7();
        var providerId = Guid.CreateVersion7();
        db.Models.Add(
            new AgwAiModel
            {
                Id = modelId,
                Name = "qwen3:0.6b",
                MaxContextWindowTokens = 8192,
                MaxOutputTokens = 2048,
                CreateBy = UserId,
            }
        );
        db.Providers.Add(
            new Provider
            {
                Id = providerId,
                Name = "Local Ollama",
                ProviderType = ProviderType.OllamaNative,
                Endpoint = "http://localhost:11434",
                CreateBy = UserId,
            }
        );
        db.ModelProviders.Add(
            new ModelProviderRelation
            {
                Id = modelProviderId,
                ModelId = modelId,
                ProviderId = providerId,
                CreateBy = UserId,
            }
        );
        await db.SaveChangesAsync(cancellationToken);
        return modelProviderId;
    }

    private static AgentExecutionContext CreateContext(Guid projectId, Guid flowId, Guid turnId, Guid? parentEventId) =>
        ExecutionTestScopes.Context(
            projectId,
            contextId: "publish-events-context",
            userId: UserId,
            runtimeType: AgentRuntimeType.Agentflow
        ) with
        {
            TurnId = turnId,
            TurnTargetId = flowId,
            ParentEventId = parentEventId,
        };

    private static Workflow CompileWorkflow(
        IServiceScopeFactory services,
        PublishEventsOptions options,
        string? instructions = null
    )
    {
        var agentflowId = Guid.CreateVersion7();
        var publishNode = Node("publish", AgentflowNodeKind.PublishEvents, agentflowId);
        publishNode.ConfigJson = AgentflowDefinitionJson.WriteOptions(options);
        publishNode.Instructions = instructions;
        var nodes = new List<AgentflowNode>
        {
            Node("input", AgentflowNodeKind.Input, agentflowId),
            publishNode,
            Node("output", AgentflowNodeKind.Output, agentflowId),
        };
        var edges = new List<AgentflowEdge>
        {
            Edge("input-publish", "input", "publish", agentflowId),
            Edge("publish-output", "publish", "output", agentflowId),
        };
        var compilation = new AgentflowWorkflowCompiler(NullLogger<AgentflowWorkflowCompiler>.Instance).Compile(
            new Agentflow { Id = agentflowId, Name = "publishEvents runtime" },
            1,
            nodes,
            edges,
            [],
            new Dictionary<string, Microsoft.Agents.AI.AIAgent>(StringComparer.Ordinal),
            sessionScope: null,
            publishEventsServices: services
        );
        return Assert.IsType<AgentflowCompilation>(compilation).Workflow;
    }

    private static AgentflowNode Node(string id, AgentflowNodeKind kind, Guid agentflowId) =>
        new()
        {
            AgentflowId = agentflowId,
            AgentflowRevision = 1,
            NodeId = id,
            Kind = kind,
            ConfigJson = "{}",
        };

    private static AgentflowEdge Edge(string id, string source, string target, Guid agentflowId) =>
        new()
        {
            AgentflowId = agentflowId,
            AgentflowRevision = 1,
            EdgeId = id,
            SourceNodeId = source,
            TargetNodeId = target,
            ConditionJson = "[]",
        };

    private static async Task<IReadOnlyList<WorkflowEvent>> RunWorkflowAsync(
        Workflow workflow,
        AgentExecutionContext context,
        string input,
        CancellationToken cancellationToken,
        IExecutionWriteGuard? writeGuard = null
    )
    {
        var execution = CreateWorkflowExecutionScope(context, writeGuard);
        using var pushed = execution.Push();
        await using var run = await InProcessExecution.RunStreamingAsync(
            workflow,
            new List<ChatMessage> { new(ChatRole.User, input) },
            cancellationToken: cancellationToken
        );
        await run.TrySendMessageAsync(new TurnToken(emitEvents: true));
        var events = new List<WorkflowEvent>();
        await foreach (var workflowEvent in run.WatchStreamAsync(cancellationToken))
            events.Add(workflowEvent);
        return events;
    }

    private static ExecutionScope CreateWorkflowExecutionScope(
        AgentExecutionContext context,
        IExecutionWriteGuard? writeGuard
    )
    {
        var execution = writeGuard is null
            ? ExecutionTestScopes.Scope(context)
            : ExecutionScope.Create(
                context,
                Guid.CreateVersion7(),
                new InteractionTestSink(),
                new InMemoryPendingInteractionSet(context.PermissionMode),
                writeGuard: writeGuard
            );
        execution.Executions = new AgentExecutionRegistry(NullLogger<AgentExecutionRegistry>.Instance);
        return execution;
    }

    private static void AssertForwarded(IReadOnlyList<WorkflowEvent> events, string expectedText)
    {
        Assert.DoesNotContain(events, evt => evt is WorkflowErrorEvent);
        var tokenInputs = events
            .OfType<ExecutorInvokedEvent>()
            .Where(evt => evt.Data is TurnToken)
            .Select(evt => evt.ExecutorId)
            .ToArray();
        Assert.Contains("publish", tokenInputs);
        var output = Assert.Single(
            events.OfType<WorkflowOutputEvent>().Select(evt => evt.Data).OfType<List<ChatMessage>>()
        );
        var message = Assert.Single(output);
        Assert.Equal(ChatRole.User, message.Role);
        Assert.Equal(expectedText, message.Text);
    }

    private sealed class OllamaLiveTestOptions
    {
        private static readonly JsonSerializerOptions SerializerOptions = new(JsonSerializerDefaults.Web);

        public static string FilePath => Path.Combine(AppContext.BaseDirectory, "test-data", "ollama-live.json");

        public static OllamaLiveTestOptions? Current =>
            File.Exists(FilePath)
                ? JsonSerializer.Deserialize<OllamaLiveTestOptions>(File.ReadAllText(FilePath), SerializerOptions)
                    ?? throw new JsonException($"Ollama test options in '{FilePath}' were empty.")
                : null;

        public bool RunAgentflowPublishEventsTests { get; init; }
    }
}
