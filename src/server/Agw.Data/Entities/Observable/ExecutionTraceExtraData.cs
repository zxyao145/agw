using System.Text.Json.Serialization;

namespace Agw.Shared.Data.Entities.Agentflows;

public sealed record ExecutionTraceExtraData
{
    public int AgentflowRevision { get; init; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public Guid? LegacyTaskId { get; init; }
}
