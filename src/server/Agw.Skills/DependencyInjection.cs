using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Coordination;
using Agw.Shared.Runtime;
using Agw.Skills.Application;
using Agw.Skills.Application.ConfigurationTransfer;
using Agw.Skills.Application.Content;
using Agw.Skills.Application.Facades;
using Agw.Skills.Application.Remote;
using Agw.Skills.Contracts;
using Agw.Skills.Contracts.ConfigurationTransfer;
using Agw.Skills.Contracts.References;
using Agw.Skills.Contracts.Remote;
using Agw.Skills.Domain.Repositories;
using Agw.Skills.Domain.Services;
using Agw.Skills.Infrastructure;
using Agw.Skills.Infrastructure.Content;
using Agw.Skills.Infrastructure.Remote;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Agw.Skills;

public static class DependencyInjection
{
    public static IServiceCollection AddSkills(this IServiceCollection services, IConfiguration configuration)
    {
        services.AddOptions<SkillOptions>().Bind(configuration.GetSection(SkillOptions.SectionName)).ValidateOnStart();
        services.AddScoped<ISkillRepository, SkillRepository>();
        services.AddScoped<SkillNameUniquenessDomainService>();
        services.AddScoped<SkillAppService>();
        services.AddScoped<ISkillTransferFacade, SkillTransferFacade>();
        services.AddScoped<ILocalSkillContentResolver, LocalSkillContentFacade>();
        services.AddScoped<ISkillReferenceFacade, SkillReferenceFacade>();
        services.AddSingleton<IRemoteSkillClient, RemoteSkillHttpClient>();
        services.AddSingleton<IRemoteSkillContentResolver, RemoteSkillContentResolver>();
        services.AddSingleton<ISkillContentRetirement>(provider =>
        {
            var options = provider.GetRequiredService<IOptions<SkillOptions>>().Value;
            return new SkillContentRetirement(
                provider.GetRequiredService<AgwDataPaths>(),
                provider.GetRequiredService<IApplicationLock>(),
                provider.GetRequiredService<ILogger<SkillContentRetirement>>(),
                options.RollingUpdateDistributedLock ? null : new InMemoryApplicationLock()
            );
        });
        services.AddHostedService<SkillContentSweepService>();
        services.AddHttpClient(
            RemoteSkillHttpClient.HttpClientName,
            client => client.Timeout = TimeSpan.FromSeconds(10)
        );

        return services;
    }
}
