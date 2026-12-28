using System.Security.Claims;
using Agw.Infrastructure.Data;
using Agw.Projects.Contracts.History;
using Agw.Shared.Coordination;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;

namespace Agw.Projects.Tests;

public sealed class AsyncQuestionStoreTests : IAsyncLifetime
{
    private readonly string _path = Path.Combine(
        AppContext.BaseDirectory,
        "test-databases",
        $"agw-async-question-{Guid.NewGuid():N}.db"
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
    public async Task SubmitAsync_ClaimsOnceAndMarkAnswered_PersistsInternalDeliveryState()
    {
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var (conversationId, turnId) = Seed(context, "tester");
        await context.SaveChangesAsync(token);
        using var user = EnterUser("tester");
        var store = new AsyncQuestionStore(context, InMemoryApplicationLock.Shared);
        const string cardId = "card-1";
        var requestId = Guid.CreateVersion7();

        var registered = await store.RegisterAsync(
            conversationId,
            new AsyncQuestionCard(cardId, turnId, [new AsyncQuestion("Choose one", ["A", "B"])]),
            token
        );
        var (claimed, firstAccepted) = await store.SubmitAsync(
            conversationId,
            turnId,
            cardId,
            requestId,
            ["A"],
            cancelled: false,
            token
        );
        var (replayed, replayAccepted) = await store.SubmitAsync(
            conversationId,
            turnId,
            cardId,
            requestId,
            ["A"],
            cancelled: false,
            token
        );
        var (competing, competingAccepted) = await store.SubmitAsync(
            conversationId,
            turnId,
            cardId,
            Guid.CreateVersion7(),
            ["B"],
            cancelled: false,
            token
        );

        Assert.Equal("pending", registered.Status);
        Assert.True(firstAccepted);
        Assert.Equal("sending", claimed.Status);
        Assert.NotNull(claimed.DeliveryId);
        Assert.NotEqual(requestId, claimed.DeliveryId);
        Assert.False(replayAccepted);
        Assert.Equal(claimed.DeliveryId, replayed.DeliveryId);
        Assert.False(competingAccepted);
        Assert.Equal(["A"], competing.Answers);
        await Assert.ThrowsAsync<AgwException>(() =>
            store.SubmitAsync(conversationId, turnId, cardId, requestId, ["B"], cancelled: false, token)
        );

        var answered = await store.MarkAnsweredAsync(
            conversationId,
            turnId,
            cardId,
            requestId,
            claimed.DeliveryId,
            token
        );
        Assert.Equal("answered", answered.Status);
        Assert.Equal(claimed.DeliveryId, answered.NextTurnId);
        var repeatedAnswer = await store.MarkAnsweredAsync(
            conversationId,
            turnId,
            cardId,
            requestId,
            claimed.DeliveryId,
            token
        );
        Assert.Equal("answered", repeatedAnswer.Status);
        await Assert.ThrowsAsync<AgwException>(() =>
            store.MarkAnsweredAsync(conversationId, turnId, cardId, requestId, Guid.CreateVersion7(), token)
        );

        await using var readContext = new AgwDbContext(_options);
        var persisted = await readContext
            .ProjectConversationTurns.AsNoTracking()
            .SingleAsync(turn => turn.Id == turnId, token);
        var persistedCard = Assert.Single(persisted.Extra.AsyncQuestions!);
        Assert.Equal("answered", persistedCard.Status);
        Assert.Equal(requestId, persistedCard.RequestId);
        Assert.Equal(claimed.DeliveryId, persistedCard.DeliveryId);
        Assert.Equal(claimed.DeliveryId, persistedCard.NextTurnId);
    }

    [Fact]
    public async Task SubmitAsync_InvalidAnswersDoNotClaimAndCancellationWins()
    {
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var (conversationId, turnId) = Seed(context, "tester");
        await context.SaveChangesAsync(token);
        using var user = EnterUser("tester");
        var store = new AsyncQuestionStore(context, InMemoryApplicationLock.Shared);
        const string cardId = "card-2";
        await store.RegisterAsync(
            conversationId,
            new AsyncQuestionCard(cardId, turnId, [new AsyncQuestion("Choose one", ["A", "B"])]),
            token
        );

        await Assert.ThrowsAsync<AgwException>(() =>
            store.SubmitAsync(conversationId, turnId, cardId, Guid.CreateVersion7(), [], false, token)
        );
        await Assert.ThrowsAsync<AgwException>(() =>
            store.SubmitAsync(conversationId, turnId, cardId, Guid.CreateVersion7(), [" "], false, token)
        );

        var cancellationId = Guid.CreateVersion7();
        var (cancelled, cancelAccepted) = await store.SubmitAsync(
            conversationId,
            turnId,
            cardId,
            cancellationId,
            null,
            cancelled: true,
            token
        );
        var (answer, answerAccepted) = await store.SubmitAsync(
            conversationId,
            turnId,
            cardId,
            Guid.CreateVersion7(),
            ["A"],
            cancelled: false,
            token
        );

        Assert.True(cancelAccepted);
        Assert.Equal("cancelled", cancelled.Status);
        Assert.False(answerAccepted);
        Assert.Equal("cancelled", answer.Status);
        Assert.Null(answer.Answers);
    }

    [Fact]
    public async Task ReleaseAsync_MatchingFailedAdmissionAllowsRetry()
    {
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var (conversationId, turnId) = Seed(context, "tester");
        await context.SaveChangesAsync(token);
        using var user = EnterUser("tester");
        var store = new AsyncQuestionStore(context, InMemoryApplicationLock.Shared);
        const string cardId = "card-3";
        var requestId = Guid.CreateVersion7();
        await store.RegisterAsync(
            conversationId,
            new AsyncQuestionCard(cardId, turnId, [new AsyncQuestion("Choose one", ["A", "B"])]),
            token
        );
        var (claimed, accepted) = await store.SubmitAsync(
            conversationId,
            turnId,
            cardId,
            requestId,
            ["A"],
            cancelled: false,
            token
        );

        var released = await store.ReleaseAsync(conversationId, turnId, cardId, requestId, token);
        var (retried, retryAccepted) = await store.SubmitAsync(
            conversationId,
            turnId,
            cardId,
            requestId,
            ["A"],
            cancelled: false,
            token
        );

        Assert.True(accepted);
        Assert.Equal("pending", released.Status);
        Assert.Null(released.RequestId);
        Assert.Null(released.DeliveryId);
        Assert.True(retryAccepted);
        Assert.Equal("sending", retried.Status);
        Assert.NotEqual(claimed.DeliveryId, retried.DeliveryId);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task SubmitAsync_TwoDevicesCompete_OnlyOneOperationClaimsCard(bool secondCancels)
    {
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var (conversationId, turnId) = Seed(context, "tester");
        await context.SaveChangesAsync(token);
        using var user = EnterUser("tester");
        var store = new AsyncQuestionStore(context, InMemoryApplicationLock.Shared);
        await store.RegisterAsync(
            conversationId,
            new AsyncQuestionCard("card", turnId, [new("Choose", ["A", "B"])]),
            token
        );

        var start = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        async Task<(AsyncQuestionCard Card, bool Accepted)> SubmitFromDeviceAsync(string? answer)
        {
            await using var device = new AgwDbContext(_options);
            var questions = new AsyncQuestionStore(device, InMemoryApplicationLock.Shared);
            await start.Task.WaitAsync(token);
            return await questions.SubmitAsync(
                conversationId,
                turnId,
                "card",
                Guid.CreateVersion7(),
                answer == null ? null : [answer],
                answer == null,
                token
            );
        }

        var attempts = Task.WhenAll(SubmitFromDeviceAsync("A"), SubmitFromDeviceAsync(secondCancels ? null : "B"));
        start.SetResult();
        var results = await attempts;
        var first = Assert.Single(results, attempt => attempt.Accepted).Card;
        var other = Assert.Single(results, attempt => !attempt.Accepted).Card;
        Assert.Equal(first.RequestId, other.RequestId);
        Assert.Equal(first.Status, other.Status);
        Assert.Equal(first.DeliveryId, other.DeliveryId);
        Assert.Equal(first.Answers, other.Answers);
    }

    [Fact]
    public async Task RegisterAsync_ForeignConversation_ReturnsNotFound()
    {
        var token = TestContext.Current.CancellationToken;
        await using var context = new AgwDbContext(_options);
        var (conversationId, turnId) = Seed(context, "another-user");
        await context.SaveChangesAsync(token);
        using var user = EnterUser("tester");
        var store = new AsyncQuestionStore(context, InMemoryApplicationLock.Shared);

        await Assert.ThrowsAsync<AgwException>(() =>
            store.RegisterAsync(
                conversationId,
                new AsyncQuestionCard("foreign", turnId, [new AsyncQuestion("Choose one", ["A"])]),
                token
            )
        );
    }

    private static (Guid ConversationId, Guid TurnId) Seed(AgwDbContext context, string owner)
    {
        var projectId = Guid.CreateVersion7();
        var conversationId = Guid.CreateVersion7();
        var turnId = Guid.CreateVersion7();
        context.Projects.Add(
            new Project
            {
                Id = projectId,
                Name = "Project",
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
        context.ProjectConversationTurns.Add(
            new ProjectConversationTurn
            {
                Id = turnId,
                ProjectConversationId = conversationId,
                TargetId = Guid.CreateVersion7(),
                RuntimeType = AgentRuntimeType.Agent,
                Status = ProjectConversationTurnStatus.Completed,
                StartedAt = DateTimeOffset.UnixEpoch,
            }
        );
        return (conversationId, turnId);
    }

    private static IDisposable EnterUser(string owner) =>
        UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, owner)], "Test"))
        );
}
