using System.Text;
using System.Text.Json;
using Agw.Agents.Execution.Agentflows.Messaging;
using Agw.Agents.Execution.Context;
using Agw.Shared.Tooling;
using Agw.Shared.Utils;
using Agw.Tools.Impl.Tools.Basic;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Summaries;

public sealed class AgentTurnSummaryService : IAgentTurnSummaryService, IAgentStructuredResultService
{
    internal const string FailureText = "Summary generation failed.";
    private const string SummaryAgentName = "$summary";

    private const string DefaultInstructions =
        "You summarize one completed agent turn. Use the same language as the user's input when identifiable. "
        + "Concisely capture the user's request, the agent's answer or actions, the outcome, and any unresolved items. "
        + "Return only the summary text. Use Markdown when it improves readability. Plain text is also acceptable. "
        + "Do not return JSON, XML, wrapper objects, or transport metadata.";

    private readonly ISummaryChatClientFactory _chatClientFactory;
    private readonly IConversationHistoryWriter _conversationHistoryWriter;
    private readonly IAgentUsageRecorder _usageRecorder;
    private readonly ILogger<AgentTurnSummaryService> _logger;
    private readonly TimeProvider _timeProvider;

    public AgentTurnSummaryService(
        ISummaryChatClientFactory chatClientFactory,
        IConversationHistoryWriter conversationHistoryWriter,
        IAgentUsageRecorder usageRecorder,
        ILogger<AgentTurnSummaryService> logger,
        TimeProvider? timeProvider = null
    )
    {
        _chatClientFactory = chatClientFactory;
        _conversationHistoryWriter = conversationHistoryWriter;
        _usageRecorder = usageRecorder;
        _logger = logger;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public async Task<ChatMessage> CreateResultAsync(
        Guid modelProviderId,
        IReadOnlyList<ChatMessage> sourceMessages,
        Guid projectId,
        string contextId,
        string? customInstructions,
        CancellationToken cancellationToken = default
    )
    {
        string resultText;
        try
        {
            using var chatClient = await _chatClientFactory
                .CreateAsync(modelProviderId, cancellationToken)
                .ConfigureAwait(false);
            if (chatClient == null)
            {
                resultText = FailureText;
            }
            else
            {
                var response = await chatClient
                    .GetResponseAsync(
                        CreatePromptMessages(sourceMessages, customInstructions),
                        cancellationToken: cancellationToken
                    )
                    .ConfigureAwait(false);
                if (response.Usage != null)
                {
                    await RecordUsageAsync(projectId, contextId, response.Usage, cancellationToken)
                        .ConfigureAwait(false);
                }

                resultText = ExtractText(response);
                if (string.IsNullOrWhiteSpace(resultText))
                {
                    resultText = FailureText;
                }
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception exception)
        {
            _logger.LogError(
                exception,
                "Failed to generate summary for project {ProjectId} and context {ContextId}.",
                projectId,
                contextId
            );
            resultText = FailureText;
        }

        var result = CreateResultMessage(resultText, createdAt: _timeProvider.GetUtcNow());
        await _conversationHistoryWriter
            .AppendAsync(projectId, contextId, [result], cancellationToken)
            .ConfigureAwait(false);
        return result;
    }

    public async Task<ChatMessage> CreateStructuredResultAsync(
        string finalText,
        Guid projectId,
        string contextId,
        CancellationToken cancellationToken = default
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        var json = AgentTurnResultText.NormalizeJson(finalText);
        var result = CreateResultMessage(json, ResultFormat.Json, _timeProvider.GetUtcNow());
        await _conversationHistoryWriter
            .AppendAsync(projectId, contextId, [result], cancellationToken)
            .ConfigureAwait(false);
        return result;
    }

    internal static ChatMessage CreateResultMessage(
        string text,
        ResultFormat resultFormat = ResultFormat.Markdown,
        DateTimeOffset? createdAt = null
    )
    {
        var additionalProperties = new AdditionalPropertiesDictionary
        {
            [AgwMessageClassifier.TypeKey] = AgwMessageClassifier.ResultType,
            [MessageTimestampMetadata.CreatedAtKey] = createdAt ?? TimeProvider.System.GetUtcNow(),
            [AgwMessageClassifier.ResultFormatKey] = JsonSerializer.SerializeToElement(resultFormat).GetString()!,
        };
        if (ExecutionScope.Current?.Context.Node is { } node)
        {
            if (!string.IsNullOrWhiteSpace(node.NodeName))
                additionalProperties["nodeName"] = node.NodeName.Trim();
            additionalProperties[AgwMessageClassifier.NodeIdKey] = node.NodeId;
            additionalProperties[AgwMessageClassifier.NodePathKey] = node.NodePath ?? node.NodeId;
        }

        return new ChatMessage(ChatRole.Assistant, [new TextContent(text)])
        {
            MessageId = Guid.CreateVersion7().ToString(),
            AuthorName = Constants.DefaultAgentAuthor,
            AdditionalProperties = additionalProperties,
        };
    }

    private static IReadOnlyList<ChatMessage> CreatePromptMessages(
        IReadOnlyList<ChatMessage> sourceMessages,
        string? customInstructions
    )
    {
        var instructions = string.IsNullOrWhiteSpace(customInstructions)
            ? DefaultInstructions
            : $"{DefaultInstructions}{Environment.NewLine}{Environment.NewLine}Additional requirements:{Environment.NewLine}{customInstructions.Trim()}";
        return
        [
            new ChatMessage(ChatRole.System, instructions),
            new ChatMessage(ChatRole.User, FormatTranscript(sourceMessages)),
        ];
    }

    private static string FormatTranscript(IReadOnlyList<ChatMessage> messages)
    {
        var transcript = new StringBuilder();
        var toolNames = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var message in messages)
        {
            if (
                !AgentflowMessageTransforms.IsNodeInput(message)
                && (
                    AgwMessageClassifier.IsControl(message)
                    || AgwMessageClassifier.IsToolMessage(
                        AgwMessageClassifier.GetMessageType(message.AdditionalProperties)
                    )
                    || ConversationHistoryMetadata.IsUserMemoryContext(message)
                )
            )
                continue;

            var label = string.IsNullOrWhiteSpace(message.AuthorName)
                ? message.Role.Value
                : $"{message.Role.Value} ({message.AuthorName})";
            foreach (var content in message.Contents)
            {
                switch (content)
                {
                    case TextContent text
                        when !string.IsNullOrWhiteSpace(text.Text)
                            && (message.Role == ChatRole.User || message.Role == ChatRole.Assistant):
                        transcript.AppendLine($"{label}: {text.Text}");
                        break;
                    case FunctionCallContent call:
                        toolNames[call.CallId] = call.Name;
                        transcript.AppendLine($"Tool call {call.Name} ({call.CallId}): {FormatValue(call.Arguments)}");
                        break;
                    case FunctionResultContent result:
                        toolNames.Remove(result.CallId, out var name);
                        transcript.AppendLine(
                            $"Tool result {name ?? "unknown"} ({result.CallId}): {FormatToolResult(name, result.Result)}"
                        );
                        break;
                }
            }
        }

        return transcript.ToString();
    }

    private static string FormatToolResult(string? name, object? value)
    {
        if (name != ToolDefinitionNames.AskUserQuestion)
            return FormatValue(value);

        var questionnaire = value switch
        {
            AskUserQuestionToolResult result => result,
            JsonElement { ValueKind: JsonValueKind.Object } json when json.TryGetProperty("questions", out _) =>
                json.Deserialize<AskUserQuestionToolResult>(WebJsonOptions.Default),
            _ => null,
        };
        if (questionnaire == null)
            return FormatValue(value);

        var questions = questionnaire
            .Questions.Select(question => new
            {
                question.Question,
                question.Header,
                question.Options,
                question.MultiSelect,
                Answer = questionnaire.Answers.GetValueOrDefault(question.Question),
                Annotation = questionnaire.Annotations?.GetValueOrDefault(question.Question),
            })
            .ToList();
        return FormatValue(
            new
            {
                questionnaire.Cancelled,
                Questions = questions,
                questionnaire.Summary,
            }
        );
    }

    private static string FormatValue(object? value) => JsonUtil.Serialize(value);

    private static string ExtractText(ChatResponse response) =>
        string.Concat(
                response
                    .Messages.SelectMany(message => message.Contents)
                    .OfType<TextContent>()
                    .Select(content => content.Text)
            )
            .Trim();

    private async Task RecordUsageAsync(
        Guid projectId,
        string contextId,
        UsageDetails usage,
        CancellationToken cancellationToken
    )
    {
        try
        {
            await _usageRecorder
                .AddAsync(
                    projectId,
                    contextId,
                    SummaryAgentName,
                    ExecutionScope.Current?.Context.TurnId,
                    new ProjectContextUsage
                    {
                        InputTokenCount = usage.InputTokenCount ?? 0,
                        OutputTokenCount = usage.OutputTokenCount ?? 0,
                        TotalTokenCount = usage.TotalTokenCount ?? 0,
                        CachedInputTokenCount = usage.CachedInputTokenCount ?? 0,
                        ReasoningTokenCount = usage.ReasoningTokenCount ?? 0,
                    },
                    cancellationToken
                )
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception exception)
        {
            _logger.LogError(
                exception,
                "Failed to record summary usage for project {ProjectId} and context {ContextId}.",
                projectId,
                contextId
            );
        }
    }
}
