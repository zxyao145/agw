using System.Text.Json;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.Messaging;
using Agw.Shared.Exceptions;
using Agw.Shared.Utils;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agents.Turns;

internal static class AgentUserReply
{
    public const string InputKind = "reply";

    public static UserInputRequest CreateRequest(ExecutionScope scope, string name, string remoteMessage) =>
        new(
            InputKind,
            $"{name} is waiting for your reply.",
            JsonSerializer.SerializeToElement(new { message = remoteMessage })
        )
        {
            Source = new InteractionSource
            {
                NodeId = scope.Context.Node?.NodeId ?? InteractionIdentity.StandaloneNodeId,
                NodePath = scope.Context.Node?.NodePath,
                NodeName = scope.Context.Node?.NodeName,
                ProviderScopeId = scope.Context.Node?.ProviderScopeId ?? InteractionIdentity.StandaloneNodeId,
                ExecutionId = scope.ExecutionId,
                ToolName = "agw_user_reply",
                CallId = Guid.CreateVersion7().ToString("N"),
            },
        };

    public static ChatMessage ReadAnswer(InteractionResponse response)
    {
        if (
            response is not UserInputResponse { Cancelled: false, ResponseData: { } data }
            || data.ValueKind != JsonValueKind.Object
            || !data.TryGetProperty("input", out var inputJson)
            || JsonUtil.Deserialize<AgwUserInput>(inputJson.GetRawText()) is not { } input
        )
            throw new AgwException(ErrorCodes.InvalidParam, "A reply requires input.");
        return AgwMessageUtil.CreateUserChatMessage(input);
    }
}
