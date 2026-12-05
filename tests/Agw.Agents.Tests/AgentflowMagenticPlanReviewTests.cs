using System.Collections.Concurrent;
using System.Net;
using System.Text.Json;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Contracts.Execution;
using Agw.Agents.Contracts.Messages;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Agentflows.Workflows;
using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Runtimes.Contracts;
using Agw.Agents.Execution.Runtimes.Durable;
using Agw.Agents.Execution.Runtimes.Durable.Contracts;
using Agw.Agents.Tests.A2A;
using Agw.Providers.Contracts;
using Agw.Shared;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Data.Entities.Providers;
using Agw.Shared.Tooling;
using Microsoft.Agents.AI;
using Microsoft.Agents.AI.Workflows;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using static Agw.Agents.Tests.A2A.A2ARemoteAgentStreamingTests;

namespace Agw.Agents.Tests;

[Collection(AgentflowExecutionTraceTestCollection.Name)]
public sealed class AgentflowMagenticPlanReviewTests
{
    private const string RevisionFeedback = "REVISION FEEDBACK: preserve the requested output format.";

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RunTurn_MagenticPlanReview_RevisesAndApprovesBeforeParticipantAndRecordsManagerUsage(
        bool distributed
    )
    {
        var postgres = distributed ? DurableTestConnections.PostgresConnectionString : null;
        Assert.SkipWhen(distributed && postgres is null, "Requires the isolated PostgreSQL test database.");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(60));
        var token = timeout.Token;
        using var user = ExternalAgentHarness.EnterUser();
        await using var a2a = await StartAsync(ScriptedAgentHandler.Echo());
        await using var harness = await ExternalAgentHarness.CreateAsync(a2a, postgres: postgres);
        await using var model = await StartMagenticModelAsync(token);

        var managerProviderId = Guid.CreateVersion7();
        var workerProviderId = Guid.CreateVersion7();
        var firstMemberAgentId = Guid.CreateVersion7();
        var secondMemberAgentId = Guid.CreateVersion7();
        await harness.QueryAsync(db =>
        {
            db.ModelProviders.AddRange(
                CreateModelProvider(managerProviderId, "manager-model", model.Endpoint),
                CreateModelProvider(workerProviderId, "worker-model", model.Endpoint)
            );
            db.Agents.AddRange(
                new Agent
                {
                    Id = firstMemberAgentId,
                    Name = "plan-review-worker-a",
                    DisplayName = "Plan review worker A",
                    Type = AgentType.System,
                    ModelProviderId = workerProviderId,
                },
                new Agent
                {
                    Id = secondMemberAgentId,
                    Name = "plan-review-worker-b",
                    DisplayName = "Plan review worker B",
                    Type = AgentType.System,
                    ModelProviderId = workerProviderId,
                }
            );
            return db.SaveChangesAsync(token);
        });

        var flowId = await CreateMagenticFlowAsync(
            harness.Services,
            [firstMemberAgentId, secondMemberAgentId],
            managerProviderId,
            token
        );
        var turnId = await harness.StartTurnAsync(
            "Complete the requested work after plan review.",
            agentId: flowId,
            runtimeType: AgentRuntimeType.Agentflow
        );

        var firstReview = await WaitForPlanReviewAsync(harness, turnId, 1, distributed, token);
        Assert.Equal("Review the plan for Team.", firstReview.Prompt);
        Assert.Equal("team", firstReview.Source.NodeId);
        Assert.Equal("team", firstReview.Source.NodePath);
        Assert.Equal("Team", firstReview.Source.NodeName);
        Assert.Equal("RequestPlanReview", firstReview.Source.ToolName);
        Assert.Equal("Initial plan", firstReview.InputPreview);
        Assert.True(firstReview.AllowResponseText);
        Assert.Equal(["approve", "revise"], firstReview.Choices.Select(choice => choice.ChoiceId));
        Assert.Empty(model.Requests("worker-model"));
        await RespondAsync(firstReview, "revise", RevisionFeedback, "plan-review-revise");

