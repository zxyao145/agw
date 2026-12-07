using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Agw.Events.Contracts;
using Agw.Shared.Exceptions;
using JsonSchemaType = Json.Schema.JsonSchema;

namespace Agw.Agents.Execution.Agentflows.Publishing;

internal sealed record PublishEventsGeneratedFields
{
    [JsonPropertyName("type")]
    public string? Type { get; init; }

    [JsonPropertyName("scope")]
    public string? Scope { get; init; }

    [JsonPropertyName("subject")]
    public string? Subject { get; init; }

    [JsonPropertyName("tags")]
    public IReadOnlyList<string>? Tags { get; init; }

    [JsonPropertyName("summary")]
    public string? Summary { get; init; }

    [JsonPropertyName("link")]
    public string? Link { get; init; }

    [JsonPropertyName("data")]
    public JsonElement Data { get; init; }
}

internal sealed record PublishEventsGeneratedBatch
{
    [JsonPropertyName("events")]
    public required IReadOnlyList<PublishEventsGeneratedFields> Events { get; init; }
}

internal sealed record PublishEventsResponseSchema(JsonElement JsonSchema, JsonSchemaType Validator)
{
    public static PublishEventsResponseSchema Create(IReadOnlyList<string> generatedFields)
    {
        var properties = new Dictionary<string, object>(StringComparer.Ordinal);
        foreach (var field in generatedFields)
        {
            if (!properties.TryAdd(field, FieldSchema(field)))
                throw new AgwException(ErrorCodes.InvalidParam, "The publishEvents generatedFields list is invalid.");
        }

        var itemSchema = new
        {
            type = "object",
            properties,
            required = generatedFields,
            additionalProperties = false,
        };
        var schema = JsonSerializer.SerializeToElement(
            new Dictionary<string, object>(StringComparer.Ordinal)
            {
                ["$schema"] = "https://json-schema.org/draft/2020-12/schema",
                ["type"] = "object",
                ["properties"] = new Dictionary<string, object>(StringComparer.Ordinal)
                {
                    ["events"] = new
                    {
                        type = "array",
                        maxItems = IUserEventPublisher.MaxBatchSize,
                        items = itemSchema,
                    },
                },
                ["required"] = new[] { "events" },
                ["additionalProperties"] = false,
            }
        );

        return new PublishEventsResponseSchema(schema, JsonSchemaType.FromText(schema.GetRawText()));
    }

    private static object FieldSchema(string field) =>
        field switch
        {
            "type" => new
            {
                type = "string",
                minLength = 1,
                pattern = "\\S",
            },
            "scope" or "subject" or "summary" or "link" => new
            {
                anyOf = new object[] { new { type = "string" }, new { type = "null" } },
            },
            "tags" => new
            {
                anyOf = new object[] { new { type = "array", items = new { type = "string" } }, new { type = "null" } },
            },
            "data" => new Dictionary<string, object>(),
            _ => throw new AgwException(ErrorCodes.InvalidParam, "The publishEvents generatedFields list is invalid."),
        };
}

internal static class PublishEventsResponseParser
{
    public static IReadOnlyList<PublishEventsGeneratedFields> Parse(string response, PublishEventsResponseSchema schema)
    {
        ArgumentNullException.ThrowIfNull(response);
        ArgumentNullException.ThrowIfNull(schema);

        JsonNode? root;
        try
        {
            root = JsonNode.Parse(
                response,
                documentOptions: new JsonDocumentOptions { AllowDuplicateProperties = false }
            );
        }
        catch (JsonException)
        {
            throw InvalidResponse();
        }

        if (root is null || !schema.Validator.Evaluate(root).IsValid)
            throw InvalidResponse();

        try
        {
            var batch = root.Deserialize<PublishEventsGeneratedBatch>() ?? throw InvalidResponse();
            return batch.Events;
        }
        catch (JsonException)
        {
            throw InvalidResponse();
        }
    }

    private static AgwException InvalidResponse() =>
        new(
            ErrorCodes.AgentExecutionFailed,
            "The publishEvents model response must match the generatedFields JSON schema."
        );
}
