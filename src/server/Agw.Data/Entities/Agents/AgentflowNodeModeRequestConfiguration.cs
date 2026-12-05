using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Agw.Shared.Data.Entities.Agents;

public sealed class AgentflowNodeModeRequestConfiguration : IEntityTypeConfiguration<AgentflowNodeModeRequest>
{
    public void Configure(EntityTypeBuilder<AgentflowNodeModeRequest> builder)
    {
        builder.HasKey(request => new { request.ProjectConversationId, request.AgentflowNodeId });
        builder.Property(request => request.AgentflowNodeId).HasMaxLength(512);
        builder.Property(request => request.Mode).HasMaxLength(32);
    }
}
