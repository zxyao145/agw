using System.Text.Json;
using Agw.Shared.Exceptions;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Persistence.Durable;

internal sealed record DurableExecutionInstanceInput(
    IReadOnlyList<ChatMessage> Messages,
    string? Instructions,
    IReadOnlyList<HostToolDeclaration> Tools
)
{
    public long HistoryBoundary { get; init; } = -1;

    public IReadOnlyList<TurnHistoryBoundary> RestoredHistory { get; init; } = [];

    public static DurableExecutionInstanceInput Create(
        IReadOnlyList<ChatMessage> messages,
        AgentRunOptions? hostOptions
    )
    {
        var options = (hostOptions as ChatClientAgentRunOptions)?.ChatOptions;
        var tools =
            options
                ?.Tools?.Select(tool =>
                    tool is AIFunctionDeclaration declaration && tool is not AIFunction
                        ? new HostToolDeclaration(declaration.Name, declaration.Description, declaration.JsonSchema)
                        : throw new AgwException(
                            ErrorCodes.AgentExecutionFailed,
                            "An Agentflow host tool must have a function declaration."
                        )
                )
                .ToArray()
            ?? [];
        return new DurableExecutionInstanceInput(messages, options?.Instructions, tools);
    }

    public AgentRunOptions? CreateHostOptions() =>
        Instructions == null && Tools.Count == 0
            ? null
            : new ChatClientAgentRunOptions(
                new ChatOptions
                {
                    Instructions = Instructions,
                    Tools = Tools
                        .Select(tool =>
                            (AITool)AIFunctionFactory.CreateDeclaration(tool.Name, tool.Description, tool.Schema)
                        )
                        .ToList(),
                }
            );

    public bool Matches(DurableExecutionInstanceInput other) =>
        string.Equals(SerializeComparable(this), SerializeComparable(other), StringComparison.Ordinal);

    private static string SerializeComparable(DurableExecutionInstanceInput input) =>
        DurableExecutionJson.Serialize(
            new
            {
                Messages = input.Messages.Select(message => new
                {
                    message.Role,
                    message.AuthorName,
                    message.Contents,
                }),
                input.Instructions,
                input.Tools,
            }
        );
}

internal sealed record TurnHistoryBoundary(Guid TurnId, long ThroughSequence);

internal sealed record HostToolDeclaration(string Name, string Description, JsonElement Schema);
