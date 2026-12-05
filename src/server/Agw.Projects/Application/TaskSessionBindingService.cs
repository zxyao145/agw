using System.Text.Json;
using Agw.Agents.Contracts.Catalog;
using Agw.Auth.Contracts;
using Agw.Projects.Application.Persistence;
using Agw.Projects.Contracts.Execution;
using Agw.Projects.Domain.Behaviors;
using Agw.Projects.Domain.ValueObjects;
using Agw.Shared.Contracts.Coordination;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;

namespace Agw.Projects.Application;

public class TaskSessionBindingService : ITaskSessionBindingService
{
    private static readonly JsonSerializerOptions ProviderTurnJsonOptions = new(JsonSerializerDefaults.Web);

    private readonly IProjectsDbContext _dbContext;
    private readonly IProjectProviderSessionCoordinator _coordinator;
    private readonly IAgentCatalogFacade _agentCatalog;
    private readonly IApplicationLock _applicationLock;
    private readonly TimeProvider _timeProvider;
    private readonly IUserInfoService _userInfoService;

    public TaskSessionBindingService(
        IProjectsDbContext dbContext,
        IProjectProviderSessionCoordinator coordinator,
        TimeProvider timeProvider,
        IUserInfoService userInfoService,
        IAgentCatalogFacade agentCatalog,
        IApplicationLock? applicationLock = null
    )
    {
        _dbContext = dbContext;
        _coordinator = coordinator;
        _timeProvider = timeProvider;
        _userInfoService = userInfoService;
        _agentCatalog = agentCatalog;
        _applicationLock = applicationLock ?? InMemoryApplicationLock.Shared;
    }

    public async Task<ProjectConversationBinding?> GetAsync(
        Guid projectId,
        string contextId,
        Guid agentId,
        string externalAgentName,
        CancellationToken cancellationToken = default,
        int expectedGeneration = 0,
        string agentflowNodeId = ""
    )
    {
        var normalizedAgentName = NormalizeExternalAgentName(externalAgentName);
        var normalizedContextId = NormalizeContextId(contextId);
        var ownerUserId = ResolveOwnerUserId();
        if (string.IsNullOrWhiteSpace(normalizedAgentName) || string.IsNullOrWhiteSpace(normalizedContextId))
        {
            return null;
        }

        var projectConversation = await _dbContext
            .ProjectConversations.AsNoTracking()
            .SingleOrDefaultAsync(
                context =>
                    context.ProjectId == projectId
                    && context.ContextId == normalizedContextId
                    && context.Generation == expectedGeneration
                    && context.CreateBy == ownerUserId
                    && _dbContext.Projects.Any(project =>
                        project.Id == context.ProjectId && project.CreateBy == ownerUserId
                    ),
                cancellationToken
            );

        if (projectConversation == null)
        {
            return null;
        }

        return await _dbContext
            .ProjectConversationBindings.AsNoTracking()
            .SingleOrDefaultAsync(
                binding =>
                    binding.ProjectConversationId == projectConversation.Id
                    && binding.AgentId == agentId
                    && binding.ExternalAgentName == normalizedAgentName
                    && binding.AgentflowNodeId == agentflowNodeId
                    && binding.IsActive,
                cancellationToken
            );
    }

    public async Task<ProjectConversationBinding> UpsertAsync(
        Guid projectId,
        string contextId,
        Guid agentId,
        string externalAgentName,
        string providerSessionId,
        string user,
        CancellationToken cancellationToken = default,
        int expectedGeneration = 0,
        string agentflowNodeId = ""
    )
    {
        var normalizedAgentName = NormalizeExternalAgentName(externalAgentName);
        var normalizedContextId = NormalizeContextId(contextId);
        var normalizedProviderSessionId = NormalizeProviderSessionId(providerSessionId);
        var ownerUserId = ResolveOwnerUserId();
        var normalizedUser = string.IsNullOrWhiteSpace(user) ? ownerUserId : user.Trim();
        if (!string.Equals(ownerUserId, normalizedUser, StringComparison.Ordinal))
        {
            throw new AgwException(ErrorCodes.InvalidParam);
        }
        await using var projectLease = await _applicationLock.AcquireAsync(
            ProjectLifecycleLock.GetResourceName(projectId),
            cancellationToken
        );
        await using var definitionLease = await _applicationLock.AcquireAsync(
            AgentDefinitionLock.GetResourceName(ownerUserId),
            cancellationToken
        );
        using var mutation = CancellationTokenSource.CreateLinkedTokenSource(
            cancellationToken,
            projectLease.HandleLostToken,
            definitionLease.HandleLostToken
        );
        cancellationToken = mutation.Token;
        if (!await _agentCatalog.IsOwnedTargetAsync(AgentRuntimeType.Agent, agentId, ownerUserId, cancellationToken))
        {
            throw new AgwException(ErrorCodes.ResourceNotFound);
        }
        var now = _timeProvider.GetUtcNow();

        if (string.IsNullOrWhiteSpace(normalizedAgentName))
        {
            throw new AgwException(ErrorCodes.InvalidParam, "External agent name is required.");
        }

        if (string.IsNullOrWhiteSpace(normalizedContextId))
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Context id is required.");
        }

