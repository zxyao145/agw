using Agw.Agents.Application.Persistence;
using Agw.Agents.Execution.Diagnostics;
using Agw.Agents.Execution.Steering;
using Agw.Projects.Contracts.History;
using Agw.Shared.Contracts.Coordination;
using Microsoft.Extensions.DependencyInjection;

namespace Agw.Agents.Execution.Turns;

/// <summary>
/// 一个 Turn 的持久记录：受理时写入的输入行 ID，以及 Turn 行的状态推进、Step 数与结局。Durable 模式经写入入口在租约检查事务中提交。
/// The persisted record of one turn: the input row ID written at acceptance, and the turn row's status progress, Step count and outcome. Durable mode commits through the write guard inside lease-checked transactions.
/// </summary>
internal sealed class TurnRecord
{
    private readonly IServiceScopeFactory _scopeFactory;
    private readonly IExecutionWriteGuard? _writeGuard;

    public TurnRecord(
        IServiceScopeFactory scopeFactory,
        Guid turnId,
        Guid? inputMessageId,
        IExecutionWriteGuard? writeGuard
    )
    {
        _scopeFactory = scopeFactory;
        TurnId = turnId;
        InputMessageId = inputMessageId;
        _writeGuard = writeGuard;
    }

    public Guid TurnId { get; }
    public DurableLease? Lease { get; init; }
    public CancellationToken OwnershipLost { get; init; }

    /// <summary>
    /// 受理时已经写入的用户输入行；执行过程不再写入这条消息。
    /// The user input row written at acceptance; execution does not write this message again.
    /// </summary>
    public Guid? InputMessageId { get; }

    public List<AgwUserInput>? ReturnedAnswers { get; private set; }

    public void DeferAnswer(AgwUserInput input) => (ReturnedAnswers ??= []).Add(input);

    public Task MarkRunningAsync(CancellationToken cancellationToken) =>
        RunAsync((services, token) => Store(services).MarkRunningAsync(TurnId, token), cancellationToken);

    public Task CompleteStepAsync(int stepCount, CancellationToken cancellationToken) =>
        RunAsync((services, token) => Store(services).CompleteStepAsync(TurnId, stepCount, token), cancellationToken);

    public Task<AsyncQuestionCard> RegisterQuestionAsync(
        Guid conversationId,
        AsyncQuestionCard card,
        CancellationToken cancellationToken
    ) =>
        RunAsync(
            (services, token) =>
                services.GetRequiredService<IAsyncQuestionStore>().RegisterAsync(conversationId, card, token),
            cancellationToken
        );

    public Task SettleQuestionAsync(Guid conversationId, AsyncQuestionCard card, bool delivered) =>
        RunAsync(
            async (services, token) =>
            {
                var questions = services.GetRequiredService<IAsyncQuestionStore>();
                var requestId = card.RequestId!.Value;
                var updated = delivered
                    ? await questions.MarkAnsweredAsync(conversationId, TurnId, card.CardId, requestId, null, token)
                    : await questions.ReleaseAsync(conversationId, TurnId, card.CardId, requestId, token);
                await AsyncQuestionDelivery.PublishAsync(services, conversationId, updated);
            },
            CancellationToken.None
        );

    /// <summary>
    /// 写入结局；调用时执行已经退出，用量从结束时间起结算。
    /// Writes the outcome; the execution has exited by then, so usage settles at the finish time.
    /// </summary>
    public async Task FinishAsync(
        ConversationTurnStatus status,
        int stepCount,
        string? errorCode,
        CancellationToken cancellationToken
    )
    {
        var trace = await RunAsync(
                (services, token) =>
                    Store(services)
                        .FinishAsync(
                            TurnId,
                            status,
                            stepCount,
                            errorCode,
                            services.GetRequiredService<TimeProvider>().GetUtcNow(),
                            token
                        ),
                cancellationToken
            )
            .ConfigureAwait(false);
        ExecutionActivities.RecordFinished(trace);
    }

    /// <summary>
    /// 把结束消息的 status 映射为 Turn 行的终态。
    /// Maps the finish message status to the turn row's terminal status.
    /// </summary>
    public static ConversationTurnStatus ToTerminalStatus(string status) =>
        status switch
        {
            AgwTurnStatus.Completed => ConversationTurnStatus.Completed,
            AgwTurnStatus.Interrupted => ConversationTurnStatus.Interrupted,
            _ => ConversationTurnStatus.Failed,
        };

    private static IConversationTurnStore Store(IServiceProvider services) =>
        services.GetRequiredService<IConversationTurnStore>();

    private Task RunAsync(
        Func<IServiceProvider, CancellationToken, Task> action,
        CancellationToken cancellationToken
    ) =>
        RunAsync(
            async (services, token) =>
            {
                await action(services, token).ConfigureAwait(false);
                return true;
            },
            cancellationToken
        );

    private async Task<T> RunAsync<T>(
        Func<IServiceProvider, CancellationToken, Task<T>> action,
        CancellationToken cancellationToken
    )
    {
        if (_writeGuard != null)
            return await _writeGuard.RunAsync(action, cancellationToken).ConfigureAwait(false);
        await using var scope = _scopeFactory.CreateAsyncScope();
        return await action(scope.ServiceProvider, cancellationToken).ConfigureAwait(false);
    }
}
