using System.Security.Claims;
using System.Text.Json;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Contracts;
using Agw.Infrastructure.Data;
using Agw.Projects.Application.Persistence;
using Agw.Projects.Tests;
using Agw.Shared.Configuration;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Tests;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Npgsql;

namespace Agw.Infrastructure.Tests;

public sealed class InitialMigrationTests
{
    public static bool PostgresEnabled => !string.IsNullOrWhiteSpace(IsolatedTestConnections.Postgres);

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void GenerateScript_SqliteAndPostgres_CreatesCurrentSchema(bool usePostgres)
    {
        var options = new DbContextOptionsBuilder<AgwDbContext>();
        var provider = usePostgres ? DatabaseProvider.Postgres : DatabaseProvider.Sqlite;
        var connectionString = usePostgres
            ? "Host=localhost;Database=agw;Username=agw;Password=unused"
            : "Data Source=:memory:";
        AgwDbContextOptionsConfigurator.Configure(options, provider, connectionString);
        using var dbContext = new AgwDbContext(options.Options);

        Assert.False(dbContext.Database.HasPendingModelChanges());

        var migrations = dbContext.Database.GetMigrations().ToArray();
        Assert.EndsWith("_ReInit", migrations[0], StringComparison.Ordinal);
        var migration = migrations[^1];
        var migrator = dbContext.GetService<IMigrator>();
        var script = migrator.GenerateScript(
            Migration.InitialDatabase,
            migration,
            MigrationsSqlGenerationOptions.NoTransactions
        );

        foreach (
            var expected in new[]
            {
                "integration_connection",
                "plugin_installation",
                "protected_value",
                "project_memory",
                "project_conversation",
                "extension_id",
                "project_conversation_chat_history",
                "project_conversation_binding",
                "ux_project_conversation_binding_active",
                "ux_project_conversation_binding_session",
                "is_active = TRUE",
                "project_conversation_turn",
                "durable_execution",
                "execution_steer",
                "ix_execution_steer_turn_id_status_execution_id",
                "execution_instance",
                "execution_flow_model_call",
                "agentflow_node_mode_request",
                "scope_backfilled",
                "generation",
                "ix_durable_execution_scope_backfilled_user_id_id",
                "ix_durable_execution_user_id_project_id",
                "execution_stream_entry",
                "turn_sequence",
                "last_event_sequence",
                "agentflow_checkpoint",
                "agentflow_revision",
                "agentflow_block_member",
                "published_revision",
                "runtime_version",
                "external_agent_kind",
                "additional_directories",
                "response_schema",
                "lease_expires_at",
                "history_scope",
                "api_token",
                "user_memory",
                "normalized_name",
                "secret_hash",
                "create_by",
                "create_time",
                "user_id",
                "tools",
                "max_context_window_tokens",
                "max_output_tokens",
                "ck_model_token_limits",
                "ix_integration_connection_create_by_alias",
                "ix_event_source_create_by_managed_by_managed_key",
                "ix_event_subscription_create_by_managed_by_managed_key",
                "ix_event_delivery_subscription_id_id",
                "ix_event_delivery_attempt_delivery_id_attempt",
                "setting",
                "ix_setting_key",
                "ix_setting_user_id_key",
                "user_id IS NULL",
                "user_id IS NOT NULL",
                "DEFAULT 256000",
                "DEFAULT 64000",
            }
        )
        {
            Assert.Contains(expected, script, StringComparison.OrdinalIgnoreCase);
        }

        Assert.DoesNotContain("FOREIGN KEY", script, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("server_auth_state", script, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("agent_file_memory", script, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("building_blocks", script, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("project_context", script, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("project_task_record", script, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("tool_blocks", script, StringComparison.OrdinalIgnoreCase);

        if (usePostgres)
        {
            Assert.Contains("metadata jsonb", script, StringComparison.OrdinalIgnoreCase);
            Assert.Contains("uuid", script, StringComparison.OrdinalIgnoreCase);
            Assert.Contains("timestamp with time zone", script, StringComparison.OrdinalIgnoreCase);
        }
        else
        {
            Assert.Contains("\"metadata\" TEXT", script, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("jsonb", script, StringComparison.OrdinalIgnoreCase);
        }
    }

    [Fact]
    public async Task MigrateAsync_Sqlite_CreatesCurrentSchema()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);

        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(
                connection,
                migrations => migrations.MigrationsAssembly(AgwDbContextOptionsConfigurator.SqliteMigrationsAssembly)
            )
            .UseSnakeCaseNamingConvention()
            .Options;
        await using var dbContext = new AgwDbContext(options);

        await dbContext.Database.MigrateAsync(cancellationToken);

        var appliedMigrations = (await dbContext.Database.GetAppliedMigrationsAsync(cancellationToken)).ToArray();
        Assert.Equal(dbContext.Database.GetMigrations(), appliedMigrations);
        Assert.EndsWith("_ReInit", appliedMigrations[0], StringComparison.Ordinal);
        Assert.True(
            await ColumnIsNotNullAsync(connection, "project_conversation_binding", "is_active", cancellationToken)
        );
        Assert.Equal(
            "1",
            await ColumnDefaultAsync(connection, "project_conversation_binding", "is_active", cancellationToken)
        );
        Assert.True(
            await IndexHasColumnsAsync(
                connection,
                "project_conversation_binding",
                "ux_project_conversation_binding_session",
                [
                    "project_conversation_id",
                    "agent_id",
                    "external_agent_name",
                    "provider_session_id",
                    "agentflow_node_id",
                ],
                cancellationToken
            )
        );
        Assert.True(
            await IndexHasColumnsAsync(
                connection,
                "project_conversation_binding",
                "ux_project_conversation_binding_active",
                ["project_conversation_id", "agent_id", "external_agent_name", "agentflow_node_id"],
                cancellationToken
            )
        );
        Assert.True(await ColumnIsNotNullAsync(connection, "project", "additional_directories", cancellationToken));
        Assert.Equal(
            "'[]'",
            await ColumnDefaultAsync(connection, "project", "additional_directories", cancellationToken)
        );
        Assert.True(await ColumnExistsAsync(connection, "agent", "response_schema", cancellationToken));
        Assert.True(await ColumnExistsAsync(connection, "agent", "external_agent_kind", cancellationToken));
        Assert.True(await TableExistsAsync(connection, "project_conversation_turn", cancellationToken));
        Assert.True(
            await ColumnExistsAsync(connection, "project_conversation_chat_history", "turn_id", cancellationToken)
        );
        Assert.True(
            await ColumnIsNotNullAsync(connection, "project_conversation_chat_history", "purpose", cancellationToken)
        );
        Assert.True(await ColumnExistsAsync(connection, "durable_execution", "lease_epoch", cancellationToken));
        Assert.False(await ColumnExistsAsync(connection, "execution_stream_entry", "sequence", cancellationToken));
        Assert.True(
            await IndexHasColumnsAsync(
                connection,
                "execution_stream_entry",
                "ix_execution_stream_entry_turn_id_turn_sequence",
                ["turn_id", "turn_sequence"],
                cancellationToken
            )
        );
        Assert.True(await TableExistsAsync(connection, "setting", cancellationToken));
        Assert.False(await TableExistsAsync(connection, "server_auth_state", cancellationToken));
        Assert.True(await ColumnExistsAsync(connection, "durable_execution", "project_id", cancellationToken));
        Assert.True(
            await ColumnExistsAsync(connection, "durable_execution", "project_conversation_id", cancellationToken)
        );
        Assert.True(await ColumnExistsAsync(connection, "durable_execution", "scope_backfilled", cancellationToken));
        Assert.True(await TableExistsAsync(connection, "integration_connection", cancellationToken));
        Assert.True(await TableExistsAsync(connection, "plugin_installation", cancellationToken));
        Assert.True(await TableExistsAsync(connection, "project_memory", cancellationToken));
        Assert.True(await TableExistsAsync(connection, "project_conversation", cancellationToken));
        Assert.True(await ColumnExistsAsync(connection, "project_conversation", "generation", cancellationToken));
        Assert.True(await ColumnExistsAsync(connection, "project_conversation", "extension_id", cancellationToken));
        Assert.False(
            await ColumnExistsAsync(connection, "project_conversation", "session_generation", cancellationToken)
        );
        Assert.True(await TableExistsAsync(connection, "project_conversation_chat_history", cancellationToken));
        Assert.True(await TableExistsAsync(connection, "project_conversation_binding", cancellationToken));
        Assert.False(await TableExistsAsync(connection, "task_session_binding", cancellationToken));
        Assert.True(await TableExistsAsync(connection, "durable_execution", cancellationToken));
        Assert.True(await TableExistsAsync(connection, "execution_steer", cancellationToken));
        Assert.True(await TableExistsAsync(connection, "execution_instance", cancellationToken));
        Assert.True(await TableExistsAsync(connection, "execution_flow_model_call", cancellationToken));
        Assert.True(await TableExistsAsync(connection, "agentflow_node_mode_request", cancellationToken));
        Assert.False(await ColumnExistsAsync(connection, "agentflow_block_member", "is_manager", cancellationToken));
        Assert.True(await TableExistsAsync(connection, "execution_stream_entry", cancellationToken));
        Assert.True(await TableExistsAsync(connection, "agentflow_checkpoint", cancellationToken));
        Assert.True(await TableExistsAsync(connection, "api_token", cancellationToken));
        Assert.True(await TableExistsAsync(connection, "user_memory", cancellationToken));
        Assert.True(await ColumnExistsAsync(connection, "api_token", "create_by", cancellationToken));
        Assert.True(await ColumnExistsAsync(connection, "api_token", "create_time", cancellationToken));
        Assert.True(await ColumnExistsAsync(connection, "api_token", "secret_hash", cancellationToken));
        Assert.True(await ColumnExistsAsync(connection, "durable_execution", "user_id", cancellationToken));
        Assert.True(await ColumnExistsAsync(connection, "agentflow_checkpoint", "user_id", cancellationToken));
        Assert.False(await TableExistsAsync(connection, "job", cancellationToken));
        Assert.False(await TableExistsAsync(connection, "job_log", cancellationToken));
        Assert.True(await ColumnExistsAsync(connection, "agent", "tools", cancellationToken));
        Assert.True(await ColumnExistsAsync(connection, "agent", "enable", cancellationToken));
        Assert.True(await ColumnExistsAsync(connection, "agentflow", "enable", cancellationToken));
        Assert.True(await ColumnIsNotNullAsync(connection, "agent", "enable", cancellationToken));
        Assert.True(await ColumnIsNotNullAsync(connection, "agentflow", "enable", cancellationToken));
        Assert.Equal("1", await ColumnDefaultAsync(connection, "agent", "enable", cancellationToken));
        Assert.Equal("1", await ColumnDefaultAsync(connection, "agentflow", "enable", cancellationToken));
        Assert.True(await ColumnExistsAsync(connection, "project", "tools", cancellationToken));
        Assert.True(await ColumnExistsAsync(connection, "model", "max_context_window_tokens", cancellationToken));
        Assert.True(await ColumnExistsAsync(connection, "model", "max_output_tokens", cancellationToken));
        Assert.False(await ColumnExistsAsync(connection, "model", "max_tokens", cancellationToken));
        Assert.Equal(
            "256000",
            await ColumnDefaultAsync(connection, "model", "max_context_window_tokens", cancellationToken)
        );
        Assert.Equal("64000", await ColumnDefaultAsync(connection, "model", "max_output_tokens", cancellationToken));
        Assert.Contains(
            "ck_model_token_limits",
            await TableSqlAsync(connection, "model", cancellationToken),
            StringComparison.OrdinalIgnoreCase
        );
        Assert.False(await ColumnExistsAsync(connection, "agent", "building_blocks", cancellationToken));
        Assert.False(await TableExistsAsync(connection, "agent_file_memory", cancellationToken));
        Assert.False(await TableExistsAsync(connection, "project_context", cancellationToken));
        Assert.False(await TableExistsAsync(connection, "project_task_record", cancellationToken));
    }

    [Fact]
    public async Task MigrateAsync_SqliteFromPreviousMigration_DeletesAgentflowRowsAndKeepsTurns()
    {
        var token = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(token);
        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(
                connection,
                migrations => migrations.MigrationsAssembly(AgwDbContextOptionsConfigurator.SqliteMigrationsAssembly)
            )
            .UseSnakeCaseNamingConvention();
        await using var dbContext = new AgwDbContext(options.Options);

        await VerifyAgentflowRevisionUpgradeAsync(dbContext, token);
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires an isolated PostgreSQL test server.")]
    public async Task MigrateAsync_PostgresFromPreviousMigration_DeletesAgentflowRowsAndKeepsTurns()
    {
        var token = TestContext.Current.CancellationToken;
        var admin = new NpgsqlConnectionStringBuilder(IsolatedTestConnections.Postgres) { Pooling = false };
        var database = $"agw_agentflow_revision_migration_{Guid.NewGuid():N}";
        await using var connection = new NpgsqlConnection(admin.ConnectionString);
        await connection.OpenAsync(token);
        await using var create = new NpgsqlCommand($"CREATE DATABASE \"{database}\"", connection);
        await create.ExecuteNonQueryAsync(token);
        try
        {
            var target = new NpgsqlConnectionStringBuilder(admin.ConnectionString) { Database = database };
            var options = new DbContextOptionsBuilder<AgwDbContext>();
            AgwDbContextOptionsConfigurator.Configure(options, DatabaseProvider.Postgres, target.ConnectionString);
            await using var dbContext = new AgwDbContext(options.Options);

            await VerifyAgentflowRevisionUpgradeAsync(dbContext, token);
        }
        finally
        {
            await using var drop = new NpgsqlCommand($"DROP DATABASE \"{database}\" WITH (FORCE)", connection);
            await drop.ExecuteNonQueryAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task MigrateAsync_Sqlite_TraceMigrationPreservesLegacyRows()
    {
        var token = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(token);
        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(
                connection,
                migrations => migrations.MigrationsAssembly(AgwDbContextOptionsConfigurator.SqliteMigrationsAssembly)
            )
            .UseSnakeCaseNamingConvention()
            .Options;
        await using var dbContext = new AgwDbContext(options);

        await VerifyTraceMigrationPreservesLegacyRowsAsync(dbContext, token);
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires an isolated PostgreSQL test server.")]
    public async Task MigrateAsync_Postgres_TraceMigrationPreservesLegacyRows()
    {
        var token = TestContext.Current.CancellationToken;
        var admin = new NpgsqlConnectionStringBuilder(IsolatedTestConnections.Postgres) { Pooling = false };
        var database = $"agw_trace_migration_{Guid.NewGuid():N}";
        await using var connection = new NpgsqlConnection(admin.ConnectionString);
        await connection.OpenAsync(token);
        await using var create = new NpgsqlCommand($"CREATE DATABASE \"{database}\"", connection);
        await create.ExecuteNonQueryAsync(token);
        try
        {
            var target = new NpgsqlConnectionStringBuilder(admin.ConnectionString) { Database = database };
            var options = new DbContextOptionsBuilder<AgwDbContext>();
            AgwDbContextOptionsConfigurator.Configure(options, DatabaseProvider.Postgres, target.ConnectionString);
            await using var dbContext = new AgwDbContext(options.Options);

            await VerifyTraceMigrationPreservesLegacyRowsAsync(dbContext, token);
        }
        finally
        {
            await using var drop = new NpgsqlCommand($"DROP DATABASE \"{database}\" WITH (FORCE)", connection);
            await drop.ExecuteNonQueryAsync(CancellationToken.None);
        }
    }

    private static async Task VerifyTraceMigrationPreservesLegacyRowsAsync(
        AgwDbContext dbContext,
        CancellationToken token
    )
    {
        var previous = dbContext
            .Database.GetMigrations()
            .Single(name => name.EndsWith("_AddProjectConversationTurnTraceParent", StringComparison.Ordinal));
        await dbContext.GetService<IMigrator>().MigrateAsync(previous, token);

        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var matchedTraceId = Guid.CreateVersion7();
        var unmatchedTraceId = Guid.CreateVersion7();
        var matchedTaskId = Guid.CreateVersion7();
        var unmatchedTaskId = Guid.CreateVersion7();
        var agentflowId = Guid.CreateVersion7();
        var timestamp = new DateTimeOffset(2026, 11, 28, 12, 0, 0, TimeSpan.Zero);
        const string ownerUserId = "owner";
        using var user = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, ownerUserId)], "test"))
        );
        await dbContext.Database.ExecuteSqlInterpolatedAsync(
            $$"""
            INSERT INTO project (id, name, type, tools, environment_variables, create_by, create_time)
            VALUES ({{projectId}}, 'Trace migration project', 0, '[]', '{}', {{ownerUserId}}, {{timestamp}});
            """,
            token
        );

        await dbContext.Database.ExecuteSqlInterpolatedAsync(
            $$"""
            INSERT INTO project_conversation (id, project_id, context_id, create_by, create_time)
            VALUES ({{conversationId}}, {{projectId}}, 'matched-context', 'owner', {{timestamp}});
            """,
            token
        );
        await dbContext.Database.ExecuteSqlInterpolatedAsync(
            $$"""
            INSERT INTO agentflow_trace (id, start_time_utc, project_id, context_id, task_id, agentflow_id, extra,
                node_id, node_name, node_kind, input, duration_milliseconds, status)
            VALUES ({{matchedTraceId}}, {{timestamp}}, {{projectId}}, 'matched-context', {{matchedTaskId}}, {{agentflowId}},
                '{"agentflowRevision":3,"retained":"value"}', 'node-matched', 'Matched node', 'Agent', 'input', 123, 1);
            """,
            token
        );
        await dbContext.Database.ExecuteSqlInterpolatedAsync(
            $$"""
            INSERT INTO agentflow_trace (id, start_time_utc, project_id, context_id, task_id, agentflow_id, extra,
                node_id, node_name, node_kind, input, duration_milliseconds, status)
            VALUES ({{unmatchedTraceId}}, {{timestamp}}, {{projectId}}, 'unmatched-context', {{unmatchedTaskId}}, {{agentflowId}},
                '{"agentflowRevision":4}', 'node-unmatched', 'Unmatched node', 'Input', 'input', 456, 0);
            """,
            token
        );

        await dbContext.Database.MigrateAsync(token);

        Assert.Null((await dbContext.Projects.SingleAsync(item => item.Id == projectId, token)).Icon);
        var traces = await dbContext.Traces.IgnoreQueryFilters().OrderBy(trace => trace.Id).ToListAsync(token);
        Assert.Equal(2, traces.Count);
        var matched = Assert.Single(traces, trace => trace.Id == matchedTraceId);
        var unmatched = Assert.Single(traces, trace => trace.Id == unmatchedTraceId);
        Assert.Equal(conversationId, matched.ConversationId);
        Assert.Null(unmatched.ConversationId);
        Assert.Null(matched.TurnId);
        Assert.Null(matched.TraceId);
        Assert.Null(matched.SpanId);
        Assert.Equal("matched-context", matched.LegacyContextId);
        Assert.Equal("unmatched-context", unmatched.LegacyContextId);
        Assert.Equal(matchedTaskId, matched.Extra.LegacyTaskId!.Value);
        Assert.Equal(unmatchedTaskId, unmatched.Extra.LegacyTaskId!.Value);
        Assert.Equal(3, matched.Extra.AgentflowRevision);
        Assert.Equal(AgentflowNodeKind.Agent, matched.NodeKind!.Value);
        Assert.Equal(123L, matched.DurationMilliseconds!.Value);
        Assert.Equal(AgentflowNodeExecutionStatus.Failed, matched.Status!.Value);

        var extra = await dbContext
            .Database.SqlQuery<string>($"SELECT extra AS \"Value\" FROM trace WHERE id = {matchedTraceId}")
            .SingleAsync(token);
        using var extraDocument = JsonDocument.Parse(extra);
        Assert.Equal("value", extraDocument.RootElement.GetProperty("retained").GetString());

        if (dbContext.Database.IsSqlite())
        {
            var sqliteConnection = Assert.IsType<SqliteConnection>(dbContext.Database.GetDbConnection());
            Assert.True(await TableExistsAsync(sqliteConnection, "trace", token));
            Assert.False(await TableExistsAsync(sqliteConnection, "agentflow_trace", token));
            Assert.False(await ColumnExistsAsync(sqliteConnection, "trace", "task_id", token));
            Assert.False(await ColumnExistsAsync(sqliteConnection, "trace", "context_id", token));
            await using var foreignKeys = sqliteConnection.CreateCommand();
            foreignKeys.CommandText = "SELECT COUNT(*) FROM pragma_foreign_key_list('trace');";
            Assert.Equal(0, Convert.ToInt32(await foreignKeys.ExecuteScalarAsync(token)));
            Assert.True(
                await IndexHasColumnsAsync(
                    sqliteConnection,
                    "trace",
                    "ix_trace_trace_id_span_id",
                    ["trace_id", "span_id"],
                    token
                )
            );
            Assert.True(
                await IndexHasColumnsAsync(
                    sqliteConnection,
                    "trace",
                    "ix_trace_project_id_conversation_id",
                    ["project_id", "conversation_id"],
                    token,
                    unique: false
                )
            );
        }
        else
        {
            Assert.Equal(
                1,
                await dbContext
                    .Database.SqlQuery<int>(
                        $"SELECT COUNT(*) AS \"Value\" FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'trace'"
                    )
                    .SingleAsync(token)
            );
            Assert.Equal(
                0,
                await dbContext
                    .Database.SqlQuery<int>(
                        $"SELECT COUNT(*) AS \"Value\" FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'agentflow_trace'"
                    )
                    .SingleAsync(token)
            );
            Assert.Equal(
                0,
                await dbContext
                    .Database.SqlQuery<int>(
                        $"SELECT COUNT(*) AS \"Value\" FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'trace' AND column_name IN ('task_id', 'context_id')"
                    )
                    .SingleAsync(token)
            );
            Assert.Equal(
                0,
                await dbContext
                    .Database.SqlQuery<int>(
                        $"SELECT COUNT(*) AS \"Value\" FROM information_schema.table_constraints WHERE table_schema = current_schema() AND table_name = 'trace' AND constraint_type = 'FOREIGN KEY'"
                    )
                    .SingleAsync(token)
            );
            var indexes = await dbContext
                .Database.SqlQuery<string>(
                    $"""
                    SELECT indexdef AS "Value" FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'trace'
                    """
                )
                .ToListAsync(token);
            Assert.Contains(
                indexes,
                index =>
                    index.StartsWith("CREATE UNIQUE INDEX ix_trace_trace_id_span_id ", StringComparison.Ordinal)
                    && index.EndsWith("(trace_id, span_id)", StringComparison.Ordinal)
            );
            Assert.Contains(
                indexes,
                index =>
                    index.StartsWith("CREATE INDEX ix_trace_project_id_conversation_id ", StringComparison.Ordinal)
                    && index.EndsWith("(project_id, conversation_id)", StringComparison.Ordinal)
            );
        }

        var legacyTraces = new AgentflowTraceAppService(dbContext);
        var query = new AgentflowTraceQuery { ProjectId = projectId };
        var allNodes = await legacyTraces.ListAsync(query, token);
        Assert.Equal(2, allNodes.Total);
        Assert.Contains(
            allNodes.Items,
            node => node.Id == matchedTraceId && node.TaskId == matchedTaskId && node.ContextId == "matched-context"
        );
        Assert.Contains(
            allNodes.Items,
            node =>
                node.Id == unmatchedTraceId && node.TaskId == unmatchedTaskId && node.ContextId == "unmatched-context"
        );

        var cleanup = TestProjectPersistence.CreateDeletionCoordinator(dbContext);
        var target = new ProjectConversationDeletionTarget(projectId, conversationId, "matched-context", ownerUserId);
        Assert.True(await cleanup.ClearConversationRecordsAsync(target, token));
        var remaining = await legacyTraces.ListAsync(query, token);
        Assert.Equal(unmatchedTraceId, Assert.Single(remaining.Items).Id);
        Assert.True(await cleanup.DeleteProjectAsync(new ProjectDeletionTarget(projectId, ownerUserId), token));
        Assert.False(await dbContext.Traces.IgnoreQueryFilters().AnyAsync(token));
    }

    private static async Task VerifyAgentflowRevisionUpgradeAsync(AgwDbContext dbContext, CancellationToken token)
    {
        var previous = dbContext
            .Database.GetMigrations()
            .Single(name => name.EndsWith("_AddExecutionSteer", StringComparison.Ordinal));
        await dbContext.GetService<IMigrator>().MigrateAsync(previous, token);
        var flow = Guid.CreateVersion7();
        var turn = Guid.CreateVersion7();
        var conversation = Guid.CreateVersion7();
        var project = Guid.CreateVersion7();
        var task = Guid.CreateVersion7();
        var timestamp = new DateTimeOffset(2026, 11, 21, 12, 0, 0, TimeSpan.Zero);
        const string checkpoint = "{}";

        await dbContext.Database.ExecuteSqlInterpolatedAsync(
            $"""
            INSERT INTO agentflow (id, name, system_prompt, create_time)
            VALUES ({flow}, 'Legacy workflow', '', {timestamp});
            INSERT INTO agentflow_node (agentflow_id, node_id, kind, create_time)
            VALUES ({flow}, 'input', 10, {timestamp});
            INSERT INTO agentflow_edge (agentflow_id, edge_id, source_node_id, target_node_id, kind, create_time)
            VALUES ({flow}, 'edge', 'input', 'input', 0, {timestamp});
            INSERT INTO agentflow_checkpoint (id, source_turn_id, project_id, project_conversation_id, context_id,
                task_id, agentflow_id, user_id, is_durable, boundary_sequence, definition_fingerprint, markers_json,
                checkpoint_json, create_time)
            VALUES ({Guid.CreateVersion7()}, {turn}, {project}, {conversation}, 'context', {task}, {flow},
                'owner', {false}, 1, 'old', '[]', {checkpoint}, {timestamp});
            INSERT INTO agentflow_trace (id, start_time_utc, project_id, context_id, task_id, agentflow_id,
                node_id, node_kind, input, duration_milliseconds, status)
            VALUES ({Guid.CreateVersion7()}, {timestamp}, {project}, 'context', {task}, {flow}, 'input', 'Input', '', 0, 0);
            INSERT INTO project_conversation_turn (id, project_conversation_id, target_id, runtime_type, status,
                input_message_id, first_sequence, step_count, started_at)
            VALUES ({turn}, {conversation}, {flow}, 'agentflow', 'completed', {Guid.CreateVersion7()}, 1, 0, {timestamp});
            """,
            token
        );

        await dbContext.Database.MigrateAsync(token);

        Assert.False(await dbContext.Agentflows.IgnoreQueryFilters().AnyAsync(token));
        Assert.False(await dbContext.AgentflowNodes.IgnoreQueryFilters().AnyAsync(token));
        Assert.False(await dbContext.AgentflowEdges.IgnoreQueryFilters().AnyAsync(token));
        Assert.False(await dbContext.AgentflowCheckpoints.IgnoreQueryFilters().AnyAsync(token));
        Assert.False(await dbContext.Traces.IgnoreQueryFilters().AnyAsync(token));
        var extra = await dbContext
            .Database.SqlQuery<string>($"SELECT extra AS \"Value\" FROM project_conversation_turn WHERE id = {turn}")
            .SingleAsync(token);
        Assert.Equal("{}", extra);
    }

    private static async Task<bool> TableExistsAsync(
        SqliteConnection connection,
        string tableName,
        CancellationToken cancellationToken
    )
    {
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = $tableName;";
        command.Parameters.AddWithValue("$tableName", tableName);
        return Convert.ToInt64(await command.ExecuteScalarAsync(cancellationToken)) == 1;
    }

    private static async Task<bool> ColumnExistsAsync(
        SqliteConnection connection,
        string tableName,
        string columnName,
        CancellationToken cancellationToken
    )
    {
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT COUNT(*) FROM pragma_table_info($tableName) WHERE name = $columnName;";
        command.Parameters.AddWithValue("$tableName", tableName);
        command.Parameters.AddWithValue("$columnName", columnName);
        return Convert.ToInt64(await command.ExecuteScalarAsync(cancellationToken)) == 1;
    }

    private static async Task<string?> ColumnDefaultAsync(
        SqliteConnection connection,
        string tableName,
        string columnName,
        CancellationToken cancellationToken
    )
    {
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT dflt_value FROM pragma_table_info($tableName) WHERE name = $columnName;";
        command.Parameters.AddWithValue("$tableName", tableName);
        command.Parameters.AddWithValue("$columnName", columnName);
        return Convert.ToString(await command.ExecuteScalarAsync(cancellationToken));
    }

    private static async Task<string> TableSqlAsync(
        SqliteConnection connection,
        string tableName,
        CancellationToken cancellationToken
    )
    {
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = $tableName;";
        command.Parameters.AddWithValue("$tableName", tableName);
        return Convert.ToString(await command.ExecuteScalarAsync(cancellationToken)) ?? string.Empty;
    }

    private static async Task<bool> IndexIsUniqueAsync(
        SqliteConnection connection,
        string tableName,
        string indexName,
        CancellationToken cancellationToken
    )
    {
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT [unique] FROM pragma_index_list($tableName) WHERE name = $indexName;";
        command.Parameters.AddWithValue("$tableName", tableName);
        command.Parameters.AddWithValue("$indexName", indexName);
        return Convert.ToInt32(await command.ExecuteScalarAsync(cancellationToken)) == 1;
    }

    private static async Task<bool> IndexHasColumnsAsync(
        SqliteConnection connection,
        string tableName,
        string indexName,
        IReadOnlyList<string> expectedColumns,
        CancellationToken cancellationToken,
        bool unique = true
    )
    {
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT name FROM pragma_index_info($indexName) ORDER BY seqno;";
        command.Parameters.AddWithValue("$indexName", indexName);
        var actualColumns = new List<string>();
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            actualColumns.Add(reader.GetString(0));
        }

        return actualColumns.SequenceEqual(expectedColumns, StringComparer.Ordinal)
            && await IndexIsUniqueAsync(connection, tableName, indexName, cancellationToken) == unique;
    }

    private static async Task<bool> ColumnIsNotNullAsync(
        SqliteConnection connection,
        string tableName,
        string columnName,
        CancellationToken cancellationToken
    )
    {
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT [notnull] FROM pragma_table_info($tableName) WHERE name = $columnName;";
        command.Parameters.AddWithValue("$tableName", tableName);
        command.Parameters.AddWithValue("$columnName", columnName);
        return Convert.ToInt32(await command.ExecuteScalarAsync(cancellationToken)) == 1;
    }
}