        var revisedReview = await WaitForPlanReviewAsync(harness, turnId, 2, distributed, token);
        Assert.Equal("Revised plan", revisedReview.InputPreview);
        Assert.Empty(model.Requests("worker-model"));
        await RespondAsync(revisedReview, "approve", null, "plan-review-approve");

        if (!distributed)
            await harness.WaitIdleAsync().WaitAsync(token);

        Assert.Equal(ProjectConversationTurnStatus.Completed, (await harness.ReadTurnAsync(turnId)).Status);
        Assert.NotEmpty(model.Requests("worker-model"));
        Assert.Contains(
            model.Requests("manager-model"),
            request => MessageText(request).Contains(RevisionFeedback, StringComparison.Ordinal)
        );
        var messages = distributed ? await harness.ReadDurableMessagesAsync(turnId) : harness.ReadMessages(turnId);
        Assert.Contains(messages, message => HasText(message, "work complete"));
        var managerUsage = await harness.QueryAsync(db =>
            db.AgentUsages.AsNoTracking()
                .Where(usage => usage.TurnId == turnId && usage.AgentName == "Magentic manager")
                .ToListAsync(token)
        );
        Assert.NotEmpty(managerUsage);
        Assert.All(managerUsage, usage => Assert.Equal(8, usage.TotalTokenCount));

