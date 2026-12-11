using System.Data;
using System.Data.Common;
using System.Security.Claims;
using Agw.Infrastructure.Data;
using Agw.Shared.Configuration;
using Agw.Shared.Data.Entities.Projects;
using Agw.Tests;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Npgsql;

namespace Agw.Projects.Tests;

public sealed class ProjectConversationWritesPostgresTests
{
    private static readonly DateTimeOffset StartedAt = new(2026, 11, 28, 10, 20, 8, TimeSpan.Zero);

    public static bool PostgresEnabled => IsolatedTestConnections.Postgres is not null;

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires an isolated PostgreSQL test database.")]
    public async Task WriteAsync_Postgres_SerializableAndSiblingConversationWrites_DoNotUpdateProjectRow()
    {
        var token = TestContext.Current.CancellationToken;
        var settings = new NpgsqlConnectionStringBuilder(IsolatedTestConnections.Postgres!) { Pooling = false };
        var databaseName = $"agw_project_write_{Guid.CreateVersion7():N}";
        await using var admin = new NpgsqlConnection(settings.ConnectionString);
        await admin.OpenAsync(token);
        await using (var create = new NpgsqlCommand($"CREATE DATABASE {databaseName}", admin))
        {
            await create.ExecuteNonQueryAsync(token);
        }

        try
        {
            settings.Database = databaseName;
            var setupOptions = new DbContextOptionsBuilder<AgwDbContext>();
            AgwDbContextOptionsConfigurator.Configure(
                setupOptions,
                DatabaseProvider.Postgres,
                settings.ConnectionString
            );
            var ownerUserId = $"project-owner-{Guid.CreateVersion7():N}";
            var projectId = Guid.CreateVersion7();
            var serializableConversationId = Guid.CreateVersion7();
            var siblingConversationId = Guid.CreateVersion7();
            using var userScope = UserInfoUtil.Push(
                new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, ownerUserId)], "test"))
            );

            await using (var setup = new AgwDbContext(setupOptions.Options))
            {
                await setup.Database.MigrateAsync(token);
                setup.Projects.Add(
                    new Project
                    {
                        Id = projectId,
                        Name = "Project write concurrency",
                        CreateBy = ownerUserId,
                    }
                );
                setup.ProjectConversations.AddRange(
                    new ProjectConversation
                    {
                        Id = serializableConversationId,
                        ProjectId = projectId,
                        ContextId = "serializable",
                        Title = "Serializable conversation",
                        CreateBy = ownerUserId,
                    },
                    new ProjectConversation
                    {
                        Id = siblingConversationId,
                        ProjectId = projectId,
                        ContextId = "sibling",
                        Title = "Sibling conversation",
                        CreateBy = ownerUserId,
                    }
                );
                await setup.SaveChangesAsync(token);
            }

            var serializableProjectUpdates = new ProjectUpdateCommandInterceptor();
            var siblingProjectUpdates = new ProjectUpdateCommandInterceptor();
            var serializableOptions = CreateOptions(settings.ConnectionString, serializableProjectUpdates);
            var siblingOptions = CreateOptions(settings.ConnectionString, siblingProjectUpdates);
            await using var serializableContext = new AgwDbContext(serializableOptions);
            await using var siblingContext = new AgwDbContext(siblingOptions);
            await using var serializableTransaction = await serializableContext.Database.BeginTransactionAsync(
                IsolationLevel.Serializable,
                token
            );

            Assert.True(
                await serializableContext
                    .ProjectConversations.AsNoTracking()
                    .AnyAsync(conversation => conversation.Id == serializableConversationId, token)
            );

            AddTurn(siblingContext, siblingConversationId);
            await siblingContext.SaveConversationChangesAsync(siblingConversationId, 0, token);

            AddTurn(serializableContext, serializableConversationId);
            await serializableContext.SaveConversationChangesAsync(serializableConversationId, 0, token);
            await serializableTransaction.CommitAsync(token);

            Assert.Equal(0, serializableProjectUpdates.ProjectUpdateCount);
            Assert.Equal(0, siblingProjectUpdates.ProjectUpdateCount);
            await using var verify = new AgwDbContext(setupOptions.Options);
            Assert.Equal(
                2,
                await verify
                    .ProjectConversationTurns.IgnoreQueryFilters([UserScopeQueryFilterNames.UserScope])
                    .CountAsync(token)
            );
        }
        finally
        {
            await using var drop = new NpgsqlCommand($"DROP DATABASE {databaseName} WITH (FORCE)", admin);
            await drop.ExecuteNonQueryAsync(CancellationToken.None);
        }
    }

    private static DbContextOptions<AgwDbContext> CreateOptions(
        string connectionString,
        DbCommandInterceptor commandInterceptor
    )
    {
        var options = new DbContextOptionsBuilder<AgwDbContext>();
        AgwDbContextOptionsConfigurator.Configure(options, DatabaseProvider.Postgres, connectionString);
        options.AddInterceptors(commandInterceptor);
        return options.Options;
    }

    private static void AddTurn(AgwDbContext context, Guid conversationId) =>
        context.ProjectConversationTurns.Add(
            new ProjectConversationTurn
            {
                Id = Guid.CreateVersion7(),
                ProjectConversationId = conversationId,
                TargetId = Guid.CreateVersion7(),
                RuntimeType = AgentRuntimeType.Agent,
                Status = ProjectConversationTurnStatus.Running,
                InputMessageId = Guid.CreateVersion7(),
                FirstSequence = 1,
                StepCount = 0,
                StartedAt = StartedAt,
            }
        );

    private sealed class ProjectUpdateCommandInterceptor : DbCommandInterceptor
    {
        public int ProjectUpdateCount { get; private set; }

        public override ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(
            DbCommand command,
            CommandEventData eventData,
            InterceptionResult<DbDataReader> result,
            CancellationToken cancellationToken = default
        )
        {
            if (
                command.CommandText.Contains("UPDATE \"project\"", StringComparison.OrdinalIgnoreCase)
                || command.CommandText.Contains("UPDATE project", StringComparison.OrdinalIgnoreCase)
            )
            {
                ProjectUpdateCount++;
            }

            return base.ReaderExecutingAsync(command, eventData, result, cancellationToken);
        }
    }
}
