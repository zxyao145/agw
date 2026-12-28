using System.Text;
using System.Text.Json;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Execution.Messaging;

/// <summary>
/// <para>合并同一消息相邻的流式文本增量。规则与客户端 execution-core 的 appendStreamingContents 一致：同一 blockId 的文本或推理追加正文，
/// 其他内容按顺序追加，消息与内容的属性由后到的值覆盖，CreatedAt 保留先到的值。客户端收到合并结果与依次收到各个增量得到相同的状态。</para>
/// <para>Merges adjacent streaming text deltas of one message. The rules match appendStreamingContents in the client's execution-core: text or reasoning of the same blockId
/// appends its body, other content is appended in order, later message and content properties overwrite earlier ones, and CreatedAt keeps the first value.
/// A client receiving the merged message ends in the same state as receiving each delta in turn.</para>
/// </summary>
internal sealed class StreamingMessageMerger
{
    private const string BlockIdKey = "blockId";
    private const string ProducerScopeIdKey = "producerScopeId";
    private const string AgentflowInputKey = "agentflowInput";
    private const int DirectAppendLimit = 32;
    private AgwMessage _message;
    private Dictionary<AgwContent, StringBuilder>? _text;

    public StreamingMessageMerger(AgwMessage message)
    {
        _message = message with
        {
            Contents = message.Contents.ConvertAll(CopyContent),
            AdditionalProperties = CopyProperties(message.AdditionalProperties),
        };
    }

    /// <summary>
    /// <para>可以合并的消息：没有消息类型、不是 Result 或 Agentflow 输入快照，内容全部是带正文的文本或推理。</para>
    /// <para>A mergeable message: no message type, not a Result or an Agentflow input snapshot, and every content is text or reasoning with a body.</para>
    /// </summary>
    public static bool CanMerge(AgwMessage message) =>
        !string.IsNullOrEmpty(message.MessageId)
        && message.Contents.Count > 0
        && AgwMessageClassifier.GetMessageType(message) == null
        && !IsTrue(message.AdditionalProperties, AgentflowInputKey)
        && !AgwMessageClassifier.IsResult(message)
        && message.Contents.TrueForAll(static content =>
            content is AgwTextContent { Content: not null } or AgwTextReasoningContent { Content: not null }
        );

    /// <summary>
    /// <para>incoming 可以并入 pending：两者都可合并，且属于同一生产者的同一消息。</para>
    /// <para>Whether incoming can merge into pending: both are mergeable and belong to the same message of the same producer.</para>
    /// </summary>
    public static bool CanMerge(AgwMessage pending, AgwMessage incoming) =>
        CanMerge(incoming)
        && string.Equals(pending.MessageId, incoming.MessageId, StringComparison.Ordinal)
        && pending.Role == incoming.Role
        && string.Equals(pending.Author, incoming.Author, StringComparison.Ordinal)
        && string.Equals(
            ReadString(pending.AdditionalProperties, ProducerScopeIdKey),
            ReadString(incoming.AdditionalProperties, ProducerScopeIdKey),
            StringComparison.Ordinal
        );

    public bool TryMerge(AgwMessage incoming)
    {
        if (!CanMerge(_message, incoming))
            return false;
        Merge(incoming);
        return true;
    }

    /// <summary>
    /// 合并已经通过 CanMerge 检查的增量。每个内容块在读取时生成完整文本。
    /// Merges a delta already checked by CanMerge. Each block materializes its text on read.
    /// </summary>
    public void Merge(AgwMessage incoming)
    {
        var pending = _message;
        foreach (var content in incoming.Contents)
        {
            var blockId = ReadString(content.AdditionalProperties, BlockIdKey);
            var previous = FindBlock(pending.Contents, blockId);
            if (previous != null && TryAppendText(previous, content))
            {
                if (content.AdditionalProperties != null)
                    previous.AdditionalProperties = Overlay(
                        previous.AdditionalProperties,
                        content.AdditionalProperties
                    );
                continue;
            }

            pending.Contents.Add(CopyContent(content));
        }

        var properties = pending.AdditionalProperties;
        if (incoming.AdditionalProperties != null)
            properties = Overlay(properties, incoming.AdditionalProperties);
        var createdAt = pending.CreatedAt ?? incoming.CreatedAt;
        if (!ReferenceEquals(properties, pending.AdditionalProperties) || createdAt != pending.CreatedAt)
            _message = pending with { AdditionalProperties = properties, CreatedAt = createdAt };
    }

