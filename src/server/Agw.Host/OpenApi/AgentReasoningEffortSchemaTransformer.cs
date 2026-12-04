using Agw.Shared.Data.Entities.Agents;
using Microsoft.AspNetCore.OpenApi;
using Microsoft.OpenApi;

namespace Agw.Host.OpenApi;

public sealed class AgentReasoningEffortSchemaTransformer : IOpenApiSchemaTransformer
{
    public Task TransformAsync(
        OpenApiSchema schema,
        OpenApiSchemaTransformerContext context,
        CancellationToken cancellationToken
    )
    {
        if (context.JsonTypeInfo.Type == typeof(AgentReasoningEffort?))
        {
            // 可空属性通过 oneOf 的独立分支接收 null。
            // Nullable properties accept null through a separate oneOf branch.
            schema.Enum?.Remove(null!);
        }

        return Task.CompletedTask;
    }
}
