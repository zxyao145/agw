using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Contracts;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Definitions.ConfigurationTransfer;

public static class AgentConfigurationTransferFlow
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        AllowOutOfOrderMetadataProperties = true,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase, allowIntegerValues: false) },
    };

    private static readonly string[] NodeOptions =
    [
        "humanPrompt",
        "choices",
        "allowResponseText",
        "checkpointName",
        "enableSummary",
        "summaryModelProviderId",
        "fixedFields",
        "generatedFields",
        "modelProviderId",
        "handoffInstructions",
        "enableReturnToPrevious",
        "autonomous",
        "autonomousTurnLimit",
        "continuationPrompt",
        "maxRounds",
        "maxStalls",
        "maxResets",
        "requirePlanSignoff",
        "managerModelProviderId",
        "managerInstructions",
    ];

    public static JsonObject Export(AgentflowDefinition definition)
    {
        var dto = AgentflowDefinitionMapper.ToDto(
            definition with
            {
                Nodes = definition.Nodes.OrderBy(node => node.NodeId, StringComparer.Ordinal).ToArray(),
                Edges = definition.Edges.OrderBy(edge => edge.EdgeId, StringComparer.Ordinal).ToArray(),
                Members = definition
                    .Members.OrderBy(member => member.NodeId, StringComparer.Ordinal)
                    .ThenBy(member => member.SortOrder)
                    .ThenBy(member => member.MemberId, StringComparer.Ordinal)
                    .ToArray(),
            }
        );
        var result = JsonSerializer.SerializeToNode(dto, Options)!.AsObject();
        foreach (var node in result["nodes"]!.AsArray().Select(value => value!.AsObject()))
        {
            MoveReference(node, "relateId", NodeReference(node));
            var options = new JsonObject();
            foreach (var field in NodeOptions)
            {
                if (node.Remove(field, out var value))
                {
                    options[PortableOption(field)] = value;
                }
            }
            if (options.Count > 0)
            {
                node["options"] = options;
            }
            foreach (var member in Members(node))
            {
                MoveReference(member, "relateId", NodeReference(member));
            }
        }
        return result;
    }

    public static AgentflowDefinition Import(JsonObject definition)
    {
        var dto = (JsonObject)definition.DeepClone();
        if (dto["nodes"] is not JsonArray nodes || dto["edges"] is not JsonArray)
        {
            throw InvalidDefinition();
        }
        foreach (var item in nodes)
        {
            if (item is not JsonObject node || node["position"] is not JsonObject)
            {
                throw InvalidDefinition();
            }
            var kind = TransferGraph.Text(node["kind"], "node.kind");
            if (
                node.ContainsKey("relateId")
                || node.ContainsKey("summaryModelProviderId")
                || node.ContainsKey("modelProviderId")
                || node.ContainsKey("managerModelProviderId")
            )
            {
                throw InvalidDefinition();
            }
            node["kind"] = char.ToLowerInvariant(kind[0]) + kind[1..];
            MoveReference(node, NodeReference(node), "relateId");
            if (node.Remove("options", out var options) && options is not null)
            {
                if (options is not JsonObject fields)
                {
                    throw InvalidDefinition();
                }
                foreach (var (field, value) in fields)
                {
                    if (field is "summaryModelProviderId" or "managerModelProviderId" or "modelProviderId")
                    {
                        throw InvalidDefinition();
                    }
                    var name = StoredOption(field);
                    if (!NodeOptions.Contains(name, StringComparer.Ordinal) || node.ContainsKey(name))
                    {
                        throw InvalidDefinition();
                    }
                    node[name] = value?.DeepClone();
                }
            }
            if (
                node["kind"]!.GetValue<string>()
                is "concurrentBlock"
                    or "handoffBlock"
                    or "groupChatBlock"
                    or "magenticBlock"
            )
            {
                node["members"] ??= new JsonArray();
            }
            if (node["kind"]!.GetValue<string>() == "humanGate")
            {
                node["choices"] ??= new JsonArray();
            }
            foreach (var member in Members(node))
            {
                if (member.ContainsKey("relateId"))
                {
                    throw InvalidDefinition();
                }
                MoveReference(member, NodeReference(member), "relateId");
            }
        }
        foreach (var edge in dto["edges"]!.AsArray())
        {
            if (edge is not JsonObject edgeObject)
            {
                throw InvalidDefinition();
            }
            edgeObject["conditions"] ??= new JsonArray();
        }
        try
        {
            var parsed = dto.Deserialize<AgentflowDefinitionDto>(Options) ?? throw InvalidDefinition();
            return AgentflowDefinitionMapper.ToDefinition(parsed);
        }
        catch (JsonException)
        {
            throw InvalidDefinition();
        }
    }

    private static IEnumerable<JsonObject> Members(JsonObject node) =>
        node["members"] is JsonArray members
            ? members.Select(member => member as JsonObject ?? throw InvalidDefinition())
            : [];

    private static string NodeReference(JsonObject node) =>
        TransferGraph.Text(node["kind"], "kind").ToLowerInvariant() switch
        {
            "agent" => "agentRef",
            "workflowasagent" => "agentflowRef",
            _ => "relateId",
        };

    private static string PortableOption(string field) =>
        field switch
        {
            "summaryModelProviderId" => "summaryModelProviderRef",
            "managerModelProviderId" => "managerModelProviderRef",
            "modelProviderId" => "modelProviderRef",
            _ => field,
        };

    private static string StoredOption(string field) =>
        field switch
        {
            "summaryModelProviderRef" => "summaryModelProviderId",
            "managerModelProviderRef" => "managerModelProviderId",
            "modelProviderRef" => "modelProviderId",
            _ => field,
        };

    private static void MoveReference(JsonObject source, string from, string to)
    {
        if (from == to || !source.Remove(from, out var value))
        {
            return;
        }
        if (source.ContainsKey(to))
        {
            throw InvalidDefinition();
        }
        source[to] = value;
    }

    private static AgwException InvalidDefinition() =>
        new(ErrorCodes.InvalidParam, "Invalid Agentflow transfer definition.");
}
