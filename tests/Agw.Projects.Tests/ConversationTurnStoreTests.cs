using System.Diagnostics;
using System.Security.Claims;
using Agw.Infrastructure.Data;
using Agw.Projects.Contracts.History;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Diagnostics;
using Agw.Shared.Exceptions;
using Agw.Testing;
using Microsoft.EntityFrameworkCore;

namespace Agw.Projects.Tests;

/// <summary>
/// 判断 Turn 是否已被会话中更新的 Turn 取代：按 (first_sequence, turnId) 排序，只看当前用户的会话。
/// Whether a turn is superseded by a newer turn of its conversation: ordered by (first_sequence, turnId) and limited to the current user's conversations.
/// </summary>
public sealed class ConversationTurnStoreTests : IAsyncLifetime
{
    private readonly string _path = Path.Combine(
        AppContext.BaseDirectory,
        "test-databases",
        $"agw-turn-store-{Guid.NewGuid():N}.db"
    );
    private DbContextOptions<AgwDbContext> _options = null!;

    public async ValueTask InitializeAsync()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(_path)!);
        _options = new DbContextOptionsBuilder<AgwDbContext>()
            .UseSqlite($"Data Source={_path};Pooling=False")
            .UseSnakeCaseNamingConvention()
            .Options;
        await using var context = new AgwDbContext(_options);
        await context.Database.EnsureCreatedAsync(TestContext.Current.CancellationToken);
    }

    public ValueTask DisposeAsync()
    {
        File.Delete(_path);
        return ValueTask.CompletedTask;
    }

    [Fact]
    public async Task IsSupersededAsync_TurnsInOneConversation_OnlyTheLatestIsNotSuperseded()
    {
        // Arrange: turns ordered by first_sequence, with the last two sharing one and ordered by ID.
        // 准备：按 first_sequence 排序的 Turn，最后两个共用一个 first_sequence，按 ID 排序。
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var conversationId = AddConversation(context, "tester");
        var otherConversationId = AddConversation(context, "tester");
        var first = AddTurn(context, conversationId, 0, Guid.Parse("01994000-0000-7000-8000-000000000009"));
        var second = AddTurn(context, conversationId, 2, Guid.Parse("01994000-0000-7000-8000-000000000008"));
        var sharedLater = AddTurn(context, conversationId, 4, Guid.Parse("01994000-0000-7000-8000-000000000002"));
        var sharedEarlier = AddTurn(context, conversationId, 4, Guid.Parse("01994000-0000-7000-8000-000000000001"));
        AddTurn(context, otherConversationId, 10, Guid.Parse("01994000-0000-7000-8000-00000000000a"));
        await context.SaveChangesAsync(token);
        using var user = EnterUser();
        var store = new ConversationTurnStore(context, TimeProvider.System);

        // Act
        var results = new List<bool>();
        foreach (var turnId in new[] { first, second, sharedEarlier, sharedLater })
            results.Add(await store.IsSupersededAsync(turnId, token));

        // Assert
        Assert.Equal([true, true, true, false], results);
    }

    [Fact]
    public async Task IsSupersededAsync_MissingOrForeignTurn_ReturnsFalse()
    {
        // Arrange: another user's conversation where the earlier turn is superseded.
        // 准备：其他用户的会话，其中较早的 Turn 已被取代。
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var foreignConversationId = AddConversation(context, "another-user");
        var foreignEarlier = AddTurn(context, foreignConversationId, 0, Guid.CreateVersion7());
        AddTurn(context, foreignConversationId, 2, Guid.CreateVersion7());
        await context.SaveChangesAsync(token);
        using var user = EnterUser();
        var store = new ConversationTurnStore(context, TimeProvider.System);

        // Act
        var foreign = await store.IsSupersededAsync(foreignEarlier, token);
        var missing = await store.IsSupersededAsync(Guid.CreateVersion7(), token);

        // Assert
        Assert.False(foreign);
        Assert.False(missing);
    }

    [Fact]
    public async Task ListLatestAsync_ConversationHasTurns_ReturnsAllTurnsAtTheGreatestSequence()
    {
        // Arrange: the latest sequence has two turns; another conversation and user have later sequences.
        // 准备：最大序号有两个 Turn，其他会话与用户的序号更大。
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var conversationId = AddConversation(context, "tester");
        var otherConversationId = AddConversation(context, "tester");
        var foreignConversationId = AddConversation(context, "another-user");
        var firstLatest = AddTurn(context, conversationId, 6, Guid.Parse("01994000-0000-7000-8000-000000000001"));
        var secondLatest = AddTurn(context, conversationId, 6, Guid.Parse("01994000-0000-7000-8000-000000000002"));
        AddTurn(context, conversationId, 2, Guid.CreateVersion7());
        AddTurn(context, otherConversationId, 20, Guid.CreateVersion7());
        AddTurn(context, foreignConversationId, 30, Guid.CreateVersion7());
        await context.SaveChangesAsync(token);
        using var user = EnterUser();
        var store = new ConversationTurnStore(context, TimeProvider.System);

        // Act
        var latest = await store.ListLatestAsync(conversationId, token);

        // Assert
        Assert.Equal([firstLatest, secondLatest], latest.Select(turn => turn.TurnId));
    }

    [Fact]
    public async Task ListLatestAsync_ConversationHasNoTurns_ReturnsEmpty()
    {
        // Arrange: a conversation without turns.
        // 准备：一个没有 Turn 的会话。
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var conversationId = AddConversation(context, "tester");
        await context.SaveChangesAsync(token);
        using var user = EnterUser();
        var store = new ConversationTurnStore(context, TimeProvider.System);

        // Act
        var latest = await store.ListLatestAsync(conversationId, token);

        // Assert
        Assert.Empty(latest);
    }

    [Fact]
    public async Task ListSinceAsync_Marks_ReturnsOwnedTurnsInSequenceAndIdOrder()
    {
        // Arrange: marks include two owned conversations and a foreign conversation.
        // 准备：标记包含两个自有会话和一个其他用户的会话。
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var conversationId = AddConversation(context, "tester");
        var otherConversationId = AddConversation(context, "tester");
        var unmarkedConversationId = AddConversation(context, "tester");
        var foreignConversationId = AddConversation(context, "another-user");
        var rewound = AddTurn(context, conversationId, 1, Guid.CreateVersion7());
        context.ProjectConversationTurns.Local.Single(turn => turn.Id == rewound).StartedAt =
            DateTimeOffset.UnixEpoch.AddSeconds(1);
        var firstAtMark = AddTurn(
            context,
            conversationId,
            2,
            Guid.Parse("01994000-0000-7000-8000-000000000001"),
            ProjectConversationTurnStatus.Accepted
        );
        var secondAtMark = AddTurn(
            context,
            conversationId,
            2,
            Guid.Parse("01994000-0000-7000-8000-000000000002"),
            ProjectConversationTurnStatus.Running
        );
        var laterInFirst = AddTurn(context, conversationId, 8, Guid.CreateVersion7());
        var atSecondMark = AddTurn(
            context,
            otherConversationId,
            4,
            Guid.CreateVersion7(),
            ProjectConversationTurnStatus.Interrupted
        );
        var afterSecondMark = AddTurn(
            context,
            otherConversationId,
            5,
            Guid.CreateVersion7(),
            ProjectConversationTurnStatus.Failed
        );
        AddTurn(context, unmarkedConversationId, 12, Guid.CreateVersion7());
        AddTurn(context, foreignConversationId, 3, Guid.CreateVersion7());
        await context.SaveChangesAsync(token);
        using var user = EnterUser();
        var store = new ConversationTurnStore(context, TimeProvider.System);
        ConversationTurnMark[] marks =
        [
            new(conversationId, 2),
            new(otherConversationId, 4),
            new(foreignConversationId, 0),
        ];

        // Act
        var since = await store.ListSinceAsync(marks, token);

        // Assert
        Assert.Equal(
            [firstAtMark, secondAtMark, atSecondMark, afterSecondMark, laterInFirst],
            since.Select(turn => turn.TurnId)
        );
        var afterRewind = await store.ListSinceAsync(
            [new ConversationTurnMark(conversationId, 2, DateTimeOffset.UnixEpoch)],
            token
        );
        Assert.Equal([rewound, firstAtMark, secondAtMark, laterInFirst], afterRewind.Select(turn => turn.TurnId));
    }

    [Fact]
    public async Task ListSinceAsync_NoMarks_ReturnsEmpty()
    {
        // Arrange: an empty set of marks.
        // 准备：一个空的标记集合。
        await using var context = new AgwDbContext(_options);
        var store = new ConversationTurnStore(context, TimeProvider.System);

        // Act
        var since = await store.ListSinceAsync([], TestContext.Current.CancellationToken);

        // Assert
        Assert.Empty(since);
    }

    [Theory]
    [InlineData(ProjectConversationTurnStatus.Accepted)]
    [InlineData(ProjectConversationTurnStatus.Running)]
    public async Task AcceptAsync_ConversationHasActiveTurn_ThrowsExecutionBusy(ProjectConversationTurnStatus status)
    {
        // Arrange: an active turn already belongs to the conversation.
        // 准备：会话中已经有一个活动 Turn。
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var conversationId = AddConversation(context, "tester");
        AddTurn(context, conversationId, 0, Guid.CreateVersion7(), status);
        await context.SaveChangesAsync(token);
        using var user = EnterUser();
        var store = new ConversationTurnStore(context, TimeProvider.System);
        var projectId = await context
            .ProjectConversations.Where(conversation => conversation.Id == conversationId)
            .Select(conversation => conversation.ProjectId)
            .SingleAsync(token);

        // Act
        var exception = await Assert.ThrowsAsync<AgwException>(() =>
            store.AcceptAsync(
                new AcceptConversationTurnRequest
                {
                    TurnId = Guid.CreateVersion7(),
                    ProjectId = projectId,
                    ContextId = conversationId.ToString("N"),
                    ConversationId = conversationId,
                    Generation = 0,
                    TargetId = Guid.CreateVersion7(),
                    TargetType = ConversationTurnTargetType.Agent,
                },
                token
            )
        );

        // Assert
        Assert.Equal(ErrorCodes.ExecutionBusy.Code, exception.Code);
    }

    [Fact]
    public async Task AcceptAsync_ConversationHasOnlyTerminalTurns_AcceptsNewTurn()
    {
        // Arrange: terminal turns do not block a new acceptance.
        // 准备：终态 Turn 不会阻止新受理。
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var conversationId = AddConversation(context, "tester");
        AddTurn(context, conversationId, 0, Guid.CreateVersion7(), ProjectConversationTurnStatus.Completed);
        AddTurn(context, conversationId, 2, Guid.CreateVersion7(), ProjectConversationTurnStatus.Failed);
        AddTurn(context, conversationId, 4, Guid.CreateVersion7(), ProjectConversationTurnStatus.Interrupted);
        await context.SaveChangesAsync(token);
        using var user = EnterUser();

        // Act
        var accepted = await AcceptAgentTurnAsync(context, conversationId, Guid.CreateVersion7(), traceParent: null);

        // Assert
        Assert.True(accepted.Created);
        Assert.Equal(ConversationTurnStatus.Accepted, accepted.Turn.Status);
    }

    [Fact]
    public async Task FinishAsync_RunningTurn_WritesUsageSettlementTime()
    {
        // Arrange: a running turn whose usage settles one lease duration after it finishes.
        // 准备：运行中的 Turn，用量在结束后一个租约时长结算。
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var conversationId = AddConversation(context, "tester");
        var turnId = AddTurn(context, conversationId, 0, Guid.CreateVersion7(), ProjectConversationTurnStatus.Running);
        await context.SaveChangesAsync(token);
        using var user = EnterUser();
        var store = new ConversationTurnStore(context, new TestTimeProvider(Now));

        // Act
        await store.FinishAsync(
            turnId,
            ConversationTurnStatus.Interrupted,
            0,
            null,
            Now + TimeSpan.FromSeconds(30),
            token
        );

        // Assert
        var turn = await ReadTurnAsync(turnId);
        Assert.Equal(ProjectConversationTurnStatus.Interrupted, turn.Status);
        Assert.Equal(Now, turn.FinishedAt);
        Assert.Equal(Now + TimeSpan.FromSeconds(30), turn.UsageSettlesAt);
    }

    [Fact]
    public async Task SettleUsageAsync_TerminalTurnBeforeSettlement_SettlesNow()
    {
        // Arrange: an interrupted turn whose settlement time is still ahead.
        // 准备：已中断、结算时间还没有到的 Turn。
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var conversationId = AddConversation(context, "tester");
        var turnId = AddTurn(
            context,
            conversationId,
            0,
            Guid.CreateVersion7(),
            ProjectConversationTurnStatus.Interrupted,
            finishedAt: Now - TimeSpan.FromSeconds(5),
            usageSettlesAt: Now + TimeSpan.FromSeconds(25)
        );
        await context.SaveChangesAsync(token);
        using var user = EnterUser();
        var store = new ConversationTurnStore(context, new TestTimeProvider(Now));

        // Act
        await store.SettleUsageAsync(turnId, token);

        // Assert
        var turn = await ReadTurnAsync(turnId);
        Assert.Equal(Now, turn.UsageSettlesAt);
        Assert.Equal(Now - TimeSpan.FromSeconds(5), turn.FinishedAt);
    }

    [Theory]
    [InlineData(ProjectConversationTurnStatus.Running, null)]
    [InlineData(ProjectConversationTurnStatus.Completed, -10)]
    public async Task SettleUsageAsync_RunningOrSettledTurn_KeepsUsageSettlementTime(
        ProjectConversationTurnStatus status,
        int? settledSecondsFromNow
    )
    {
        // Arrange: a turn that has not finished, or whose usage has already settled.
        // 准备：尚未结束的 Turn，或者用量已经结算的 Turn。
        var token = TestContext.Current.CancellationToken;
        DateTimeOffset? usageSettlesAt = settledSecondsFromNow is { } seconds ? Now.AddSeconds(seconds) : null;
        await using var context = new AgwDbContext(_options);
        var conversationId = AddConversation(context, "tester");
        var turnId = AddTurn(
            context,
            conversationId,
            0,
            Guid.CreateVersion7(),
            status,
            finishedAt: usageSettlesAt,
            usageSettlesAt: usageSettlesAt
        );
        await context.SaveChangesAsync(token);
        using var user = EnterUser();
        var store = new ConversationTurnStore(context, new TestTimeProvider(Now));

        // Act
        await store.SettleUsageAsync(turnId, token);

        // Assert
        Assert.Equal(usageSettlesAt, (await ReadTurnAsync(turnId)).UsageSettlesAt);
    }

    [Fact]
    public async Task SettleUsageAsync_DeletedTurn_ChangesNothing()
    {
        // Arrange: the turn row was deleted when the conversation records were cleared.
        // 准备：清空对话记录时 Turn 行已经删除。
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        using var user = EnterUser();
        var store = new ConversationTurnStore(context, new TestTimeProvider(Now));

        // Act
        var exception = await Record.ExceptionAsync(() => store.SettleUsageAsync(Guid.CreateVersion7(), token));

        // Assert
        Assert.Null(exception);
    }

    [Fact]
    public async Task AcceptAsync_AgentflowTurn_StoresRevisionSnapshotInExtra()
    {
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var conversationId = AddConversation(context, "tester");
        await context.SaveChangesAsync(token);
        using var user = EnterUser();
        var projectId = await context
            .ProjectConversations.Where(conversation => conversation.Id == conversationId)
            .Select(conversation => conversation.ProjectId)
            .SingleAsync(token);
        var turnId = Guid.CreateVersion7();
        var parentAgentflowId = Guid.CreateVersion7();
        var targetAgentflowId = Guid.CreateVersion7();
        var dependency = new AgentflowDependencyRevisionDto(
            parentAgentflowId,
            3,
            "workflow",
            "member-1",
            targetAgentflowId,
            2
        );

        var acceptance = await new ConversationTurnStore(context, TimeProvider.System).AcceptAsync(
            new AcceptConversationTurnRequest
            {
                TurnId = turnId,
                ProjectId = projectId,
                ContextId = conversationId.ToString("N"),
                ConversationId = conversationId,
                Generation = 0,
                TargetId = parentAgentflowId,
                TargetType = ConversationTurnTargetType.Agentflow,
                AgentflowRevision = 3,
                AgentflowDependencies = [dependency],
            },
            token
        );

        var extra = await context
            .Database.SqlQueryRaw<string>(
                "SELECT extra AS \"Value\" FROM project_conversation_turn WHERE id = {0}",
                turnId
            )
            .SingleAsync(token);
        var stored = await new ConversationTurnStore(context, TimeProvider.System).GetAsync(turnId, token);

        Assert.True(acceptance.Created);
        Assert.Equal(
            $"{{\"agentflowRevision\":3,\"agentflowDependencies\":[{{\"parentAgentflowId\":\"{parentAgentflowId:D}\",\"parentRevision\":3,\"parentNodeId\":\"workflow\",\"blockMemberId\":\"member-1\",\"targetAgentflowId\":\"{targetAgentflowId:D}\",\"targetRevision\":2}}]}}",
            extra
        );
        Assert.Equal(3, stored!.AgentflowRevision);
        Assert.Equal([dependency], stored.AgentflowDependencies);
    }

    [Fact]
    public async Task AcceptAsync_AgentTurn_StoresRevisionZero()
    {
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var conversationId = AddConversation(context, "tester");
        await context.SaveChangesAsync(token);
        using var user = EnterUser();
        var projectId = await context
            .ProjectConversations.Where(conversation => conversation.Id == conversationId)
            .Select(conversation => conversation.ProjectId)
            .SingleAsync(token);
        var turnId = Guid.CreateVersion7();

        await new ConversationTurnStore(context, TimeProvider.System).AcceptAsync(
            new AcceptConversationTurnRequest
            {
                TurnId = turnId,
                ProjectId = projectId,
                ContextId = conversationId.ToString("N"),
                ConversationId = conversationId,
                Generation = 0,
                TargetId = Guid.CreateVersion7(),
                TargetType = ConversationTurnTargetType.Agent,
            },
            token
        );

        var extra = await context
            .Database.SqlQueryRaw<string>(
                "SELECT extra AS \"Value\" FROM project_conversation_turn WHERE id = {0}",
                turnId
            )
            .SingleAsync(token);

        Assert.Equal("{\"agentflowRevision\":0}", extra);
    }

    [Fact]
    public async Task AcceptAsync_TraceParent_PersistsColumn()
    {
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var conversationId = AddConversation(context, "tester");
        await context.SaveChangesAsync(token);
        using var user = EnterUser();
        var turnId = Guid.CreateVersion7();

        await AcceptAgentTurnAsync(context, conversationId, turnId, FirstTraceParent);

        Assert.Equal(FirstTraceParent, (await ReadTurnAsync(turnId)).TraceParent);
    }

    [Fact]
    public async Task AcceptAsync_SameTurnIdResent_KeepsFirstTraceParent()
    {
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var conversationId = AddConversation(context, "tester");
        await context.SaveChangesAsync(token);
        using var user = EnterUser();
        var turnId = Guid.CreateVersion7();
        await AcceptAgentTurnAsync(context, conversationId, turnId, FirstTraceParent);

        var resent = await AcceptAgentTurnAsync(
            context,
            conversationId,
            turnId,
            "00-1bf8762a27de54ee9559fc322d91420d-c8be7c827a314442-01"
        );

        Assert.False(resent.Created);
        Assert.Equal(FirstTraceParent, (await ReadTurnAsync(turnId)).TraceParent);
    }

    [Fact]
    public async Task FinishAsync_TraceParentPresent_CreatesOneFinishSpanUnderRoot()
    {
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var conversationId = AddConversation(context, "tester");
        await context.SaveChangesAsync(token);
        using var user = EnterUser();
        using var root = SpanCapture.StartTestRoot();
        using var capture = SpanCapture.ForTrace(root.TraceId);
        var turnId = Guid.CreateVersion7();
        await AcceptAgentTurnAsync(context, conversationId, turnId, AgwTelemetry.FormatTraceParent(root));
        var store = new ConversationTurnStore(context, new TestTimeProvider(Now));
        var errorCode = ErrorCodes.AgentExecutionFailed.Code.ToString();

        await store.FinishAsync(turnId, ConversationTurnStatus.Failed, 2, errorCode, Now, token);
        await store.FinishAsync(turnId, ConversationTurnStatus.Completed, 3, null, Now, token);

        var span = Assert.Single(capture.Spans, span => span.OperationName == AgwTelemetry.TurnFinishSpanName);
        Assert.Equal(root.SpanId, span.ParentSpanId);
        Assert.Equal(turnId.ToString(), span.GetTagItem(AgwTelemetry.Attributes.TurnId));
        Assert.Equal("failed", span.GetTagItem(AgwTelemetry.Attributes.TurnStatus));
        Assert.Equal(2, span.GetTagItem(AgwTelemetry.Attributes.TurnStepCount));
        Assert.Equal(ActivityStatusCode.Error, span.Status);
        Assert.Equal(errorCode, span.GetTagItem(AgwTelemetry.Attributes.ErrorType));
    }

    [Fact]
    public async Task FinishAsync_TraceParentEmpty_CreatesNoSpan()
    {
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var conversationId = AddConversation(context, "tester");
        await context.SaveChangesAsync(token);
        using var user = EnterUser();
        var turnId = Guid.CreateVersion7();
        using var capture = SpanCapture.ForTurn(turnId);
        await AcceptAgentTurnAsync(context, conversationId, turnId, traceParent: null);

        await new ConversationTurnStore(context, new TestTimeProvider(Now)).FinishAsync(
            turnId,
            ConversationTurnStatus.Completed,
            1,
            null,
            Now,
            token
        );

        Assert.Empty(capture.Spans);
    }

    private const string FirstTraceParent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

    private static async Task<ConversationTurnAcceptance> AcceptAgentTurnAsync(
        AgwDbContext context,
        Guid conversationId,
        Guid turnId,
        string? traceParent
    )
    {
        var token = TestContext.Current.CancellationToken;
        var projectId = await context
            .ProjectConversations.Where(conversation => conversation.Id == conversationId)
            .Select(conversation => conversation.ProjectId)
            .SingleAsync(token);
        return await new ConversationTurnStore(context, TimeProvider.System).AcceptAsync(
            new AcceptConversationTurnRequest
            {
                TurnId = turnId,
                ProjectId = projectId,
                ContextId = conversationId.ToString("N"),
                ConversationId = conversationId,
                Generation = 0,
                TargetId = Guid.CreateVersion7(),
                TargetType = ConversationTurnTargetType.Agent,
                TraceParent = traceParent,
            },
            token
        );
    }

    private static readonly DateTimeOffset Now = new(2026, 10, 24, 8, 0, 0, TimeSpan.Zero);

    private async Task<ProjectConversationTurn> ReadTurnAsync(Guid turnId)
    {
        await using var context = new AgwDbContext(_options);
        return await context
            .ProjectConversationTurns.IgnoreQueryFilters()
            .AsNoTracking()
            .SingleAsync(turn => turn.Id == turnId, TestContext.Current.CancellationToken);
    }

    private static IDisposable EnterUser() =>
        UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "tester")], "Test"))
        );

    private static Guid AddConversation(AgwDbContext context, string owner)
    {
        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        context.Projects.Add(
            new Project
            {
                Id = projectId,
                Name = projectId.ToString("N"),
                CreateBy = owner,
            }
        );
        context.ProjectConversations.Add(
            new ProjectConversation
            {
                Id = conversationId,
                ProjectId = projectId,
                ContextId = conversationId.ToString("N"),
                CreateBy = owner,
            }
        );
        return conversationId;
    }

    private static Guid AddTurn(AgwDbContext context, Guid conversationId, long firstSequence, Guid turnId) =>
        AddTurn(
            context,
            conversationId,
            firstSequence,
            turnId,
            ProjectConversationTurnStatus.Completed,
            DateTimeOffset.UnixEpoch,
            DateTimeOffset.UnixEpoch
        );

    private static Guid AddTurn(
        AgwDbContext context,
        Guid conversationId,
        long firstSequence,
        Guid turnId,
        ProjectConversationTurnStatus status,
        DateTimeOffset? finishedAt = null,
        DateTimeOffset? usageSettlesAt = null
    )
    {
        context.ProjectConversationTurns.Add(
            new ProjectConversationTurn
            {
                Id = turnId,
                ProjectConversationId = conversationId,
                TargetId = Guid.CreateVersion7(),
                RuntimeType = AgentRuntimeType.Agent,
                Status = status,
                FirstSequence = firstSequence,
                StartedAt = DateTimeOffset.UnixEpoch,
                FinishedAt = finishedAt,
                UsageSettlesAt = usageSettlesAt,
            }
        );
        return turnId;
    }
}
