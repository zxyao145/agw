using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Agw.Shared.Data.Entities.Agentflows;

public class ExecutionTraceEntityConfiguration : IEntityTypeConfiguration<ExecutionTrace>
{
    public void Configure(EntityTypeBuilder<ExecutionTrace> builder)
    {
        builder.HasKey(e => e.Id);
        builder.Property(e => e.TraceId).HasMaxLength(32);
        builder.Property(e => e.SpanId).HasMaxLength(16);
        builder.Property(e => e.ParentSpanId).HasMaxLength(16);
        builder.Property(e => e.Name).HasColumnType("text");
        builder.Property(e => e.Source).HasColumnType("text");
        builder.Property(e => e.PayloadJson).HasColumnName("payload").HasColumnType("text");
        builder.Property(e => e.LegacyContextId).HasMaxLength(64);
        builder.Property(e => e.NodeId).HasMaxLength(200);
        builder.Property(e => e.NodeName).HasMaxLength(200);
        builder.Property(e => e.NodeKind).HasConversion<string>().HasMaxLength(32);
        builder.Property(e => e.AgentName).HasMaxLength(200);
        builder.Property(e => e.Input).HasColumnType("text");
        builder.Property(e => e.Status).HasConversion<int?>();
        builder.Property(e => e.Error).HasColumnType("text");
        builder
            .Property(e => e.Extra)
            .HasConversion(ExtraJson.Converter<ExecutionTraceExtraData>())
            .HasColumnType("text")
            .IsRequired()
            .HasDefaultValueSql("'{}'");
        builder.HasIndex(e => new { e.ProjectId, e.ConversationId });
        builder.HasIndex(e => new { e.TraceId, e.SpanId }).IsUnique();
        builder.HasIndex(e => new
        {
            e.ProjectId,
            e.LegacyContextId,
            e.StartTimeUtc,
        });
        builder.HasIndex(e => new
        {
            e.AgentflowId,
            e.NodeId,
            e.StartTimeUtc,
        });
    }
}
