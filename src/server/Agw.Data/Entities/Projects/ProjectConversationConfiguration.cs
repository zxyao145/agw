using Agw.Shared.Contracts.Conversations;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Agw.Shared.Data.Entities.Projects;

public class ProjectConversationConfiguration : IEntityTypeConfiguration<ProjectConversation>
{
    public void Configure(EntityTypeBuilder<ProjectConversation> builder)
    {
        builder.HasKey(e => e.Id);
        builder.Property(e => e.Generation).HasDefaultValue(0).IsConcurrencyToken();
        builder.Property(e => e.HistoryRevision).HasDefaultValue(0L);
        builder.Property(e => e.Kind).IsRequired().HasMaxLength(64).HasDefaultValue(ConversationKinds.Native);
        builder.Property(e => e.RelateId);
        builder.Property(e => e.ContextId).IsRequired().HasMaxLength(64);
        builder.Property(e => e.Title).IsRequired().HasMaxLength(200).HasDefaultValue("Untitled");
        builder.Property(e => e.ExtensionId).IsRequired().HasMaxLength(64).HasDefaultValue(ConversationCreators.Host);

        builder.HasIndex(e => new { e.ProjectId, e.ContextId }).IsUnique();
        builder.HasIndex(e => e.ProjectId);
        builder.HasIndex(e => e.RelateId);
        builder.HasIndex(e => e.UpdateTime);

        builder
            .HasOne(e => e.Project)
            .WithMany(project => project.Conversations)
            .HasForeignKey(e => e.ProjectId)
            .OnDelete(DeleteBehavior.Cascade);
    }
}
