using Agw.Agents.Execution.Agentflows.Context;
using Agw.Agents.Execution.Steering;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Execution.Runtimes.InProcess;

/// <summary>
/// The running execution turn and its cancellation source.
/// </summary>
internal sealed class ActiveTurn : IAsyncDisposable
{
    private readonly CancellationTokenSource _cancellationTokenSource;
    private readonly Action? _interruptAction;
    private readonly Func<InteractionResponse, CancellationToken, ValueTask<bool>>? _submitHumanResponseAsync;
    private readonly Func<IReadOnlyList<string>>? _getPendingInteractionIds;
    private readonly Lock _sync = new();
    private bool _disposed;

    public ActiveTurn(
        Task executionTask,
        CancellationTokenSource cancellationTokenSource,
        Action? interruptAction = null,
        Func<InteractionResponse, CancellationToken, ValueTask<bool>>? submitHumanResponseAsync = null,
        SteerInbox? steers = null,
        Guid? turnId = null,
        Func<IReadOnlyList<string>>? getPendingInteractionIds = null
    )
    {
        Steers = steers;
        TurnId = turnId;
        ExecutionTask =
            executionTask ?? throw new AgwException(ErrorCodes.InvalidParam, "executionTask cannot be null.");
        _cancellationTokenSource =
            cancellationTokenSource
            ?? throw new AgwException(ErrorCodes.InvalidParam, "cancellationTokenSource cannot be null.");
        _interruptAction = interruptAction;
        _submitHumanResponseAsync = submitHumanResponseAsync;
        _getPendingInteractionIds = getPendingInteractionIds;
    }

    public Task ExecutionTask { get; }

    /// <summary>
    /// 本 Turn 接收 Steer 的集合；为空表示执行引擎不支持 Steer。
    /// The inbox through which this turn receives Steer inputs; null means the execution engine does not support steering.
    /// </summary>
    public SteerInbox? Steers { get; }

    public AgentExecutionRegistry? Executions { get; init; }

    /// <summary>
    /// 本 Turn 的标识；Steer 命令据此确认客户端跟踪的是同一个 Turn。
    /// The identity of this turn, which a Steer command uses to confirm the client tracks the same turn.
    /// </summary>
    public Guid? TurnId { get; }

    public bool IsCompleted => ExecutionTask.IsCompleted;

    public IReadOnlyList<string> GetPendingInteractionIds() => _getPendingInteractionIds?.Invoke() ?? [];

    public void RequestInterrupt()
    {
        // 先标记取消，运行时的中断回调可能立即结束消息流。
        // Mark cancellation before the runtime hook, which may immediately end the message stream.
        lock (_sync)
        {
            if (_disposed || _cancellationTokenSource.IsCancellationRequested)
            {
                return;
            }

            _cancellationTokenSource.Cancel();
        }
        _interruptAction?.Invoke();
    }

    public ValueTask<bool> TrySubmitHumanResponseAsync(InteractionResponse command, CancellationToken cancellationToken)
    {
        return _submitHumanResponseAsync?.Invoke(command, cancellationToken) ?? ValueTask.FromResult(false);
    }

    public async ValueTask DisposeAsync()
    {
        // Wait for the task to settle before releasing the linked cancellation source.
        await ExecutionTask.ConfigureAwait(
            ConfigureAwaitOptions.SuppressThrowing | ConfigureAwaitOptions.ForceYielding
        );

        lock (_sync)
        {
            _disposed = true;
            _cancellationTokenSource.Dispose();
        }
    }
}
