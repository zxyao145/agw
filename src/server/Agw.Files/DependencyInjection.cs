using Agw.Files.Abstracts;
using Agw.Files.Application.Files;
using Agw.Files.Infrastructure.Git;
using Agw.Files.Infrastructure.Storage;
using Agw.Shared.Configuration;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace Agw.Files;

public static class DependencyInjection
{
    public static IServiceCollection AddFiles(this IServiceCollection services, IConfiguration configuration)
    {
        services
            .AddOptions<ProjectWorkspaceOptions>()
            .Bind(configuration.GetSection(ProjectWorkspaceOptions.SectionName));
        services.TryAddSingleton<IProjectWorkspaceAccess, ProjectWorkspaceAccess>();
        services.AddSingleton<FileAppService>();
        services.AddSingleton<IProjectFileWatcher, ProjectFileWatcher>();
        services.AddScoped<FileLinkAppService>();
        services.AddSingleton<RepositoryWorkspaceAppService>();
        services.AddSingleton<RepositoryRootResolver>();
        services.AddSingleton<RepositoryHistoryAppService>();
        services.AddSingleton<RepositoryBranchOperationsAppService>();
        if (OperatingSystem.IsMacOS())
            GitCli.PrepareMacLauncher();
        services.AddSingleton<GitCli>();
        services.AddSingleton<GitRefs>();
        services.AddSingleton<IRepositoryWorkspace, RepositoryWorkspace>();
        services.AddSingleton<IRepositoryHistory, RepositoryHistory>();
        services.AddSingleton<IRepositoryBranchOperations, RepositoryBranchOperations>();
        services.TryAddSingleton(TimeProvider.System);
        services.AddSingleton<FilePathLocks>();
        services.AddSingleton<ProjectScopedFileSystemResolver>();
        services.AddSingleton<IAgwFileSystemResolver>(provider =>
            provider.GetRequiredService<ProjectScopedFileSystemResolver>()
        );
        services.AddSingleton<IProjectFileSystemCacheInvalidator>(provider =>
            provider.GetRequiredService<ProjectScopedFileSystemResolver>()
        );
        services.AddSingleton<IGitCommandService, GitCommandService>();

        return services;
    }
}
