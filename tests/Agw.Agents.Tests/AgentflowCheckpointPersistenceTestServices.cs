using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Facades;
using Agw.Auth.Application;
using Agw.Infrastructure.Agents;
using Agw.Infrastructure.Data;
using Agw.Infrastructure.Projects;
using Agw.Projects.Application;
using Agw.Projects.Application.Facades;
using Agw.Projects.Application.Persistence;
using Agw.Projects.Contracts.Execution;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Coordination;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Tests;

internal sealed class AgentflowCheckpointPersistenceTestServices : IDisposable
{
    private readonly ServiceProvider _services;

    public IProjectProviderSessionFacade ProviderSessions { get; }

    public AgentflowCheckpointPersistenceTestServices(AgwDbContext dbContext, TimeProvider timeProvider)
    {
        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(dbContext.Database.GetDbConnection())
            .Options;
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSingleton(timeProvider);
        services.AddSingleton<IApplicationLock>(InMemoryApplicationLock.Shared);
        services.AddScoped(_ => new AgwDbContext(options));
        services.AddScoped<IConversationExecutionGate, ConversationExecutionGate>();
        services.AddScoped<IDurableExecutionScopeMaintenance, DurableExecutionScopeMaintenance>();
        services.AddSingleton<IProjectProviderSessionCoordinator, ProjectProviderSessionCoordinator>();
        _services = services.BuildServiceProvider(new ServiceProviderOptions { ValidateScopes = true });

        var userInfo = new UserInfoService();
        var bindingService = new TaskSessionBindingService(
            dbContext,
            _services.GetRequiredService<IProjectProviderSessionCoordinator>(),
            timeProvider,
            userInfo,
            new AgentCatalogFacade(dbContext, userInfo)
        );
        ProviderSessions = new ProjectProviderSessionFacade(bindingService);
    }

    public void Dispose() => _services.Dispose();
}
