using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Execution.HumanInteraction.Application;

internal sealed class InteractionRequestRegistry : IInteractionRequestRegistry
{
    private readonly ConcurrentDictionary<
        (Guid ExecutionId, string ScopeId, string ProviderId),
        UserInputInteraction
    > _requests = new();

    public InteractionRequestRegistry(IEnumerable<UserInputInteraction>? requests = null)
    {
        foreach (var request in requests ?? [])
        {
            if (
                (request.Source.ProviderScopeId ?? request.Source.NodeId) is not { } scope
                || request.Source.ProviderRequestId is not { } id
                || request.Source.ExecutionId is not { } executionId
                || !_requests.TryAdd((executionId, scope, id), request)
            )
                throw new AgwException(
                    ErrorCodes.DurableExecutionConflict,
                    "The saved interaction catalog is invalid."
                );
        }
    }

    public UserInputInteraction Register(string providerRequestId, UserInputRequest request)
    {
        var source = request.Source with
        {
            NodeId = request.Source.NodeId ?? "standalone",
            ProviderRequestId = providerRequestId,
        };
        var executionId =
            source.ExecutionId
            ?? throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                "The interaction has no execution identity."
            );
        var scopeId = source.ProviderScopeId ?? source.NodeId!;
        var saved = _requests.GetOrAdd(
            (executionId, scopeId, providerRequestId),
            _ => new UserInputInteraction
            {
                InteractionId = InteractionIdentity.ForProviderRequest(executionId, scopeId, providerRequestId),
                Source = source,
                Prompt = request.Prompt,
                InputKind = request.InputKind,
                Payload = request.Payload.Clone(),
                Arguments = request.Arguments?.Clone(),
            }
        );
        if (
            saved.Source != source
            || saved.Prompt != request.Prompt
            || saved.InputKind != request.InputKind
            || !JsonNode.DeepEquals(
                JsonNode.Parse(saved.Payload.GetRawText()),
                JsonNode.Parse(request.Payload.GetRawText())
            )
            || !JsonEquals(saved.Arguments, request.Arguments)
        )
            throw new AgwException(
                ErrorCodes.DurableExecutionConflict,
                "The SDK reused an interaction identity for different input."
            );
        return saved;
    }

    public UserInputInteraction? Find(Guid executionId, string scopeId, string providerRequestId) =>
        _requests.GetValueOrDefault((executionId, scopeId, providerRequestId));

    private static bool JsonEquals(JsonElement? left, JsonElement? right) =>
        left.HasValue == right.HasValue
        && (
            !left.HasValue
            || JsonNode.DeepEquals(JsonNode.Parse(left.Value.GetRawText()), JsonNode.Parse(right!.Value.GetRawText()))
        );

    public IReadOnlyList<UserInputInteraction> Snapshot() =>
        _requests.Values.OrderBy(item => item.InteractionId, StringComparer.Ordinal).ToArray();
}
