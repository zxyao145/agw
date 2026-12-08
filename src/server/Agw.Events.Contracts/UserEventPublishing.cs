using System.Text.Json;
using System.Text.Json.Serialization;
using Agw.Shared.Contracts.Events;

namespace Agw.Events.Contracts;

public interface IUserEventPublisher
{
    const int MaxBatchSize = 20;

    Task<IReadOnlyList<EventPublishResult>> PublishAsync(
        IReadOnlyList<UserEventPublishItem> events,
        Guid? parentEventId,
        CancellationToken cancellationToken
    );

    Task<IReadOnlyList<CloudEventEnvelope>> PublishCloudEventsAsync(
        IReadOnlyList<UserEventPublishItem> events,
        Guid? parentEventId,
        CancellationToken cancellationToken
    );
}

public sealed record UserEventPublishItem
{
    [JsonPropertyName("id")]
    public string? Id { get; init; }

    [JsonPropertyName("type")]
    public required string Type { get; init; }

    [JsonPropertyName("scope")]
    public string? Scope { get; init; }

    [JsonPropertyName("subject")]
    public string? Subject { get; init; }

    [JsonPropertyName("summary")]
    public string? Summary { get; init; }

    [JsonPropertyName("link")]
    public string? Link { get; init; }

    [JsonPropertyName("tags")]
    public IReadOnlyList<string>? Tags { get; init; }

    [JsonPropertyName("data")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public JsonElement Data { get; init; }
}
