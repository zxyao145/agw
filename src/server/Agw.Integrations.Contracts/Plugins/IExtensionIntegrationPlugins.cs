using Microsoft.Extensions.AI;

namespace Agw.Integrations.Contracts.Plugins;

public interface IExtensionIntegrationPlugins
{
    IReadOnlyList<ExtensionIntegrationPlugin> List(IReadOnlyCollection<Guid>? retainedExtensionIds = null);

    ValueTask<ExtensionIntegrationTools> CreateToolsAsync(
        string pluginId,
        ConnectionNativeCapabilityContext context,
        CancellationToken cancellationToken,
        Guid? retainedExtensionId = null
    );
}

public sealed record ExtensionIntegrationPlugin(Guid ExtensionId, PluginDefinition Definition);

public sealed record ExtensionIntegrationTools(IReadOnlyList<AITool> Tools, IAsyncDisposable Lease);

public interface IIntegrationPluginDefinitionValidator
{
    void ValidateExtensionPlugin(PluginDefinition definition);
}
