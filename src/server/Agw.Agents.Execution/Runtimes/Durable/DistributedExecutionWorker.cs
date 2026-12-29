using Agw.Agents.Execution.Configuration;
using Agw.Auth.Contracts;
using Agw.Shared.Runtime;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Agw.Agents.Execution.Runtimes.Durable;

/// <summary>
/// 扫描等待名额的 Queued、等待恢复的 Resuming 和租约到期的 Running，交给本实例的 Scheduler 预留名额并领取。
/// Scans Queued records awaiting capacity, Resuming records awaiting recovery, and Running records with expired leases, then asks this instance's scheduler to reserve capacity and claim them.
/// </summary>
internal sealed class DistributedExecutionWorker : BackgroundService
{
    private readonly DurableSegmentScheduler _scheduler;
    private readonly IServerInitializationState _initializationState;
    private readonly TimeProvider _timeProvider;
    private readonly ILogger<DistributedExecutionWorker> _logger;
    private readonly DistributedExecutionOptions _options;

    public DistributedExecutionWorker(
        DurableSegmentScheduler scheduler,
        IServerInitializationState initializationState,
        TimeProvider timeProvider,
        IOptions<ExecutionRuntimeOptions> options,
        ILogger<DistributedExecutionWorker> logger
    )
    {
        _scheduler = scheduler;
        _initializationState = initializationState;
        _timeProvider = timeProvider;
        _options = options.Value.Distributed;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var shutdown = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken, _scheduler.Stopping);
        using var registration = shutdown.Token.Register(() =>
            _logger.LogInformation("Distributed execution worker received shutdown.")
        );
        var token = shutdown.Token;
        try
        {
            while (!_initializationState.IsInitialized)
            {
                await DelayAsync(token).ConfigureAwait(false);
            }

            while (!token.IsCancellationRequested)
            {
                await ClaimAvailableAsync(token).ConfigureAwait(false);
                await WaitForWorkOrPollAsync(token).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            return;
        }
        finally
        {
            await _scheduler.WaitAllAsync().ConfigureAwait(false);
        }
    }

    /// <summary>
    /// 在系统范围内批量领取记录，直到本机名额用尽或没有可领取记录。
    /// Claims batches in the system scope until local capacity is full or no claimable records remain.
    /// </summary>
    private async Task ClaimAvailableAsync(CancellationToken cancellationToken)
    {
        try
        {
            using var systemScope = UserInfoUtil.PushSystemScope();
            while (!cancellationToken.IsCancellationRequested)
            {
                var claimed = await _scheduler
                    .TryStartAvailableAsync(_options.MaxConcurrentExecutions, cancellationToken)
                    .ConfigureAwait(false);
                if (claimed == 0)
                    break;
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            return;
        }
        catch (Exception exception)
        {
            _logger.LogError(exception, "Failed to claim distributed executions.");
        }
    }

    private async Task WaitForWorkOrPollAsync(CancellationToken cancellationToken)
    {
        using var waitCancellation = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var workAvailable = _scheduler.WaitForWorkAsync(waitCancellation.Token);
        var poll = DelayAsync(waitCancellation.Token);
        var completed = await Task.WhenAny(workAvailable, poll).ConfigureAwait(false);
        waitCancellation.Cancel();
        await completed.ConfigureAwait(false);
    }

    private Task DelayAsync(CancellationToken cancellationToken) =>
        Task.Delay(TimeSpan.FromMilliseconds(_options.WorkerPollingMilliseconds), _timeProvider, cancellationToken);
}
