using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Agw.Shared.Data.Entities.Executions;

public sealed class DurableExecutionFlowModelCallRecordConfiguration
    : IEntityTypeConfiguration<DurableExecutionFlowModelCallRecord>
{
    public void Configure(EntityTypeBuilder<DurableExecutionFlowModelCallRecord> builder)
    {
        builder.HasKey(call => new
        {
            call.TurnId,
            call.AgentflowNodeId,
            call.SegmentIndex,
            call.CallIndex,
        });
        builder.Property(call => call.AgentflowNodeId).HasMaxLength(512);
    }
}
