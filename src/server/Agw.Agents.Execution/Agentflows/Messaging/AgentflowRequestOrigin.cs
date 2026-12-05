using System.Text.Json;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Agents.Execution.Agentflows.Workflows;
using Agw.Shared.Exceptions;
using Microsoft.Agents.AI;
using Microsoft.Agents.AI.Workflows;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agentflows.Messaging;

internal sealed record AgentflowRequestOrigin(string NodePath, string PortId)
{
    internal const string PlanReviewPort = "RequestPlanReview";
    private const string OriginKey = "Agw.FlowRequest";

    internal static void Annotate(AgentResponseUpdate update, ExternalRequest request, string nodePath)
    {
        var portId = request.PortInfo.PortId;
        AgentflowRequestOrigin? origin;
        object? payload = null;
        if (request.TryGetDataAs<FunctionCallContent>(out var nestedCall))
        {
            origin = Read(nestedCall);
        }
        else if (portId == PlanReviewPort && request.TryGetDataAs<MagenticPlanReviewRequest>(out var plan))
        {
            origin = new AgentflowRequestOrigin(nodePath, portId);
            payload = plan;
        }
        else if (request.TryGetDataAs<List<ChatMessage>>(out var messages))
        {
            origin = new AgentflowRequestOrigin(
                AgentflowNodePathRules.Append(nodePath, AgentflowWorkflowCompiler.GetFlowRequestNodeId(portId)),
                portId
            );
            payload = messages;
        }
        else
        {
            return;
        }
        if (origin == null)
            return;

        foreach (var call in update.Contents.OfType<FunctionCallContent>())
        {
            if (Read(call) is not null)
                continue;
            // 保存实际请求数据，让存档恢复后可以直接读取。
            // Store the request payload so it can be read after checkpoint restore.
            if (payload is not null && call.Arguments is { } arguments)
                arguments["data"] = payload;
            call.AdditionalProperties ??= new AdditionalPropertiesDictionary();
            call.AdditionalProperties[OriginKey] = new AdditionalPropertiesDictionary
            {
                ["nodePath"] = origin.NodePath,
                ["portId"] = origin.PortId,
            };
        }
    }

    internal static AgentflowRequestOrigin? Read(FunctionCallContent call)
    {
        if (call.AdditionalProperties?.TryGetValue(OriginKey, out var value) != true)
            return null;
        if (
            value is AdditionalPropertiesDictionary properties
            && properties.TryGetValue("nodePath", out var nodePath)
            && nodePath is string path
            && properties.TryGetValue("portId", out var portId)
            && portId is string port
        )
            return new AgentflowRequestOrigin(path, port);
        if (
            value is JsonElement { ValueKind: JsonValueKind.Object } json
            && json.TryGetProperty("nodePath", out var jsonPath)
            && jsonPath.ValueKind == JsonValueKind.String
            && json.TryGetProperty("portId", out var jsonPort)
            && jsonPort.ValueKind == JsonValueKind.String
        )
            return new AgentflowRequestOrigin(jsonPath.GetString()!, jsonPort.GetString()!);
        return null;
    }

    internal static T GetPayload<T>(FunctionCallContent call)
        where T : class
    {
        if (call.Arguments?.TryGetValue("data", out var data) == true)
        {
            var payload = data switch
            {
                PortableValue portable => portable.As<T>(),
                T typed => typed,
                JsonElement json => json.Deserialize<T>(AIJsonUtilities.DefaultOptions),
                _ => null,
            };
            if (payload != null)
                return payload;
        }
        throw new AgwException(ErrorCodes.AgentExecutionFailed, $"Invalid payload for workflow request '{call.Name}'.");
    }
}
