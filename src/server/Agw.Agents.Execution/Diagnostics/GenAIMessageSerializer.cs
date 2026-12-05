using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Diagnostics;

/// <summary>
/// 把消息序列化为 OpenTelemetry GenAI 的消息格式：[{"role": ..., "parts": [...]}]。附件只写入名称与媒体类型。
/// Serializes messages to the OpenTelemetry GenAI message format: [{"role": ..., "parts": [...]}]. Attachments keep only their name and media type.
/// </summary>
internal static class GenAIMessageSerializer
{
    private static readonly JsonWriterOptions WriterOptions = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    public static string Serialize(IEnumerable<ChatMessage> messages) =>
        Write(writer =>
        {
            foreach (var message in messages)
            {
                WriteMessage(writer, message.Role.Value, message.Contents, WritePart);
            }
        });

    public static string Serialize(AgwUserInput input) =>
        Write(writer => WriteMessage(writer, ChatRole.User.Value, input.Contents, WriteInputPart));

    /// <summary>
    /// 把一个工具参数集合或工具结果序列化为 JSON 文本。
    /// Serializes one tool argument set or tool result to JSON text.
    /// </summary>
    public static string SerializeValue(object? value)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream, WriterOptions))
        {
            WriteValue(writer, value);
        }
        return Encoding.UTF8.GetString(stream.ToArray());
    }

    private static string Write(Action<Utf8JsonWriter> writeMessages)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream, WriterOptions))
        {
            writer.WriteStartArray();
            writeMessages(writer);
            writer.WriteEndArray();
        }
        return Encoding.UTF8.GetString(stream.ToArray());
    }

    private static void WriteMessage<T>(
        Utf8JsonWriter writer,
        string role,
        IEnumerable<T> contents,
        Action<Utf8JsonWriter, T> writePart
    )
    {
        writer.WriteStartObject();
        writer.WriteString("role", role);
        writer.WriteStartArray("parts");
        foreach (var content in contents)
        {
            writePart(writer, content);
        }
        writer.WriteEndArray();
        writer.WriteEndObject();
    }

    private static void WritePart(Utf8JsonWriter writer, AIContent content)
    {
        writer.WriteStartObject();
        switch (content)
        {
            case TextContent text:
                writer.WriteString("type", "text");
                writer.WriteString("content", text.Text);
                break;
            case TextReasoningContent reasoning:
                writer.WriteString("type", "reasoning");
                writer.WriteString("content", reasoning.Text);
                break;
            case FunctionCallContent call:
                writer.WriteString("type", "tool_call");
                writer.WriteString("id", call.CallId);
                writer.WriteString("name", call.Name);
                writer.WritePropertyName("arguments");
                WriteValue(writer, call.Arguments);
                break;
            case FunctionResultContent result:
                writer.WriteString("type", "tool_call_response");
                writer.WriteString("id", result.CallId);
                writer.WritePropertyName("response");
                WriteValue(writer, result.Result);
                break;
            case DataContent data:
                WriteFile(writer, data.Name, data.MediaType);
                break;
            default:
                writer.WriteString("type", content.GetType().Name);
                break;
        }
        writer.WriteEndObject();
    }

    private static void WriteInputPart(Utf8JsonWriter writer, AgwContent content)
    {
        writer.WriteStartObject();
        switch (content)
        {
            case AgwTextContent text:
                writer.WriteString("type", "text");
                writer.WriteString("content", text.Content);
                break;
            case AgwTextReasoningContent reasoning:
                writer.WriteString("type", "reasoning");
                writer.WriteString("content", reasoning.Content);
                break;
            case AgwDataContent data:
                WriteFile(writer, data.Name, data.MediaType);
                break;
            default:
                writer.WriteString("type", content.GetType().Name);
                break;
        }
        writer.WriteEndObject();
    }

    private static void WriteFile(Utf8JsonWriter writer, string? name, string mediaType)
    {
        writer.WriteString("type", "file");
        writer.WriteString("name", name);
        writer.WriteString("media_type", mediaType);
    }

    /// <summary>
    /// 写入工具参数或结果；无法序列化时写入类型名，记录内容不能影响执行。
    /// Writes a tool argument or result; an unserializable value writes its type name, because recording must not affect execution.
    /// </summary>
    private static void WriteValue(Utf8JsonWriter writer, object? value)
    {
        if (value == null)
        {
            writer.WriteNullValue();
            return;
        }

        try
        {
            JsonSerializer.SerializeToElement(value, value.GetType(), AIJsonUtilities.DefaultOptions).WriteTo(writer);
        }
        catch (Exception exception) when (exception is JsonException or NotSupportedException)
        {
            writer.WriteStringValue($"[Unserializable: {exception.GetType().Name}]");
        }
    }
}
