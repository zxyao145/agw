using System.ComponentModel.DataAnnotations.Schema;
using Agw.Shared.Data.Encryption;
using Microsoft.EntityFrameworkCore;

namespace Agw.Shared.Data.Entities.Executions;

[Table("execution_flow_model_call")]
[EntityTypeConfiguration(typeof(DurableExecutionFlowModelCallRecordConfiguration))]
public sealed class DurableExecutionFlowModelCallRecord : BaseEntity
{
    public Guid TurnId { get; set; }

    public string AgentflowNodeId { get; set; } = string.Empty;

    public int SegmentIndex { get; set; }

    public int CallIndex { get; set; }

    [Encrypted]
    public string ResponseJson { get; set; } = string.Empty;
}
