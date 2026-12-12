using Agw.Integrations.Application.Plugins;
using Agw.Integrations.Contracts.Plugins;

namespace Agw.Integrations.Infrastructure.Plugins;

internal sealed class IntegrationPluginCatalog : IPluginCatalog
{
    private readonly BuiltInPluginCatalog _builtIn;
    private readonly IExtensionIntegrationPlugins? _extensions;

    public IntegrationPluginCatalog(BuiltInPluginCatalog builtIn, IEnumerable<IExtensionIntegrationPlugins> extensions)
    {
        _builtIn = builtIn;
        _extensions = extensions.SingleOrDefault();
    }

    public IReadOnlyList<PluginDefinition> List() =>
        [.. _builtIn.List(), .. _extensions?.List().Select(plugin => plugin.Definition) ?? []];

    public PluginDefinition? Find(string pluginId) =>
        _builtIn.Find(pluginId)
        ?? _extensions
            ?.List()
            .FirstOrDefault(plugin => string.Equals(plugin.Definition.Id, pluginId, StringComparison.OrdinalIgnoreCase))
            ?.Definition;
}
