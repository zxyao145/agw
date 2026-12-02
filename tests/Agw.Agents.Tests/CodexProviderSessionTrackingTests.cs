using Agw.Agents.Execution.Agents.ExternalAgents.Codex;
using Agw.Shared.Exceptions;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;
using OpenAI.CodexSdk.AppServer;
using OpenAI.CodexSdk.AppServer.Protocol;

namespace Agw.Agents.Tests;

public sealed class CodexProviderSessionTrackingTests
{
    [Fact]
    public async Task CodexProviderSessionTrackingAgent_TurnStarted_AppendsProviderTurn()
    {
        var executionId = Guid.CreateVersion7();
        string? savedTurnId = null;
        Guid savedExecutionId = Guid.Empty;
        var binding = new CodexProviderSessionBinding(
            null,
            (providerTurnId, id, _) =>
            {
                savedTurnId = providerTurnId;
                savedExecutionId = id;
                return ValueTask.CompletedTask;
            }
        );
        var update = CreateTurnStartedUpdate("provider-turn-1");

        await binding.OnResponseUpdateAsync(update, executionId, TestContext.Current.CancellationToken);

        Assert.Equal("provider-turn-1", savedTurnId);
        Assert.Equal(executionId, savedExecutionId);
    }

    [Fact]
    public async Task CodexProviderSessionTrackingAgent_ConfiguredResume_SavesSessionBeforeAppendingTurn()
    {
        var executionId = Guid.CreateVersion7();
        var providerSessionId = Guid.CreateVersion7().ToString("D");
        var events = new List<string>();
        var sessionSaveStarted = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var completeSessionSave = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var binding = new CodexProviderSessionBinding(
            async (_, _) =>
            {
                sessionSaveStarted.TrySetResult(true);
                await completeSessionSave.Task;
                events.Add("session-saved");
            },
            (providerTurnId, id, _) =>
            {
                events.Add($"turn-saved:{providerTurnId}:{id}");
                return ValueTask.CompletedTask;
            }
        );

        var saveTask = binding
            .OnResponseUpdateAsync(
                CreateTurnStartedUpdate("provider-turn-1", providerSessionId),
                executionId,
                TestContext.Current.CancellationToken
            )
            .AsTask();
        await sessionSaveStarted.Task.WaitAsync(TestContext.Current.CancellationToken);
        Assert.Empty(events);

        completeSessionSave.TrySetResult(true);
        await saveTask;

        Assert.Equal(["session-saved", $"turn-saved:provider-turn-1:{executionId}"], events);
    }

    [Fact]
    public async Task CodexProviderSessionTrackingAgent_TurnStartedWithoutExecutionIdentity_Throws()
    {
        var binding = new CodexProviderSessionBinding(null, (_, _, _) => ValueTask.CompletedTask);

        var error = await Assert.ThrowsAsync<AgwException>(async () =>
            await binding.OnResponseUpdateAsync(
                CreateTurnStartedUpdate("provider-turn-1"),
                Guid.Empty,
                TestContext.Current.CancellationToken
            )
        );

        Assert.Equal(ErrorCodes.ExecutionContextMissing.Code, error.Code);
    }

    private static AgentResponseUpdate CreateTurnStartedUpdate(string providerTurnId, string threadId = "thread-1") =>
        new()
        {
            Role = ChatRole.Assistant,
            RawRepresentation = new AppServerNotification(
                "turn/started",
                new TurnStartedNotification
                {
                    ThreadId = threadId,
                    Turn = new Turn
                    {
                        Id = providerTurnId,
                        Items = [],
                        Status = default,
                    },
                },
                threadId,
                providerTurnId
            ),
        };
}
