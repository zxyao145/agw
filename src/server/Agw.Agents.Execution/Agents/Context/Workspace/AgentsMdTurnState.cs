using Agw.Agents.Execution.Agents.Middleware.History;
using Agw.Agents.Execution.Context;
using Agw.Shared.Exceptions;
using Agw.Shared.Utils;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agents.Context.Workspace;

internal sealed class AgentsMdTurnState
{
    private const string StateKey = "agw.agentsMd";

    public Guid TurnId { get; set; }
    public List<Document> Documents { get; init; } = [];
    public Dictionary<string, int> Calls { get; init; } = [];
    public List<string> Warnings { get; init; } = [];
    public int SentWarnings { get; set; }

    internal SemaphoreSlim Gate { get; } = new(1, 1);
    internal int ReservedTokens => Documents.Sum(item => AgentsMdContext.Estimate(item.Text));

    internal static AgentSession CurrentSession =>
        LocalHistoryCompactionScopeChatClient.GetOriginalSession(AIAgent.CurrentRunContext?.Session)
        ?? throw new AgwException(ErrorCodes.AgentExecutionFailed, "Project instructions require an Agent session.");

    internal static AgentsMdTurnState? Read(AgentSession? session) =>
        session?.StateBag.GetValue<AgentsMdTurnState>(StateKey, AIJsonUtilities.DefaultOptions);

    internal static AgentsMdTurnState GetOrCreate(AgentSession session)
    {
        var turnId = ExecutionScope.Current?.Context.TurnId ?? Guid.Empty;
        var state = Read(session);
        if (state != null && state.TurnId == turnId)
            return state;
        state = new AgentsMdTurnState { TurnId = turnId };
        session.StateBag.SetValue(StateKey, state, AIJsonUtilities.DefaultOptions);
        return state;
    }

    internal void Warn(string warning)
    {
        if (!Warnings.Contains(warning))
            Warnings.Add(warning);
    }

    internal void RecordCalls(IEnumerable<AIContent> contents, int requestDocumentCount)
    {
        foreach (var call in contents.OfType<FunctionCallContent>())
        {
            if (call.Name.StartsWith("file_access_", StringComparison.Ordinal))
                Calls[call.CallId] = requestDocumentCount;
        }
    }

    // 每轮按首次访问顺序追加，调用只记录发起请求时已经处理的文档数量。
    // An append-only list lets each call retain the exact prefix considered for its model request.
    internal async Task<int> DiscoverAsync(
        AgentsMdReader reader,
        IEnumerable<string> directories,
        CancellationToken cancellationToken
    )
    {
        await Gate.WaitAsync(cancellationToken);
        try
        {
            var required = 0;
            foreach (var directory in directories)
            {
                var index = Documents.FindIndex(item =>
                    ProjectWorkspacePaths.Comparer.Equals(item.Directory, directory)
                );
                if (index < 0)
                {
                    var text = await reader.ReadAsync(directory, this, cancellationToken);
                    index = Documents.Count;
                    Documents.Add(new Document(directory, text));
                }
                if (Documents[index].Text != null)
                    required = Math.Max(required, index + 1);
            }
            return required;
        }
        finally
        {
            Gate.Release();
        }
    }

    internal sealed record Document(string Directory, string? Text)
    {
        internal int Depth => Directory.Count(c => c == Path.DirectorySeparatorChar);
    }
}
