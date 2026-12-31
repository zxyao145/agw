using Agw.Auth.Contracts;
using Agw.Projects.Application.Persistence;
using Agw.Projects.Contracts.Metrics;
using Microsoft.EntityFrameworkCore;

namespace Agw.Projects.Application.Facades;

public sealed class ProjectMetricsFacade : IProjectMetricsFacade
{
    private readonly IProjectsDbContext _dbContext;
    private readonly IUserInfoService _userInfoService;

    public ProjectMetricsFacade(IProjectsDbContext dbContext, IUserInfoService userInfoService)
    {
        _dbContext = dbContext;
        _userInfoService = userInfoService;
    }

    public async Task<ProjectMetrics> GetAsync(CancellationToken cancellationToken = default)
    {
        var ownerUserId = _userInfoService.RequiredUserId;
        var projectCount = await _dbContext
            .Projects.CountAsync(project => project.CreateBy == ownerUserId, cancellationToken)
            .ConfigureAwait(false);
        var conversationCount = await _dbContext
            .ProjectConversations.CountAsync(conversation => conversation.CreateBy == ownerUserId, cancellationToken)
            .ConfigureAwait(false);
        var historyCount = await _dbContext
            .ProjectConversationChatHistories.CountAsync(
                history => history.ProjectConversation!.CreateBy == ownerUserId,
                cancellationToken
            )
            .ConfigureAwait(false);
        var tokens = await _dbContext
            .AgentUsages.Where(usage => usage.UserId == ownerUserId)
            .GroupBy(usage => usage.UserId)
            .Select(group => new
            {
                Input = group.Sum(usage => usage.InputTokenCount),
                Output = group.Sum(usage => usage.OutputTokenCount),
                Total = group.Sum(usage => usage.TotalTokenCount),
            })
            .SingleOrDefaultAsync(cancellationToken)
            .ConfigureAwait(false);

        return new ProjectMetrics(
            projectCount,
            conversationCount,
            historyCount,
            tokens?.Input ?? 0,
            tokens?.Output ?? 0,
            tokens?.Total ?? 0
        );
    }
}
