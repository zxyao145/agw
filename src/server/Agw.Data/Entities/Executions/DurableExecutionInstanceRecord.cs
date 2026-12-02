using System.ComponentModel.DataAnnotations.Schema;
using Agw.Shared.Data.Encryption;
using Microsoft.EntityFrameworkCore;

namespace Agw.Shared.Data.Entities.Executions;

public enum DurableInstanceStatus : short
{
    Open,
    Closed,
}

[Table("execution_instance")]
[EntityTypeConfiguration(typeof(DurableExecutionInstanceRecordConfiguration))]
public sealed class DurableExecutionInstanceRecord : BaseEntity
{
    public Guid Id { get; set; }

    public Guid TurnId { get; set; }

    public string AgentflowNodeId { get; set; } = string.Empty;

    public string NodePath { get; set; } = string.Empty;

    public int ActivationIndex { get; set; }

    public int SegmentIndex { get; set; }

    public DurableInstanceStatus Status { get; set; }

    public bool Steerable { get; set; }

    public string? RequestedMode { get; set; }

    [Encrypted]
    public string InputJson { get; set; } = string.Empty;

    [Encrypted]
    public string? CheckpointJson { get; set; }

    [Encrypted]
    public string? ResultJson { get; set; }
}