    private static AgwContent? FindBlock(List<AgwContent> contents, string? blockId)
    {
        if (blockId == null)
            return ReadString(contents[^1].AdditionalProperties, BlockIdKey) == null ? contents[^1] : null;
        foreach (var content in contents)
            if (ReadString(content.AdditionalProperties, BlockIdKey) == blockId)
                return content;
        return null;
    }

    private bool TryAppendText(AgwContent previous, AgwContent incoming)
    {
        switch (previous, incoming)
        {
            case (AgwTextContent { Content: not null } text, AgwTextContent { Content: not null } delta):
                Append(text, text.Content, delta.Content);
                return true;
            case (
                AgwTextReasoningContent { Content: not null } reasoning,
                AgwTextReasoningContent { Content: not null } delta
            ):
                Append(reasoning, reasoning.Content, delta.Content);
                return true;
            default:
                return false;
        }
    }

    private void Append(AgwContent block, string initial, string delta)
    {
        // 短回复通常只有一两次追加，直接拼接可以省去缓冲区。
        // Short replies often have just one or two appends and need no buffer.
        if (initial.Length < DirectAppendLimit)
        {
            SetText(block, initial + delta);
            return;
        }
        _text ??= [];
        if (!_text.TryGetValue(block, out var text))
            _text.Add(block, text = new StringBuilder(initial));
        text.Append(delta);
    }

    public AgwMessage GetMessage()
    {
        if (_text == null)
            return _message;
        foreach (var (block, text) in _text)
            SetText(block, text.ToString());
        _text = null;
        return _message;
    }

    private static void SetText(AgwContent block, string text)
    {
        if (block is AgwTextContent content)
            content.Content = text;
        else
            ((AgwTextReasoningContent)block).Content = text;
    }

    /// <summary>
    /// CanMerge 只接受文本与推理内容，其他类型在强制转换时失败。
    /// CanMerge accepts only text and reasoning content; any other type fails at the cast.
    /// </summary>
    private static AgwContent CopyContent(AgwContent content) =>
        content is AgwTextReasoningContent reasoning
            ? new AgwTextReasoningContent
            {
                Content = reasoning.Content,
                AdditionalProperties = CopyProperties(reasoning.AdditionalProperties),
            }
            : new AgwTextContent
            {
                Content = ((AgwTextContent)content).Content,
                AdditionalProperties = CopyProperties(content.AdditionalProperties),
            };

    private static AdditionalPropertiesDictionary? CopyProperties(AdditionalPropertiesDictionary? properties) =>
        properties == null ? null : new AdditionalPropertiesDictionary(properties);

    private static AdditionalPropertiesDictionary Overlay(
        AdditionalPropertiesDictionary? target,
        AdditionalPropertiesDictionary source
    )
    {
        target ??= [];
        foreach (var (key, value) in source)
            target[key] = value;
        return target;
    }

    /// <summary>
    /// 与客户端 readString 一致：非空白字符串才算有效值；从事件记录读回的值是 JsonElement。
    /// Matches the client's readString: only a non-blank string counts; values read back from the event log are JsonElements.
    /// </summary>
    private static string? ReadString(AdditionalPropertiesDictionary? properties, string key)
    {
        if (properties?.TryGetValue(key, out var value) != true)
            return null;
        var text = value switch
        {
            string id => id,
            JsonElement { ValueKind: JsonValueKind.String } element => element.GetString(),
            _ => null,
        };
        return string.IsNullOrWhiteSpace(text) ? null : text;
    }

    private static bool IsTrue(AdditionalPropertiesDictionary? properties, string key) =>
        properties?.TryGetValue(key, out var value) == true
        && value switch
        {
            bool flag => flag,
            JsonElement { ValueKind: JsonValueKind.True } => true,
            _ => false,
        };
}
