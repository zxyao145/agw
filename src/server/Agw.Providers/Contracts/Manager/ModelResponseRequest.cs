using System.ComponentModel.DataAnnotations;
using System.Text.Json;
using System.Text.Json.Serialization;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.AI;

namespace Agw.Providers.Contracts.Manager;

public sealed class ModelResponseRequest
{
    private const string DefaultInstructions = "you are a helpful assistant";

    [JsonPropertyName("provider_id")]
    public required Guid ProviderId { get; init; }

    public required string Model { get; init; }

    public string? Instructions { get; init; }

    [JsonPropertyName("max_output_tokens")]
    [Range(1, int.MaxValue)]
    public int? MaxOutputTokens { get; init; }

    [JsonConverter(typeof(ModelInputConverter))]
    public required ModelInputMessage[] Input { get; init; }

    public IReadOnlyList<ChatMessage> ToChatMessages()
    {
        if (Input is not { Length: > 0 })
            throw new AgwException(ErrorCodes.InvalidParam, "Input must contain at least one message.");

        var messages = new List<ChatMessage>(Input.Length + 1);
        if (!string.IsNullOrWhiteSpace(Instructions))
            messages.Add(new ChatMessage(ChatRole.System, Instructions));
        else if (!Input.Any(message => message?.Role is "system" or "developer"))
            messages.Add(new ChatMessage(ChatRole.System, DefaultInstructions));

        foreach (var message in Input)
        {
            if (message?.Content is not { Length: > 0 } || message.Type is not (null or "message"))
                throw new AgwException(ErrorCodes.InvalidParam, "Each input message requires content.");

            var role = message.Role switch
            {
                "user" => ChatRole.User,
                "assistant" => ChatRole.Assistant,
                "system" or "developer" => ChatRole.System,
                _ => throw new AgwException(ErrorCodes.InvalidParam, "Unsupported message role."),
            };
            messages.Add(new ChatMessage(role, message.Content.Select(ToContent).ToList()));
        }
        return messages;
    }

    private static AIContent ToContent(ModelInputContent content) =>
        content switch
        {
            ModelInputText text when !string.IsNullOrWhiteSpace(text.Text) => new TextContent(text.Text),
            ModelInputImage image when !string.IsNullOrWhiteSpace(image.ImageUrl) => ToImage(image.ImageUrl),
            _ => throw new AgwException(ErrorCodes.InvalidParam, "A non-empty input_text or input_image is required."),
        };

    private static AIContent ToImage(string imageUrl)
    {
        if (imageUrl.StartsWith("data:", StringComparison.OrdinalIgnoreCase))
        {
            try
            {
                var image = new DataContent(imageUrl);
                if (image.HasTopLevelMediaType("image") && !image.Data.IsEmpty)
                    return image;
            }
            catch (Exception exception) when (exception is ArgumentException or FormatException)
            {
                throw new AgwException(ErrorCodes.InvalidParam, "Invalid image data URL.", exception);
            }
        }
        else if (Uri.TryCreate(imageUrl, UriKind.Absolute, out var uri) && uri.Scheme is "http" or "https")
        {
            return new UriContent(uri, "image/*");
        }

        throw new AgwException(ErrorCodes.InvalidParam, "image_url must be an HTTP(S) URL or an image data URL.");
    }
}

public sealed class ModelInputMessage
{
    public string? Type { get; init; }

    public required string Role { get; init; }

    [JsonConverter(typeof(ModelContentConverter))]
    public required ModelInputContent[] Content { get; init; }
}

[JsonPolymorphic(TypeDiscriminatorPropertyName = "type")]
[JsonDerivedType(typeof(ModelInputText), "input_text")]
[JsonDerivedType(typeof(ModelInputImage), "input_image")]
public abstract record ModelInputContent;

public sealed record ModelInputText(string Text) : ModelInputContent;

public sealed record ModelInputImage([property: JsonPropertyName("image_url")] string ImageUrl) : ModelInputContent;

// 将 Responses API 的字符串简写转换为消息或内容数组。
// Normalize the Responses API string shorthand into message or content arrays.
internal abstract class TextOrArrayConverter<T>(Func<string, T> fromText) : JsonConverter<T[]>
{
    public override T[]? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        if (reader.TokenType == JsonTokenType.String)
            return [fromText(reader.GetString()!)];

        try
        {
            return JsonSerializer.Deserialize<T[]>(ref reader, options);
        }
        catch (NotSupportedException exception) when (typeof(T) == typeof(ModelInputContent))
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Each input content part requires a type.", exception);
        }
    }

    public override void Write(Utf8JsonWriter writer, T[] value, JsonSerializerOptions options) =>
        JsonSerializer.Serialize(writer, value, options);
}

internal sealed class ModelInputConverter()
    : TextOrArrayConverter<ModelInputMessage>(text => new ModelInputMessage
    {
        Role = "user",
        Content = [new ModelInputText(text)],
    });

internal sealed class ModelContentConverter()
    : TextOrArrayConverter<ModelInputContent>(text => new ModelInputText(text));
