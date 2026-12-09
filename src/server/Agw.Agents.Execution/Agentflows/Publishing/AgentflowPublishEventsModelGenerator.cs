using System.Text;
using System.Text.Json;
using Agw.Agents.Definitions.Domain.ValueObjects;
using Agw.Agents.Execution.Summaries;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.AI;
using OpenAI.Responses;

namespace Agw.Agents.Execution.Agentflows.Publishing;

internal sealed class AgentflowPublishEventsModelGenerator(
    ISummaryChatClientFactory chatClientFactory,
    IAgentUsageRecorder usageRecorder
)
{
    private const string UsageName = "$publish_events";

    public async Task<string> GenerateAsync(
        Guid modelProviderId,
        PublishEventsFixedFields fixedFields,
        IReadOnlyList<string> generatedFields,
        PublishEventsResponseSchema responseSchema,
        IReadOnlyList<ChatMessage> sourceMessages,
        string? instructions,
        Guid projectId,
        string contextId,
        Guid turnId,
        CancellationToken cancellationToken
    )
    {
        using var chatClient =
            await chatClientFactory.CreateAsync(modelProviderId, cancellationToken).ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.ResourceNotFound, "The selected publishEvents model is unavailable.");
        var response = await chatClient
            .GetResponseAsync(
                CreatePromptMessages(fixedFields, generatedFields, sourceMessages, instructions),
                options: new ChatOptions
                {
                    ResponseFormat = SelectResponseFormat(chatClient, generatedFields, responseSchema),
                },
                cancellationToken: cancellationToken
            )
            .ConfigureAwait(false);
        if (response.Usage is { } usage)
        {
            await usageRecorder
                .AddAsync(
                    projectId,
                    contextId,
                    UsageName,
                    turnId,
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

        return string.Concat(
                response
                    .Messages.SelectMany(message => message.Contents)
                    .OfType<TextContent>()
                    .Select(content => content.Text)
            )
            .Trim();
    }

    internal static ChatResponseFormat SelectResponseFormat(
        IChatClient chatClient,
        IReadOnlyList<string> generatedFields,
        PublishEventsResponseSchema responseSchema
    )
    {
        // OpenAI Responses 使用 JSON mode 生成任意 JSON 的 data，事件结构仍由解析器校验。
        // Use JSON mode for free-form data with OpenAI Responses and validate the event structure in the parser.
#pragma warning disable OPENAI001
        if (
            generatedFields.Contains("data", StringComparer.Ordinal)
            && chatClient.GetService<ResponsesClient>() is not null
        )
#pragma warning restore OPENAI001
            return ChatResponseFormat.Json;

        return ChatResponseFormat.ForJsonSchema(responseSchema.JsonSchema, "publish_events");
    }

    private static IReadOnlyList<ChatMessage> CreatePromptMessages(
        PublishEventsFixedFields fixedFields,
        IReadOnlyList<string> generatedFields,
        IReadOnlyList<ChatMessage> sourceMessages,
        string? instructions
    )
    {
        var systemPrompt = new StringBuilder();
        if (!string.IsNullOrWhiteSpace(instructions))
        {
            systemPrompt.AppendLine(instructions.Trim());
            systemPrompt.AppendLine();
        }

        systemPrompt.AppendLine(
            $"Fixed event values for context: {JsonSerializer.Serialize(CreateFixedContext(fixedFields))}"
        );
        systemPrompt.AppendLine("Generate values consistent with the fixed event values.");
        var fields = string.Join(", ", generatedFields.Select(field => $"\"{field}\""));
        systemPrompt.AppendLine("Generate custom event values from the supplied messages.");
        systemPrompt.AppendLine("Return one JSON object with an events array containing zero to twenty objects.");
        systemPrompt.AppendLine($"Each object must contain exactly these properties: {fields}.");
        systemPrompt.AppendLine("Do not include fixed properties or any other properties.");
        if (generatedFields.Contains("type", StringComparer.Ordinal))
            systemPrompt.AppendLine("The type property must be a non-empty string.");
        if (generatedFields.Any(field => field is "scope" or "subject" or "summary" or "link"))
            systemPrompt.AppendLine("Generated scope, subject, summary, and link properties must be strings or null.");
        if (generatedFields.Contains("tags", StringComparer.Ordinal))
            systemPrompt.AppendLine("The tags property must be an array of strings or null.");
        if (generatedFields.Contains("data", StringComparer.Ordinal))
            systemPrompt.AppendLine("The data property may contain any valid JSON value.");

        var transcript = string.Join(
            Environment.NewLine,
            sourceMessages.Select(FormatMessage).Where(message => message is not null)
        );
        return [new ChatMessage(ChatRole.System, systemPrompt.ToString()), new ChatMessage(ChatRole.User, transcript)];
    }

    private static JsonElement CreateFixedContext(PublishEventsFixedFields fixedFields)
    {
        var values = new Dictionary<string, object>(StringComparer.Ordinal);
        if (fixedFields.Type is { } type)
            values.Add("type", type);
        if (fixedFields.Scope is { } scope)
            values.Add("scope", scope);
        if (fixedFields.Subject is { } subject)
            values.Add("subject", subject);
        if (fixedFields.Tags is { } tags)
            values.Add("tags", tags);
        if (fixedFields.Summary is { } summary)
            values.Add("summary", summary);
        if (fixedFields.Link is { } link)
            values.Add("link", link);
        if (fixedFields.DataJson is { } dataJson)
            values.Add("data", JsonSerializer.Deserialize<JsonElement>(dataJson));
        return JsonSerializer.SerializeToElement(values);
    }

    private static string? FormatMessage(ChatMessage message)
    {
        var text = string.Concat(message.Contents.OfType<TextContent>().Select(content => content.Text)).Trim();
        if (string.IsNullOrWhiteSpace(text))
            return null;
        var label = string.IsNullOrWhiteSpace(message.AuthorName)
            ? message.Role.Value
            : $"{message.Role.Value} ({message.AuthorName})";
        return $"{label}: {text}";
    }
}
