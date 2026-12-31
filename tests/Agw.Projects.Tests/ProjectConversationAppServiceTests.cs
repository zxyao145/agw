using System.Data.Common;
using System.Security.Claims;
using System.Text.Json;
using Agw.Infrastructure.Data;
using Agw.Projects.Application.Persistence;
using Agw.Projects.Contracts.History;
using Agw.Shared;
using Agw.Shared.Configuration;
using Agw.Shared.Contracts.Conversations;
using Agw.Shared.Data.Entities.Executions;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Agw.Shared.Extensions;
using Agw.Shared.Utils;
using Agw.Testing;
using Agw.Tests;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.AI;
using Npgsql;

namespace Agw.Projects.Tests;

public class ProjectConversationAppServiceTests : IClassFixture<ProjectConversationAppServiceTests.SqliteSchemaFixture>
{
    private readonly SqliteSchemaFixture _databaseFixture;

    public ProjectConversationAppServiceTests(SqliteSchemaFixture databaseFixture)
    {
        _databaseFixture = databaseFixture;
    }

    [Fact]
    public async Task GetMessagePageAsync_AgentflowInputCopies_ReturnsEachTurnInputOnceAcrossPages()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var firstTurnId = Guid.Parse("018f0000-0000-7000-8000-000000000001");
        var secondTurnId = Guid.CreateVersion7();
        var missingInputTurnId = Guid.CreateVersion7();
        const string nodeScope = "agentflow:00000000000000000000000000000001:node:first";
        const string secondNodeScope = "agentflow:00000000000000000000000000000001:node:second";
        const string instructions = "Process the event.";
        const string eventReference = "Reference event data follows.\n{\"type\":\"code/commit\"}";
        const string inputText = instructions + eventReference;

        ProjectConversationChatHistory Record(
            long sequence,
            Guid turnId,
            ConversationMessagePurpose purpose,
            ChatMessage message,
            string? historyScope = null
        )
        {
            var id = message.MessageId is { } messageId ? Guid.Parse(messageId) : Guid.CreateVersion7();
            message.MessageId = id.ToString("D");
            var record = CreateRecord(conversationId, turnId, sequence, message, TaskExecutionStatus.Succeeded);
            record.Id = id;
            record.TurnId = turnId;
            record.StepIndex = 0;
            record.Purpose = purpose;
            record.HistoryScope = historyScope;
            return record;
        }

        ChatMessage User(string text, string author = Constants.DefaultInputAuthor, string? messageId = null) =>
            new(ChatRole.User, text) { AuthorName = author, MessageId = messageId };

