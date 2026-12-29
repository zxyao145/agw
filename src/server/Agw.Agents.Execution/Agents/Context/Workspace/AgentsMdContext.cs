using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Agw.Agents.Execution.Agents.Middleware.History;
using Agw.Tools.Abstractions;
using Agw.Tools.Runtime;
using Microsoft.Agents.AI;
using Microsoft.Agents.AI.Compaction;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Agents.Context.Workspace;

internal sealed class AgentsMdContext
{
    private const string Instructions = """
        Project guidance from AGENTS.md. Follow each document only for its directory and descendants
        within the same workspace. A nested workspace is independent. More specific directories take
        precedence. System instructions, user requests, permissions and approvals take priority.
        """;

    private static readonly Regex FileMention = new(
        """(?:^|\s)@(?:"(?<path>[^"\r\n]+)"|(?<path>[^\s"<>]+))""",
        RegexOptions.NonBacktracking
    );
    private readonly AgentsMdReader _reader;
    private readonly int _inputBudget;

    public AgentsMdContext(AgentsMdReader reader, int inputBudget)
    {
        _reader = reader;
        _inputBudget = inputBudget;
    }

    internal async Task DiscoverInputAsync(IEnumerable<ChatMessage> messages, CancellationToken cancellationToken)
    {
        var state = AgentsMdTurnState.GetOrCreate(AgentsMdTurnState.CurrentSession);
        if (state.Documents.Count == 0)
            await state.DiscoverAsync(_reader, _reader.ResolveDirectories("", null, true), cancellationToken);
        else
            await _reader.AuthorizeAsync(cancellationToken);

        foreach (var message in messages.Where(message => message.Role == ChatRole.User))
        {
            foreach (Match match in FileMention.Matches(message.Text))
            {
                var path = match.Groups["path"].Value;
                var directories = _reader.ResolveDirectories(path, null, directory: false, mention: true);
                await state.DiscoverAsync(_reader, directories, cancellationToken);
            }
        }
    }

    internal async ValueTask<bool> ShouldDeferAsync(
        FunctionInvocationContext context,
        CancellationToken cancellationToken
    )
    {
        var metadata = AgwToolMetadataBinding.GetMetadata(context.Function);
        if (metadata?.Source is not ("tool-block:file-access" or "tool-block:file-readonly-access"))
            return false;

        var directory = context.Function.Name is "file_access_ls" or "file_access_grep";
        var path = Argument(context, directory ? "directory" : "fileName");
        if (!directory && string.IsNullOrEmpty(path))
            return false;
        var directories = _reader.ResolveDirectories(path ?? "", Argument(context, "directoryId"), directory);
        var state = AgentsMdTurnState.GetOrCreate(AgentsMdTurnState.CurrentSession);
        var required = await state.DiscoverAsync(_reader, directories, cancellationToken);
        return metadata.RequiredPermission == AgwToolPermission.Write
            && required > state.Calls.GetValueOrDefault(context.CallContent.CallId);
    }

    private static string? Argument(FunctionInvocationContext context, string key) =>
        context.Arguments.GetValueOrDefault(key) switch
        {
            string text => text,
            JsonElement { ValueKind: JsonValueKind.String } element => element.GetString(),
            _ => null,
        };

    internal static int ReservedTokens()
    {
        var session = LocalHistoryCompactionScopeChatClient.GetOriginalSession(AIAgent.CurrentRunContext?.Session);
        return AgentsMdTurnState.Read(session)?.ReservedTokens ?? 0;
    }

    internal void PrepareRequest(AgentsMdTurnState state, List<ChatMessage> request, ChatOptions? options)
    {
        if (state.Documents.All(document => document.Text == null))
            return;

        var used = new CompactionMessageIndex([]).AddGroup(CompactionGroupKind.System, request).TokenCount;
        var available = _inputBudget - used - Estimate(options?.Instructions) - Estimate(Instructions);
        if (options?.Tools != null)
            foreach (var tool in options.Tools.OfType<AIFunction>())
                available -= Estimate(tool.Name) + Estimate(tool.Description) + Estimate(tool.JsonSchema.GetRawText());

        var sections = new List<string>();
        foreach (var document in state.Documents.Where(item => item.Text != null).OrderByDescending(item => item.Depth))
        {
            var section = $"\n\n## {_reader.Describe(document.Directory)}\n{document.Text}";
            var size = Estimate(section);
            if (size > available)
            {
                state.Warn(
                    $"Insufficient model context for '{Path.Combine(document.Directory, "AGENTS.md")}'. "
                        + "Continuing with the available instructions."
                );
                continue;
            }
            available -= size;
            sections.Add(section);
        }
        if (sections.Count > 0)
        {
            sections.Reverse();
            request.Insert(0, new ChatMessage(ChatRole.User, Instructions + string.Concat(sections)));
        }
    }

    internal static int Estimate(string? text) => text == null ? 0 : (Encoding.UTF8.GetByteCount(text) + 3) / 4;
}
