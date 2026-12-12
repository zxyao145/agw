using Agw.Extensions.Sdk;
using Agw.Integrations.Contracts.Plugins;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Extensions.Linear;

public sealed class LinearExtension : IServerExtension
{
    private static readonly PluginDefinition Definition = new()
    {
        Id = "linear",
        Version = "1.0.0",
        DisplayName = "Linear",
        Description =
            "Read issues, projects, and comments in Linear. Use an optional API key to create and update issues and post comments.",
        Tags = new[] { "Issue Tracking" },
        Connectors = new ConnectorDefinition[]
        {
            new()
            {
                Id = "linear-cloud",
                DisplayName = "Linear Cloud",
                Description = "Use Linear's read-only MCP tools with optional issue and comment write tools.",
                AuthSchemes = new AuthSchemeDefinition[]
                {
                    new()
                    {
                        Id = "api-key",
                        DisplayName = "API Key",
                        Type = AuthSchemeType.ApiKey,
                        ConnectionFields = new FormFieldDefinition[]
                        {
                            new()
                            {
                                Id = "api-key",
                                Label = "Read-only API key",
                                Description = "Create a personal API key in Linear with only the Read permission.",
                                Type = FormFieldType.Secret,
                                IsRequired = true,
                            },
                            new()
                            {
                                Id = LinearConnectionInvoker.WriteApiKeyFieldId,
                                Label = "Write API key",
                                Description =
                                    "Optional. Use a personal API key with Write, or grant Create and update issues and Create comments for the operations you need.",
                                Type = FormFieldType.Secret,
                            },
                        },
                    },
                },
                CapabilitySources = new CapabilitySourceDefinition[]
                {
                    new McpCapabilitySourceDefinition
                    {
                        Id = "linear-mcp",
                        Transport = new HttpMcpTransportDefinition { Endpoint = "https://mcp.linear.app/mcp/readonly" },
                        CredentialBindings = new CredentialBindingDefinition[]
                        {
                            new()
                            {
                                ValueSource = new ConnectionFieldCredentialValueSourceDefinition
                                {
                                    AuthSchemeId = "api-key",
                                    FieldId = "api-key",
                                },
                                Target = CredentialBindingTarget.HttpHeader,
                                TargetName = "Authorization",
                                ValuePrefix = "Bearer ",
                            },
                        },
                    },
                    new NativeCapabilitySourceDefinition { Id = "linear-issue-create", Provider = "linear" },
                },
            },
        },
    };

    public void ConfigureServices(IServiceCollection services, IExtensionRegistration registration)
    {
        registration.RegisterJsonContext(LinearJsonContext.Default);
        services.AddSingleton(registration.JsonOptions);
        services.AddScoped<LinearConnectionInvoker>();
        services
            .AddHttpClient(LinearConnectionInvoker.HttpClientName, client => client.Timeout = TimeSpan.FromSeconds(30))
            .UseSocketsHttpHandler((handler, _) => handler.AllowAutoRedirect = false)
            .RedactLoggedHeaders(["Authorization"]);
        registration.RegisterIntegrationPlugin<LinearConnectionNativeCapabilityProvider>(Definition);
    }

    public ValueTask StartAsync(IExtensionContext context, CancellationToken cancellationToken) =>
        ValueTask.CompletedTask;

    public ValueTask StopAsync(IExtensionContext context, CancellationToken cancellationToken) =>
        ValueTask.CompletedTask;
}