        var projectConversationId =
            await _dbContext
                .ProjectConversations.AsNoTracking()
                .Where(context =>
                    context.ProjectId == projectId
                    && context.ContextId == normalizedContextId
                    && context.Generation == expectedGeneration
                    && context.CreateBy == ownerUserId
                    && _dbContext.Projects.Any(project =>
                        project.Id == context.ProjectId && project.CreateBy == ownerUserId
                    )
                )
                .Select(context => (Guid?)context.Id)
                .SingleOrDefaultAsync(cancellationToken)
            ?? throw new AgwException(ErrorCodes.ResourceNotFound, "Project context not found.");

        return await _coordinator.SaveAsync(
            new ProviderSessionSaveTarget(
                projectId,
                projectConversationId,
                expectedGeneration,
                agentId,
                normalizedAgentName
            )
            {
                AgentflowNodeId = agentflowNodeId,
            },
            async operation =>
            {
                var behavior = new ProjectConversationBehavior(operation.Conversation);
                var current = behavior.PrepareProviderSessionActivation(
                    agentId,
                    normalizedAgentName,
                    normalizedProviderSessionId,
                    normalizedUser,
                    now,
                    agentflowNodeId
                );
                if (current != null)
                {
                    return current;
                }

                // 先保存原记录的停用，新记录在第二次保存时加入，同一事务内两次保存都满足唯一生效约束。
                // The previous record's archive is saved first and the new record joins in the second save, so both saves in one transaction satisfy the single-active constraint.
                await operation.SaveChangesAsync(operation.CancellationToken);
                var binding = behavior.ActivateProviderSession(
                    agentId,
                    normalizedAgentName,
                    normalizedProviderSessionId,
                    normalizedUser,
                    now,
                    agentflowNodeId
                );
                await operation.SaveChangesAsync(operation.CancellationToken);
                return binding;
            },
            cancellationToken
        );
    }

    public Task AppendProviderTurnAsync(
        ProjectProviderSessionReference reference,
        string providerTurnId,
        Guid executionId,
        CancellationToken cancellationToken = default
    )
    {
        if (string.IsNullOrWhiteSpace(providerTurnId) || executionId == Guid.Empty)
            throw new AgwException(ErrorCodes.InvalidParam, "Provider turn identity is required.");
        return MutateProviderSessionAsync(
            reference,
            (behavior, owner, now) =>
            {
                var binding =
                    behavior.GetActiveProviderSessionBinding(
                        reference.AgentId,
                        NormalizeExternalAgentName(reference.ExternalAgentName),
                        reference.AgentflowNodeId
                    )
                    ?? throw new AgwException(
                        ErrorCodes.ResourceNotFound,
                        "Active provider session binding not found."
                    );
                var turns = ReadProviderTurns(binding.ProviderTurnsJson);
                var updatedTurns = behavior.AppendProviderTurn(
                    reference.AgentId,
                    NormalizeExternalAgentName(reference.ExternalAgentName),
                    reference.AgentflowNodeId,
                    turns,
                    providerTurnId.Trim(),
                    executionId,
                    owner,
                    now
                );
                if (updatedTurns.Count != turns.Count)
                    binding.ProviderTurnsJson = JsonSerializer.Serialize(updatedTurns, ProviderTurnJsonOptions);
                return true;
            },
            cancellationToken
        );
    }

    public async Task<IReadOnlyList<ProjectProviderTurn>> ReadProviderTurnsAsync(
        ProjectProviderSessionReference reference,
        CancellationToken cancellationToken = default
    )
    {
        var binding = await GetAsync(
            reference.ProjectId,
            reference.ContextId,
            reference.AgentId,
            reference.ExternalAgentName,
            cancellationToken,
            reference.Generation,
            reference.AgentflowNodeId
        );
        return binding == null
            ? []
            : ReadProviderTurns(binding.ProviderTurnsJson)
                .Select(turn => new ProjectProviderTurn(turn.ProviderTurnId, turn.ExecutionId))
                .ToArray();
    }

    public async Task ApplyCheckpointRebindAsync(
        Guid conversationId,
        ProjectProviderSessionRebind rebind,
        DateTimeOffset now,
        CancellationToken cancellationToken = default
    )
    {
        ArgumentNullException.ThrowIfNull(rebind);
        var owner = ResolveOwnerUserId();
        var conversation =
            await _dbContext
                .ProjectConversations.Include(item => item.Bindings)
                .SingleOrDefaultAsync(
                    item =>
                        item.Id == conversationId
                        && item.CreateBy == owner
                        && _dbContext.Projects.Any(project =>
                            project.Id == item.ProjectId && project.CreateBy == owner
                        ),
                    cancellationToken
                )
                .ConfigureAwait(false)
            ?? throw new AgwException(
                ErrorCodes.ConversationSessionConflict,
                "The active provider session changed before the checkpoint branch was committed."
            );

        var behavior = new ProjectConversationBehavior(conversation);
        var active = behavior.GetActiveProviderSessionBinding(rebind.AgentId, rebind.AgentflowNodeId);
        var turns = ReadProviderTurns(active.ProviderTurnsJson);
        var retainedTurns = behavior.RebindProviderSessionForCheckpoint(
            rebind.AgentId,
            rebind.AgentflowNodeId,
            rebind.ExpectedProviderSessionId,
            rebind.ProviderSessionId,
            turns,
            rebind.KeepTurnCount,
            owner,
            now
        );
        behavior.GetActiveProviderSessionBinding(rebind.AgentId, rebind.AgentflowNodeId).ProviderTurnsJson =
            JsonSerializer.Serialize(retainedTurns, ProviderTurnJsonOptions);
    }

    public async Task<IReadOnlyList<ProjectConversationBinding>> ListAsync(
        Guid projectId,
        Guid conversationId,
        CancellationToken cancellationToken = default
    )
    {
        EnsureConversationIdentity(projectId, conversationId);
        var ownerUserId = ResolveOwnerUserId();
        var exists = await _dbContext
            .ProjectConversations.AsNoTracking()
            .AnyAsync(
                conversation =>
                    conversation.Id == conversationId
                    && conversation.ProjectId == projectId
                    && conversation.CreateBy == ownerUserId
                    && _dbContext.Projects.Any(project =>
                        project.Id == conversation.ProjectId && project.CreateBy == ownerUserId
                    ),
                cancellationToken
            );
        if (!exists)
        {
            throw new AgwException(ErrorCodes.ResourceNotFound, "Project conversation not found.");
        }

        var bindings = await _dbContext
            .ProjectConversationBindings.AsNoTracking()
            .Where(binding => binding.ProjectConversationId == conversationId)
            .ToListAsync(cancellationToken);
        // 单个对话的记录数量有限，在内存中排序以兼容 SQLite 的 DateTimeOffset。
        // A single conversation has few records, so they are ordered in memory to stay compatible with SQLite's DateTimeOffset.
        return bindings
            .OrderByDescending(binding => binding.CreateTime)
            .ThenByDescending(binding => binding.Id)
            .ToList();
    }

    public Task ArchiveAsync(
        Guid projectId,
        Guid conversationId,
        Guid bindingId,
        CancellationToken cancellationToken = default
    )
    {
        EnsureConversationIdentity(projectId, conversationId);
        if (bindingId == Guid.Empty)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Binding id is required.");
        }

        var user = ResolveOwnerUserId();
        var now = _timeProvider.GetUtcNow();
        return _coordinator.ArchiveAsync(
            new ProviderSessionArchiveTarget(projectId, conversationId, bindingId),
            async operation =>
            {
                if (
                    new ProjectConversationBehavior(operation.Conversation).ArchiveProviderSession(bindingId, user, now)
                )
                {
                    await operation.SaveChangesAsync(operation.CancellationToken);
                }
            },
            cancellationToken
        );
    }

    private static void EnsureConversationIdentity(Guid projectId, Guid conversationId)
    {
        if (projectId == Guid.Empty || conversationId == Guid.Empty)
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Project id and conversation id are required.");
        }
    }

    private string ResolveOwnerUserId() => _userInfoService.RequiredUserId;

    private async Task<TResult> MutateProviderSessionAsync<TResult>(
        ProjectProviderSessionReference reference,
        Func<ProjectConversationBehavior, string, DateTimeOffset, TResult> mutate,
        CancellationToken cancellationToken
    )
    {
        if (reference.ProjectId == Guid.Empty || reference.AgentId == Guid.Empty || reference.Generation < 0)
            throw new AgwException(ErrorCodes.InvalidParam, "Provider session reference is invalid.");
        var externalAgentName = NormalizeExternalAgentName(reference.ExternalAgentName);
        var contextId = NormalizeContextId(reference.ContextId);
        if (string.IsNullOrWhiteSpace(externalAgentName) || string.IsNullOrWhiteSpace(contextId))
            throw new AgwException(ErrorCodes.InvalidParam, "Provider session reference is invalid.");

        var owner = ResolveOwnerUserId();
        await using var projectLease = await _applicationLock.AcquireAsync(
            ProjectLifecycleLock.GetResourceName(reference.ProjectId),
            cancellationToken
        );
        await using var definitionLease = await _applicationLock.AcquireAsync(
            AgentDefinitionLock.GetResourceName(owner),
            cancellationToken
        );
        using var mutation = CancellationTokenSource.CreateLinkedTokenSource(
            cancellationToken,
            projectLease.HandleLostToken,
            definitionLease.HandleLostToken
        );
        var token = mutation.Token;
        if (!await _agentCatalog.IsOwnedTargetAsync(AgentRuntimeType.Agent, reference.AgentId, owner, token))
            throw new AgwException(ErrorCodes.ResourceNotFound);

        var conversationId =
            await _dbContext
                .ProjectConversations.AsNoTracking()
                .Where(conversation =>
                    conversation.ProjectId == reference.ProjectId
                    && conversation.ContextId == contextId
                    && conversation.Generation == reference.Generation
                    && conversation.CreateBy == owner
                    && _dbContext.Projects.Any(project =>
                        project.Id == conversation.ProjectId && project.CreateBy == owner
                    )
                )
                .Select(conversation => (Guid?)conversation.Id)
                .SingleOrDefaultAsync(token)
                .ConfigureAwait(false)
            ?? throw new AgwException(ErrorCodes.ResourceNotFound, "Project context not found.");

        var target = new ProviderSessionSaveTarget(
            reference.ProjectId,
            conversationId,
            reference.Generation,
            reference.AgentId,
            externalAgentName
        )
        {
            AgentflowNodeId = reference.AgentflowNodeId,
        };
        var now = _timeProvider.GetUtcNow();
        return await _coordinator.SaveAsync(
            target,
            async operation =>
            {
                var result = mutate(new ProjectConversationBehavior(operation.Conversation), owner, now);
                await operation.SaveChangesAsync(operation.CancellationToken).ConfigureAwait(false);
                return result;
            },
            token
        );
    }

    /// <summary>
    /// 将可用的 context ID 转换为规范格式，并将空白输入保留为空字符串。
    /// </summary>
    private static string NormalizeContextId(string contextId)
    {
        if (string.IsNullOrWhiteSpace(contextId))
        {
            return string.Empty;
        }

        return ContextIdUtil.NormalizeContextId(contextId);
    }

    private static string NormalizeExternalAgentName(string externalAgentName)
    {
        if (string.IsNullOrWhiteSpace(externalAgentName))
        {
            return string.Empty;
        }

        return externalAgentName.Trim().ToLowerInvariant();
    }

    private static string NormalizeProviderSessionId(string providerSessionId)
    {
        if (string.IsNullOrWhiteSpace(providerSessionId))
        {
            throw new AgwException(ErrorCodes.InvalidParam, "Provider session id is required.");
        }

        return providerSessionId.Trim();
    }

    private static IReadOnlyList<ProviderSessionTurnState> ReadProviderTurns(string? providerTurnsJson)
    {
        if (string.IsNullOrWhiteSpace(providerTurnsJson))
            return [];

        var turns =
            JsonSerializer.Deserialize<ProviderSessionTurnState[]>(providerTurnsJson, ProviderTurnJsonOptions)
            ?? throw new AgwException(ErrorCodes.ConversationSessionConflict, "The provider turn state is invalid.");
        if (
            turns.Any(turn => string.IsNullOrWhiteSpace(turn.ProviderTurnId) || turn.ExecutionId == Guid.Empty)
            || turns.Select(turn => turn.ProviderTurnId).Distinct(StringComparer.Ordinal).Count() != turns.Length
        )
            throw new AgwException(ErrorCodes.ConversationSessionConflict, "The provider turn state is invalid.");
        return turns;
    }
}
