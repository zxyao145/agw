using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Agw.Shared.Data.Entities.Executions;

public sealed class DurableExecutionInstanceRecordConfiguration
    : IEntityTypeConfiguration<DurableExecutionInstanceRecord>
{
    public void Configure(EntityTypeBuilder<DurableExecutionInstanceRecord> builder)
    {
        builder.HasKey(instance => instance.Id);
        builder.Property(instance => instance.AgentflowNodeId).HasMaxLength(512);
        builder.Property(instance => instance.RequestedMode).HasMaxLength(32);
        builder
            .HasIndex(instance => new
            {
                instance.TurnId,
                instance.AgentflowNodeId,
                instance.ActivationIndex,
            })
            .IsUnique();
        builder
            .HasIndex(instance => new { instance.TurnId, instance.AgentflowNodeId })
            .HasFilter("status = 0")
            .IsUnique();
    }
}
