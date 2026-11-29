using Agw.Agents.Application.Persistence;
using Agw.Infrastructure.Agents;
using Agw.Infrastructure.Projects;
using Agw.Projects.Application.Persistence;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Infrastructure.ExecutionTraces;

public static class ExecutionTracePersistenceServiceCollectionExtensions
{
    public static IServiceCollection AddDatabaseExecutionTraceReader(this IServiceCollection services)
    {
        services.AddScoped<IExecutionTraceReader, DatabaseExecutionTraceReader>();
        return services;
    }

    public static IServiceCollection AddExecutionTraceWriter(this IServiceCollection services)
    {
        services.AddScoped<IExecutionTraceWriter, ExecutionTraceWriter>();
        return services;
    }
}
