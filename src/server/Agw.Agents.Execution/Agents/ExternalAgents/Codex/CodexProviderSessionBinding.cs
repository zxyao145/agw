using Agw.Agents.Execution.Context;
using Agw.Shared.Exceptions;
using Agw.Shared.Extensions;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;
using OpenAI.CodexSdk.AppServer;
using OpenAI.CodexSdk.AppServer.Protocol;

namespace Agw.Agents.Execution.Agents.ExternalAgents.Codex;

internal sealed class CodexProviderSessionBinding
{
    private readonly Func<string, CancellationToken, ValueTask>? _onProviderSessionStartedAsync;
    private readonly Func<string, Guid, CancellationToken, ValueTask>? _onProviderTurnStartedAsync;
    private readonly SemaphoreSlim _providerSessionGate = new(1, 1);
    private readonly Queue<(string ProviderTurnId, Guid ExecutionId)> _pendingProviderTurns = new();
    private bool _providerSessionSaved;
    private int _captured;

    public CodexProviderSessionBinding(
        Func<string, CancellationToken, ValueTask>? onProviderSessionStartedAsync,
        Func<string, Guid, CancellationToken, ValueTask>? onProviderTurnStartedAsync = null,
        bool hasPersistedProviderSession = false
    )
    {
        _onProviderSessionStartedAsync = onProviderSessionStartedAsync;
        _onProviderTurnStartedAsync = onProviderTurnStartedAsync;
        _captured = hasPersistedProviderSession || onProviderSessionStartedAsync == null ? 1 : 0;
        _providerSessionSaved = hasPersistedProviderSession || onProviderSessionStartedAsync == null;
    }

    public ValueTask OnResponseUpdateAsync(AgentResponseUpdate update, CancellationToken cancellationToken) =>
        OnResponseUpdateAsync(update, ExecutionScope.Current?.ExecutionId ?? Guid.Empty, cancellationToken);

    internal async ValueTask OnResponseUpdateAsync(
        AgentResponseUpdate update,
        Guid executionId,
        CancellationToken cancellationToken
    )
    {
        if (
            _onProviderTurnStartedAsync is not null
            && update.RawRepresentation
                is AppServerNotification
                {
                    Parameters: TurnStartedNotification { Turn.Id: { Length: > 0 } providerTurnId },
                }
        )
        {
            if (executionId == Guid.Empty)
                throw new AgwException(
                    ErrorCodes.ExecutionContextMissing,
                    "Codex turn started without an execution identity."
                );
            await RecordProviderTurnStartedAsync(providerTurnId, executionId, cancellationToken).ConfigureAwait(false);
        }

        if (
            _onProviderSessionStartedAsync == null
            || Volatile.Read(ref _captured) != 0
            || !TryGetSemanticThreadId(update, out var threadId)
            || Interlocked.CompareExchange(ref _captured, 1, 0) != 0
        )
        {
            return;
        }

        if (!Guid.TryParse(threadId, out var parsedThreadId) || parsedThreadId == Guid.Empty)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "The Codex app-server returned an invalid thread ID.");
        }

        await _onProviderSessionStartedAsync(parsedThreadId.Normalize(), CancellationToken.None).ConfigureAwait(false);

        if (_onProviderTurnStartedAsync == null)
        {
            return;
        }

        await _providerSessionGate.WaitAsync(CancellationToken.None).ConfigureAwait(false);
        try
        {
            while (_pendingProviderTurns.TryPeek(out var pendingTurn))
            {
                await _onProviderTurnStartedAsync(
                        pendingTurn.ProviderTurnId,
                        pendingTurn.ExecutionId,
                        CancellationToken.None
                    )
                    .ConfigureAwait(false);
                _pendingProviderTurns.Dequeue();
            }

            _providerSessionSaved = true;
        }
        finally
        {
            _providerSessionGate.Release();
        }
    }

    private async ValueTask RecordProviderTurnStartedAsync(
        string providerTurnId,
        Guid executionId,
        CancellationToken cancellationToken
    )
    {
        if (_onProviderTurnStartedAsync is not { } onProviderTurnStartedAsync)
        {
            return;
        }

        await _providerSessionGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (!_providerSessionSaved)
            {
                _pendingProviderTurns.Enqueue((providerTurnId, executionId));
                return;
            }

            await onProviderTurnStartedAsync(providerTurnId, executionId, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _providerSessionGate.Release();
        }
    }

    private static bool TryGetSemanticThreadId(AgentResponseUpdate update, out string threadId)
    {
        threadId = string.Empty;
        if (
            update.RawRepresentation is AppServerNotification notification
            && notification.ThreadId is { Length: > 0 } rawThreadId
        )
        {
            if (
                notification.Parameters
                is TurnStartedNotification
                    or ItemStartedNotification { Item: not UserMessageThreadItem }
                    or ItemCompletedNotification { Item: not UserMessageThreadItem }
            )
            {
                threadId = rawThreadId;
                return true;
            }

            if (notification.Parameters is TurnCompletedNotification { Turn.Status: TurnStatus.Completed })
            {
                threadId = rawThreadId;
                return true;
            }
        }

        if (update.Contents.Any(IsSemanticContent))
        {
            threadId = (update.RawRepresentation as AppServerNotification)?.ThreadId ?? string.Empty;
            return threadId.Length > 0;
        }

        return false;
    }

    private static bool IsSemanticContent(AIContent content) =>
        content switch
        {
            TextContent { Text.Length: > 0 } => true,
            TextReasoningContent { Text.Length: > 0 } => true,
            FunctionCallContent => true,
            FunctionResultContent => true,
            DataContent => true,
            UriContent => true,
            _ => false,
        };
}
