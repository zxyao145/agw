using Agw.Providers.Application;
using Agw.Providers.Application.Facades;
using Agw.Providers.Contracts.ConfigurationTransfer;
using Agw.Providers.Contracts.References;
using Agw.Providers.Domain.Repositories;
using Agw.Providers.Domain.Services;
using Agw.Providers.Infrastructure;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Providers;

public static class DependencyInjection
{
    public static IServiceCollection AddProviders(this IServiceCollection services, IConfiguration configuration)
    {
        services.AddScoped<IProviderModelRepository, ProviderModelRepository>();
        services.AddScoped<ProviderModelBindingDomainService>();
        services.AddScoped<IModelAppService, ModelAppService>();
        services.AddScoped<IProviderAppService, ProviderAppService>();
        services.AddScoped<IModelProviderAppService, ModelProviderAppService>();
        // 禁止重定向将 x-api-key 转发到其他地址。
        // Prevent redirects from forwarding x-api-key to another endpoint.
        services
            .AddHttpClient(ProviderModelDiscoveryService.AnthropicClientName)
            .ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler { AllowAutoRedirect = false });
        services.AddScoped<IProviderModelDiscoveryService, ProviderModelDiscoveryService>();
        services.AddScoped<IModelProviderReferenceFacade, ModelProviderReferenceFacade>();
        services.AddScoped<IProviderTransferFacade, ProviderTransferFacade>();

        return services;
    }
}
