using Agw.Agents.Application.Persistence;
using Agw.Agents.Contracts.Execution;
using Agw.Auth.Contracts;
using Agw.Infrastructure.Data;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace Agw.Infrastructure.Agents;

public sealed class DurableExecutionScopeMaintenance : IDurableExecutionScopeMaintenance, IExtensionExecutionUsage
{
    private readonly AgwDbContext _dbContext;
    private readonly TimeProvider _timeProvider;
    private readonly ILogger<DurableExecutionScopeMaintenance> _logger;
    private readonly IInProcessExtensionExecutionUsage? _inProcess;

    public DurableExecutionScopeMaintenance(
        AgwDbContext dbContext,
        TimeProvider timeProvider,
        ILogger<DurableExecutionScopeMaintenance> logger,
        IInProcessExtensionExecutionUsage? inProcess = null
    )
    {
        _dbContext = dbContext;
        _timeProvider = timeProvider;
        _logger = logger;
        _inProcess = inProcess;
    }

    public Task<bool> IsSessionCurrentAsync(
        Guid projectId,
        Guid conversationId,
        string ownerUserId,
        int expectedGeneration,
        CancellationToken cancellationToken = default
    ) =>
        _dbContext
            .ProjectConversations.AsNoTracking()
            .AnyAsync(
                conversation =>
                    conversation.Id == conversationId
                    && conversation.ProjectId == projectId
                    && conversation.CreateBy == ownerUserId
                    && conversation.Project!.CreateBy == ownerUserId
                    && conversation.Generation == expectedGeneration,
                cancellationToken
            );

    public async Task<bool> RepairAndCheckActiveExecutionsAsync(
        Guid projectId,
        Guid conversationId,
        string ownerUserId,
        CancellationToken cancellationToken = default
    )
    {
        var now = await DatabaseClock
            .GetUtcNowAsync(_dbContext, _timeProvider, cancellationToken)
            .ConfigureAwait(false);
        // 持有有效租约的执行正在某个实例上运行，不修复也不改写它的状态。
        // An execution holding a valid lease is running on some instance; it is neither repaired nor rewritten.
        if (
            await ActiveExecutions(projectId, conversationId, ownerUserId)
                .AnyAsync(
                    item => item.Status == DurableExecutionStatus.Running && item.LeaseExpiresAt > now,
                    cancellationToken
                )
                .ConfigureAwait(false)
        )
        {
            return true;
        }
        var ids = await ActiveExecutions(projectId, conversationId, ownerUserId)
            .Select(item => item.Id)
            .ToArrayAsync(cancellationToken)
            .ConfigureAwait(false);
        foreach (var id in ids)
        {
            await ValidateExecutionAsync(id, cancellationToken).ConfigureAwait(false);
        }
        return await ActiveExecutions(projectId, conversationId, ownerUserId)
            .AnyAsync(cancellationToken)
            .ConfigureAwait(false);
    }

    public async Task<bool> HasNonterminalExecutionsAsync(
        Guid extensionId,
        CancellationToken cancellationToken = default
    ) => (await ListNonterminalExecutionsAsync(extensionId, cancellationToken).ConfigureAwait(false)).Count != 0;

    public async Task<IReadOnlyList<ExtensionExecutionUsage>> ListNonterminalExecutionsAsync(
        Guid extensionId,
        CancellationToken cancellationToken = default
    )
    {
        using var systemScope = UserInfoUtil.PushSystemScope();
        var records = await ProjectManifests(
                _dbContext.DurableExecutions.AsNoTracking().Where(DurableExecutionQueries.Active)
            )
            .ToArrayAsync(cancellationToken)
            .ConfigureAwait(false);
        var usages = new List<ExtensionExecutionUsage>(_inProcess?.ListNonterminalExecutions(extensionId) ?? []);
        foreach (var record in records)
        {
            var scope = ReadScope(record);
            if (scope == null)
            {
                throw new AgwException(
                    ErrorCodes.EncryptedDataInvalid,
                    "An active durable execution manifest could not be read while checking extension usage."
                );
            }

            if (scope.ExtensionIds.Contains(extensionId))
            {
                usages.Add(new ExtensionExecutionUsage(record.Id, record.Status.ToString()));
            }
        }

        return usages.DistinctBy(usage => usage.ExecutionId).OrderBy(usage => usage.ExecutionId).ToArray();
    }

    public async Task<bool> ValidateExecutionAsync(Guid turnId, CancellationToken cancellationToken = default)
    {
        var row = await ReadAsync(turnId, cancellationToken).ConfigureAwait(false);
        if (row == null)
        {
            return false;
        }
        var scope = ReadScope(row);
        return await ValidateAsync(row, scope, cancellationToken).ConfigureAwait(false);
    }

