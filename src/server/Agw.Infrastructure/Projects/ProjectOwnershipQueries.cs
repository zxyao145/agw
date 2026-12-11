using Agw.Infrastructure.Data;
using Agw.Shared.Data.Entities.Projects;
using Microsoft.EntityFrameworkCore;

namespace Agw.Infrastructure.Projects;

internal static class ProjectOwnershipQueries
{
    public static IQueryable<ProjectConversation> OwnedProjectConversations(
        this AgwDbContext dbContext,
        Guid projectId,
        string ownerUserId
    ) =>
        dbContext
            .ProjectConversations.AsNoTracking()
            .Where(conversation =>
                conversation.ProjectId == projectId
                && conversation.CreateBy == ownerUserId
                && dbContext.Projects.Any(project =>
                    project.Id == conversation.ProjectId && project.CreateBy == ownerUserId
                )
            );

    public static Task<bool> LockOwnedProjectAsync(
        this AgwDbContext dbContext,
        Guid projectId,
        string ownerUserId,
        CancellationToken cancellationToken
    ) => dbContext.Projects.LockOwnedProjectAsync(projectId, ownerUserId, cancellationToken);

    public static async Task<bool> LockOwnedProjectAsync(
        this IQueryable<Project> projects,
        Guid projectId,
        string ownerUserId,
        CancellationToken cancellationToken
    ) =>
        await projects
            .Where(project => project.Id == projectId && project.CreateBy == ownerUserId)
            .ExecuteUpdateAsync(
                setters => setters.SetProperty(project => project.UpdateTime, project => project.UpdateTime),
                cancellationToken
            )
            .ConfigureAwait(false) > 0;

    public static async Task<bool> LockOwnedProjectSharedAsync(
        this AgwDbContext dbContext,
        Guid projectId,
        string ownerUserId,
        CancellationToken cancellationToken
    )
    {
        if (dbContext.Database.IsNpgsql() && dbContext.Database.CurrentTransaction is not null)
        {
            var project = await dbContext
                .Projects.FromSqlInterpolated(
                    $"SELECT * FROM project WHERE id = {projectId} AND create_by = {ownerUserId} FOR SHARE"
                )
                .IgnoreUserScope()
                .AsNoTracking()
                .FirstOrDefaultAsync(cancellationToken)
                .ConfigureAwait(false);
            return project is not null;
        }

        return await dbContext
            .Projects.IgnoreUserScope()
            .AnyAsync(project => project.Id == projectId && project.CreateBy == ownerUserId, cancellationToken)
            .ConfigureAwait(false);
    }
}
