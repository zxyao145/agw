using Agw.Extensions.Application;
using Agw.Extensions.Application.Marketplace;
using Agw.Extensions.Application.Packages;
using Agw.Extensions.Application.Persistence;
using Agw.Extensions.Application.Runtime;
using Agw.Extensions.Contracts;
using Agw.Extensions.Infrastructure.Database;
using Agw.Extensions.Infrastructure.Marketplace;
using Agw.Extensions.Infrastructure.Packages;
using Agw.Extensions.Infrastructure.Persistence;
using Agw.Extensions.Infrastructure.Runtime;
using Agw.Extensions.Sdk.Database;
using Agw.Integrations.Contracts.Plugins;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Extensions;

public static class DependencyInjection
{
    public static IServiceCollection AddExtensionMarketplace(this IServiceCollection services, bool standalone)
    {
        services.AddMemoryCache();
        services
            .AddHttpClient(MarketplaceFeed.ClientName)
            .RemoveAllLoggers()
            .ConfigurePrimaryHttpMessageHandler(() => MarketplaceFeed.Transport(false));
        services
            .AddHttpClient(MarketplaceFeed.PublicClientName)
            .RemoveAllLoggers()
            .ConfigurePrimaryHttpMessageHandler(() => MarketplaceFeed.Transport(true));
        services.AddSingleton<IMarketplaceFeed, MarketplaceFeed>();
        services.AddSingleton<IMarketplaceFiles, MarketplaceFiles>();
        if (standalone)
            services.AddSingleton<IManagedExtensionPackageProvider, MarketplaceStartup>();
        services.AddScoped<MarketplaceStore>();
        services.AddScoped<MarketplaceInstaller>();
        services.AddScoped<IMarketplaceService, MarketplaceService>();
        return services;
    }

    public static IServiceCollection AddExtensions(
        this IServiceCollection services,
        IConfiguration configuration,
        string hostRole
    )
    {
        services
            .AddOptions<ExtensionOptions>()
            .Bind(configuration.GetSection("Extensions"))
            .Configure(options => options.HostRole = hostRole)
            .Validate(
                options =>
                    options.DrainTimeout > TimeSpan.Zero
                    && options.UnloadTimeout > TimeSpan.Zero
                    && options.StatePollInterval > TimeSpan.Zero
                    && options.MaximumPackageBytes > 0
                    && options.MaximumExtractedBytes >= options.MaximumPackageBytes,
                "Extension lifecycle intervals and package limits must be positive and consistent."
            )
            .Validate(
                options =>
                    options.HostInstanceName is null
                    || options.HostInstanceName is { Length: >= 1 and <= 64 } name
                        && name.All(character =>
                            char.IsAsciiLetterLower(character) || char.IsAsciiDigit(character) || character == '-'
                        ),
                "Extensions:HostInstanceName must contain 1 to 64 lowercase ASCII letters, digits, or hyphens."
            )
            .ValidateOnStart();
        services.AddSingleton<ExtensionHostIdentity>();
        services.AddSingleton<IExtensionHostIdentity>(provider => provider.GetRequiredService<ExtensionHostIdentity>());
        services.AddSingleton<ExtensionPackageCatalog>();
        services.AddSingleton<IExtensionPackageCatalog>(provider =>
            provider.GetRequiredService<ExtensionPackageCatalog>()
        );
        services.AddSingleton<IExtensionEnablementStore, SettingsExtensionEnablementStore>();
        services.AddScoped<IExtensionAdmissionValidator, ExtensionAdmissionValidator>();
        services.AddSingleton<IExtensionRuntimeAvailability, ExtensionEnablementAvailability>();
        services.AddSingleton<ExtensionCallerAccessor>();
        services.AddSingleton<IExtensionCallerAccessor>(provider =>
            provider.GetRequiredService<ExtensionCallerAccessor>()
        );
        services.AddSingleton<IExtensionCallerScope>(provider =>
            provider.GetRequiredService<ExtensionCallerAccessor>()
        );
        services.AddSingleton<ExtensionRuntime>();
        services.AddSingleton<IExtensionRuntime>(provider => provider.GetRequiredService<ExtensionRuntime>());
        services.AddSingleton<IExtensionInvoker>(provider => provider.GetRequiredService<ExtensionRuntime>());
        services.AddSingleton<IExtensionIntegrationPlugins>(provider =>
            provider.GetRequiredService<ExtensionRuntime>()
        );
        services.AddSingleton<IExtensionGenerationCatalog>(provider => provider.GetRequiredService<ExtensionRuntime>());
        services.AddSingleton<IExtensionGenerationAccessor>(provider =>
            provider.GetRequiredService<ExtensionRuntime>()
        );
        services.AddSingleton<ExtensionDatabaseLockCoordinator>();
        services.AddSingleton<IExtensionDatabaseTransactionCoordinator>(provider =>
            provider.GetRequiredService<ExtensionDatabaseLockCoordinator>()
        );
        services.AddSingleton<IExtensionDatabase, ExtensionDatabase>();
        services.AddSingleton<ExtensionEpochValidator>();
        services.AddSingleton<IExtensionEpochValidator>(provider =>
            provider.GetRequiredService<ExtensionEpochValidator>()
        );
        services.AddSingleton<IExtensionSchemaEpochValidator>(provider =>
            provider.GetRequiredService<ExtensionEpochValidator>()
        );
        services.AddSingleton<ExtensionPackageCache>();
        services.AddSingleton<MarketplaceOperations>();
        services.AddSingleton<IExtensionEventSuspensions>(provider =>
            provider.GetRequiredService<MarketplaceOperations>()
        );
        services.AddScoped<IExtensionDataCleanup, ExtensionDataCleanup>();
        services.AddSingleton<ExtensionEndpointDataSource>();
        services.AddScoped<ExtensionPackageService>();
        services.AddScoped<ExtensionManagementService>();
        services.AddScoped<QuestionChannelService>();
        services.AddScoped<IQuestionChannelFacade>(provider => provider.GetRequiredService<QuestionChannelService>());
        services.AddSingleton<ExtensionNodeWorker>();
        services.AddSingleton<IExtensionNodeReconciler>(provider => provider.GetRequiredService<ExtensionNodeWorker>());
        services.AddHostedService(provider => provider.GetRequiredService<ExtensionNodeWorker>());
        return services;
    }

    public static void MapExtensionEndpoints(this IEndpointRouteBuilder endpoints) =>
        endpoints.DataSources.Add(endpoints.ServiceProvider.GetRequiredService<ExtensionEndpointDataSource>());
}