        async Task RespondAsync(WorkflowGateInteraction request, string choiceId, string? responseText, string worker)
        {
            var decision = new WorkflowGateDecision
            {
                InteractionId = request.InteractionId,
                Approved = true,
                ChoiceId = choiceId,
                ResponseText = responseText,
            };
            if (!distributed)
            {
                Assert.True(await harness.SubmitResponseAsync(decision));
                return;
            }

            var coordinator = harness.Services.GetRequiredService<DurableExecutionCoordinator>();
            await coordinator.SubmitHumanResponseAsync(new(turnId, decision), ExternalAgentHarness.UserId, token);
            var lease = await harness
                .Services.GetRequiredService<IDurableExecutionLeases>()
                .TryClaimAsync(turnId, worker, TimeSpan.FromSeconds(30), token);
            Assert.NotNull(lease);
            await coordinator.RunLeasedSegmentAsync(lease, token);
        }
    }

    private static async Task<Guid> CreateMagenticFlowAsync(
        IServiceProvider services,
        Guid[] memberAgentIds,
        Guid managerProviderId,
        CancellationToken cancellationToken
    )
    {
        const string name = "Magentic plan review";
        var app = services.GetRequiredService<AgentflowAppService>();
        var nodes = new[]
        {
            new AgentflowNode { NodeId = "input", Kind = AgentflowNodeKind.Input },
            new AgentflowNode
            {
                NodeId = "team",
                Kind = AgentflowNodeKind.MagenticBlock,
                Name = "Team",
                ConfigJson = AgentflowDefinitionJson.WriteOptions(
                    new MagenticBlockOptions(5, 2, 2, true, managerProviderId, "Coordinate the team.")
                ),
            },
            new AgentflowNode { NodeId = "output", Kind = AgentflowNodeKind.Output },
        };
        var edges = new[] { Edge("input-team", "input", "team"), Edge("team-output", "team", "output") };
        var members = new[]
        {
            new AgentflowBlockMember
            {
                NodeId = "team",
                MemberId = "worker-a",
                Kind = AgentflowNodeKind.Agent,
                RelateId = memberAgentIds[0],
                Name = "Worker A",
            },
            new AgentflowBlockMember
            {
                NodeId = "team",
                MemberId = "worker-b",
                Kind = AgentflowNodeKind.Agent,
                RelateId = memberAgentIds[1],
                Name = "Worker B",
                SortOrder = 1,
            },
        };
        var definition = AgentflowDefinitionMapper.FromEntities(nodes, edges, members);
        var problems = await app.ValidateAsync(null, name, definition, cancellationToken);
        Assert.True(
            problems.Count == 0,
            string.Join("\n", problems.Select(problem => $"{problem.Code}: {problem.Message}"))
        );
        var flow = await app.CreateAsync(name, null, definition, cancellationToken);
        await app.PublishAsync(flow.Id, 1, cancellationToken);
        return flow.Id;
    }

    private static ModelProviderRelation CreateModelProvider(Guid id, string modelName, string endpoint) =>
        new()
        {
            Id = id,
            Model = new AgwAiModel { Id = Guid.CreateVersion7(), Name = modelName },
            Provider = new Provider
            {
                Id = Guid.CreateVersion7(),
                Name = $"{modelName}-provider",
                Endpoint = endpoint,
                ProviderType = ProviderType.OpenAIChatCompletions,
                AuthConfigs = [new ProviderAuthConfig { ApiKey = "test-key" }],
            },
        };

    private static AgentflowEdge Edge(string id, string source, string target) =>
        new()
        {
            EdgeId = id,
            SourceNodeId = source,
            TargetNodeId = target,
        };

    private static async Task<WorkflowGateInteraction> WaitForPlanReviewAsync(
        ExternalAgentHarness harness,
        Guid turnId,
        int expectedCount,
        bool distributed,
        CancellationToken cancellationToken
    )
    {
        while (true)
        {
            var messages = distributed ? await harness.ReadDurableMessagesAsync(turnId) : harness.ReadMessages(turnId);
            var requests = messages
                .Where(AgwMessageClassifier.IsInteractionRequest)
                .Select(InteractionTestData.Read)
                .OfType<WorkflowGateInteraction>()
                .Where(request => request.Source.ToolName == "RequestPlanReview")
                .ToArray();
            if (requests.Length >= expectedCount)
                return requests[expectedCount - 1];
            if (messages.Any(AgwMessageClassifier.IsTurnFinished))
            {
                var turn = await harness.ReadTurnAsync(turnId);
                var errors = messages.SelectMany(message => message.Contents).OfType<AgwErrorContent>();
                Assert.Fail(
                    $"Turn ended with status {turn.Status} and error {turn.ErrorCode} before plan review {expectedCount}. "
                        + string.Join("\n", errors.Select(error => error.Content))
                );
            }
            await Task.Delay(TimeSpan.FromMilliseconds(25), cancellationToken);
        }
    }

    private static async Task<MagenticModelServer> StartMagenticModelAsync(CancellationToken cancellationToken)
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.ConfigureKestrel(options => options.Listen(IPAddress.Loopback, 0));
        builder.Logging.ClearProviders();
        var app = builder.Build();
        var requests = new ConcurrentDictionary<string, ConcurrentQueue<JsonElement>>(StringComparer.Ordinal);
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
                var messageText = MessageText(request);
                var isProgressRequest = messageText.Contains("is_request_satisfied", StringComparison.Ordinal);
                var participantHasRun = requests.GetValueOrDefault("worker-model")?.Count > 0;
                var response = model switch
                {
                    "manager-model" when isProgressRequest => ProgressResponse(participantHasRun),
                    "manager-model" when messageText.Contains(RevisionFeedback, StringComparison.Ordinal) =>
                        "Revised plan",
                    "manager-model" => "Initial plan",
                    "worker-model" => "work complete",
                    _ => throw new InvalidOperationException($"Unexpected model '{model}'."),
                };
                var responseId = $"{model}-{Guid.CreateVersion7():N}";
                var usageDetails = new
                {
                    prompt_tokens = 5,
                    completion_tokens = 3,
                    total_tokens = 8,
                };
                if (!request.TryGetProperty("stream", out var stream) || !stream.GetBoolean())
                {
                    context.Response.ContentType = "application/json";
                    await context.Response.WriteAsJsonAsync(
                        new
                        {
                            id = responseId,
                            @object = "chat.completion",
                            created = 1,
                            model,
                            choices = new[]
                            {
                                new
                                {
                                    index = 0,
                                    message = new { role = "assistant", content = response },
                                    finish_reason = "stop",
                                },
                            },
                            usage = usageDetails,
                        },
                        context.RequestAborted
                    );
                    return;
                }
                var content = JsonSerializer.Serialize(
                    new
                    {
                        id = responseId,
                        @object = "chat.completion.chunk",
                        created = 1,
                        model,
                        choices = new[]
                        {
                            new
                            {
                                index = 0,
                                finish_reason = (string?)null,
                                delta = new { role = "assistant", content = response },
                            },
                        },
                    }
                );
                var finish = JsonSerializer.Serialize(
                    new
                    {
                        id = responseId,
                        @object = "chat.completion.chunk",
                        created = 1,
                        model,
                        choices = new[]
                        {
                            new
                            {
                                index = 0,
                                finish_reason = "stop",
                                delta = new { },
                            },
                        },
                    }
                );
                var usage = JsonSerializer.Serialize(
                    new
                    {
                        id = responseId,
                        @object = "chat.completion.chunk",
                        created = 1,
                        model,
                        choices = Array.Empty<object>(),
                        usage = usageDetails,
                    }
                );
                context.Response.ContentType = "text/event-stream";
                await context.Response.WriteAsync(
                    $"data: {content}\n\ndata: {finish}\n\ndata: {usage}\n\ndata: [DONE]\n\n",
                    context.RequestAborted
                );
            }
        );
        await app.StartAsync(cancellationToken);
        return new MagenticModelServer(app, requests);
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

    private static string ProgressResponse(bool participantHasRun) =>
        participantHasRun
            ? """
                {"is_request_satisfied":{"answer":true,"reason":"The participant work determines completion."},"is_in_loop":{"answer":false,"reason":"No loop was detected."},"is_progress_being_made":{"answer":true,"reason":"The workflow is progressing."},"next_speaker":{"answer":"Worker A","reason":"Select the team worker."},"instruction_or_question":{"answer":"Perform the assigned work.","reason":"The task needs participant work."}}
                """
            : """
                {"is_request_satisfied":{"answer":false,"reason":"The participant work determines completion."},"is_in_loop":{"answer":false,"reason":"No loop was detected."},"is_progress_being_made":{"answer":true,"reason":"The workflow is progressing."},"next_speaker":{"answer":"Worker A","reason":"Select the team worker."},"instruction_or_question":{"answer":"Perform the assigned work.","reason":"The task needs participant work."}}
                """;

    private static bool HasText(AgwMessage message, string expected) =>
        message
            .Contents.OfType<AgwTextContent>()
            .Any(content => content.Content?.Contains(expected, StringComparison.Ordinal) == true);

    private sealed class MagenticModelServer(
        WebApplication app,
        ConcurrentDictionary<string, ConcurrentQueue<JsonElement>> requests
    ) : IAsyncDisposable
    {
        public string Endpoint => app.Urls.Single();

        public IReadOnlyList<JsonElement> Requests(string model) => requests.GetValueOrDefault(model)?.ToArray() ?? [];

        public ValueTask DisposeAsync() => app.DisposeAsync();
    }

    [Fact]
    public async Task MagenticBlock_PlanReviewCanReviseThenApproveBeforeRunningParticipant()
    {
        using var executionScope = ExecutionTestScopes
            .Scope(ExecutionTestScopes.Context(runtimeType: AgentRuntimeType.Agentflow))
            .Push();

        var managerClient = new ScriptedManagerChatClient();
        var participantClient = new ScriptedChatClient(_ => "work complete");
        managerClient.ParticipantHasRun = () => participantClient.Calls > 0;
        var flow = new Agentflow { Id = Guid.CreateVersion7(), Name = "magentic-review" };
        var magentic = new AgentflowNode
        {
            NodeId = "team",
            Kind = AgentflowNodeKind.MagenticBlock,
            Name = "Team",
            ConfigJson = AgentflowDefinitionJson.WriteOptions(
                new MagenticBlockOptions(5, 2, 2, true, Guid.CreateVersion7(), "Coordinate the team.")
            ),
        };
        var output = new AgentflowNode { NodeId = "output", Kind = AgentflowNodeKind.Output };
        var member = new AgentflowBlockMember
        {
            NodeId = "team",
            MemberId = "worker",
            Kind = AgentflowNodeKind.Agent,
            Name = "Worker",
            SortOrder = 0,
        };
        var compilation = new AgentflowWorkflowCompiler(NullLogger<AgentflowWorkflowCompiler>.Instance).Compile(
            flow,
            1,
            [magentic, output],
            [
                new AgentflowEdge
                {
                    EdgeId = "team-output",
                    SourceNodeId = "team",
                    TargetNodeId = "output",
                },
            ],
            [member],
            new Dictionary<string, AIAgent>
            {
                ["team.worker"] = CreateAgent("team.worker", "Worker", participantClient),
            },
            sessionScope: null,
            magenticManagerAgents: new Dictionary<string, AIAgent>
            {
                ["team"] = CreateAgent("team.manager", "Manager", managerClient),
            }
        );
        Assert.NotNull(compilation);

        var requests = new List<MagenticPlanReviewRequest>();
        var outputs = new List<ChatMessage>();
        var observedEvents = new List<string>();
        var token = TestContext.Current.CancellationToken;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(10));
        await using var run = await InProcessExecution.RunStreamingAsync(
            compilation.Workflow,
            new List<ChatMessage> { new(ChatRole.User, "Complete the task in the requested output format.") },
            cancellationToken: token
        );
        try
        {
            var sent = await run.TrySendMessageAsync(new TurnToken(emitEvents: true))
                .AsTask()
                .WaitAsync(TimeSpan.FromSeconds(5));
            Assert.True(sent);
        }
        catch (TimeoutException)
        {
            Assert.Fail(
                $"Starting the workflow timed out; manager calls: {managerClient.Calls.Count}, participant calls: {participantClient.Calls}."
            );
        }

        try
        {
            await foreach (var evt in run.WatchStreamAsync(timeout.Token))
            {
                observedEvents.Add(evt.GetType().Name);
                if (evt is RequestInfoEvent info)
                {
                    observedEvents[^1] += $"({info.Request.Data.GetType().FullName})";
                }

                if (evt is WorkflowErrorEvent { Exception: { } exception })
                {
                    throw exception;
                }

                Assert.IsNotType<WorkflowErrorEvent>(evt);
                if (evt is RequestInfoEvent request)
                {
                    Assert.True(request.Request.TryGetDataAs<FunctionCallContent>(out var call));
                    var functionCall = Assert.IsType<FunctionCallContent>(call);
                    Assert.Equal(AgentflowRequestOrigin.PlanReviewPort, functionCall.Name);
                    Assert.Equal(
                        new AgentflowRequestOrigin("team", AgentflowRequestOrigin.PlanReviewPort),
                        AgentflowRequestOrigin.Read(functionCall)
                    );
                    var planReview = AgentflowRequestOrigin.GetPayload<MagenticPlanReviewRequest>(functionCall);
                    requests.Add(planReview);
                    if (requests.Count == 1)
                    {
                        Assert.Equal("Initial plan", planReview.Plan.Text);
                        Assert.Equal(0, participantClient.Calls);
                    }
                    else if (requests.Count == 2)
                    {
                        Assert.Equal("Revised plan", planReview.Plan.Text);
                        Assert.Equal(0, participantClient.Calls);
                    }

                    var response = requests.Count == 1 ? planReview.Revise(RevisionFeedback) : planReview.Approve();
                    await run.SendResponseAsync(
                        request.Request.CreateResponse(new FunctionResultContent(functionCall.CallId, response))
                    );
                }

                if (evt is WorkflowOutputEvent { Data: IEnumerable<ChatMessage> messages })
                {
                    outputs.AddRange(messages);
                }
            }
        }
        catch (OperationCanceledException) when (timeout.IsCancellationRequested && !token.IsCancellationRequested)
        {
            Assert.Fail($"The Magentic workflow timed out after events: {string.Join(", ", observedEvents)}.");
        }

        Assert.Equal(2, requests.Count);
        Assert.True(
            participantClient.Calls > 0,
            $"Expected the worker to run after approval. Events: {string.Join(", ", observedEvents)}. Manager calls: {managerClient.Calls.Count}."
        );
        Assert.Contains(
            managerClient.Calls.SelectMany(call => call),
            message => message.Text?.Contains(RevisionFeedback, StringComparison.Ordinal) == true
        );
        Assert.Contains(outputs, message => message.Text?.Contains("work complete", StringComparison.Ordinal) == true);
    }

    private static AIAgent CreateAgent(string id, string name, IChatClient client) =>
        new ChatClientAgent(
            client,
            new ChatClientAgentOptions
            {
                Id = id,
                Name = name,
                UseProvidedChatClientAsIs = true,
            }
        );

    private sealed class ScriptedManagerChatClient : IChatClient
    {
        private int _planCalls;

        public List<List<ChatMessage>> Calls { get; } = [];

        public Func<bool>? ParticipantHasRun { get; set; }

        public void Dispose() { }

        public object? GetService(Type serviceType, object? serviceKey = null) =>
            serviceType.IsInstanceOfType(this) ? this : null;

        public Task<ChatResponse> GetResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            CancellationToken cancellationToken = default
        ) => Task.FromResult(new ChatResponse(Respond(messages, options)));

        public async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken = default
        )
        {
            await Task.Yield();
            var response = Respond(messages, options);
            yield return new ChatResponseUpdate(response.Role, response.Contents);
        }

        private ChatMessage Respond(IEnumerable<ChatMessage> messages, ChatOptions? options)
        {
            var input = messages.Select(message => message.Clone()).ToList();
            Calls.Add(input);
            if (
                options?.ResponseFormat is ChatResponseFormatJson
                || input.Any(message =>
                    message.Text?.Contains("is_request_satisfied", StringComparison.Ordinal) == true
                )
            )
            {
                var isSatisfied = ParticipantHasRun?.Invoke() == true;
                var progress = isSatisfied
                    ? """
                        {"is_request_satisfied":{"answer":true,"reason":"The participant work determines completion."},"is_in_loop":{"answer":false,"reason":"No loop was detected."},"is_progress_being_made":{"answer":true,"reason":"The workflow is progressing."},"next_speaker":{"answer":"Worker","reason":"Select the team worker."},"instruction_or_question":{"answer":"Perform the assigned work.","reason":"The task needs participant work."}}
                        """
                    : """
                        {"is_request_satisfied":{"answer":false,"reason":"The participant work determines completion."},"is_in_loop":{"answer":false,"reason":"No loop was detected."},"is_progress_being_made":{"answer":true,"reason":"The workflow is progressing."},"next_speaker":{"answer":"Worker","reason":"Select the team worker."},"instruction_or_question":{"answer":"Perform the assigned work.","reason":"The task needs participant work."}}
                        """;
                return new ChatMessage(ChatRole.Assistant, progress);
            }

            var planCall = Interlocked.Increment(ref _planCalls);
            var plan = planCall <= 2 ? "Initial plan" : "Revised plan";
            return new ChatMessage(ChatRole.Assistant, plan);
        }
    }

    private sealed class ScriptedChatClient(Func<IEnumerable<ChatMessage>, string> response) : IChatClient
    {
        private int _calls;

        public int Calls => _calls;

        public void Dispose() { }

        public object? GetService(Type serviceType, object? serviceKey = null) =>
            serviceType.IsInstanceOfType(this) ? this : null;

        public Task<ChatResponse> GetResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            CancellationToken cancellationToken = default
        )
        {
            Interlocked.Increment(ref _calls);
            return Task.FromResult(new ChatResponse([new ChatMessage(ChatRole.Assistant, response(messages))]));
        }

        public async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken = default
        )
        {
            await Task.Yield();
            Interlocked.Increment(ref _calls);
            yield return new ChatResponseUpdate(ChatRole.Assistant, response(messages));
        }
    }
}
