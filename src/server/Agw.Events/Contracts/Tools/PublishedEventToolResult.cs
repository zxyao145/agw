using System.Text.Json.Serialization;

namespace Agw.Events.Contracts.Tools;

internal sealed record PublishedEventToolResult(
    [property: JsonPropertyName("eventId")] Guid EventId,
    [property: JsonPropertyName("duplicate")] bool Duplicate
);
