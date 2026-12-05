using System.Text.Json;
using Agw.Agents.Execution.Agents.ExternalAgents.Codex;
using Agw.Shared.Data.Entities.Agents;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging.Abstractions;
using OpenAI.CodexSdk.AppServer;
using OpenAI.CodexSdk.AppServer.Protocol;

namespace Agw.Agents.Tests;

public sealed class CodexThreadForkLiveTests : IDisposable
{
    private readonly string _workspace = Directory
        .CreateDirectory(
            Path.Combine(AppContext.BaseDirectory, "test-data", $"codex-thread-fork-{Guid.CreateVersion7():N}")
        )
        .FullName;

    public static bool CanRunLive =>
        CodexAppServerFixture.IsAvailable && CodexLiveTestOptions.Current is { RunProviderSessionTests: true };

    [Fact(SkipUnless = nameof(CanRunLive), Skip = "Set RunProviderSessionTests in test-data/codex-live.json.")]
    public async Task CodexThreadFork_LiveProcess_ForkBeforeFirstAndThirdTurn()
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromMinutes(5));
        var settingsJson = JsonSerializer.Serialize(
            new
            {
                codexOptions = new
                {
                    codexPathOverride = CodexAppServerFixture.ExecutablePath(CodexLiveTestOptions.Current?.CodexPath),
                },
                threadOptions = new
                {
                    model = CodexLiveTestOptions.Current?.Model,
                    sandboxMode = "readOnly",
                    skipGitRepoCheck = true,
                    workingDirectory = _workspace,
                    approvalPolicy = "never",
                },
            }
        );
        var project = new Agw.Shared.Data.Entities.Projects.Project { Workspace = _workspace };
        var agentDefinition = new Agent { Name = "Codex node", Extra = settingsJson };
        var runtimeOptions = Assert.IsType<CodexAgentRuntimeOptions>(
            CodexAgentRuntimeOptionsMapper.Build(
                settingsJson,
                project,
                null,
                false,
                null,
                null,
                AgwPermissionMode.AlwaysAsk
            )
        );
        await using var client = await CodexAppServerClient.StartAsync(runtimeOptions.ClientOptions, timeout.Token);
        var agent = new CodexProviderSessionTrackingAgent(client, runtimeOptions.AgentOptions, null, false);
        var session = await agent.CreateSessionAsync(timeout.Token);
        var first = await RunAsync(
            agent,
            session,
            "Remember the code PINE-431. Reply with only STORED.",
            timeout.Token
        );
        var second = await RunAsync(
            agent,
            session,
            "Remember the code ORBIT-829. Reply with only STORED.",
            timeout.Token
        );
        var third = await RunAsync(agent, session, "Reply with only READY.", timeout.Token);
        var serialized = await agent.SerializeSessionAsync(session, cancellationToken: timeout.Token);
        var threadId = serialized.GetProperty("threadId").GetString()!;

        var interrupted = await client.TurnStartAsync(
            new TurnStartParams
            {
                ThreadId = threadId,
                Input =
                [
                    new TextUserInput
                    {
                        Text = "Write a very long numbered list, one number per line, without stopping.",
                    },
                ],
            },
            timeout.Token
        );
        await client.TurnInterruptAsync(
            new TurnInterruptParams { ThreadId = threadId, TurnId = interrupted.Turn.Id },
            timeout.Token
        );

        var fork = new CodexThreadFork("workflow/coder", NullLogger<CodexThreadFork>.Instance);
        var beforeFirst = await fork.ForkBeforeTurnAsync(agentDefinition, threadId, first.TurnId, timeout.Token);
        var beforeThird = await fork.ForkBeforeTurnAsync(agentDefinition, threadId, third.TurnId, timeout.Token);

        var firstForkResponse = await RunOnForkAsync(
            settingsJson,
            project,
            beforeFirst,
            "Reply with only FRESH.",
            timeout.Token
        );
        var thirdForkResponse = await RunOnForkAsync(
            settingsJson,
            project,
            beforeThird,
            "What are the two codes I asked you to remember? Reply with both codes.",
            timeout.Token
        );

        Assert.Contains("FRESH", firstForkResponse, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("PINE-431", thirdForkResponse, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("ORBIT-829", thirdForkResponse, StringComparison.OrdinalIgnoreCase);
        Assert.NotEqual(threadId, beforeFirst);
        Assert.NotEqual(threadId, beforeThird);
        Assert.NotEqual(beforeFirst, beforeThird);
        Assert.NotEqual(second.TurnId, third.TurnId);
    }

    private async Task<string> RunOnForkAsync(
        string settingsJson,
        Agw.Shared.Data.Entities.Projects.Project project,
        string forkThreadId,
        string prompt,
        CancellationToken cancellationToken
    )
    {
        var runtimeOptions = Assert.IsType<CodexAgentRuntimeOptions>(
            CodexAgentRuntimeOptionsMapper.Build(
                settingsJson,
                project,
                forkThreadId,
                true,
                null,
                null,
                AgwPermissionMode.AlwaysAsk
            )
        );
        await using var client = await CodexAppServerClient.StartAsync(runtimeOptions.ClientOptions, cancellationToken);
        var agent = new CodexProviderSessionTrackingAgent(
            client,
            runtimeOptions.AgentOptions,
            runtimeOptions.ProviderSessionId,
            runtimeOptions.IsResume
        );
        var session = await agent.CreateSessionAsync(cancellationToken);
        var response = await agent.RunAsync(
            [new ChatMessage(ChatRole.User, prompt)],
            session,
            cancellationToken: cancellationToken
        );
        return response.Text;
    }

    private static async Task<(string TurnId, AgentResponse Response)> RunAsync(
        AIAgent agent,
        AgentSession session,
        string prompt,
        CancellationToken cancellationToken
    )
    {
        var response = await agent.RunAsync(
            [new ChatMessage(ChatRole.User, prompt)],
            session,
            cancellationToken: cancellationToken
        );
        var turnStarted =
            response
                .Messages.SelectMany(message => message.RawRepresentation as IEnumerable<AppServerNotification> ?? [])
                .Select(notification => notification.Parameters)
                .OfType<TurnStartedNotification>()
                .FirstOrDefault()
            ?? throw new InvalidOperationException("Codex did not report turn/started.");
        return (turnStarted.Turn.Id, response);
    }

    public void Dispose() => Directory.Delete(_workspace, recursive: true);
}
