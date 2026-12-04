using System.ComponentModel.DataAnnotations.Schema;
using System.Text.Json.Serialization;
using Agw.Agents.Contracts.Execution;
using Agw.Shared.Data.Abstractions;
using Agw.Shared.Data.Entities.Providers;
using Agw.Shared.Tooling;
using Microsoft.EntityFrameworkCore;

namespace Agw.Shared.Data.Entities.Agents;

[Table("agent")]
[EntityTypeConfiguration(typeof(AgentConfiguration))]
public class Agent : BaseEntity, IAggregateRoot
{
    public Guid Id { get; set; }
    public string DisplayName { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public string Description { get; set; } = string.Empty;
    public bool Enable { get; set; } = true;

    /// <summary>
    /// System prompt / instructions for the agent's LLM.
    /// </summary>
    public string SystemPrompt { get; set; } = string.Empty;

    /// <summary>
    /// Model Provider ID. Required for System agents, optional for External agents.
    /// </summary>
    public Guid? ModelProviderId { get; set; }

    public bool EnableSummary { get; set; }

    public Guid? SummaryModelProviderId { get; set; }

    public AgentType Type { get; set; } = AgentType.System;

    public EngineKind ExternalAgentKind { get; set; } = EngineKind.Maf;

    /// <summary>
    /// JSON object for additional external agent settings.
    /// </summary>
    public string? Extra { get; set; }

    /// <summary>
    /// Raw user-configured JSON Schema text enforcing the agent's final response structure.
    /// <see langword="null"/> means structured output is disabled.
    /// </summary>
    public string? ResponseSchema { get; set; }

    /// <summary>
    /// <para>System Agent 的思考级别；为空时请求不携带思考参数。External Agent 始终为空。</para>
    /// <para>Thinking level of a System agent; null sends no reasoning parameters. Always null for External agents.</para>
    /// </summary>
    public AgentReasoningEffort? ReasoningEffort { get; set; }

    public List<ToolValueObject> Tools { get; set; } = [];

    public Dictionary<string, string> EnvironmentVariables { get; set; } = new();

    public ModelProviderRelation? ModelProvider { get; set; }

    [JsonIgnore]
    public AgentA2AEndpoint? A2AEndpoint { get; set; }

    public ICollection<AgentSkillRelation> AgentSkillRelations { get; set; } = new List<AgentSkillRelation>();

    public ICollection<AgentMcpServerRelation> AgentMcpToolServers { get; set; } = new List<AgentMcpServerRelation>();

    public ICollection<AgentConnectionRelation> AgentConnectionRelations { get; set; } =
        new List<AgentConnectionRelation>();
}
