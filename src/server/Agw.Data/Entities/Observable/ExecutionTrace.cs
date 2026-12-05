using System.ComponentModel.DataAnnotations.Schema;
using Agw.Shared.Data.Encryption;
using Microsoft.EntityFrameworkCore;

namespace Agw.Shared.Data.Entities.Agentflows;

[Table("trace")]
[EntityTypeConfiguration(typeof(ExecutionTraceEntityConfiguration))]
public class ExecutionTrace
{
    public Guid Id { get; set; }

    public DateTimeOffset StartTimeUtc { get; set; }

    public Guid ProjectId { get; set; }

    public Guid? ConversationId { get; set; }

    public Guid? TurnId { get; set; }

    public string? TraceId { get; set; }

    public string? SpanId { get; set; }

    public string? ParentSpanId { get; set; }

    public DateTimeOffset? EndTimeUtc { get; set; }

    public string? Name { get; set; }

    public string? Source { get; set; }

    public int? StatusCode { get; set; }

    [Encrypted]
    public string? PayloadJson { get; set; }

    public string? LegacyContextId { get; set; }

    public Guid? AgentflowId { get; set; }

    public ExecutionTraceExtraData Extra { get; set; } = new();

    public string? NodeId { get; set; }

    public string? NodeName { get; set; }

    public AgentflowNodeKind? NodeKind { get; set; }

    public Guid? AgentId { get; set; }

    public string? AgentName { get; set; }

    public string? Input { get; set; }

    public long? DurationMilliseconds { get; set; }

    public AgentflowNodeExecutionStatus? Status { get; set; }

    public string? Error { get; set; }
}
