using System.Text.Json;
using Agw.Agents.Contracts.Execution;
using Agw.Shared;
using Agw.Shared.Utils;
using Microsoft.Extensions.AI;

namespace Agw.Agents.Contracts.Messages;

/// <summary>The single wire projection for live, persisted and replayed interactions.</summary>
public static class InteractionMessageMapper
{
    private static readonly JsonSerializerOptions JsonOptions = WebJsonOptions.Default;

    public static AgwMessage Resolved(Guid turnId, UserInputResponse response, string? streamingScopeId = null) =>
        new(
            Guid.CreateVersion7().ToString("N"),
            Constants.DefaultAgentAuthor,
            AiRole.System,
            [],
            new AdditionalPropertiesDictionary
            {
                ["type"] = AgwMessageTypes.InteractionResolved,
                ["turnId"] = turnId.ToString("D"),
                ["streamingScopeId"] = streamingScopeId ?? turnId.ToString("D"),
                ["interactionId"] = response.InteractionId,
                ["status"] = response.Cancelled ? "cancelled" : "answered",
            }
        );

    public static AgwMessage Create(
        InteractionRequest request,
        string messageId,
        Guid? turnId = null,
        string? streamingScopeId = null
    )
    {
        var properties = new AdditionalPropertiesDictionary
        {
            ["type"] = AgwMessageTypes.InteractionRequest,
            ["interaction"] = JsonSerializer.SerializeToElement<InteractionRequest>(
                request is UserInputInteraction input ? input with { Arguments = null } : request,
                JsonOptions
            ),
        };
        if (turnId.HasValue)
            properties["turnId"] = turnId.Value.ToString("D");
        if (!string.IsNullOrWhiteSpace(streamingScopeId))
            properties["streamingScopeId"] = streamingScopeId;
        return new AgwMessage(
            messageId,
            Constants.DefaultAgentAuthor,
            AiRole.System,
            [new AgwTextContent { Content = request.Prompt }],
            properties
        );
    }
}
