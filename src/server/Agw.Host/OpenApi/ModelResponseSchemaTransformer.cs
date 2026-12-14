using Microsoft.AspNetCore.OpenApi;
using Microsoft.OpenApi;

namespace Agw.Host.OpenApi;

public sealed class ModelResponseSchemaTransformer : IOpenApiDocumentTransformer
{
    public Task TransformAsync(
        OpenApiDocument document,
        OpenApiDocumentTransformerContext context,
        CancellationToken cancellationToken
    )
    {
        var schemas = document.Components?.Schemas;
        if (schemas?.TryGetValue("ModelResponseRequest", out var request) == true)
        {
            AllowText(request, "input");
            AllowText(schemas["ModelInputMessage"], "content");
        }
        return Task.CompletedTask;
    }

    private static void AllowText(IOpenApiSchema schema, string property)
    {
        var array = schema.Properties![property];
        schema.Properties[property] = new OpenApiSchema
        {
            OneOf = [new OpenApiSchema { Type = JsonSchemaType.String, MinLength = 1 }, array],
        };
    }
}
