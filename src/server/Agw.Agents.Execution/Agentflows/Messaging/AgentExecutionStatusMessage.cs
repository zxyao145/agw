using System.Text.Json;
using Agw.Agents.Execution.Context;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agentflows.Messaging;

internal static class AgentExecutionStatusMessage
{
    public const string ExecutionIdKey = "executionId";
    public const string InteractionIdsKey = "interactionIds";
    public const string ResultOnlyHidden = "Agw.ResultOnlyHidden";

    public static void Attribute(AdditionalPropertiesDictionary properties, AgentflowNodeExecution node)
    {
        properties[ExecutionIdKey] = node.ExecutionId.ToString("D");
        properties["nodeId"] = node.NodeId;
        properties["nodePath"] = node.NodePath;
        properties["nodeName"] = node.NodeName;
    }

    public static AgwMessage Create(ExecutionScope scope, string status, IReadOnlyList<string> interactions)
    {
        var node = scope.Context.Node!;
        var properties = new AdditionalPropertiesDictionary
        {
            ["type"] = AgwMessageTypes.AgentExecutionStatus,
            ["status"] = status,
            ["activationIndex"] = node.ActivationIndex,
            ["agentId"] = scope.Context.AgentId?.ToString("D"),
            ["steerable"] = scope.Steers != null,
            ["permissionMode"] = scope.Context.PermissionMode is { } permissionMode
                ? JsonNamingPolicy.CamelCase.ConvertName(permissionMode.ToString())
                : null,
            [InteractionIdsKey] = interactions,
        };
        Attribute(properties, node);
        return new AgwMessage(
            Guid.CreateVersion7().ToString("N"),
            Constants.DefaultAgentAuthor,
            AiRole.System,
            [],
            properties
        );
    }

    public static bool IsHidden(ChatMessage message) =>
        message.AdditionalProperties?.GetValueOrDefault(ResultOnlyHidden)
            is true
                or JsonElement { ValueKind: JsonValueKind.True };
}
