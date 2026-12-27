using Agw.Agents.Execution.Commands.Abstracts;

namespace Agw.Agents.Execution.Commands.Hitl;

public sealed class AnswerAsyncQuestionCommand : AgentRunCommand
{
    public Guid ConversationId { get; init; }
    public Guid SourceTurnId { get; init; }
    public required string CardId { get; init; }
    public Guid RequestId { get; init; }
    public IReadOnlyList<string>? Answers { get; init; }
    public bool Cancelled { get; init; }
}
