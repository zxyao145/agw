using System.Text.Json;
using Agw.Extensions.Contracts;
using Agw.Integrations.Contracts.Plugins;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Agw.Extensions.Infrastructure.Runtime;

public sealed partial class ExtensionRuntime : IExtensionIntegrationPlugins
{
    private readonly object _integrationPluginsGate = new();

    IReadOnlyList<ExtensionIntegrationPlugin> IExtensionIntegrationPlugins.List(
        IReadOnlyCollection<Guid>? retainedExtensionIds
    ) =>
        GetIntegrationGenerations(retainedExtensionIds)
            .SelectMany(generation =>
                generation.Registration.IntegrationPlugins.Values.Select(plugin => new ExtensionIntegrationPlugin(
                    generation.GenerationId.ExtensionId,
                    plugin.Definition
                ))
            )
            .ToArray();

    async ValueTask<ExtensionIntegrationTools> IExtensionIntegrationPlugins.CreateToolsAsync(
        string pluginId,
        ConnectionNativeCapabilityContext context,
        CancellationToken cancellationToken,
        Guid? retainedExtensionId
    )
    {
        var lease = retainedExtensionId is { } extensionId
            ? await AcquireForExecutionAsync(extensionId, cancellationToken)
            : await AcquireCurrentAsync(FindIntegrationExtensionId(pluginId), cancellationToken);

        try
        {
            var (_, generation) = GetUsableGenerationLease(lease);
            var registration =
                generation.Registration.IntegrationPlugins.GetValueOrDefault(pluginId)
                ?? throw new AgwException(ErrorCodes.IntegrationNativeProviderUnavailable);
            var provider = (IConnectionNativeCapabilityProvider)
                generation.Services!.GetRequiredService(registration.ProviderType);
            if (!string.Equals(provider.Provider, context.Source.Provider, StringComparison.OrdinalIgnoreCase))
            {
                throw new AgwException(ErrorCodes.IntegrationNativeProviderUnavailable);
            }

            var tools = await provider.CreateToolsAsync(context, cancellationToken);
            var toolLease = new IntegrationToolLease(this, lease, tools);
            return new ExtensionIntegrationTools(toolLease.CreateFunctions(tools), toolLease);
        }
        catch (Exception exception)
        {
            await lease.DisposeAsync();
            throw MapIntegrationFailure(exception, lease.Pin.ExtensionId, pluginId, cancellationToken);
        }
    }

    private Guid FindIntegrationExtensionId(string pluginId) =>
        GetIntegrationGenerations()
            .FirstOrDefault(generation => generation.Registration.IntegrationPlugins.ContainsKey(pluginId))
            ?.GenerationId.ExtensionId
        ?? throw new AgwException(ErrorCodes.IntegrationNativeProviderUnavailable);

    private ExtensionGeneration[] GetIntegrationGenerations(IReadOnlyCollection<Guid>? retainedExtensionIds = null) =>
        _generations
            .Values.Where(generation =>
                generation.Registration.IntegrationPlugins.Count > 0
                && (
                    generation.State == ExtensionGenerationState.Active
                    || (
                        retainedExtensionIds?.Contains(generation.GenerationId.ExtensionId) == true
                        && generation.State is ExtensionGenerationState.Ready or ExtensionGenerationState.Draining
                    )
                )
            )
            .OrderByDescending(generation => generation.Request.Epoch)
            .DistinctBy(generation => generation.GenerationId.ExtensionId)
            .ToArray();

    private void ValidateIntegrationPlugins(ExtensionRegistration registration)
    {
        foreach (var plugin in registration.IntegrationPlugins.Values)
        {
            _hostServices
                .GetRequiredService<IIntegrationPluginDefinitionValidator>()
                .ValidateExtensionPlugin(plugin.Definition);
        }
    }

    private void SetActive(ExtensionGeneration generation)
    {
        lock (_integrationPluginsGate)
        {
            var pluginIds = generation.Registration.IntegrationPlugins.Keys;
            var conflict =
                generation.Registration.IntegrationPlugins.Count > 0
                && GetIntegrationGenerations()
                    .Any(active =>
                        active.GenerationId.ExtensionId != generation.GenerationId.ExtensionId
                        && pluginIds.Any(active.Registration.IntegrationPlugins.ContainsKey)
                    );
            if (conflict)
            {
                throw new AgwException(
                    ErrorCodes.ExtensionPackageInvalid,
                    "An integration plugin ID is already active."
                );
            }

            generation.SetState(ExtensionGenerationState.Active);
        }
    }

