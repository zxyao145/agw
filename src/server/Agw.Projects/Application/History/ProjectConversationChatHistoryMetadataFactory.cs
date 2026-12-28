using System.Text.Json;
using Microsoft.Extensions.AI;

namespace Agw.Projects.Application.History;

public static class ProjectConversationChatHistoryMetadataFactory
{
    public static Dictionary<string, JsonElement>? FromMessage(ChatMessage message)
    {
        ArgumentNullException.ThrowIfNull(message);

        var properties = message
            .Contents.Select(content => content.AdditionalProperties)
            .FirstOrDefault(additionalProperties =>
                additionalProperties != null
                && additionalProperties.ContainsKey("targetType")
                && additionalProperties.ContainsKey("targetId")
            );

        Dictionary<string, JsonElement>? metadata = null;
        if (properties != null)
        {
            metadata = new Dictionary<string, JsonElement>
            {
                ["targetType"] = JsonSerializer.SerializeToElement(properties["targetType"]),
                ["targetId"] = JsonSerializer.SerializeToElement(properties["targetId"]),
            };
        }

        if (
            message.AdditionalProperties?.TryGetValue(
                ConversationHandoffMetadata.ThroughSequenceKey,
                out var throughSequence
            ) == true
        )
        {
            metadata ??= [];
            metadata[ConversationHandoffMetadata.ThroughSequenceKey] = JsonSerializer.SerializeToElement(
                throughSequence
            );
        }

        if (message.AdditionalProperties?.TryGetValue("mode", out var mode) == true)
        {
            var modeValue = mode?.ToString();
            if (modeValue is "plan" or "execute")
            {
                metadata ??= [];
                metadata["agentMode"] = JsonSerializer.SerializeToElement(modeValue);
            }
        }

        if (
            message.Role == ChatRole.User
            && message.AdditionalProperties?.TryGetValue(
                Agw.Agents.Contracts.Messages.AgwMessageClassifier.AsyncQuestionIdKey,
                out var asyncQuestionId
            ) == true
            && !string.IsNullOrWhiteSpace(asyncQuestionId?.ToString())
        )
        {
            metadata ??= [];
            metadata[Agw.Agents.Contracts.Messages.AgwMessageClassifier.AsyncQuestionIdKey] =
                JsonSerializer.SerializeToElement(asyncQuestionId!.ToString());
        }

        return metadata;
    }
}
