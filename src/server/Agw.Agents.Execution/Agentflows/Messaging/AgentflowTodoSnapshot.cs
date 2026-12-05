using System.Text.Json;
using System.Text.Json.Serialization;

namespace Agw.Agents.Execution.Agentflows.Messaging;

public sealed record AgentflowTodoSnapshot(long ThroughSequence, IReadOnlyList<AgentflowTodoRun> ActiveRuns);

public sealed record AgentflowTodoRun(string RunId, AgentflowTodoSource Source, IReadOnlyList<AgentflowTodoItem> Items);

public sealed record AgentflowTodoSource(string NodeId, string NodePath);

public sealed record AgentflowTodoItem(JsonElement Id, string Title, bool IsComplete)
{
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Description { get; init; }
}