    private async ValueTask<object?> InvokeIntegrationToolAsync(
        IExtensionGenerationLease generationLease,
        AIFunction function,
        AIFunctionArguments arguments,
        CancellationToken cancellationToken
    )
    {
        var (lease, generation) = GetUsableGenerationLease(generationLease);
        await using var scope = await BeginInvocationAsync(
            generation,
            allowDraining: true,
            backgroundWork: false,
            token => _availability.CanContinuePinnedWorkAsync(lease.Pin, token),
            cancellationToken
        );
        try
        {
            using var ambientContext = scope.Resources.EnterAmbientContext();
            var result = await function.InvokeAsync(arguments, cancellationToken);
            return result switch
            {
                null => null,
                JsonElement json => json.Clone(),
                _ => JsonSerializer.SerializeToElement(result, result.GetType(), generation.Registration.JsonOptions),
            };
        }
        catch (Exception exception)
        {
            throw MapIntegrationFailure(exception, lease.Pin.ExtensionId, function.Name, cancellationToken);
        }
    }

    private AgwException MapIntegrationFailure(
        Exception exception,
        Guid extensionId,
        string capability,
        CancellationToken cancellationToken
    )
    {
        RethrowSafeException(exception, cancellationToken);
        _logger.LogError(
            "Extension {ExtensionId} integration capability {Capability} failed: {Failure}",
            extensionId,
            capability,
            exception.ToString()
        );
        return new AgwException(ErrorCodes.ExtensionUnavailable);
    }

    private sealed class IntegrationToolLease : IAsyncDisposable
    {
        private readonly ExtensionRuntime _runtime;
        private readonly IExtensionGenerationLease _lease;
        private AIFunction[]? _functions;

        public IntegrationToolLease(
            ExtensionRuntime runtime,
            IExtensionGenerationLease lease,
            IReadOnlyList<AITool> tools
        )
        {
            _runtime = runtime;
            _lease = lease;
            _functions = tools
                .Select(tool =>
                    tool as AIFunction
                    ?? throw new AgwException(
                        ErrorCodes.ExtensionPackageInvalid,
                        "An integration tool must be an AI function."
                    )
                )
                .ToArray();
        }

        public IReadOnlyList<AITool> CreateFunctions(IReadOnlyList<AITool> tools) =>
            tools
                .Select(
                    (tool, index) =>
                    {
                        var function = new ExtensionIntegrationFunction(this, index, _functions![index]);
                        return tool is ApprovalRequiredAIFunction
                            ? new ApprovalRequiredAIFunction(function)
                            : (AITool)function;
                    }
                )
                .ToArray();

        public ValueTask<object?> InvokeAsync(
            int index,
            AIFunctionArguments arguments,
            CancellationToken cancellationToken
        )
        {
            var functions = Volatile.Read(ref _functions) ?? throw new AgwException(ErrorCodes.ExtensionUnavailable);
            return _runtime.InvokeIntegrationToolAsync(_lease, functions[index], arguments, cancellationToken);
        }

        public ValueTask DisposeAsync()
        {
            Interlocked.Exchange(ref _functions, null);
            return _lease.DisposeAsync();
        }
    }

    private sealed class ExtensionIntegrationFunction : AIFunction
    {
        private readonly IntegrationToolLease _lease;
        private readonly int _index;

        public ExtensionIntegrationFunction(IntegrationToolLease lease, int index, AIFunction function)
        {
            _lease = lease;
            _index = index;
            Name = function.Name;
            Description = function.Description;
            JsonSchema = function.JsonSchema.Clone();
            ReturnJsonSchema = function.ReturnJsonSchema?.Clone();
        }

        public override string Name { get; }

        public override string Description { get; }

        public override JsonElement JsonSchema { get; }

        public override JsonElement? ReturnJsonSchema { get; }

        protected override ValueTask<object?> InvokeCoreAsync(
            AIFunctionArguments arguments,
            CancellationToken cancellationToken
        ) => _lease.InvokeAsync(_index, arguments, cancellationToken);
    }
}
