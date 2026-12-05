using Agw.Shared.Tooling;
using Agw.Tools.ToolBlocks;
using Microsoft.Agents.AI;

namespace Agw.Tools.Impl.ToolBlocks.Mode;

public sealed class ModeToolBlock : IToolBlock
{
    internal const string PlanModeName = ModeToolBlockDefinition.PlanModeName;
    internal const string ExecuteModeName = ModeToolBlockDefinition.ExecuteModeName;

    internal const string PlanModeInstructions = $$"""
        Use Plan mode only to understand the request and prepare a decision-complete plan.
        Explore existing project data with the available read-only tools, research as needed, and ask clarifying questions when requirements or tradeoffs are unresolved.
        {{
            "Do not execute shell commands or mutate files, project memory, background tasks, Connections, "
            + "MCP resources, or any other business data."
        }}
        Todo tools may be used to organize the proposed plan.
        When the plan is decision-complete and ready for approval, the final response must consist of exactly one block in this form:
        <proposed_plan>
        Markdown plan content
        </proposed_plan>
        Do not put these tags in a code fence.
        {{
            "Do not use them for clarifying questions, interim updates, or ordinary answers, "
            + "and do not write any preamble or closing text outside the block."
        }}
        After presenting the proposed plan, wait for explicit human approval before requesting a switch to Execute mode with mode_set.
        """;

    internal const string ExecuteModeInstructions = """
        Use Execute mode to carry out the user's request autonomously with the available tools.
        For a simple question, answer directly.
        For implementation work, inspect the current state, make the requested changes, and verify the outcome.
        """;

    private const string ModeInstructions = """
        ## Agent Mode
        Available modes:
        {available_modes}

        The conversation is in Execute mode unless a system reminder says Plan mode is active.
        Follow the instructions for the current mode.
        Use mode_get when the current mode must be checked.
        mode_set requires explicit human confirmation when requested by the Agent.
        """;

    public ToolBlockDescriptor Descriptor { get; } =
        new(
            ToolBlockNames.Mode,
            "Mode",
            "Allows the agent to switch between plan and execute modes.",
            ToolBlockScope.Agent | ToolBlockScope.Project,
            [
                new("mode_set", AgwToolPermission.None, allowInPlanMode: true),
                new("mode_get", AgwToolPermission.ReadOnly, allowInPlanMode: true),
            ]
        );

    public ValueTask<ToolContribution> MaterializeAsync(
        ToolBlockDefinition definition,
        ToolMaterializationContext context,
        CancellationToken cancellationToken
    )
    {
        var contribution = new ToolContribution();
        contribution.PlanModeAllowedToolNames.UnionWith(
            Descriptor.Members.Where(static member => member.AllowInPlanMode).Select(static member => member.Name)
        );
        var provider = new AgentModeProvider(
            new AgentModeProviderOptions
            {
                DefaultMode = context.DefaultMode,
                Instructions = ModeInstructions,
                Modes =
                [
                    new AgentModeProviderOptions.AgentMode(PlanModeName, PlanModeInstructions),
                    new AgentModeProviderOptions.AgentMode(ExecuteModeName, ExecuteModeInstructions),
                ],
            }
        );
        contribution.ContextProviders.Add(provider);
        contribution.ContextProviders.Add(new ModeSetHumanInteractionProvider());
        contribution.ContextAttachmentSources.Add(new PlanModeAttachmentSource(provider));
        return ValueTask.FromResult(contribution);
    }
}