    public async Task<DurableExecutionRecord?> LoadValidatedExecutionAsync(
        Guid turnId,
        CancellationToken cancellationToken = default
    )
    {
        DurableExecutionRecord? record;
        try
        {
            // Healthy segment starts load and decrypt exactly once; the store reuses this record.
            record = await _dbContext
                .DurableExecutions.AsNoTracking()
                .SingleOrDefaultAsync(item => item.Id == turnId, cancellationToken)
                .ConfigureAwait(false);
        }
        catch (AgwException exception) when (exception.Code == ErrorCodes.EncryptedDataInvalid.Code)
        {
            // Materialization can fail before an entity exists. Read scalar metadata for safe CAS quarantine.
            var damaged = await ReadAsync(turnId, cancellationToken).ConfigureAwait(false);
            if (damaged != null)
            {
                var scope = ReadScope(damaged);
                await QuarantineAsync(damaged, scope, cancellationToken).ConfigureAwait(false);
            }
            return null;
        }
        if (record == null)
        {
            return null;
        }
        var parsedScope = DurableExecutionManifestScopeReader.Read(record.ManifestJson, record.Id, record.UserId);
        var row = new StoredManifest(
            record.Id,
            record.UserId,
            record.ManifestJson,
            record.StateVersion,
            record.Status,
            record.ProjectId,
            record.ProjectConversationId,
            record.ScopeBackfilled,
            record.StateChangedAt
        );
        if (!await ValidateAsync(row, parsedScope, cancellationToken).ConfigureAwait(false))
        {
            return null;
        }
        return record;
    }

    private async Task<bool> ValidateAsync(
        StoredManifest row,
        DurableExecutionScope? scope,
        CancellationToken cancellationToken
    )
    {
        if (
            scope != null
            && row.ScopeBackfilled
            && row.ProjectId == scope.ProjectId
            && row.ProjectConversationId == scope.ProjectConversationId
        )
        {
            return true;
        }
        await QuarantineAsync(row, scope, cancellationToken).ConfigureAwait(false);
        return false;
    }

    private async Task QuarantineAsync(
        StoredManifest row,
        DurableExecutionScope? scope,
        CancellationToken cancellationToken
    )
    {
        var active = !DurableExecutionQueries.IsTerminal(row.Status);
        // Preserve a trusted index when ciphertext is unreadable; invalidate an explicitly contradicted index.
        var discardScope =
            !row.ScopeBackfilled
            || scope != null
                && (row.ProjectId != scope.ProjectId || row.ProjectConversationId != scope.ProjectConversationId);
        Guid? projectId = discardScope ? null : row.ProjectId;
        Guid? conversationId = discardScope ? null : row.ProjectConversationId;
        var now = _timeProvider.GetUtcNow();
        var changed = await _dbContext
            .DurableExecutions.Where(item => item.Id == row.Id && item.StateVersion == row.StateVersion)
            .ExecuteUpdateAsync(
                setters =>
                    setters
                        .SetProperty(item => item.ProjectId, projectId)
                        .SetProperty(item => item.ProjectConversationId, conversationId)
                        .SetProperty(item => item.Status, active ? DurableExecutionStatus.Failed : row.Status)
                        .SetProperty(item => item.StateVersion, Guid.CreateVersion7())
                        .SetProperty(item => item.StateChangedAt, active ? now : row.StateChangedAt)
                        .SetProperty(item => item.UpdateTime, now)
                        .SetProperty(item => item.UpdateBy, row.UserId),
                cancellationToken
            )
            .ConfigureAwait(false);
        if (changed == 0)
        {
            return; // In particular, a concurrent Interrupt must win without an error or state overwrite.
        }
        _logger.LogWarning(
            "Quarantined durable execution {TurnId}: invalid manifest or inconsistent scope. Payload retained for recovery.",
            row.Id
        );
    }

    private IQueryable<DurableExecutionRecord> ActiveExecutions(
        Guid projectId,
        Guid conversationId,
        string ownerUserId
    ) =>
        _dbContext
            .DurableExecutions.AsNoTracking()
            .InConversation(projectId, conversationId, ownerUserId)
            .Where(DurableExecutionQueries.Active);

    private Task<StoredManifest?> ReadAsync(Guid turnId, CancellationToken cancellationToken) =>
        ProjectManifests(_dbContext.DurableExecutions.AsNoTracking().Where(item => item.Id == turnId))
            .SingleOrDefaultAsync(cancellationToken);

    private static IQueryable<StoredManifest> ProjectManifests(IQueryable<DurableExecutionRecord> query) =>
        query.Select(item => new StoredManifest(
            item.Id,
            item.UserId,
            item.ManifestJson,
            item.StateVersion,
            item.Status,
            item.ProjectId,
            item.ProjectConversationId,
            item.ScopeBackfilled,
            item.StateChangedAt
        ));

    private DurableExecutionScope? ReadScope(StoredManifest row)
    {
        // Scalar projection intentionally avoids decrypting unrelated checkpoint/response fields.
        // Explicitly use the configured entity decryptor for the manifest alone.
        var entity = new DurableExecutionRecord { Id = row.Id, ManifestJson = row.ProtectedManifest };
        try
        {
            _dbContext.DecryptMaterializedEntity(entity);
            return DurableExecutionManifestScopeReader.Read(entity.ManifestJson, row.Id, row.UserId);
        }
        catch (AgwException exception) when (exception.Code == ErrorCodes.EncryptedDataInvalid.Code)
        {
            return null;
        }
    }

    private sealed record StoredManifest(
        Guid Id,
        string UserId,
        string ProtectedManifest,
        Guid StateVersion,
        DurableExecutionStatus Status,
        Guid? ProjectId,
        Guid? ProjectConversationId,
        bool ScopeBackfilled,
        DateTimeOffset StateChangedAt
    );
}
