using System.Collections.Concurrent;
using System.Text.Json;
using Agw.Agents.Execution.Agents.ExternalAgents.Codex;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.HumanInteraction;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.HumanInteraction.InProcess;
using Agw.Shared.Exceptions;
using Agw.Shared.Utils;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging.Abstractions;
using OpenAI.CodexSdk.AppServer.Protocol.V1;

namespace Agw.Agents.Tests;

public sealed class CodexRequestUserInputBridgeTests
{
    private const string Prompt = "The agent needs your input to continue.";

    [Fact]
    public async Task HandleAsync_SecretQuestion_MasksFunctionResultAndReturnsOriginalAnswerToCodex()
    {
        const string originalAnswer = "example-value";
        const string originalNote = "example-note";
        var nativeRequest = CreateSecretQuestion();
        var turnId = Guid.CreateVersion7();
        var executionId = Guid.CreateVersion7();
        var interactionId = Guid.CreateVersion7().ToString("N");
        var source = CreateSource(executionId);
        var request = CreateInputRequest(nativeRequest, source);
        var userInput = new UserInputInteraction
        {
            InteractionId = interactionId,
            Prompt = Prompt,
            InputKind = request.InputKind,
            Payload = request.Payload,
            Source = request.Source,
        };
        var identity = InteractionIdentity.Create(
            turnId,
            executionId,
            source.NodeId!,
            0,
            1,
            nativeRequest.ItemId,
            nativeRequest.ItemId
        ) with
        {
            InteractionId = interactionId,
        };
        var response = new UserInputResponse
        {
            InteractionId = interactionId,
            Cancelled = false,
            ResponseData = JsonSerializer.SerializeToElement(
                new
                {
                    answers = new Dictionary<string, string> { ["Which token?"] = originalAnswer },
                    annotations = new Dictionary<string, object> { ["Which token?"] = new { notes = originalNote } },
                }
            ),
        };
        var snapshot = new PendingInteractionSnapshot(
            [
                new PendingInteractionEntry(
                    "batch",
                    identity,
                    userInput,
                    PendingInteractionStatus.Answered,
                    response,
                    AgwPermissionMode.FullAccess
                ),
            ],
            new Dictionary<Guid, int>()
        );
        var channel = new ResolvedHumanInteractionChannel(
            new InMemoryPendingInteractionSet(AgwPermissionMode.FullAccess, snapshot)
        );
        var maskedResults = new ConcurrentDictionary<string, ToolRequestUserInputResponse>(StringComparer.Ordinal);
        var bridge = CreateBridge();

        var answer = await bridge.HandleAsync(
            nativeRequest,
            channel,
            source,
            maskedResults,
            TestContext.Current.CancellationToken
        );
        Assert.Equal([originalAnswer, $"user_note: {originalNote}"], answer.Answers["token"].Answers);

        IList<AIContent> contents = [new FunctionResultContent(nativeRequest.ItemId, answer)];
        CodexRequestUserInputBridge.MaskResults(contents, maskedResults);
        var published = Assert.IsType<ToolRequestUserInputResponse>(
            Assert.IsType<FunctionResultContent>(Assert.Single(contents)).Result
        );
        Assert.Equal(["******", "******"], published.Answers["token"].Answers);
    }

    [Fact]
    public async Task HandleAsync_ResultOnlyChannel_ThrowsJsonRpcHandlerError()
    {
        var nativeRequest = CreateSecretQuestion();
        var source = CreateSource(Guid.CreateVersion7());
        var channel = new ResolvedHumanInteractionChannel(
            new InMemoryPendingInteractionSet(null),
            allowInteraction: false
        );

        var error = await Assert.ThrowsAsync<AgwException>(async () =>
            await CreateBridge()
                .HandleAsync(
                    nativeRequest,
                    channel,
                    source,
                    new ConcurrentDictionary<string, ToolRequestUserInputResponse>(StringComparer.Ordinal),
                    TestContext.Current.CancellationToken
                )
        );

        Assert.Equal(ErrorCodes.AgentExecutionFailed.Code, error.Code);
        Assert.Equal("request_user_input requires an active interactive channel.", error.Message);
    }

    private static ToolRequestUserInputParams CreateSecretQuestion() =>
        JsonSerializer.Deserialize<ToolRequestUserInputParams>(
            """
            {
              "itemId": "request-1", "turnId": "turn-1", "threadId": "thread-1", "isBlocking": true,
              "questions": [{ "id": "token", "header": "Token", "question": "Which token?",
                "isSecret": true, "isOther": true,
                "options": [{ "label": "First", "description": "First token" }, { "label": "Second", "description": "Second token" }]
              }]
            }
            """,
            WebJsonOptions.Default
        )!;

    private static UserInputRequest CreateInputRequest(
        ToolRequestUserInputParams nativeRequest,
        InteractionSource source
    ) =>
        new(
            "questions",
            Prompt,
            JsonSerializer.SerializeToElement(
                new
                {
                    questions = new[]
                    {
                        new
                        {
                            id = "token",
                            header = "Token",
                            question = "Which token?",
                            options = new[]
                            {
                                new { label = "First", description = "First token" },
                                new { label = "Second", description = "Second token" },
                            },
                            multiSelect = false,
                            allowOther = true,
                            secret = true,
                        },
                    },
                },
                WebJsonOptions.Default
            )
        )
        {
            Source = source with { ToolName = "request_user_input", CallId = nativeRequest.ItemId },
        };

    private static InteractionSource CreateSource(Guid executionId) =>
        new()
        {
            NodeId = "node-1",
            NodePath = "flow/node-1",
            NodeName = "Codex node",
            ProviderScopeId = "flow/node-1",
            ExecutionId = executionId,
        };

    private static CodexRequestUserInputBridge CreateBridge() =>
        new(
            new HumanInteractionContextAccessor(new AgentExecutionContextAccessor()),
            NullLogger.Instance,
            allowInteraction: true
        );
}
