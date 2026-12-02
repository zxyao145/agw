using System.Text.Json;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agentflows.Messaging;

internal static class AgentflowTodoMessages
{
    public const string PhaseKey = "phase";
    public const string RunIdKey = "runId";
    public const string SourceKey = "source";
    public const string ItemsKey = "items";
    public const string Started = "started";
    public const string Updated = "updated";
    public const string Ended = "ended";
    public const string Reset = "reset";

    public static AgwMessage Create(
        string phase,
        string? runId = null,
        AgentflowTodoSource? source = null,
        IReadOnlyList<AgentflowTodoItem>? items = null
    )
    {
        var properties = new AdditionalPropertiesDictionary
        {
            [AgwMessageClassifier.TypeKey] = AgwMessageTypes.AgentflowTodo,
            ["presentation"] = "control",
            [PhaseKey] = phase,
        };
        if (runId is not null)
            properties[RunIdKey] = runId;
        if (source is not null)
            properties[SourceKey] = source;
        if (items is not null)
            properties[ItemsKey] = items;

        return new AgwMessage(Guid.CreateVersion7().ToString("N"), author: null, AiRole.System, [], properties);
    }

    public static AgwMessage? CreateUpdatedFromToolSnapshot(
        ChatMessage snapshot,
        string runId,
        AgentflowTodoSource source
    ) => CreateUpdatedFromToolSnapshot(snapshot.AdditionalProperties, runId, source);

    public static AgwMessage? CreateUpdatedFromToolSnapshot(
        AdditionalPropertiesDictionary? properties,
        string runId,
        AgentflowTodoSource source
    )
    {
        if (
            !string.Equals(
                AgwMessageClassifier.GetMessageType(properties),
                AgwMessageTypes.ToolTodoSnapshot,
                StringComparison.Ordinal
            )
        )
            return null;

        if (
            properties?.TryGetValue("sidebarItems", out var sidebarItems) != true
            && properties?.TryGetValue("items", out sidebarItems) != true
        )
            return null;

        var json = JsonSerializer.Serialize(sidebarItems);
        var items = JsonSerializer.Deserialize<List<AgentflowTodoItem>>(json, JsonSerializerOptions.Web) ?? [];
        properties?.Remove("sidebarItems");
        return Create(Updated, runId, source, items);
    }
}
