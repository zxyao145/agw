using System.ComponentModel.DataAnnotations.Schema;
using Microsoft.EntityFrameworkCore;

namespace Agw.Shared.Data.Entities.Agents;

[Table("agentflow_node_mode_request")]
[EntityTypeConfiguration(typeof(AgentflowNodeModeRequestConfiguration))]
public sealed class AgentflowNodeModeRequest : BaseEntity
{
    public Guid ProjectConversationId { get; set; }

    public string AgentflowNodeId { get; set; } = string.Empty;

    public Guid AgentflowId { get; set; }

    public string NodePath { get; set; } = string.Empty;

    public Guid AgentId { get; set; }

    public string Mode { get; set; } = string.Empty;
}
