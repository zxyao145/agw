using Agw.Agents.ExternalAgents;
using Agw.Agents.ExternalAgents.Codex;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Exceptions;
using Agw.Shared.Utils;
using Microsoft.Extensions.Logging;
using OpenAI.CodexSdk.AppServer;
using OpenAI.CodexSdk.AppServer.Protocol;

namespace Agw.Agents.Execution.Agents.ExternalAgents.Codex;

internal sealed class CodexThreadFork
{
    private readonly string _nodePath;
    private readonly ILogger<CodexThreadFork> _logger;

    public CodexThreadFork(string nodePath, ILogger<CodexThreadFork> logger)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(nodePath);
        _nodePath = nodePath;
        _logger = logger;
    }

    public async Task<string> ForkBeforeTurnAsync(
        Agent agent,
        string threadId,
        string beforeTurnId,
        CancellationToken cancellationToken
    )
    {
        ArgumentNullException.ThrowIfNull(agent);
        try
        {
            var extra = string.IsNullOrWhiteSpace(agent.Extra)
                ? ExternalAgentDefaults.GetDefaultExtra(EngineKind.Codex)
                : agent.Extra;
            var settings =
                CodexAgentSettings.Deserialize(extra)
                ?? throw new AgwException(ErrorCodes.AgentExecutionFailed, "Codex settings could not be read.");
            var workingDirectory = string.IsNullOrWhiteSpace(settings.ThreadOptions.WorkingDirectory)
                ? null
                : PathUtil.ExpandTilde(settings.ThreadOptions.WorkingDirectory);
            await using var client = await CodexAppServerClient
                .StartAsync(
                    new CodexAppServerClientOptions
                    {
                        ExecutablePath = settings.CodexOptions.CodexPathOverride ?? "codex",
                        WorkingDirectory = workingDirectory,
                        Capabilities = new() { ExperimentalApi = true },
                    },
                    cancellationToken
                )
                .ConfigureAwait(false);
            var response = await client
                .ThreadForkAsync(
                    new ThreadForkParams
                    {
                        ThreadId = threadId,
                        BeforeTurnId = beforeTurnId,
                        ExcludeTurns = true,
                    },
                    cancellationToken
                )
                .ConfigureAwait(false);
            if (!Guid.TryParse(response.Thread.Id, out var forkedThreadId) || forkedThreadId == Guid.Empty)
                throw new AgwException(ErrorCodes.AgentExecutionFailed, "Codex returned an invalid forked thread ID.");
            var normalizedForkedThreadId = forkedThreadId.ToString("D");
            _logger.LogInformation(
                "Forked Codex thread {OriginalThreadId} before turn {BeforeTurnId} into thread {NewThreadId} at node {NodePath}.",
                threadId,
                beforeTurnId,
                normalizedForkedThreadId,
                _nodePath
            );
            return normalizedForkedThreadId;
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception exception)
        {
            _logger.LogError(
                exception,
                "Failed to fork Codex thread {OriginalThreadId} before turn {BeforeTurnId} at node {NodePath}.",
                threadId,
                beforeTurnId,
                _nodePath
            );
            throw new AgwException(
                ErrorCodes.AgentExecutionFailed,
                $"Codex thread fork failed at node '{_nodePath}'.",
                exception
            );
        }
    }
}
