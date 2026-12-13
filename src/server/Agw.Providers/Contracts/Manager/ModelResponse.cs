using System.Text.Json.Serialization;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.AI;

namespace Agw.Providers.Contracts.Manager;

public sealed class ModelResponse
{
    public required string Id { get; init; }

    public string Object => "response";

    [JsonPropertyName("created_at")]
    public DateTimeOffset? CreatedAt { get; init; }

    public string? Model { get; init; }

    public required string Status { get; init; }

    [JsonPropertyName("incomplete_details")]
    public ModelIncompleteDetails? IncompleteDetails { get; init; }

    public required IReadOnlyList<ModelOutputItem> Output { get; init; }

    public ModelResponseUsage? Usage { get; init; }

    public static ModelResponse FromChatResponse(ChatResponse response)
    {
        var reason = response.FinishReason switch
        {
            var finish when finish == ChatFinishReason.Length => "max_output_tokens",
            var finish when finish == ChatFinishReason.ContentFilter => "content_filter",
            _ => null,
        };
        var status = reason is null ? "completed" : "incomplete";
        var output = new List<ModelOutputItem>();
        foreach (var message in response.Messages)
            AppendOutput(output, message, status);

        if (output.Count == 0 && reason is null)
            throw new AgwException(ErrorCodes.AgentReturnedNoResult, "The model returned no supported output.");

        return new ModelResponse
        {
            Id = response.ResponseId ?? $"resp_{Guid.CreateVersion7():N}",
            CreatedAt = response.CreatedAt,
            Model = response.ModelId,
            Status = status,
            IncompleteDetails = reason is null ? null : new ModelIncompleteDetails(reason),
            Output = output,
            Usage = response.Usage is { } usage
                ? new ModelResponseUsage(usage.InputTokenCount, usage.OutputTokenCount, usage.TotalTokenCount)
                : null,
        };
    }

    private static void AppendOutput(List<ModelOutputItem> output, ChatMessage message, string status)
    {
        var hasText =
            message.Role == ChatRole.Assistant
            && message.Contents.OfType<TextContent>().Any(text => !string.IsNullOrWhiteSpace(text.Text));
        List<ModelOutputContent>? parts = null;
        var messageId = message.MessageId;
        foreach (var content in message.Contents)
        {
            if (hasText && content is TextContent text)
            {
                if (parts is null)
                {
                    parts = [];
                    output.Add(new ModelOutputMessage(messageId ?? $"msg_{Guid.CreateVersion7():N}", status, parts));
                    messageId = null;
                }
                parts.Add(new ModelOutputText(text.Text));
            }
            else if (content is DataContent image && IsImage(image))
            {
                output.Add(new ModelImageGenerationCall($"ig_{Guid.CreateVersion7():N}", status, image.Data));
                parts = null;
            }
            else if (content is ImageGenerationToolResultContent { Outputs: { } images } result)
            {
                string? callId = result.CallId;
                foreach (var data in images.OfType<DataContent>().Where(IsImage))
                {
                    output.Add(
                        new ModelImageGenerationCall(callId ?? $"ig_{Guid.CreateVersion7():N}", status, data.Data)
                    );
                    callId = null;
                }
                parts = null;
            }
        }
    }

    private static bool IsImage(DataContent data) => data.HasTopLevelMediaType("image") && !data.Data.IsEmpty;
}

public sealed record ModelIncompleteDetails(string Reason);

public sealed record ModelResponseUsage(
    [property: JsonPropertyName("input_tokens")] long? InputTokens,
    [property: JsonPropertyName("output_tokens")] long? OutputTokens,
    [property: JsonPropertyName("total_tokens")] long? TotalTokens
);

[JsonPolymorphic(TypeDiscriminatorPropertyName = "type")]
[JsonDerivedType(typeof(ModelOutputMessage), "message")]
[JsonDerivedType(typeof(ModelImageGenerationCall), "image_generation_call")]
public abstract record ModelOutputItem(string Id, string Status);

public sealed record ModelOutputMessage(string Id, string Status, IReadOnlyList<ModelOutputContent> Content)
    : ModelOutputItem(Id, Status)
{
    public string Role => "assistant";
}

public sealed record ModelImageGenerationCall(string Id, string Status, ReadOnlyMemory<byte> Result)
    : ModelOutputItem(Id, Status);

[JsonPolymorphic(TypeDiscriminatorPropertyName = "type")]
[JsonDerivedType(typeof(ModelOutputText), "output_text")]
public abstract record ModelOutputContent;

public sealed record ModelOutputText(string Text) : ModelOutputContent;