        var records = new[]
        {
            Record(
                0,
                firstTurnId,
                ConversationMessagePurpose.Input,
                new ChatMessage(ChatRole.User, [new TextContent(instructions), new TextContent(eventReference)])
                {
                    AuthorName = Constants.DefaultInputAuthor,
                    MessageId = firstTurnId.ToString("D"),
                }
            ),
            Record(
                1,
                firstTurnId,
                ConversationMessagePurpose.Message,
                User(inputText, messageId: "8a2edb2b-9434-0257-9aa5-4bb4d911a817"),
                nodeScope
            ),
            Record(
                2,
                firstTurnId,
                ConversationMessagePurpose.Message,
                User(inputText, messageId: "00ede984-e05f-8453-aa8e-7683c694a756"),
                secondNodeScope
            ),
            Record(
                3,
                firstTurnId,
                ConversationMessagePurpose.Message,
                new ChatMessage(ChatRole.User, [new TextContent(instructions), new TextContent(eventReference)])
                {
                    AuthorName = Constants.DefaultInputAuthor,
                    AdditionalProperties = new AdditionalPropertiesDictionary { ["agentflowInput"] = true },
                },
                nodeScope
            ),
            Record(4, firstTurnId, ConversationMessagePurpose.Message, User(inputText, "human"), nodeScope),
            Record(5, firstTurnId, ConversationMessagePurpose.Message, User("another question"), nodeScope),
            Record(
                6,
                firstTurnId,
                ConversationMessagePurpose.Message,
                new ChatMessage(
                    ChatRole.User,
                    [new TextContent(inputText), new DataContent(new byte[] { 1, 2, 3 }, "image/png")]
                )
                {
                    AuthorName = Constants.DefaultInputAuthor,
                },
                nodeScope
            ),
            Record(7, firstTurnId, ConversationMessagePurpose.Message, new ChatMessage(ChatRole.Assistant, "answer")),
            Record(8, secondTurnId, ConversationMessagePurpose.Input, User(inputText)),
            Record(9, secondTurnId, ConversationMessagePurpose.Message, User(inputText), nodeScope),
            Record(10, secondTurnId, ConversationMessagePurpose.Message, new ChatMessage(ChatRole.Assistant, "again")),
            Record(11, missingInputTurnId, ConversationMessagePurpose.Message, User(inputText), nodeScope),
        };
        records[2].StepIndex = 2;
        using (var payload = JsonDocument.Parse(records[9].ConversationPayload!))
            records[9].ConversationPayload = JsonSerializer.Serialize(
                payload.RootElement,
                new JsonSerializerOptions(JsonSerializerDefaults.Web)
            );
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.Add(CreateContext(conversationId, projectId, "conversation", "History"));
            foreach (var (turnId, inputIndex, lastSequence) in new[] { (firstTurnId, 0, 7L), (secondTurnId, 8, 10L) })
            {
                seedContext.ProjectConversationTurns.Add(
                    new ProjectConversationTurn
                    {
                        Id = turnId,
                        ProjectConversationId = conversationId,
                        TargetId = Guid.CreateVersion7(),
                        RuntimeType = AgentRuntimeType.Agentflow,
                        Status = ProjectConversationTurnStatus.Completed,
                        InputMessageId = records[inputIndex].Id,
                        FirstSequence = inputIndex,
                        LastSequence = lastSequence,
                        StartedAt = TimeProvider.System.GetUtcNow(),
                    }
                );
            }
            seedContext.ProjectConversationTurns.Add(
                new ProjectConversationTurn
                {
                    Id = missingInputTurnId,
                    ProjectConversationId = conversationId,
                    TargetId = Guid.CreateVersion7(),
                    RuntimeType = AgentRuntimeType.Agentflow,
                    Status = ProjectConversationTurnStatus.Completed,
                    InputMessageId = Guid.CreateVersion7(),
                    FirstSequence = 11,
                    LastSequence = 11,
                    StartedAt = TimeProvider.System.GetUtcNow(),
                }
            );
            seedContext.ProjectConversationChatHistories.AddRange(records);
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);
        var expected = records
            .Where(record => record.ConversationSequence is not (1 or 2 or 9))
            .Select(record => record.Id.ToString("D"));
        foreach (
            var direction in new[]
            {
                ProjectConversationMessageDirection.Newer,
                ProjectConversationMessageDirection.Older,
            }
        )
        {
            var ids = new List<string>();
            string? cursor = null;
            ProjectConversationMessagePageResponse page;
            do
            {
                page = (
                    await service.GetMessagePageAsync(
                        projectId,
                        conversationId,
                        new ProjectConversationMessagesQuery
                        {
                            Direction = direction,
                            Cursor = cursor,
                            PageSize = 2,
                        },
                        cancellationToken
                    )
                )!;
                Assert.InRange(page.Items.Count, 1, 2);
                if (page.HasMore)
                    Assert.Equal(2, page.Items.Count);
                if (direction == ProjectConversationMessageDirection.Newer)
                    ids.AddRange(page.Items.Select(message => message.MessageId));
                else
                    ids.InsertRange(0, page.Items.Select(message => message.MessageId));
                cursor = page.NextCursor;
            } while (page.HasMore);

            Assert.Null(page.NextCursor);
            Assert.DoesNotContain(records[1].Id.ToString("D"), ids);
            Assert.DoesNotContain(records[2].Id.ToString("D"), ids);
            Assert.DoesNotContain(records[9].Id.ToString("D"), ids);
            Assert.Equal(expected, ids);
        }

        var turnMessages = await new ConversationTurnQueryService(
            dbContext,
            new TestUserInfoService()
        ).GetMessagesAsync(
            new ConversationTurnMessagesQuery { ConversationId = conversationId, TurnId = firstTurnId },
            cancellationToken
        );
        Assert.Equal([0L, 3L, 4L, 5L, 6L, 7L], turnMessages!.Items.Select(item => item.Sequence));
        Assert.Equal(
            [instructions, eventReference],
            turnMessages.Items[0].Message.Contents.OfType<AgwTextContent>().Select(content => content.Content)
        );
    }

    [Fact]
    public async Task ListResponsesAsync_PaginatesWithStableOrderingAndContextFilter()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);

        var counter = new CommandCounterInterceptor();
        var options = CreateOptions(connection, counter);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var conversationIds = Enumerable
            .Range(1, 12)
            .Select(index => Guid.Parse($"00000000-0000-0000-0000-{index:D12}"))
            .ToList();
        var updateTime = TimeProvider.System.GetUtcNow();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.AddRange(
                conversationIds.Select(
                    (id, index) =>
                    {
                        var conversation = CreateContext(id, projectId, $"context-{index + 1}", $"Chat {index + 1}");
                        conversation.UpdateTime = updateTime;
                        return conversation;
                    }
                )
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        counter.Reset();
        var firstPage = await service.ListResponsesAsync(
            projectId,
            new ProjectConversationListQuery { PageSize = 10 },
            cancellationToken
        );
        var fullPageCommands = counter.ReaderCommandCount;
        counter.Reset();
        var secondPage = await service.ListResponsesAsync(
            projectId,
            new ProjectConversationListQuery { PageIndex = 2, PageSize = 10 },
            cancellationToken
        );
        Assert.Equal(fullPageCommands - 1, counter.ReaderCommandCount);
        counter.Reset();
        var filtered = await service.ListResponsesAsync(
            projectId,
            new ProjectConversationListQuery { ContextId = "context-4" },
            cancellationToken
        );
        Assert.Equal(fullPageCommands - 1, counter.ReaderCommandCount);

        var expectedIds = conversationIds.OrderByDescending(id => id).ToList();
        Assert.Equal(12, firstPage.Total);
        Assert.Equal(10, firstPage.Items.Count);
        Assert.Equal(expectedIds.Take(10), firstPage.Items.Select(item => item.ConversationId));
        Assert.Equal(expectedIds.Skip(10), secondPage.Items.Select(item => item.ConversationId));
        Assert.Equal(12, secondPage.Total);
        Assert.Equal(2, secondPage.PageIndex);
        Assert.Equal(10, secondPage.PageSize);
        var filteredConversation = Assert.Single(filtered.Items);
        Assert.Equal("context-4", filteredConversation.ContextId);
        Assert.Equal(1, filtered.Total);

        foreach (var pageIndex in new[] { 3, int.MaxValue })
        {
            var beyond = await service.ListResponsesAsync(
                projectId,
                new ProjectConversationListQuery { PageIndex = pageIndex, PageSize = 10 },
                cancellationToken
            );
            Assert.Empty(beyond.Items);
            Assert.Equal(12, beyond.Total);
        }
    }

    [Fact]
    public async Task ListResponsesAsync_Sqlite_UsesDatabasePagingAndRanksTasksByUtcInstant()
    {
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(TestContext.Current.CancellationToken);
        _databaseFixture.CopySchemaTo(connection, TestContext.Current.CancellationToken);
        var counter = new CommandCounterInterceptor();
        await using var db = new AgwDbContext(CreateOptions(connection, counter));
        await AssertConversationRankingAsync(db, counter);
    }

    [Fact]
    public async Task ListResponsesAsync_Sqlite_OrdersEquivalentUtcTimesAndOffsetsAcrossPages()
    {
        var token = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(token);
        _databaseFixture.CopySchemaTo(connection, token);
        await using var db = new AgwDbContext(CreateOptions(connection));
        var projectId = Guid.CreateVersion7();
        db.Projects.Add(CreateProject(projectId, "Project"));
        var ids = Enumerable.Range(1, 12).Select(i => Guid.Parse($"00000000-0000-0000-0000-{i:D12}")).ToArray();
        for (var i = 0; i < ids.Length; i++)
            db.ProjectConversations.Add(CreateContext(ids[i], projectId, $"context-{i}", $"Conversation {i}"));
        await db.SaveChangesAsync(token);

        string[] timestamps =
        [
            "2026-12-01 01:00:00.000+00:00",
            "2026-12-01 01:00:00+00:00",
            "2026-12-01 01:00:00.1000+00:00",
            "2026-12-01 01:00:00.1+00:00",
            "2026-12-01 01:00:00.1000001+00:00",
            "2026-12-01 09:00:00.1000002+08:00",
            "2026-12-01 01:00:00.2+00:00",
            "2026-12-01 01:00:00.20+00:00",
            "2026-12-01 01:00:00.3+00:00",
            "2026-12-01 01:00:00.30+00:00",
            "2026-12-01 01:00:00.4+00:00",
            "2026-12-01 01:00:00.40+00:00",
        ];
        for (var i = 0; i < ids.Length; i++)
            await db.Database.ExecuteSqlInterpolatedAsync(
                $"UPDATE project_conversation SET create_time = {timestamps[i]}, update_time = NULL WHERE id = {ids[i]}",
                token
            );

        var service = CreateService(db);
        var first = await service.ListResponsesAsync(
            projectId,
            new ProjectConversationListQuery { PageSize = 10 },
            token
        );
        var second = await service.ListResponsesAsync(
            projectId,
            new ProjectConversationListQuery { PageSize = 10, PageIndex = 2 },
            token
        );
        Assert.Equal(ids.Reverse(), first.Items.Concat(second.Items).Select(item => item.ConversationId));

        await db.Database.ExecuteSqlInterpolatedAsync(
            $"UPDATE project_conversation SET create_time = {"2026-12-01 01:00:00.1000002+00:00"} WHERE id = {ids[5]}",
            token
        );
        first = await service.ListResponsesAsync(projectId, new ProjectConversationListQuery { PageSize = 10 }, token);
        second = await service.ListResponsesAsync(
            projectId,
            new ProjectConversationListQuery { PageSize = 10, PageIndex = 2 },
            token
        );
        Assert.Equal(ids.Reverse(), first.Items.Concat(second.Items).Select(item => item.ConversationId));
    }

    [Fact]
    public async Task SetFavoriteAsync_Sqlite_PreservesActivityAndPagesFavorites()
    {
        var token = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(token);
        _databaseFixture.CopySchemaTo(connection, token);
        await using var db = new AgwDbContext(CreateOptions(connection));
        await AssertFavoritesAsync(db);
    }

    [Fact]
    public async Task SetFavoriteAsync_MissingOrOutsideScope_ReturnsResourceNotFound()
    {
        var token = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(token);
        _databaseFixture.CopySchemaTo(connection, token);
        await using var db = new AgwDbContext(CreateOptions(connection));
        var service = CreateService(db);
        var project = CreateProject(Guid.CreateVersion7(), "Project");
        var other = CreateProject(Guid.CreateVersion7(), "Other");
        var foreign = CreateProject(Guid.CreateVersion7(), "Foreign");
        foreign.CreateBy = "another-user";
        var own = CreateContext(Guid.CreateVersion7(), project.Id, "own", "Own");
        var inaccessible = CreateContext(Guid.CreateVersion7(), foreign.Id, "foreign", "Foreign");
        inaccessible.CreateBy = foreign.CreateBy;
        db.Projects.AddRange(project, other, foreign);
        db.ProjectConversations.AddRange(own, inaccessible);
        await db.SaveChangesAsync(token);

        foreach (
            var (projectId, id) in new[]
            {
                (other.Id, own.Id),
                (foreign.Id, inaccessible.Id),
                (project.Id, Guid.NewGuid()),
            }
        )
        {
            var error = await Assert.ThrowsAsync<AgwException>(() =>
                service.SetFavoriteAsync(new(projectId, id, true), token)
            );
            Assert.Equal(ErrorCodes.ResourceNotFound.Code, error.Code);
        }
        Assert.False(await db.ProjectConversations.AnyAsync(c => c.FavoritedAt != null, token));
    }

    private static async Task AssertFavoritesAsync(AgwDbContext db)
    {
        var token = TestContext.Current.CancellationToken;
        var now = new DateTimeOffset(2026, 12, 1, 1, 0, 0, TimeSpan.Zero);
        var clock = new TestTimeProvider(now);
        var service = CreateService(db, timeProvider: clock);
        var projectId = Guid.CreateVersion7();
        db.Projects.Add(CreateProject(projectId, "Project"));
        var rows = Enumerable
            .Range(1, 23)
            .Select(i =>
                CreateContext(
                    Guid.Parse($"00000000-0000-0000-0000-{i:D12}"),
                    projectId,
                    $"context-{i}",
                    $"Conversation {i}"
                )
            )
            .ToArray();
        for (var i = 0; i < rows.Length; i++)
        {
            rows[i].CreateTime = now.AddDays(-30);
            rows[i].UpdateTime = i == 0 ? null : now.AddDays(-i);
            rows[i].Generation = 2;
            rows[i].HistoryRevision = 5;
        }
        db.ProjectConversations.AddRange(rows);
        await db.SaveChangesAsync(token);
        var history = await service.ListResponsesAsync(projectId, new(), token);
        Assert.All(history.Items, item => Assert.False(item.IsFavorite));
        foreach (var row in rows.Skip(1).Take(20))
            await service.SetFavoriteAsync(new(projectId, row.Id, true), token);
        clock.SetUtcNow(now.AddMinutes(1));
        await service.SetFavoriteAsync(new(projectId, rows[0].Id, true), token);
        clock.SetUtcNow(now.AddMinutes(2));
        await service.SetFavoriteAsync(new(projectId, rows[1].Id, true), token);

        var query = new ProjectConversationListQuery { FavoritesOnly = true };
        var first = await service.ListResponsesAsync(projectId, query, token);
        var second = await service.ListResponsesAsync(projectId, query with { PageIndex = 2 }, token);
        Assert.Equal(21, first.Total);
        Assert.Equal(20, first.Items.Count);
        Assert.All(first.Items, item => Assert.True(item.IsFavorite));
        Assert.Equal(rows[0].Id, first.Items[0].ConversationId);
        Assert.Equal(
            rows.Skip(2).Take(19).Reverse().Select(c => c.Id),
            first.Items.Skip(1).Select(c => c.ConversationId)
        );
        Assert.Equal(rows[1].Id, Assert.Single(second.Items).ConversationId);
        var updated = await service.ListResponsesAsync(projectId, new(), token);
        Assert.Equal(history.Items.Select(c => c.ConversationId), updated.Items.Select(c => c.ConversationId));
        Assert.True(updated.Items[0].IsFavorite);
        Assert.True((await service.GetResponseAsync(projectId, rows[0].Id, token))!.IsFavorite);

        foreach (var row in rows.Take(2))
        {
            var stored = await db.ProjectConversations.AsNoTracking().SingleAsync(c => c.Id == row.Id, token);
            Assert.Equal(row.Id == rows[0].Id ? now.AddMinutes(1) : now, stored.FavoritedAt);
            Assert.Equal(row.UpdateTime, stored.UpdateTime);
            Assert.Equal(2, stored.Generation);
            Assert.Equal(5, stored.HistoryRevision);
            await service.SetFavoriteAsync(new(projectId, row.Id, false), token);
            await service.SetFavoriteAsync(new(projectId, row.Id, false), token);
            var detail = await service.GetResponseAsync(projectId, row.Id, token);
            Assert.False(detail!.IsFavorite);
            Assert.Equal(row.UpdateTime, detail.UpdateTime);
        }
        Assert.Equal(19, (await service.ListResponsesAsync(projectId, query, token)).Total);
    }

    public static bool PostgresEnabled => IsolatedTestConnections.Postgres != null;

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires an isolated PostgreSQL test database.")]
    public Task ListResponsesAsync_Postgres_UsesDatabasePagingAndRanksTasksByUtcInstant() =>
        WithPostgresAsync(AssertConversationRankingAsync);

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires an isolated PostgreSQL test database.")]
    public Task SetFavoriteAsync_Postgres_PreservesActivityAndPagesFavorites() =>
        WithPostgresAsync((db, _) => AssertFavoritesAsync(db));

    private static async Task WithPostgresAsync(Func<AgwDbContext, CommandCounterInterceptor, Task> test)
    {
        var token = TestContext.Current.CancellationToken;
        var settings = new NpgsqlConnectionStringBuilder(IsolatedTestConnections.Postgres!) { Pooling = false };
        var name = $"agw_conversation_list_{Guid.NewGuid():N}";
        await using var admin = new NpgsqlConnection(settings.ConnectionString);
        await admin.OpenAsync(token);
        await using (var create = new NpgsqlCommand($"CREATE DATABASE {name}", admin))
            await create.ExecuteNonQueryAsync(token);
        try
        {
            settings.Database = name;
            var counter = new CommandCounterInterceptor();
            var options = new DbContextOptionsBuilder<AgwDbContext>();
            AgwDbContextOptionsConfigurator.Configure(options, DatabaseProvider.Postgres, settings.ConnectionString);
            await using var db = new AgwDbContext(options.AddInterceptors(counter).Options);
            await db.Database.EnsureCreatedAsync(token);
            await test(db, counter);
        }
        finally
        {
            await using var drop = new NpgsqlCommand($"DROP DATABASE {name} WITH (FORCE)", admin);
            await drop.ExecuteNonQueryAsync(CancellationToken.None);
        }
    }

    private static async Task AssertConversationRankingAsync(AgwDbContext db, CommandCounterInterceptor counter)
    {
        var token = TestContext.Current.CancellationToken;
        var service = CreateService(db);
        var projectId = Guid.CreateVersion7();
        db.Projects.Add(CreateProject(projectId, "Project"));
        var first = CreateContext(Guid.CreateVersion7(), projectId, "first", "First");
        var second = CreateContext(Guid.CreateVersion7(), projectId, "second", "Second");
        var empty = CreateContext(Guid.CreateVersion7(), projectId, "empty", "Empty");
        var start = new DateTimeOffset(2026, 12, 1, 1, 0, 0, TimeSpan.Zero);
        var end = start.AddMinutes(1);
        var earlier = end.AddTicks(db.Database.IsSqlite() ? -1 : -10);
        if (db.Database.IsSqlite())
            earlier = earlier.ToOffset(TimeSpan.FromMinutes(345));
        first.UpdateTime = end;
        second.UpdateTime = earlier;
        empty.UpdateTime = start.AddMinutes(-1);
        db.ProjectConversations.AddRange(first, second, empty);

        ProjectConversationChatHistory Record(Guid conversation, int task, int id, DateTimeOffset created) =>
            new()
            {
                Id = Guid.Parse($"00000000-0000-0000-0000-{id:D12}"),
                ConversationId = conversation,
                TaskId = Guid.Parse($"00000000-0000-0000-0000-{task:D12}"),
                CreateTime = created,
                UpdateTime = end,
                Status = TaskExecutionStatus.Running,
            };
        var winner = Record(first.Id, 2, 4, end);
        winner.Status = TaskExecutionStatus.Failed;
        winner.Error = "record";
        winner.TaskErrorMessage = "task";
        var canceled = Record(second.Id, 4, 7, earlier);
        canceled.Status = TaskExecutionStatus.Canceled;
        canceled.Error = "canceled";
        for (var i = 8; i < 108; i++)
        {
            var older = Record(second.Id, 5, i, earlier);
            older.UpdateTime = null;
            db.ProjectConversationChatHistories.Add(older);
        }
        db.ProjectConversationChatHistories.AddRange(
            Record(first.Id, 1, 1, end),
            Record(first.Id, 2, 2, end),
            Record(first.Id, 2, 3, end),
            winner,
            Record(first.Id, 3, 5, earlier),
            Record(first.Id, 3, 6, end),
            canceled
        );
        await db.SaveChangesAsync(token);
        counter.Reset();
        var page = await service.ListResponsesAsync(
            projectId,
            new ProjectConversationListQuery { PageSize = 10 },
            token
        );
        Assert.Equal(3, page.Total);
        Assert.Equal([first.Id, second.Id, empty.Id], page.Items.Select(i => i.ConversationId));
        Assert.Null(page.Items[2].LatestStatus);
        Assert.Equal(3, page.Items[0].ExecutionCount);
        Assert.Equal(TaskExecutionStatus.Failed, page.Items[0].LatestStatus);
        Assert.Equal("task", page.Items[0].ErrorMessage);
        Assert.Equal(TaskExecutionStatus.Canceled, page.Items[1].LatestStatus);
        Assert.Equal(2, page.Items[1].ExecutionCount);
        Assert.Equal("canceled", page.Items[1].ErrorMessage);
        Assert.Contains(counter.Commands, sql => sql.Contains("LIMIT") && sql.Contains("OFFSET"));
        Assert.Equal(2, counter.StatusRows);
    }

    [Fact]
    public async Task ListResponsesAsync_DoesNotDeserializeConversationPayload()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);

        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.Add(CreateContext(conversationId, projectId, "context", "Chat"));
            seedContext.ProjectConversationChatHistories.Add(
                new ProjectConversationChatHistory
                {
                    Id = Guid.CreateVersion7(),
                    ConversationId = conversationId,
                    TaskId = Guid.CreateVersion7(),
                    Status = TaskExecutionStatus.Succeeded,
                    ConversationSequence = 0,
                    ConversationPayload = "not-json",
                    CreateTime = TimeProvider.System.GetUtcNow(),
                }
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        var page = await service.ListResponsesAsync(projectId, new ProjectConversationListQuery(), cancellationToken);

        var conversation = Assert.Single(page.Items);
        Assert.Equal(1, conversation.MessageCount);
        Assert.Equal(TaskExecutionStatus.Succeeded, conversation.LatestStatus);
    }

    [Theory]
    [InlineData(0, 20)]
    [InlineData(1, 1)]
    public async Task ListResponsesAsync_WithInvalidPaging_ThrowsAgwException(int pageIndex, int pageSize)
    {
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(TestContext.Current.CancellationToken);
        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, TestContext.Current.CancellationToken);
        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        await Assert.ThrowsAsync<AgwException>(() =>
            service.ListResponsesAsync(
                Guid.CreateVersion7(),
                new ProjectConversationListQuery { PageIndex = pageIndex, PageSize = pageSize },
                TestContext.Current.CancellationToken
            )
        );
    }

    [Fact]
    public async Task ListResponsesAsync_WithCancelledRequest_StopsDatabaseQuery()
    {
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(TestContext.Current.CancellationToken);
        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, TestContext.Current.CancellationToken);
        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);
        using var cancellation = new CancellationTokenSource();
        cancellation.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            service.ListResponsesAsync(Guid.CreateVersion7(), new ProjectConversationListQuery(), cancellation.Token)
        );
    }

    [Fact]
    public async Task ListResponsesAsync_DoesNotExposeAnotherUsersProject()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);
        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();

        await using (var seedContext = new AgwDbContext(options))
        {
            var project = CreateProject(projectId, "Foreign project");
            project.CreateBy = "another-user";
            seedContext.Projects.Add(project);
            var conversation = CreateContext(conversationId, projectId, "foreign-context", "Private");
            conversation.CreateBy = "another-user";
            seedContext.ProjectConversations.Add(conversation);
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        var page = await service.ListResponsesAsync(projectId, new ProjectConversationListQuery(), cancellationToken);
        var detail = await service.GetResponseAsync(projectId, conversationId, cancellationToken);
        var messages = await service.GetMessagePageAsync(
            projectId,
            conversationId,
            new ProjectConversationMessagesQuery { Direction = ProjectConversationMessageDirection.Older },
            cancellationToken
        );

        Assert.Empty(page.Items);
        Assert.Equal(0, page.Total);
        Assert.Null(detail);
        Assert.Null(messages);
    }

    [Fact]
    public async Task ListResponsesAsync_WhenTaskTimesMatch_UsesTaskIdAsStableStatusTieBreaker()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);
        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var lowerTaskId = Guid.Parse("00000000-0000-0000-0000-000000000001");
        var higherTaskId = Guid.Parse("00000000-0000-0000-0000-000000000002");
        var timestamp = TimeProvider.System.GetUtcNow();

        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.Add(CreateContext(conversationId, projectId, "context", "Chat"));
            seedContext.ProjectConversationChatHistories.AddRange(
                CreateRecord(conversationId, lowerTaskId, 0, "First", TaskExecutionStatus.Succeeded, timestamp),
                CreateRecord(conversationId, higherTaskId, 1, "Second", TaskExecutionStatus.Running, timestamp)
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        var page = await service.ListResponsesAsync(projectId, new ProjectConversationListQuery(), cancellationToken);

        Assert.Equal(TaskExecutionStatus.Running, Assert.Single(page.Items).LatestStatus);
    }

    [Fact]
    public async Task ListResponsesAsync_QueryCountDoesNotGrowWithPageSize()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var commandCounter = new CommandCounterInterceptor();
        var options = CreateOptions(connection, commandCounter);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);
        var projectId = Guid.CreateVersion7();

        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            foreach (var index in Enumerable.Range(1, 20))
            {
                var conversationId = Guid.CreateVersion7();
                seedContext.ProjectConversations.Add(
                    CreateContext(conversationId, projectId, $"context-{index}", $"Chat {index}")
                );
                seedContext.ProjectConversationChatHistories.Add(
                    CreateRecord(
                        conversationId,
                        Guid.CreateVersion7(),
                        0,
                        $"Message {index}",
                        TaskExecutionStatus.Succeeded
                    )
                );
            }
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);
        commandCounter.Reset();
        await service.ListResponsesAsync(
            projectId,
            new ProjectConversationListQuery { PageSize = 10 },
            cancellationToken
        );
        var tenItemPageQueryCount = commandCounter.ReaderCommandCount;

        commandCounter.Reset();
        await service.ListResponsesAsync(
            projectId,
            new ProjectConversationListQuery { PageSize = 20 },
            cancellationToken
        );

        Assert.Equal(tenItemPageQueryCount, commandCounter.ReaderCommandCount);
        Assert.InRange(commandCounter.ReaderCommandCount, 1, 6);
        Assert.DoesNotContain(
            commandCounter.Commands,
            command => command.Contains("metadata", StringComparison.OrdinalIgnoreCase)
        );
    }

    [Fact]
    public async Task ListResponsesAsync_GroupsTasksFromRecordsByContext()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);

        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var contextId = Guid.CreateVersion7();
        var eventId = Guid.CreateVersion7();
        var firstTaskId = Guid.CreateVersion7();
        var secondTaskId = Guid.CreateVersion7();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.Add(
                CreateContext(contextId, projectId, "context-1", "Trip", "event:timer", eventId)
            );
            seedContext.ProjectConversationChatHistories.AddRange(
                CreateRecord(contextId, firstTaskId, 0, "Tokyo trip", TaskExecutionStatus.Succeeded),
                CreateRecord(contextId, secondTaskId, 0, "Hotels", TaskExecutionStatus.Running)
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        var contexts = await service.ListResponsesAsync(
            projectId,
            new ProjectConversationListQuery(),
            cancellationToken
        );

        var context = Assert.Single(contexts.Items);
        Assert.Equal(projectId.Normalize(), context.ProjectId);
        Assert.Equal(contextId, context.ConversationId);
        Assert.Equal("context-1", context.ContextId);
        Assert.Equal("event:timer", context.Kind);
        Assert.Equal(eventId, context.RelateId);
        Assert.Equal("Trip", context.Title);
        Assert.Equal(2, context.ExecutionCount);
        Assert.Equal(2, context.MessageCount);
        Assert.Equal(TaskExecutionStatus.Running, context.LatestStatus);
    }

    [Fact]
    public async Task ListResponsesAsync_InteractiveConversationWithoutMessages_IsIncluded()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);

        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var interactiveContextId = Guid.CreateVersion7();
        var emptyEventContextId = Guid.CreateVersion7();
        var persistedEventContextId = Guid.CreateVersion7();
        var neverStartedEventContextId = Guid.CreateVersion7();
        var eventId = Guid.CreateVersion7();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.AddRange(
                CreateContext(interactiveContextId, projectId, "interactive-context", "New Chat"),
                CreateContext(
                    emptyEventContextId,
                    projectId,
                    "empty-event-context",
                    "Queued run",
                    "event:timer",
                    eventId
                ),
                CreateContext(
                    persistedEventContextId,
                    projectId,
                    "persisted-event-context",
                    "Persisted",
                    "event:timer",
                    eventId
                ),
                CreateContext(
                    neverStartedEventContextId,
                    projectId,
                    "never-started-event",
                    "Never started",
                    "event:timer",
                    eventId
                )
            );
            seedContext.ProjectConversationChatHistories.AddRange(
                new ProjectConversationChatHistory
                {
                    Id = Guid.CreateVersion7(),
                    ConversationId = interactiveContextId,
                    TaskId = Guid.CreateVersion7(),
                    Status = TaskExecutionStatus.Running,
                    CreateTime = TimeProvider.System.GetUtcNow(),
                    UpdateTime = TimeProvider.System.GetUtcNow(),
                },
                new ProjectConversationChatHistory
                {
                    Id = Guid.CreateVersion7(),
                    ConversationId = emptyEventContextId,
                    TaskId = Guid.CreateVersion7(),
                    Status = TaskExecutionStatus.Running,
                    CreateTime = TimeProvider.System.GetUtcNow(),
                    UpdateTime = TimeProvider.System.GetUtcNow(),
                },
                CreateRecord(persistedEventContextId, Guid.CreateVersion7(), 0, "hello", TaskExecutionStatus.Running)
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        var contexts = await service.ListResponsesAsync(
            projectId,
            new ProjectConversationListQuery(),
            cancellationToken
        );

        Assert.Equal(3, contexts.Items.Count);
        var contextsById = contexts.Items.ToDictionary(context => context.ConversationId);
        var interactiveContext = contextsById[interactiveContextId];
        Assert.Equal("interactive-context", interactiveContext.ContextId);
        Assert.Equal(1, interactiveContext.ExecutionCount);
        Assert.Equal(0, interactiveContext.MessageCount);
        Assert.Contains(persistedEventContextId, contextsById.Keys);
        Assert.Contains(neverStartedEventContextId, contextsById.Keys);
        Assert.DoesNotContain(emptyEventContextId, contextsById.Keys);
    }

    [Theory]
    [InlineData(32)]
    [InlineData(33)]
    [InlineData(100)]
    public async Task GetResponseAsync_Sqlite_ReadsLatestRecordAndResumeStateWithBoundedRows(int historyCount)
    {
        var token = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(token);
        _databaseFixture.CopySchemaTo(connection, token);
        var counter = new CommandCounterInterceptor();
        await using var db = new AgwDbContext(CreateOptions(connection, counter));
        await AssertConversationDetailAsync(db, counter, historyCount);
    }

    [Fact(SkipUnless = nameof(PostgresEnabled), Skip = "Requires an isolated PostgreSQL test database.")]
    public Task GetResponseAsync_Postgres_ReadsLatestRecordAndResumeStateWithBoundedRows() =>
        WithPostgresAsync((db, counter) => AssertConversationDetailAsync(db, counter, 100));

    private static async Task AssertConversationDetailAsync(
        AgwDbContext db,
        CommandCounterInterceptor counter,
        int historyCount
    )
    {
        var token = TestContext.Current.CancellationToken;
        var project = CreateProject(Guid.CreateVersion7(), "Project");
        var chat = CreateContext(Guid.CreateVersion7(), project.Id, "detail", "History");
        db.Projects.Add(project);
        db.ProjectConversations.Add(chat);
        var rows = CreateDetailHistory(chat.Id, db.Database.IsSqlite(), historyCount);
        db.ProjectConversationChatHistories.AddRange(rows);
        await db.SaveChangesAsync(token);
        if (db.Database.IsSqlite())
        {
            var sameInstant = UsageNow.ToString(
                "yyyy-MM-dd HH:mm:ss.fffffffzzz",
                System.Globalization.CultureInfo.InvariantCulture
            );
            await db.Database.ExecuteSqlInterpolatedAsync(
                $"""
                UPDATE project_conversation_chat_history SET create_time = {sameInstant}, metadata = '  '
                WHERE id = {rows[1].Id}
                """,
                token
            );
        }
        counter.Reset();

        var detail = await CreateService(db).GetResponseAsync(project.Id, chat.Id, token);

        Assert.NotNull(detail);
        Assert.Equal(2, detail.ExecutionCount);
        Assert.Equal(historyCount - 2, detail.MessageCount);
        Assert.Equal(TaskExecutionStatus.Failed, detail.LatestStatus);
        Assert.Equal("task", detail.ErrorMessage);
        Assert.Equal(new ProjectConversationResumeStateResponse("agent", "original", "plan"), detail.ResumeState);
        Assert.InRange(counter.ReadCount, 1, db.Database.IsSqlite() ? 48 : 20);

        using var otherUser = UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "other")], "Test"))
        );
        Assert.Null(await db.ReadConversationDetailHistoryAsync(chat.Id, token));
    }

    private static ProjectConversationChatHistory[] CreateDetailHistory(Guid conversationId, bool sqlite, int count)
    {
        var taskId = Guid.CreateVersion7();
        var earlier = UsageNow.AddTicks(sqlite ? -1 : -10);
        if (sqlite)
            earlier = earlier.ToOffset(TimeSpan.FromHours(8));
        var rows = Enumerable
            .Range(0, count)
            .Select(i => CreateRecord(conversationId, taskId, i, "message", TaskExecutionStatus.Running, earlier))
            .ToArray();
        rows[0].UpdateTime = UsageNow;
        rows[1].Id = Guid.Parse("00000000-0000-0000-0000-000000000001");
        rows[1].CreateTime = UsageNow;
        rows[1].UpdateTime = null;
        rows[2].Id = Guid.Parse("00000000-0000-0000-0000-000000000002");
        rows[2].CreateTime = UsageNow;
        rows[2].UpdateTime = null;
        rows[2].Status = TaskExecutionStatus.Failed;
        rows[2].Error = "record";
        rows[2].TaskErrorMessage = "task";
        rows[3].TaskId = Guid.CreateVersion7();
        rows[3].ConversationSequence = null;
        rows[4].ConversationPayload = null;
        foreach (var row in rows)
            row.Metadata = new() { ["sourceMessageId"] = JsonSerializer.SerializeToElement(row.Id) };
        rows[0].Metadata = new()
        {
            ["targetType"] = JsonSerializer.SerializeToElement("agent"),
            ["targetId"] = JsonSerializer.SerializeToElement("original"),
            ["agentMode"] = JsonSerializer.SerializeToElement("execute"),
        };
        rows[^2].Metadata = new() { ["agentMode"] = JsonSerializer.SerializeToElement("plan") };
        rows[^1].Metadata = new() { ["targetId"] = JsonSerializer.SerializeToElement("incomplete") };
        return rows;
    }

    [Fact]
    public async Task GetResponseAsync_ReturnsMetadataAndMessagePageForRequestedConversationOnly()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);

        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var contextId = Guid.CreateVersion7();
        var eventId = Guid.CreateVersion7();
        var otherContextId = Guid.CreateVersion7();
        var firstTaskId = Guid.CreateVersion7();
        var secondTaskId = Guid.CreateVersion7();
        var otherTaskId = Guid.CreateVersion7();
        var expectedUsage = new ProjectConversationUsage
        {
            InputTokenCount = 10,
            OutputTokenCount = 20,
            TotalTokenCount = 30,
            CachedInputTokenCount = 4,
            ReasoningTokenCount = 5,
        };
        await using (var seedContext = new AgwDbContext(options))
        {
            var requestedContext = CreateContext(contextId, projectId, "context-1", "Trip", "event:timer", eventId);
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.AddRange(
                requestedContext,
                CreateContext(otherContextId, projectId, "context-2", "Other")
            );
            seedContext.AgentUsages.AddRange(
                CreateUsage(projectId, "context-1", "planner", 8, 15, 23, 3, 2),
                CreateUsage(projectId, "context-1", "$summary", 2, 5, 7, 1, 3),
                CreateUsage(projectId, "context-2", "other", 100, 100, 200, 100, 100)
            );
            seedContext.ProjectConversationChatHistories.AddRange(
                CreateRecord(contextId, firstTaskId, 0, "Tokyo trip", TaskExecutionStatus.Succeeded),
                CreateRecord(contextId, secondTaskId, 1, "Hotels", TaskExecutionStatus.Succeeded),
                CreateRecord(otherContextId, otherTaskId, 0, "Wrong context", TaskExecutionStatus.Succeeded)
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        var context = await service.GetResponseAsync(projectId, contextId, cancellationToken);

        Assert.NotNull(context);
        Assert.Equal("event:timer", context.Kind);
        Assert.Equal(eventId, context.RelateId);
        Assert.Equal(contextId, context.ConversationId);
        Assert.Equal("context-1", context.ContextId);
        Assert.Equal("Trip", context.Title);
        Assert.Equal(2, context.ExecutionCount);
        Assert.Equivalent(expectedUsage, context.Usage, strict: true);

        var page = await service.GetMessagePageAsync(
            projectId,
            contextId,
            new ProjectConversationMessagesQuery(),
            cancellationToken
        );

        Assert.NotNull(page);
        Assert.Equal(["Tokyo trip", "Hotels"], page.Items.Select(GetMessageText));
    }

    [Fact]
    public async Task GetResponseAsync_UnsettledTurns_ExcludesTheirUsageAndListsThem()
    {
        // Arrange: running, accepted, settled and usage-free turns, usage outside any turn, and another conversation.
        // 准备：运行中、已受理、已结算与没有用量的 Turn，不属于 Turn 的用量，以及另一个对话。
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);
        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var otherConversationId = Guid.CreateVersion7();
        var running = CreateTurn(conversationId, ProjectConversationTurnStatus.Running);
        var accepted = CreateTurn(conversationId, ProjectConversationTurnStatus.Accepted);
        var withoutUsage = CreateTurn(conversationId, ProjectConversationTurnStatus.Running);
        var settled = CreateTurn(
            conversationId,
            ProjectConversationTurnStatus.Completed,
            UsageNow.AddSeconds(-5),
            UsageNow.AddSeconds(-5)
        );
        var otherRunning = CreateTurn(otherConversationId, ProjectConversationTurnStatus.Running);
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.AddRange(
                CreateContext(conversationId, projectId, "context-1", "Trip"),
                CreateContext(otherConversationId, projectId, "context-2", "Other")
            );
            seedContext.ProjectConversationTurns.AddRange(running, accepted, withoutUsage, settled, otherRunning);
            seedContext.AgentUsages.AddRange(
                CreateUsage(projectId, "context-1", "planner", 1, 2, 100, 0, 0, running.Id),
                CreateUsage(projectId, "context-1", "planner", 1, 2, 200, 0, 0, accepted.Id),
                CreateUsage(projectId, "context-1", "planner", 3, 4, 10, 1, 2, settled.Id),
                CreateUsage(projectId, "context-1", "$summary", 1, 1, 5, 0, 1),
                CreateUsage(projectId, "context-2", "other", 7, 7, 70, 7, 7, otherRunning.Id)
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext, timeProvider: new TestTimeProvider(UsageNow));

        // Act
        var conversation = await service.GetResponseAsync(projectId, conversationId, cancellationToken);

        // Assert
        Assert.NotNull(conversation);
        Assert.Equal(4, conversation.Usage.InputTokenCount);
        Assert.Equal(5, conversation.Usage.OutputTokenCount);
        Assert.Equal(15, conversation.Usage.TotalTokenCount);
        Assert.Equal(1, conversation.Usage.CachedInputTokenCount);
        Assert.Equal(3, conversation.Usage.ReasoningTokenCount);
        Assert.Equal(
            new[] { running.Id, accepted.Id, withoutUsage.Id }.Order(),
            conversation.Usage.UnsettledTurnIds.Order()
        );
    }

    [Fact]
    public async Task GetResponseAsync_FinishedTurnBeforeSettlement_CountsUsageAfterSettlementTime()
    {
        // Arrange: an interrupted turn whose worker may still write usage until its settlement time.
        // 准备：已中断的 Turn，在结算时间之前 worker 仍可能写入用量。
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);
        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var interrupted = CreateTurn(
            conversationId,
            ProjectConversationTurnStatus.Interrupted,
            UsageNow.AddSeconds(-2),
            UsageNow.AddSeconds(28)
        );
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.Add(CreateContext(conversationId, projectId, "context-1", "Trip"));
            seedContext.ProjectConversationTurns.Add(interrupted);
            seedContext.AgentUsages.AddRange(
                CreateUsage(projectId, "context-1", "planner", 1, 1, 40, 0, 0, interrupted.Id),
                CreateUsage(projectId, "context-1", "planner", 1, 1, 2, 0, 0)
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var clock = new TestTimeProvider(UsageNow);
        var service = CreateService(dbContext, timeProvider: clock);

        // Act
        var beforeSettlement = await service.GetResponseAsync(projectId, conversationId, cancellationToken);
        clock.SetUtcNow(UsageNow.AddSeconds(28));
        var afterSettlement = await service.GetResponseAsync(projectId, conversationId, cancellationToken);

        // Assert
        Assert.Equal(2, beforeSettlement!.Usage.TotalTokenCount);
        Assert.Equal([interrupted.Id], beforeSettlement.Usage.UnsettledTurnIds);
        Assert.Equal(42, afterSettlement!.Usage.TotalTokenCount);
        Assert.Empty(afterSettlement.Usage.UnsettledTurnIds);
    }

    [Fact]
    public async Task GetResponseAsync_ConversationIdNeverFallsBackToContextId()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);

        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var contextId = Guid.CreateVersion7();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.Add(
                CreateContext(conversationId, projectId, contextId.ToString("D"), "Distinct IDs")
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        var response = await service.GetResponseAsync(projectId, conversationId, cancellationToken);
        var contextIdLookup = await service.GetResponseAsync(projectId, contextId, cancellationToken);

        Assert.NotNull(response);
        Assert.Equal(conversationId, response.ConversationId);
        Assert.Equal(contextId.ToString("D"), response.ContextId);
        Assert.Null(contextIdLookup);
    }

    [Fact]
    public async Task GetMessagePageAsync_WhenConversationContainsToolBlockState_ReturnsStateMessage()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);

        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var contextId = Guid.CreateVersion7();
        var taskId = Guid.CreateVersion7();
        var stateMessage = new ChatMessage(ChatRole.System, [new TextContent(string.Empty)])
        {
            MessageId = Guid.CreateVersion7().ToString(),
            AuthorName = "tools",
            AdditionalProperties = new AdditionalPropertiesDictionary
            {
                ["type"] = AgwMessageTypes.ToolTodoSnapshot,
                ["items"] = Array.Empty<object>(),
            },
        };
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.Add(CreateContext(contextId, projectId, "context-1", "Todo"));
            seedContext.ProjectConversationChatHistories.Add(
                CreateRecord(contextId, taskId, 0, stateMessage, TaskExecutionStatus.Succeeded)
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        var page = await service.GetMessagePageAsync(
            projectId,
            contextId,
            new ProjectConversationMessagesQuery(),
            cancellationToken
        );

        var message = Assert.Single(page!.Items);
        Assert.Equal("tools", message.Author);
        Assert.Equal(AgwMessageTypes.ToolTodoSnapshot, message.AdditionalProperties!["type"]?.ToString());
    }

    [Fact]
    public async Task GetResponseAsync_ReturnsResumeTargetAndAgentModeWithoutReturningMessages()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);

        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var targetId = Guid.CreateVersion7();
        var targetRecord = CreateRecord(
            conversationId,
            Guid.CreateVersion7(),
            0,
            "hello",
            TaskExecutionStatus.Succeeded
        );
        targetRecord.Metadata = new Dictionary<string, JsonElement>
        {
            ["targetType"] = JsonSerializer.SerializeToElement("agent"),
            ["targetId"] = JsonSerializer.SerializeToElement(targetId.ToString("D")),
        };
        var modeRecord = CreateRecord(
            conversationId,
            Guid.CreateVersion7(),
            1,
            new ChatMessage(ChatRole.System, [new TextContent(string.Empty)])
            {
                MessageId = Guid.CreateVersion7().ToString(),
                AdditionalProperties = new AdditionalPropertiesDictionary { ["mode"] = "plan" },
            },
            TaskExecutionStatus.Succeeded
        );

        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.Add(CreateContext(conversationId, projectId, "conversation-1", "History"));
            seedContext.ProjectConversationChatHistories.AddRange(targetRecord, modeRecord);
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        var response = await service.GetResponseAsync(projectId, conversationId, cancellationToken);

        Assert.NotNull(response);
        Assert.Equal("agent", response.ResumeState?.TargetType);
        Assert.Equal(targetId.ToString("D"), response.ResumeState?.TargetId);
        Assert.Equal("plan", response.ResumeState?.AgentMode);
    }

    [Fact]
    public async Task GetMessagePageAsync_AsyncQuestionAnswer_HidesAnswerAndHydratesCardAcrossPages()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var sourceTurnId = Guid.CreateVersion7();
        var answerTurnId = Guid.CreateVersion7();
        var answerInputId = Guid.CreateVersion7();
        const string cardId = "async-question-page";
        var requestId = Guid.CreateVersion7();
        var deliveryId = Guid.CreateVersion7();
        var sourceTurn = CreateTurn(conversationId, ProjectConversationTurnStatus.Completed);
        sourceTurn.Id = sourceTurnId;
        sourceTurn.Extra = new ProjectConversationTurnExtra
        {
            AsyncQuestions =
            [
                new ProjectConversationTurnAsyncQuestionCard(
                    cardId,
                    sourceTurnId,
                    [new ProjectConversationTurnAsyncQuestion("Choose one", ["A", "B"])],
                    "answered",
                    ["A"],
                    requestId,
                    answerTurnId,
                    deliveryId
                ),
            ],
        };
        var answerTurn = CreateTurn(conversationId, ProjectConversationTurnStatus.Completed);
        answerTurn.Id = answerTurnId;
        answerTurn.InputMessageId = answerInputId;
        var cardMessage = new ChatMessage(ChatRole.Assistant, "Choose one")
        {
            AdditionalProperties = new AdditionalPropertiesDictionary
            {
                [AgwMessageClassifier.TypeKey] = AgwMessageTypes.AsyncQuestion,
                [AgwMessageClassifier.AsyncQuestionKey] = new AsyncQuestionCard(
                    cardId,
                    sourceTurnId,
                    [new AsyncQuestion("Choose one", ["A", "B"])]
                ),
            },
        };
        var linkedAnswer = new ChatMessage(ChatRole.User, "A")
        {
            AdditionalProperties = new AdditionalPropertiesDictionary
            {
                [AgwMessageClassifier.AsyncQuestionIdKey] = cardId,
            },
        };
        var ordinaryMessage = new ChatMessage(ChatRole.User, "Ordinary input");
        var cardRow = CreateRecord(conversationId, sourceTurnId, 0, cardMessage, TaskExecutionStatus.Succeeded);
        cardRow.TurnId = sourceTurnId;
        cardRow.Purpose = ConversationMessagePurpose.Result;
        var answerRow = CreateRecord(conversationId, answerTurnId, 1, linkedAnswer, TaskExecutionStatus.Succeeded);
        answerRow.Id = answerInputId;
        answerRow.TurnId = answerTurnId;
        answerRow.Purpose = ConversationMessagePurpose.Input;
        answerRow.Metadata = new Dictionary<string, JsonElement>
        {
            [AgwMessageClassifier.AsyncQuestionIdKey] = JsonSerializer.SerializeToElement(cardId),
        };
        var ordinaryRow = CreateRecord(conversationId, sourceTurnId, 2, ordinaryMessage, TaskExecutionStatus.Succeeded);
        ordinaryRow.TurnId = sourceTurnId;

        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.Add(CreateContext(conversationId, projectId, "context-1", "Questions"));
            seedContext.ProjectConversationTurns.AddRange(sourceTurn, answerTurn);
            seedContext.ProjectConversationChatHistories.AddRange(cardRow, answerRow, ordinaryRow);
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);
        var firstPage = await service.GetMessagePageAsync(
            projectId,
            conversationId,
            new ProjectConversationMessagesQuery { PageSize = 1 },
            cancellationToken
        );

        Assert.NotNull(firstPage);
        var firstPageCard = Assert.Single(firstPage.Items);
        Assert.Equal(AgwMessageTypes.AsyncQuestion, AgwMessageClassifier.GetMessageType(firstPageCard));
        var firstPageState = Assert.IsType<AsyncQuestionCard>(
            firstPageCard.AdditionalProperties![AgwMessageClassifier.AsyncQuestionKey]
        );
        Assert.Equal("answered", firstPageState.Status);
        var presentedCard = Assert.Single(Assert.Single(firstPage.Turns).Results);
        Assert.Equal(
            "answered",
            Assert
                .IsType<AsyncQuestionCard>(presentedCard.AdditionalProperties![AgwMessageClassifier.AsyncQuestionKey])
                .Status
        );
        Assert.True(firstPage.HasMore);

        var secondPage = await service.GetMessagePageAsync(
            projectId,
            conversationId,
            new ProjectConversationMessagesQuery { PageSize = 1, Cursor = firstPage.NextCursor },
            cancellationToken
        );

        Assert.NotNull(secondPage);
        Assert.Equal("Ordinary input", GetMessageText(Assert.Single(secondPage.Items)));
        Assert.DoesNotContain(secondPage.Items, message => message.MessageId == answerInputId.ToString("D"));
        Assert.Equal(
            "answered",
            Assert
                .IsType<AsyncQuestionCard>(
                    Assert.Single(Assert.Single(secondPage.Turns).Results).AdditionalProperties![
                        AgwMessageClassifier.AsyncQuestionKey
                    ]
                )
                .Status
        );
        Assert.False(secondPage.HasMore);
    }

    [Fact]
    public async Task GetMessagePageAsync_OrdersMessagesByConversationSequenceAcrossExecutions()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);

        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var contextId = Guid.CreateVersion7();
        var firstTaskId = Guid.CreateVersion7();
        var secondTaskId = Guid.CreateVersion7();
        var now = TimeProvider.System.GetUtcNow();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.Add(CreateContext(contextId, projectId, "context-1", "Trip"));
            seedContext.ProjectConversationChatHistories.AddRange(
                CreateRecord(contextId, firstTaskId, 2, "third", TaskExecutionStatus.Succeeded, now),
                CreateRecord(contextId, secondTaskId, 0, "first", TaskExecutionStatus.Succeeded, now.AddSeconds(1)),
                CreateRecord(contextId, firstTaskId, 1, "second", TaskExecutionStatus.Succeeded, now.AddSeconds(2))
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        var context = await service.GetResponseAsync(projectId, contextId, cancellationToken);
        var page = await service.GetMessagePageAsync(
            projectId,
            contextId,
            new ProjectConversationMessagesQuery(),
            cancellationToken
        );

        Assert.NotNull(context);
        Assert.Equal(2, context.ExecutionCount);
        Assert.Equivalent(new ProjectConversationUsage(), context.Usage, strict: true);
        Assert.Equal(["first", "second", "third"], page!.Items.Select(GetMessageText));
    }

    [Fact]
    public async Task GetMessagePageAsync_NewerDirectionPaginatesWithoutOverlap()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);

        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.Add(CreateContext(conversationId, projectId, "conversation-1", "History"));
            seedContext.ProjectConversationChatHistories.AddRange(
                Enumerable
                    .Range(0, 7)
                    .Select(index =>
                        CreateRecord(
                            conversationId,
                            Guid.CreateVersion7(),
                            index,
                            $"message-{index}",
                            TaskExecutionStatus.Succeeded
                        )
                    )
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);
        var first = await service.GetMessagePageAsync(
            projectId,
            conversationId,
            new ProjectConversationMessagesQuery
            {
                Direction = ProjectConversationMessageDirection.Newer,
                PageSize = 3,
            },
            cancellationToken
        );
        var second = await service.GetMessagePageAsync(
            projectId,
            conversationId,
            new ProjectConversationMessagesQuery
            {
                Direction = ProjectConversationMessageDirection.Newer,
                Cursor = first!.NextCursor,
                PageSize = 3,
            },
            cancellationToken
        );
        var third = await service.GetMessagePageAsync(
            projectId,
            conversationId,
            new ProjectConversationMessagesQuery
            {
                Direction = ProjectConversationMessageDirection.Newer,
                Cursor = second!.NextCursor,
                PageSize = 3,
            },
            cancellationToken
        );

        Assert.Equal(["message-0", "message-1", "message-2"], first.Items.Select(GetMessageText));
        Assert.Equal(["message-3", "message-4", "message-5"], second.Items.Select(GetMessageText));
        Assert.Equal(["message-6"], third!.Items.Select(GetMessageText));
        Assert.True(first.HasMore);
        Assert.True(second.HasMore);
        Assert.False(third.HasMore);
        Assert.Null(third.NextCursor);
    }

    [Fact]
    public async Task GetMessagePageAsync_OlderDirectionStartsAtLatestAndRemainsStableAfterAppend()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);

        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.Add(CreateContext(conversationId, projectId, "conversation-1", "History"));
            seedContext.ProjectConversationChatHistories.AddRange(
                Enumerable
                    .Range(0, 6)
                    .Select(index =>
                        CreateRecord(
                            conversationId,
                            Guid.CreateVersion7(),
                            index,
                            $"message-{index}",
                            TaskExecutionStatus.Succeeded
                        )
                    )
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);
        var first = await service.GetMessagePageAsync(
            projectId,
            conversationId,
            new ProjectConversationMessagesQuery
            {
                Direction = ProjectConversationMessageDirection.Older,
                PageSize = 2,
            },
            cancellationToken
        );

        dbContext.ProjectConversationChatHistories.Add(
            CreateRecord(conversationId, Guid.CreateVersion7(), 6, "message-6", TaskExecutionStatus.Succeeded)
        );
        await dbContext.SaveChangesAsync(cancellationToken);

        var second = await service.GetMessagePageAsync(
            projectId,
            conversationId,
            new ProjectConversationMessagesQuery
            {
                Direction = ProjectConversationMessageDirection.Older,
                Cursor = first!.NextCursor,
                PageSize = 2,
            },
            cancellationToken
        );

        Assert.Equal(["message-4", "message-5"], first.Items.Select(GetMessageText));
        Assert.Equal(["message-2", "message-3"], second!.Items.Select(GetMessageText));
        Assert.DoesNotContain("message-6", second.Items.Select(GetMessageText));
        Assert.True(second.HasMore);
    }

    [Fact]
    public async Task GetMessagePageAsync_LatestProcessPage_ReturnsCompletedTurnAnchors()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var counter = new CommandCounterInterceptor();
        var options = CreateOptions(connection, counter);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var turnId = Guid.CreateVersion7();
        var startedAt = new DateTimeOffset(2026, 9, 26, 0, 0, 0, TimeSpan.Zero);
        var records = Enumerable
            .Range(0, 6)
            .Select(index =>
            {
                var record = CreateRecord(
                    conversationId,
                    Guid.CreateVersion7(),
                    index,
                    $"process-{index}",
                    TaskExecutionStatus.Succeeded,
                    startedAt.AddSeconds(index)
                );
                record.TurnId = turnId;
                record.Purpose = index switch
                {
                    0 => ConversationMessagePurpose.Input,
                    3 => ConversationMessagePurpose.Result,
                    _ => ConversationMessagePurpose.Message,
                };
                return record;
            })
            .ToArray();
        records[3].ConversationPayload = JsonUtil.Serialize(
            new ChatMessage(ChatRole.Assistant, "Result")
            {
                MessageId = records[3].Id.ToString("D"),
                AdditionalProperties = new AdditionalPropertiesDictionary { ["type"] = "result" },
            }
        );

        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.Add(CreateContext(conversationId, projectId, "context", "History"));
            seedContext.ProjectConversationTurns.Add(
                new ProjectConversationTurn
                {
                    Id = turnId,
                    ProjectConversationId = conversationId,
                    TargetId = Guid.CreateVersion7(),
                    RuntimeType = AgentRuntimeType.Agent,
                    Status = ProjectConversationTurnStatus.Completed,
                    InputMessageId = records[0].Id,
                    FirstSequence = 0,
                    LastSequence = 5,
                    StartedAt = startedAt,
                    FinishedAt = startedAt.AddSeconds(5),
                }
            );
            seedContext.ProjectConversationChatHistories.AddRange(records);
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);
        counter.Reset();
        var page = await service.GetMessagePageAsync(
            projectId,
            conversationId,
            new ProjectConversationMessagesQuery
            {
                Direction = ProjectConversationMessageDirection.Older,
                PageSize = 2,
            },
            cancellationToken
        );

        Assert.NotNull(page);
        Assert.Equal(["process-4", "process-5"], page.Items.Select(GetMessageText));
        Assert.True(page.HasMore);
        Assert.Equal(5, counter.ReaderCommandCount);
        var turn = Assert.Single(page.Turns);
        Assert.Equal(turnId, turn.TurnId);
        Assert.Equal("completed", turn.Status);
        Assert.Equal("process-0", GetMessageText(turn.Input!));
        Assert.Equal("Result", GetMessageText(Assert.Single(turn.Results)));
        Assert.True(turn.HasProcessMessages);
        Assert.All(page.Items, message => Assert.Equal(turnId.ToString("D"), message.AdditionalProperties!["turnId"]));
        Assert.Equal(turnId.ToString("D"), turn.Input!.AdditionalProperties!["turnId"]);
        Assert.Equal(turnId.ToString("D"), turn.Results[0].AdditionalProperties!["turnId"]);
        counter.Reset();
        var resultPage = await service.GetMessagePageAsync(
            projectId,
            conversationId,
            new ProjectConversationMessagesQuery
            {
                Direction = ProjectConversationMessageDirection.Older,
                Cursor = page.NextCursor,
                PageSize = 1,
            },
            cancellationToken
        );

        Assert.NotNull(resultPage);
        Assert.Equal("Result", GetMessageText(Assert.Single(resultPage.Items)));
        Assert.True(Assert.Single(resultPage.Turns).HasProcessMessages);
        Assert.Equal(6, counter.ReaderCommandCount);
    }

    [Fact]
    public async Task GetMessagePageAsync_PageCrossesTurns_ReturnsEachTurnsAnchors()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var firstTurnId = Guid.CreateVersion7();
        var secondTurnId = Guid.CreateVersion7();
        var startedAt = new DateTimeOffset(2026, 9, 26, 0, 0, 0, TimeSpan.Zero);
        var records = Enumerable
            .Range(0, 8)
            .Select(index =>
            {
                var record = CreateRecord(
                    conversationId,
                    Guid.CreateVersion7(),
                    index,
                    $"message-{index}",
                    TaskExecutionStatus.Succeeded,
                    startedAt.AddSeconds(index)
                );
                record.TurnId = index < 4 ? firstTurnId : secondTurnId;
                record.Purpose = (index % 4) switch
                {
                    0 => ConversationMessagePurpose.Input,
                    2 => ConversationMessagePurpose.Result,
                    _ => ConversationMessagePurpose.Message,
                };
                if (record.Purpose == ConversationMessagePurpose.Result)
                {
                    record.ConversationPayload = JsonUtil.Serialize(
                        new ChatMessage(ChatRole.Assistant, $"result-{index}")
                        {
                            MessageId = record.Id.ToString("D"),
                            AdditionalProperties = new AdditionalPropertiesDictionary { ["type"] = "result" },
                        }
                    );
                }
                return record;
            })
            .ToArray();

        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.Add(CreateContext(conversationId, projectId, "context", "History"));
            foreach (var (turnId, inputIndex) in new[] { (firstTurnId, 0), (secondTurnId, 4) })
            {
                seedContext.ProjectConversationTurns.Add(
                    new ProjectConversationTurn
                    {
                        Id = turnId,
                        ProjectConversationId = conversationId,
                        TargetId = Guid.CreateVersion7(),
                        RuntimeType = AgentRuntimeType.Agent,
                        Status = ProjectConversationTurnStatus.Completed,
                        InputMessageId = records[inputIndex].Id,
                        FirstSequence = inputIndex,
                        LastSequence = inputIndex + 3,
                        StartedAt = startedAt.AddSeconds(inputIndex),
                        FinishedAt = startedAt.AddSeconds(inputIndex + 3),
                    }
                );
            }
            seedContext.ProjectConversationChatHistories.AddRange(records);
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);
        var page = await service.GetMessagePageAsync(
            projectId,
            conversationId,
            new ProjectConversationMessagesQuery
            {
                Direction = ProjectConversationMessageDirection.Older,
                PageSize = 5,
            },
            cancellationToken
        );

        Assert.NotNull(page);
        Assert.Equal(
            ["message-3", "message-4", "message-5", "result-6", "message-7"],
            page.Items.Select(GetMessageText)
        );
        Assert.Equal([firstTurnId, secondTurnId], page.Turns.Select(turn => turn.TurnId));
        Assert.Equal("message-0", GetMessageText(page.Turns[0].Input!));
        Assert.Equal("result-2", GetMessageText(Assert.Single(page.Turns[0].Results)));
        Assert.Equal("message-4", GetMessageText(page.Turns[1].Input!));
        Assert.Equal("result-6", GetMessageText(Assert.Single(page.Turns[1].Results)));
    }

    [Fact]
    public async Task GetMessagePageAsync_AgentResults_ReturnsOrderedBoundariesAndProcessFlags()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);
        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var turnId = Guid.CreateVersion7();
        var startedAt = new DateTimeOffset(2026, 9, 28, 0, 0, 0, TimeSpan.Zero);
        var records = Enumerable
            .Range(0, 7)
            .Select(index =>
            {
                var isResult = index is 2 or 3 or 5;
                var record = CreateRecord(
                    conversationId,
                    turnId,
                    index,
                    $"message-{index}",
                    TaskExecutionStatus.Running,
                    startedAt
                );
                record.TurnId = turnId;
                record.Purpose =
                    index == 0 ? ConversationMessagePurpose.Input
                    : isResult ? ConversationMessagePurpose.Result
                    : ConversationMessagePurpose.Message;
                record.ConversationPayload = JsonUtil.Serialize(
                    new ChatMessage(index == 0 ? ChatRole.User : ChatRole.Assistant, $"message-{index}")
                    {
                        MessageId = record.Id.ToString("D"),
                        AdditionalProperties = isResult
                            ? new AdditionalPropertiesDictionary
                            {
                                ["type"] = "result",
                                ["nodeName"] = index == 2 ? "commit" : "push",
                            }
                            : null,
                    }
                );
                return record;
            })
            .ToArray();
        await using var dbContext = new AgwDbContext(options);
        dbContext.Projects.Add(CreateProject(projectId, "Project"));
        dbContext.ProjectConversations.Add(CreateContext(conversationId, projectId, "context", "History"));
        dbContext.ProjectConversationTurns.Add(
            new ProjectConversationTurn
            {
                Id = turnId,
                ProjectConversationId = conversationId,
                TargetId = Guid.CreateVersion7(),
                RuntimeType = AgentRuntimeType.Agentflow,
                Status = ProjectConversationTurnStatus.Running,
                InputMessageId = records[0].Id,
                FirstSequence = 0,
                LastSequence = 6,
                StartedAt = startedAt,
            }
        );
        dbContext.ProjectConversationChatHistories.AddRange(records);
        await dbContext.SaveChangesAsync(cancellationToken);
        var service = CreateService(dbContext);

        var page = await service.GetMessagePageAsync(
            projectId,
            conversationId,
            new ProjectConversationMessagesQuery
            {
                Direction = ProjectConversationMessageDirection.Older,
                PageSize = 1,
            },
            cancellationToken
        );

        Assert.NotNull(page);
        Assert.Equal(6L, Assert.Single(page.Items).AdditionalProperties!["conversationSequence"]);
        var turn = Assert.Single(page.Turns);
        Assert.Equal("running", turn.Status);
        Assert.Equal(0L, turn.Input!.AdditionalProperties!["conversationSequence"]);
        Assert.Equal(
            [2L, 3L, 5L],
            turn.Results.Select(message => (long)message.AdditionalProperties!["conversationSequence"]!)
        );
        Assert.Equal(
            [true, false, true],
            turn.Results.Select(message => (bool)message.AdditionalProperties!["hasPrecedingProcessMessages"]!)
        );
        Assert.Equal(
            ["commit", "push", "push"],
            turn.Results.Select(message => ((JsonElement)message.AdditionalProperties!["nodeName"]!).GetString())
        );
        Assert.All(turn.Results, message => Assert.Equal(startedAt, message.CreatedAt));
        Assert.True(page.HasMore);
    }

    [Theory]
    [InlineData("not-a-cursor", 50)]
    [InlineData(null, 0)]
    [InlineData(null, 101)]
    public async Task GetMessagePageAsync_InvalidQueryThrowsAgwException(string? cursor, int pageSize)
    {
        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite("Data Source=:memory:")
            .UseSnakeCaseNamingConvention()
            .Options;
        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        await Assert.ThrowsAsync<AgwException>(() =>
            service.GetMessagePageAsync(
                Guid.CreateVersion7(),
                Guid.Empty,
                new ProjectConversationMessagesQuery { Cursor = cursor, PageSize = pageSize },
                TestContext.Current.CancellationToken
            )
        );
    }

    [Fact]
    public async Task GetMessagePageAsync_UndefinedDirectionThrowsAgwException()
    {
        var options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite("Data Source=:memory:")
            .UseSnakeCaseNamingConvention()
            .Options;
        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        await Assert.ThrowsAsync<AgwException>(() =>
            service.GetMessagePageAsync(
                Guid.CreateVersion7(),
                Guid.Empty,
                new ProjectConversationMessagesQuery { Direction = (ProjectConversationMessageDirection)int.MaxValue },
                TestContext.Current.CancellationToken
            )
        );
    }

    [Fact]
    public async Task DeleteAsync_RemovesContextAndRecords()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);

        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var contextId = Guid.CreateVersion7();
        var otherContextId = Guid.CreateVersion7();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.AddRange(
                CreateContext(contextId, projectId, "context-1", "Trip"),
                CreateContext(otherContextId, projectId, "context-2", "Other")
            );
            seedContext.AgentUsages.Add(CreateUsage(projectId, "context-1", "planner", 10, 20, 30, 4, 5));
            seedContext.ProjectConversationChatHistories.AddRange(
                CreateRecord(contextId, Guid.CreateVersion7(), 0, "Delete me", TaskExecutionStatus.Succeeded),
                CreateRecord(otherContextId, Guid.CreateVersion7(), 0, "Keep me", TaskExecutionStatus.Succeeded)
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using (var dbContext = new AgwDbContext(options))
        {
            var service = CreateService(dbContext);
            var deleted = await service.DeleteAsync(projectId, contextId);
            Assert.True(deleted);
        }

        await using var assertContext = new AgwDbContext(options);
        var remainingContext = Assert.Single(assertContext.ProjectConversations);
        Assert.Equal("context-2", remainingContext.ContextId);
        var remainingRecord = Assert.Single(assertContext.ProjectConversationChatHistories);
        Assert.Equal(otherContextId, remainingRecord.ConversationId);
        Assert.Single(assertContext.AgentUsages);
    }

    [Fact]
    public async Task DeleteAsync_DeletesContextSessionBindingsExplicitly()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);

        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var contextId = Guid.CreateVersion7();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.Add(CreateContext(contextId, projectId, "context-1", "Trip"));
            seedContext.ProjectConversationBindings.Add(CreateBinding(contextId));
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        var deleted = await service.DeleteAsync(projectId, contextId);

        Assert.True(deleted);
        Assert.Empty(await dbContext.ProjectConversationBindings.ToListAsync(cancellationToken));
    }

    [Fact]
    public async Task DeleteAllAsync_DeletesEachContextSessionBindingExplicitly()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);

        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var firstContextId = Guid.CreateVersion7();
        var secondContextId = Guid.CreateVersion7();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.AddRange(
                CreateContext(firstContextId, projectId, "context-1", "Trip"),
                CreateContext(secondContextId, projectId, "context-2", "Plan")
            );
            seedContext.ProjectConversationBindings.AddRange(
                CreateBinding(firstContextId),
                CreateBinding(secondContextId)
            );
            seedContext.AgentUsages.Add(CreateUsage(projectId, "context-1", "planner", 10, 20, 30, 4, 5));
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        var result = await service.DeleteAllAsync(projectId);

        Assert.Equal(ApplicationResultType.Success, result.Type);
        Assert.Empty(await dbContext.ProjectConversationBindings.ToListAsync(cancellationToken));
        Assert.Single(await dbContext.AgentUsages.ToListAsync(cancellationToken));
    }

    [Fact]
    public async Task ClearRecordsAsync_RemovesContextSessionBindingsAndPreservesUsage()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);

        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var contextId = Guid.CreateVersion7();
        await using (var seedContext = new AgwDbContext(options))
        {
            var projectConversation = CreateContext(contextId, projectId, "context-1", "Trip");
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.Add(projectConversation);
            seedContext.AgentUsages.Add(CreateUsage(projectId, "context-1", "planner", 10, 20, 30, 4, 5));
            seedContext.ProjectConversationChatHistories.Add(
                CreateRecord(contextId, Guid.CreateVersion7(), 0, "Clear me", TaskExecutionStatus.Succeeded)
            );
            seedContext.AgentflowCheckpoints.Add(
                new AgentflowCheckpointRecord
                {
                    Id = Guid.CreateVersion7(),
                    ProjectId = projectId,
                    ProjectConversationId = contextId,
                    ContextId = "context-1",
                    TaskId = Guid.CreateVersion7(),
                    AgentflowId = Guid.CreateVersion7(),
                    UserId = "tester-id",
                    BoundarySequence = 0,
                    AgentflowRevision = 1,
                    RuntimeVersion = 1,
                    MarkersJson = "[]",
                    CheckpointJson = "{}",
                    CreateTime = TimeProvider.System.GetUtcNow(),
                }
            );
            seedContext.ProjectConversationBindings.Add(
                new ProjectConversationBinding
                {
                    Id = Guid.CreateVersion7(),
                    ProjectConversationId = contextId,
                    AgentId = Guid.CreateVersion7(),
                    ExternalAgentName = "codex",
                    ProviderSessionId = Guid.CreateVersion7().Normalize(),
                    CreateBy = "tester",
                    CreateTime = TimeProvider.System.GetUtcNow(),
                }
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        var result = await service.ClearRecordsAsync(projectId, contextId);

        Assert.Equal(ApplicationResultType.Success, result.Type);
        Assert.Empty(await dbContext.ProjectConversationChatHistories.ToListAsync(cancellationToken));
        Assert.Empty(await dbContext.AgentflowCheckpoints.ToListAsync(cancellationToken));
        Assert.Empty(await dbContext.ProjectConversationBindings.ToListAsync(cancellationToken));
        Assert.Single(await dbContext.ProjectConversations.ToListAsync(cancellationToken));
        Assert.Single(await dbContext.AgentUsages.ToListAsync(cancellationToken));
    }

    [Fact]
    public async Task ClearRecordsAsync_AfterClearingContext_RemainsVisibleInList()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);

        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);

        var projectId = Guid.CreateVersion7();
        var contextId = Guid.CreateVersion7();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            seedContext.ProjectConversations.Add(CreateContext(contextId, projectId, "context-1", "Trip"));
            seedContext.ProjectConversationChatHistories.Add(
                CreateRecord(contextId, Guid.CreateVersion7(), 0, "Clear me", TaskExecutionStatus.Succeeded)
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);

        var clearResult = await service.ClearRecordsAsync(projectId, contextId);
        var contexts = await service.ListResponsesAsync(
            projectId,
            new ProjectConversationListQuery(),
            cancellationToken
        );

        Assert.Equal(ApplicationResultType.Success, clearResult.Type);
        var context = Assert.Single(contexts.Items);
        Assert.Equal(contextId, context.ConversationId);
        Assert.Equal("context-1", context.ContextId);
        Assert.Equal(0, context.ExecutionCount);
        Assert.Equal(0, context.MessageCount);
    }

    [Fact]
    public async Task ListResponsesAsync_ConversationsOfHostExtensionAndOpen_ReturnCreatorAndOpenState()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);
        var projectId = Guid.CreateVersion7();
        var hostConversationId = Guid.CreateVersion7();
        var extensionConversationId = Guid.CreateVersion7();
        var openConversationId = Guid.CreateVersion7();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            var extensionConversation = CreateContext(extensionConversationId, projectId, "extension", "Extension");
            extensionConversation.ExtensionId = "sample";
            seedContext.ProjectConversations.AddRange(
                CreateContext(hostConversationId, projectId, "host", "Host"),
                extensionConversation,
                CreateContext(openConversationId, projectId, "open", "Open")
            );
            seedContext.ProjectConversationChatHistories.AddRange(
                CreateRecord(hostConversationId, Guid.CreateVersion7(), 0, "host", TaskExecutionStatus.Succeeded),
                CreateRecord(
                    extensionConversationId,
                    Guid.CreateVersion7(),
                    0,
                    "extension",
                    TaskExecutionStatus.Succeeded
                ),
                CreateRecord(openConversationId, Guid.CreateVersion7(), 0, "open", TaskExecutionStatus.Failed)
            );
            seedContext.ProjectConversationTurns.AddRange(
                CreateTurn(hostConversationId, ProjectConversationTurnStatus.Completed, UsageNow),
                CreateTurn(extensionConversationId, ProjectConversationTurnStatus.Completed, UsageNow)
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);
        var page = await service.ListResponsesAsync(projectId, new ProjectConversationListQuery(), cancellationToken);

        var conversations = page.Items.ToDictionary(item => item.ConversationId);
        Assert.Equal(ConversationCreators.Host, conversations[hostConversationId].ExtensionId);
        Assert.False(conversations[hostConversationId].OpenToExtensions);
        Assert.Equal("sample", conversations[extensionConversationId].ExtensionId);
        Assert.False(conversations[extensionConversationId].OpenToExtensions);
        Assert.Equal(ConversationCreators.Host, conversations[openConversationId].ExtensionId);
        Assert.True(conversations[openConversationId].OpenToExtensions);
    }

    [Fact]
    public async Task GetResponseAsync_ConversationCreatedByExtension_ReturnsExtensionId()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);
        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            var conversation = CreateContext(conversationId, projectId, "extension", "Extension");
            conversation.ExtensionId = "sample";
            seedContext.ProjectConversations.Add(conversation);
            seedContext.ProjectConversationTurns.Add(
                CreateTurn(conversationId, ProjectConversationTurnStatus.Completed, UsageNow)
            );
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);
        var response = await service.GetResponseAsync(projectId, conversationId, cancellationToken);

        Assert.NotNull(response);
        Assert.Equal("sample", response.ExtensionId);
        Assert.False(response.OpenToExtensions);
    }

    [Theory]
    [InlineData(0, true)]
    [InlineData(1, false)]
    public async Task GetResponseAsync_HostConversationWithoutTurns_IsOpenOnlyBeforeClearing(
        int generation,
        bool openToExtensions
    )
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync(cancellationToken);
        var options = CreateOptions(connection);
        _databaseFixture.CopySchemaTo(connection, cancellationToken);
        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        await using (var seedContext = new AgwDbContext(options))
        {
            seedContext.Projects.Add(CreateProject(projectId, "Project"));
            var conversation = CreateContext(conversationId, projectId, "host", "Host");
            conversation.Generation = generation;
            seedContext.ProjectConversations.Add(conversation);
            await seedContext.SaveChangesAsync(cancellationToken);
        }

        await using var dbContext = new AgwDbContext(options);
        var service = CreateService(dbContext);
        var response = await service.GetResponseAsync(projectId, conversationId, cancellationToken);

        Assert.NotNull(response);
        Assert.Equal(ConversationCreators.Host, response.ExtensionId);
        Assert.Equal(openToExtensions, response.OpenToExtensions);
    }

    private static DbContextOptions<AgwDbContext> CreateOptions(
        SqliteConnection connection,
        params IInterceptor[] interceptors
    ) =>
        new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite(connection)
            .UseSnakeCaseNamingConvention()
            .AddInterceptors(interceptors)
            .Options;

    private static Project CreateProject(Guid projectId, string name) =>
        new()
        {
            Id = projectId,
            Name = name,
            Type = ProjectType.UserDefined,
            CreateBy = "tester",
            CreateTime = TimeProvider.System.GetUtcNow(),
        };

    private static ProjectConversation CreateContext(
        Guid id,
        Guid projectId,
        string contextId,
        string title,
        string kind = ConversationKinds.Native,
        Guid? relateId = null
    ) =>
        new()
        {
            Id = id,
            ProjectId = projectId,
            ContextId = contextId,
            Kind = kind,
            RelateId = relateId,
            Title = title,
            CreateBy = "tester",
            CreateTime = TimeProvider.System.GetUtcNow(),
            UpdateBy = "tester",
            UpdateTime = TimeProvider.System.GetUtcNow(),
        };

    private static AgentUsage CreateUsage(
        Guid projectId,
        string contextId,
        string agentName,
        long inputTokenCount,
        long outputTokenCount,
        long totalTokenCount,
        long cachedInputTokenCount,
        long reasoningTokenCount,
        Guid? turnId = null
    ) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            ProjectId = projectId,
            ContextId = contextId,
            AgentName = agentName,
            UserId = "tester",
            TurnId = turnId,
            RecordedAt = TimeProvider.System.GetUtcNow(),
            InputTokenCount = inputTokenCount,
            OutputTokenCount = outputTokenCount,
            TotalTokenCount = totalTokenCount,
            CachedInputTokenCount = cachedInputTokenCount,
            ReasoningTokenCount = reasoningTokenCount,
        };

    private static readonly DateTimeOffset UsageNow = new(2026, 10, 24, 8, 0, 0, TimeSpan.Zero);

    private static ProjectConversationTurn CreateTurn(
        Guid conversationId,
        ProjectConversationTurnStatus status,
        DateTimeOffset? finishedAt = null,
        DateTimeOffset? usageSettlesAt = null
    ) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            ProjectConversationId = conversationId,
            TargetId = Guid.CreateVersion7(),
            RuntimeType = AgentRuntimeType.Agent,
            Status = status,
            StartedAt = UsageNow.AddMinutes(-1),
            FinishedAt = finishedAt,
            UsageSettlesAt = usageSettlesAt,
        };

    private static ProjectConversationChatHistory CreateRecord(
        Guid contextId,
        Guid taskId,
        long sequence,
        string text,
        TaskExecutionStatus status
    ) => CreateRecord(contextId, taskId, sequence, text, status, TimeProvider.System.GetUtcNow());

    private static ProjectConversationChatHistory CreateRecord(
        Guid contextId,
        Guid taskId,
        long sequence,
        string text,
        TaskExecutionStatus status,
        DateTimeOffset createTime
    ) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            ConversationId = contextId,
            TaskId = taskId,
            Status = status,
            ConversationSequence = sequence,
            ConversationPayload = JsonUtil.Serialize(
                new ChatMessage(ChatRole.User, text)
                {
                    MessageId = Guid.CreateVersion7().ToString(),
                    AuthorName = Constants.DefaultInputAuthor,
                }
            ),
            CreateTime = createTime,
            UpdateTime = createTime,
        };

    private static ProjectConversationBinding CreateBinding(Guid conversationId) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            ProjectConversationId = conversationId,
            AgentId = Guid.CreateVersion7(),
            ExternalAgentName = "codex",
            ProviderSessionId = Guid.CreateVersion7().Normalize(),
            CreateBy = "tester",
            CreateTime = TimeProvider.System.GetUtcNow(),
        };

    private static ProjectConversationChatHistory CreateRecord(
        Guid contextId,
        Guid taskId,
        long sequence,
        ChatMessage message,
        TaskExecutionStatus status
    ) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            ConversationId = contextId,
            TaskId = taskId,
            Status = status,
            ConversationSequence = sequence,
            ConversationPayload = JsonUtil.Serialize(message),
            CreateTime = TimeProvider.System.GetUtcNow(),
            UpdateTime = TimeProvider.System.GetUtcNow(),
        };

    private static string? GetMessageText(AgwMessage message) => (message.Contents[0] as AgwTextContent)?.Content;

    private static ProjectConversationAppService CreateService(
        AgwDbContext dbContext,
        IProjectDeletionCoordinator? deletionCoordinator = null,
        TimeProvider? timeProvider = null
    )
    {
        var userInfo = new TestUserInfoService();

        return new ProjectConversationAppService(
            dbContext,
            new ProjectResolver(dbContext, userInfo),
            deletionCoordinator ?? TestProjectPersistence.CreateDeletionCoordinator(dbContext),
            timeProvider ?? TimeProvider.System
        );
    }

    private sealed class CommandCounterInterceptor : DbCommandInterceptor
    {
        public int ReaderCommandCount { get; private set; }
        public int ReadCount { get; private set; }
        public List<string> Commands { get; } = [];
        public int StatusRows { get; private set; }

        public override InterceptionResult DataReaderDisposing(
            DbCommand command,
            DataReaderDisposingEventData eventData,
            InterceptionResult result
        )
        {
            ReadCount += eventData.ReadCount;
            if (command.CommandText.Contains("row_number()", StringComparison.OrdinalIgnoreCase))
                // 完整读取包含最后一次返回 false 的 Read。A full enumeration includes the final unsuccessful Read.
                StatusRows += eventData.ReadCount - 1;
            return base.DataReaderDisposing(command, eventData, result);
        }

        public void Reset()
        {
            ReaderCommandCount = 0;
            ReadCount = 0;
            StatusRows = 0;
            Commands.Clear();
        }

        public override ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(
            DbCommand command,
            CommandEventData eventData,
            InterceptionResult<DbDataReader> result,
            CancellationToken cancellationToken = default
        )
        {
            ReaderCommandCount++;
            Commands.Add(command.CommandText);
            return base.ReaderExecutingAsync(command, eventData, result, cancellationToken);
        }
    }

    public sealed class SqliteSchemaFixture : IAsyncLifetime
    {
        private readonly SqliteConnection _templateConnection = new("Data Source=:memory:");

        public async ValueTask InitializeAsync()
        {
            var cancellationToken = TestContext.Current.CancellationToken;
            await _templateConnection.OpenAsync(cancellationToken);
            await using var context = new AgwDbContext(
                ProjectConversationAppServiceTests.CreateOptions(_templateConnection)
            );
            await context.Database.EnsureCreatedAsync(cancellationToken);
        }

        public void CopySchemaTo(SqliteConnection destination, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            _templateConnection.BackupDatabase(destination);
            cancellationToken.ThrowIfCancellationRequested();
        }

        public ValueTask DisposeAsync() => _templateConnection.DisposeAsync();
    }
}
