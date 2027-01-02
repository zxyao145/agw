using Agw.Agents.Application.Persistence;
using Agw.Auth.Application.Persistence;
using Agw.Auth.Contracts;
using Agw.Infrastructure.Data.Encryption;
using Agw.Integrations.Application.Persistence;
using Agw.Projects.Application.Persistence;
using Agw.Providers.Application.Persistence;
using Agw.Settings.Application.Persistence;
using Agw.Shared.Data.Abstractions;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Auth;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Data.Entities.Integrations;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Data.Entities.Providers;
using Agw.Shared.Data.Entities.Settings;
using Agw.Shared.Data.Entities.Skills;
using Agw.Shared.Data.Entities.Tools;
using Agw.Skills.Application.Persistence;
using Agw.Tools.Application.Persistence;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.EntityFrameworkCore.Storage.ValueConversion;

namespace Agw.Infrastructure.Data;

public partial class AgwDbContext
    : EFContext,
        IAgentsDbContext,
        IAgentConversationChangesWriter,
        IProjectsDbContext,
        IAuthDbContext,
        ISettingsDbContext,
        IIntegrationsDbContext,
        IProvidersDbContext,
        ISkillsDbContext,
        IToolsDbContext
{
    private static readonly IEncryptedDataProtector DefaultEncryptedDataProtector =
        new DataProtectionEncryptedDataProtector(new EphemeralDataProtectionProvider());
    private static readonly EncryptedMaterializationInterceptor MaterializationInterceptor = new();

    private readonly EncryptedPropertyProcessor _encryptedPropertyProcessor;

    bool IProjectsDbContext.SupportsDateTimeOffsetComparison => Database.IsNpgsql();

    public AgwDbContext(DbContextOptions<AgwDbContext> options)
        : this(options, DefaultEncryptedDataProtector) { }

    public AgwDbContext(DbContextOptions<AgwDbContext> options, IEncryptedDataProtector encryptedDataProtector)
        : base(options)
    {
        _encryptedPropertyProcessor = new EncryptedPropertyProcessor(encryptedDataProtector);
    }

    internal async Task ExecuteAndSaveAsync(Func<CancellationToken, Task> action, CancellationToken cancellationToken)
    {
        await using var transaction = await Database.BeginTransactionAsync(cancellationToken);
        await action(cancellationToken);
        await SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
    }

    public override int SaveChanges(bool acceptAllChangesOnSuccess)
    {
        PruneDeletedRelations();
        return SaveChangesWithEncryption(acceptAllChangesOnSuccess);
    }

    public override Task<int> SaveChangesAsync(
        bool acceptAllChangesOnSuccess,
        CancellationToken cancellationToken = default
    )
    {
        PruneDeletedRelations();
        return SaveChangesWithEncryptionAsync(acceptAllChangesOnSuccess, cancellationToken);
    }

    public DbSet<Provider> Providers => Set<Provider>();
    public DbSet<ProviderAuthConfig> ProviderAuthConfigs => Set<ProviderAuthConfig>();
    public DbSet<ApiToken> ApiTokens => Set<ApiToken>();
    public DbSet<AuthUser> AuthUsers => Set<AuthUser>();
    public DbSet<AuthExternalIdentity> AuthExternalIdentities => Set<AuthExternalIdentity>();
    public DbSet<AuthDesktopLoginGrant> AuthDesktopLoginGrants => Set<AuthDesktopLoginGrant>();
    public DbSet<AuthUserIdSequence> AuthUserIdSequences => Set<AuthUserIdSequence>();
    public DbSet<Setting> Settings => Set<Setting>();

    public DbSet<AgwAiModel> Models => Set<AgwAiModel>();
    public DbSet<ModelProviderRelation> ModelProviders => Set<ModelProviderRelation>();

    public DbSet<Agent> Agents => Set<Agent>();
    public DbSet<AgentA2AEndpoint> AgentA2AEndpoints => Set<AgentA2AEndpoint>();
    public DbSet<AgentConnectionRelation> AgentConnectionRelations => Set<AgentConnectionRelation>();
    public DbSet<AgentSessionStateEntry> AgentSessionStates => Set<AgentSessionStateEntry>();

    /// <summary>
    /// 获取 distributed execution 的 PostgreSQL 单行状态机集合。
    /// </summary>
    public DbSet<DurableExecutionRecord> DurableExecutions => Set<DurableExecutionRecord>();

    public DbSet<AgentflowCheckpointRecord> AgentflowCheckpoints => Set<AgentflowCheckpointRecord>();

    /// <summary>
    /// 获取 PostgreSQL event stream 实现的 append-only execution 消息集合。
    /// </summary>
    public DbSet<DurableExecutionEventRecord> DurableExecutionEvents => Set<DurableExecutionEventRecord>();
    public DbSet<DurableExecutionSteerRecord> DurableExecutionSteers => Set<DurableExecutionSteerRecord>();

    public DbSet<DurableExecutionInstanceRecord> DurableExecutionInstances => Set<DurableExecutionInstanceRecord>();

    public DbSet<DurableExecutionFlowModelCallRecord> DurableExecutionFlowModelCalls =>
        Set<DurableExecutionFlowModelCallRecord>();

    public DbSet<AgentflowNodeModeRequest> AgentflowNodeModeRequests => Set<AgentflowNodeModeRequest>();

    public DbSet<Skill> Skills => Set<Skill>();
    public DbSet<RemoteSkillCache> RemoteSkillCaches => Set<RemoteSkillCache>();
    public DbSet<AgentSkillRelation> AgentSkillRelations => Set<AgentSkillRelation>();

    public DbSet<McpServer> McpToolServers => Set<McpServer>();
    public DbSet<AgentMcpServerRelation> AgentMcpToolServers => Set<AgentMcpServerRelation>();

    public DbSet<Agentflow> Agentflows => Set<Agentflow>();
    public DbSet<AgentflowRevision> AgentflowRevisions => Set<AgentflowRevision>();
    public DbSet<AgentflowBlockMember> AgentflowBlockMembers => Set<AgentflowBlockMember>();
    public DbSet<AgentflowNode> AgentflowNodes => Set<AgentflowNode>();
    public DbSet<AgentflowEdge> AgentflowEdges => Set<AgentflowEdge>();
    public DbSet<ExecutionTrace> Traces => Set<ExecutionTrace>();

    public DbSet<Project> Projects => Set<Project>();
    public DbSet<ProjectMemoryEntry> ProjectMemories => Set<ProjectMemoryEntry>();
    public DbSet<UserMemory> UserMemories => Set<UserMemory>();
    public DbSet<ProjectSkillRelation> ProjectSkillRelations => Set<ProjectSkillRelation>();
    public DbSet<ProjectMcpServerRelation> ProjectMcpToolServers => Set<ProjectMcpServerRelation>();
    public DbSet<ProjectConnectionRelation> ProjectConnectionRelations => Set<ProjectConnectionRelation>();
    public DbSet<ProjectConversation> ProjectConversations => Set<ProjectConversation>();
    public DbSet<AgentUsage> AgentUsages => Set<AgentUsage>();
    public DbSet<ProjectConversationBinding> ProjectConversationBindings => Set<ProjectConversationBinding>();
    public DbSet<ProjectConversationChatHistory> ProjectConversationChatHistories =>
        Set<ProjectConversationChatHistory>();
    public DbSet<ProjectConversationTurn> ProjectConversationTurns => Set<ProjectConversationTurn>();

    public DbSet<PluginInstallation> PluginInstallations => Set<PluginInstallation>();
    public DbSet<PluginInstallationCredential> PluginInstallationCredentials => Set<PluginInstallationCredential>();
    public DbSet<Connection> Connections => Set<Connection>();
    public DbSet<ConnectionCredential> ConnectionCredentials => Set<ConnectionCredential>();

    protected override void OnConfiguring(DbContextOptionsBuilder optionsBuilder)
    {
        // 外部已打开的连接不会触发 ConnectionOpened。Pre-opened connections skip ConnectionOpened.
        if (
            optionsBuilder.Options.Extensions.OfType<RelationalOptionsExtension>().SingleOrDefault()?.Connection
            is SqliteConnection { State: System.Data.ConnectionState.Open } sqlite
        )
            SqliteUtcTicks.Register(sqlite);
        optionsBuilder.AddInterceptors(MaterializationInterceptor, SqliteUtcTicks.Instance);
        optionsBuilder.ReplaceService<IMigrationsModelDiffer, NoForeignKeyModelDiffer>();
        base.OnConfiguring(optionsBuilder);
    }

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        base.OnModelCreating(modelBuilder);
        ConfigureVersion7GuidKeys(modelBuilder);
        ConfigureProviderSpecificColumnTypes(modelBuilder);
        ConfigureUtcTimestamps(modelBuilder);
        if (Database.IsNpgsql())
        {
            modelBuilder.Entity<AuthExternalIdentity>().Property(identity => identity.Issuer).UseCollation("C");
            modelBuilder.Entity<AuthExternalIdentity>().Property(identity => identity.Subject).UseCollation("C");
        }
        EncryptedEntityMetadata.Validate(modelBuilder);
        modelBuilder.ApplySoftDeleteQueryFilters();
        modelBuilder.ApplyUserScopeQueryFilters(this);
    }

    internal string? CurrentUserId => UserInfoUtil.IsContextActive ? UserInfoUtil.UserId : null;

    internal bool UserScopeIsActive => UserInfoUtil.IsContextActive || UserInfoUtil.IsSystemScopeActive;

    internal bool UserScopeBypass => UserInfoUtil.IsSystemScopeActive;

    internal void DecryptMaterializedEntity(object entity)
    {
        _encryptedPropertyProcessor.DecryptMaterializedEntity(this, entity);
    }

    private int SaveChangesWithEncryption(bool acceptAllChangesOnSuccess)
    {
        var autoDetectChangesEnabled = ChangeTracker.AutoDetectChangesEnabled;
        if (autoDetectChangesEnabled)
        {
            ChangeTracker.DetectChanges();
        }

        var restores = _encryptedPropertyProcessor.EncryptPendingChanges(ChangeTracker);
        var plaintextRestored = false;
        try
        {
            ChangeTracker.AutoDetectChangesEnabled = false;
            var result = base.SaveChanges(acceptAllChangesOnSuccess: false);
            _encryptedPropertyProcessor.RestorePlaintext(restores);
            plaintextRestored = true;

            if (acceptAllChangesOnSuccess)
            {
                ChangeTracker.AcceptAllChanges();
            }

            return result;
        }
        finally
        {
            if (!plaintextRestored)
            {
                _encryptedPropertyProcessor.RestorePlaintext(restores);
            }

            ChangeTracker.AutoDetectChangesEnabled = autoDetectChangesEnabled;
        }
    }

    private async Task<int> SaveChangesWithEncryptionAsync(
        bool acceptAllChangesOnSuccess,
        CancellationToken cancellationToken
    )
    {
        var autoDetectChangesEnabled = ChangeTracker.AutoDetectChangesEnabled;
        if (autoDetectChangesEnabled)
        {
            ChangeTracker.DetectChanges();
        }

        var restores = _encryptedPropertyProcessor.EncryptPendingChanges(ChangeTracker);
        var plaintextRestored = false;
        try
        {
            ChangeTracker.AutoDetectChangesEnabled = false;
            var result = await base.SaveChangesAsync(acceptAllChangesOnSuccess: false, cancellationToken);
            _encryptedPropertyProcessor.RestorePlaintext(restores);
            plaintextRestored = true;

            if (acceptAllChangesOnSuccess)
            {
                ChangeTracker.AcceptAllChanges();
            }

            return result;
        }
        finally
        {
            if (!plaintextRestored)
            {
                _encryptedPropertyProcessor.RestorePlaintext(restores);
            }

            ChangeTracker.AutoDetectChangesEnabled = autoDetectChangesEnabled;
        }
    }

    private static void ConfigureVersion7GuidKeys(ModelBuilder modelBuilder)
    {
        foreach (var entityType in modelBuilder.Model.GetEntityTypes())
        {
            var primaryKey = entityType.FindPrimaryKey();
            if (primaryKey?.Properties.Count != 1 || primaryKey.Properties[0].ClrType != typeof(Guid))
            {
                continue;
            }

            modelBuilder
                .Entity(entityType.ClrType)
                .Property(primaryKey.Properties[0].Name)
                .HasValueGenerator<GuidVersion7ValueGenerator>();
        }
    }

    private void ConfigureProviderSpecificColumnTypes(ModelBuilder modelBuilder)
    {
        if (Database.IsNpgsql())
        {
            modelBuilder
                .Entity<ProjectConversationChatHistory>()
                .Property(history => history.Metadata)
                .HasColumnType("jsonb");
        }
        else
        {
            modelBuilder
                .HasDbFunction(() => SqliteUtcTicks.FromTimestamp(default))
                .HasName(SqliteUtcTicks.Name)
                .IsBuiltIn();
            modelBuilder
                .HasDbFunction(() => SqliteUtcTicks.ToSortableText(default!))
                .HasName("agw_utc_sort_text")
                .IsBuiltIn();
            // SQLite 不能比较文本形式的 DateTimeOffset；租约到期时间与用量结算时间保存为可比较的 64 位整数。
            // SQLite cannot compare DateTimeOffset text; the lease expiry and the usage settlement time are stored as comparable 64-bit integers.
            modelBuilder
                .Entity<DurableExecutionRecord>()
                .Property(execution => execution.LeaseExpiresAt)
                .HasConversion(new DateTimeOffsetToBinaryConverter());
            modelBuilder
                .Entity<ProjectConversationTurn>()
                .Property(turn => turn.UsageSettlesAt)
                .HasConversion(new DateTimeOffsetToBinaryConverter());
            ConfigureUtcTimestampColumns(modelBuilder);
        }
    }

    private static void ConfigureUtcTimestamps(ModelBuilder modelBuilder)
    {
        var utc = new ValueConverter<DateTimeOffset, DateTimeOffset>(
            value => value.ToUniversalTime(),
            value => value.ToUniversalTime()
        );
        foreach (var property in modelBuilder.Model.GetEntityTypes().SelectMany(entity => entity.GetProperties()))
        {
            if ((Nullable.GetUnderlyingType(property.ClrType) ?? property.ClrType) != typeof(DateTimeOffset))
                continue;

            // 沿用已有的存储格式。Keep the existing storage encoding.
            var encoding = property.GetValueConverter();
            if (encoding is null or DateTimeOffsetToBinaryConverter)
                property.SetValueConverter(utc.ComposeWith(encoding));
        }
    }

    private static void ConfigureUtcTimestampColumns(ModelBuilder modelBuilder)
    {
        var converter = new ValueConverter<DateTimeOffset, long>(
            value => value.UtcTicks,
            value => new DateTimeOffset(value, TimeSpan.Zero)
        );
        modelBuilder.Entity<DurableExecutionSteerRecord>().Property(steer => steer.CreateTime).HasConversion(converter);
        foreach (
            var entityType in modelBuilder
                .Model.GetEntityTypes()
                .Where(entity =>
                    entity.ClrType.Namespace
                        is "Agw.Shared.Data.Entities.Events"
                            or "Agw.Shared.Data.Entities.Notifications"
                    || entity.ClrType == typeof(BackgroundExecution)
                )
        )
        {
            foreach (
                var property in entityType
                    .GetProperties()
                    .Where(property =>
                        (Nullable.GetUnderlyingType(property.ClrType) ?? property.ClrType) == typeof(DateTimeOffset)
                    )
            )
                modelBuilder.Entity(entityType.ClrType).Property(property.Name).HasConversion(converter);
        }
    }

    private void PruneDeletedRelations()
    {
        var deletedAgentIds = ChangeTracker
            .Entries<Agent>()
            .Where(entry => entry.State == EntityState.Deleted)
            .Select(entry => entry.Entity.Id)
            .ToHashSet();
        var deletedProjectIds = ChangeTracker
            .Entries<Project>()
            .Where(entry => entry.State == EntityState.Deleted)
            .Select(entry => entry.Entity.Id)
            .ToHashSet();
        var deletedSkillIds = ChangeTracker
            .Entries<Skill>()
            .Where(entry => entry.State == EntityState.Deleted)
            .Select(entry => entry.Entity.Id)
            .ToHashSet();
        var deletedMcpToolServerIds = ChangeTracker
            .Entries<McpServer>()
            .Where(entry => entry.State == EntityState.Deleted)
            .Select(entry => entry.Entity.Id)
            .ToHashSet();
        var deletedPluginInstallationIds = ChangeTracker
            .Entries<PluginInstallation>()
            .Where(entry => entry.State == EntityState.Deleted)
            .Select(entry => entry.Entity.Id)
            .ToHashSet();
        var deletedConnectionIds = ChangeTracker
            .Entries<Connection>()
            .Where(entry => entry.State == EntityState.Deleted)
            .Select(entry => entry.Entity.Id)
            .ToHashSet();

        if (deletedProjectIds.Count > 0 || deletedSkillIds.Count > 0)
        {
            var projectSkillRelationsToRemove = ProjectSkillRelations
                .Where(relation =>
                    deletedProjectIds.Contains(relation.ProjectId) || deletedSkillIds.Contains(relation.SkillId)
                )
                .ToList();

            if (projectSkillRelationsToRemove.Count > 0)
            {
                ProjectSkillRelations.RemoveRange(projectSkillRelationsToRemove);
            }
        }

        if (deletedProjectIds.Count > 0 || deletedMcpToolServerIds.Count > 0)
        {
            var projectMcpRelationsToRemove = ProjectMcpToolServers
                .Where(relation =>
                    deletedProjectIds.Contains(relation.ProjectId)
                    || deletedMcpToolServerIds.Contains(relation.McpToolServerId)
                )
                .ToList();

            if (projectMcpRelationsToRemove.Count > 0)
            {
                ProjectMcpToolServers.RemoveRange(projectMcpRelationsToRemove);
            }
        }

        if (deletedPluginInstallationIds.Count > 0)
        {
            var pluginInstallationCredentialsToRemove = PluginInstallationCredentials
                .Where(credential => deletedPluginInstallationIds.Contains(credential.PluginInstallationId))
                .ToList();

            if (pluginInstallationCredentialsToRemove.Count > 0)
            {
                PluginInstallationCredentials.RemoveRange(pluginInstallationCredentialsToRemove);
            }
        }

        if (deletedConnectionIds.Count > 0)
        {
            var connectionCredentialsToRemove = ConnectionCredentials
                .Where(credential => deletedConnectionIds.Contains(credential.ConnectionId))
                .ToList();

            if (connectionCredentialsToRemove.Count > 0)
            {
                ConnectionCredentials.RemoveRange(connectionCredentialsToRemove);
            }
        }

        if (deletedAgentIds.Count > 0 || deletedConnectionIds.Count > 0)
        {
            var agentConnectionRelationsToRemove = AgentConnectionRelations
                .Where(relation =>
                    deletedAgentIds.Contains(relation.AgentId) || deletedConnectionIds.Contains(relation.ConnectionId)
                )
                .ToList();

            if (agentConnectionRelationsToRemove.Count > 0)
            {
                AgentConnectionRelations.RemoveRange(agentConnectionRelationsToRemove);
            }
        }

        if (deletedAgentIds.Count > 0 || deletedMcpToolServerIds.Count > 0)
        {
            var agentMcpRelationsToRemove = AgentMcpToolServers
                .Where(relation =>
                    deletedAgentIds.Contains(relation.AgentId)
                    || deletedMcpToolServerIds.Contains(relation.McpToolServerId)
                )
                .ToList();
            if (agentMcpRelationsToRemove.Count > 0)
            {
                AgentMcpToolServers.RemoveRange(agentMcpRelationsToRemove);
            }
        }

        if (deletedAgentIds.Count > 0 || deletedSkillIds.Count > 0)
        {
            var agentSkillRelationsToRemove = AgentSkillRelations
                .Where(relation =>
                    deletedAgentIds.Contains(relation.AgentId) || deletedSkillIds.Contains(relation.SkillId)
                )
                .ToList();
            if (agentSkillRelationsToRemove.Count > 0)
            {
                AgentSkillRelations.RemoveRange(agentSkillRelationsToRemove);
            }
        }

        if (deletedProjectIds.Count > 0 || deletedConnectionIds.Count > 0)
        {
            var projectConnectionRelationsToRemove = ProjectConnectionRelations
                .Where(relation =>
                    deletedProjectIds.Contains(relation.ProjectId)
                    || deletedConnectionIds.Contains(relation.ConnectionId)
                )
                .ToList();

            if (projectConnectionRelationsToRemove.Count > 0)
            {
                ProjectConnectionRelations.RemoveRange(projectConnectionRelationsToRemove);
            }
        }
    }
}
