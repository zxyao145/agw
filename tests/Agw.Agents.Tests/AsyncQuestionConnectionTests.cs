using Agw.Agents.Execution.Commands;
using Agw.Agents.Execution.Commands.Hitl;
using Agw.Agents.Execution.Inbound.Connections;
using Agw.Agents.Execution.Runtimes;
using Agw.Agents.Execution.Turns;
using Agw.Infrastructure.Data;
using Agw.Projects.Contracts.History;
using Agw.Shared.Data.Entities.Projects;
using Agw.Tests;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

namespace Agw.Agents.Tests;

public sealed class AsyncQuestionConnectionTests
{
    [Fact]
    public async Task DispatchAsync_CancelAfterCompletion_ReplaysClosedCardWithoutStartingAnotherTurn()
    {
        const string userId = TurnPersistenceTestKit.UserId;
        var token = TestContext.Current.CancellationToken;
        using var user = TurnPersistenceTestKit.EnterUser();
        using var application = new HostBuilder().Build();
        await using var host = await ModuleCompositionTestHost.CreateAsync(
            addExecutionTransport: true,
            configureServices: services =>
            {
                services.AddSignalR();
                services.AddSingleton(application.Services.GetRequiredService<IHostApplicationLifetime>());
            }
        );
        await using var scope = host.Services.CreateAsyncScope();
        var services = scope.ServiceProvider;
        var db = services.GetRequiredService<AgwDbContext>();
        var project = new Project
        {
            Id = Guid.CreateVersion7(),
            Name = "Questions",
            Workspace = AppContext.BaseDirectory,
        };
        var conversation = new ProjectConversation
        {
            Id = Guid.CreateVersion7(),
            ProjectId = project.Id,
            ContextId = "async-questions",
        };
        var source = new ProjectConversationTurn
        {
            Id = Guid.CreateVersion7(),
            ProjectConversationId = conversation.Id,
            TargetId = Guid.CreateVersion7(),
            RuntimeType = AgentRuntimeType.Agent,
            Status = ProjectConversationTurnStatus.Completed,
            StartedAt = TimeProvider.System.GetUtcNow(),
            FinishedAt = TimeProvider.System.GetUtcNow(),
        };
        db.AddRange(project, conversation, source);
        await db.SaveChangesAsync(token);
        var card = new AsyncQuestionCard("call_cancel", source.Id, [new("保存在哪里？", ["Server", "Desktop"])]);
        await services.GetRequiredService<IAsyncQuestionStore>().RegisterAsync(conversation.Id, card, token);
        var sink = new TurnBroadcast(source.Id, userId, TimeProvider.System);
        await using var connection = services
            .GetRequiredService<ExecutionConnectionContextFactory>()
            .Create(userId, sink, token, Guid.CreateVersion7().ToString());
        await connection.ApplySettingsAsync(new ExecutionSettings(project.Id, conversation.Id), token);
        var cancel = new AnswerAsyncQuestionCommand
        {
            ConversationId = conversation.Id,
            SourceTurnId = source.Id,
            CardId = card.CardId,
            RequestId = Guid.CreateVersion7(),
            Cancelled = true,
        };
        var dispatcher = services.GetRequiredService<ExecutionCommandDispatcher>();
        await dispatcher.DispatchAsync(cancel, connection, token);
        await dispatcher.DispatchAsync(cancel, connection, token);
        Assert.Single(
            await db.ProjectConversationTurns.Where(t => t.ProjectConversationId == conversation.Id).ToListAsync(token)
        );
        Assert.False(
            await db.ProjectConversationChatHistories.AnyAsync(h => h.ConversationId == conversation.Id, token)
        );

        // 重新订阅时，原问题可能已不在最近一轮。The original question can predate the latest turn at reconnect.
        db.ProjectConversationTurns.Add(
            new ProjectConversationTurn
            {
                Id = Guid.CreateVersion7(),
                ProjectConversationId = conversation.Id,
                TargetId = source.TargetId,
                RuntimeType = AgentRuntimeType.Agent,
                Status = ProjectConversationTurnStatus.Completed,
                FirstSequence = 1,
                StartedAt = TimeProvider.System.GetUtcNow(),
                FinishedAt = TimeProvider.System.GetUtcNow(),
            }
        );
        await db.SaveChangesAsync(token);
        var subscription = await connection.SubscribeConversationAsync(null, token);
        Assert.Null(subscription.ActiveTurnId);
        var update = Assert.Single(
            sink.ReadAll(),
            entry => AgwMessageClassifier.GetMessageType(entry.Message) == AgwMessageTypes.AsyncQuestionUpdate
        );
        var restored = Assert.IsType<AsyncQuestionCard>(update.Message.AdditionalProperties!["asyncQuestion"]);
        Assert.Equal("cancelled", restored.Status);
        Assert.Equal(card.CardId, restored.CardId);
    }
}
