using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.Diagnostics;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.Outbound;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Execution.HumanInteraction.InProcess;

/// <summary>
/// 进程内的即时交互通道：发出请求并在内存等待回答，供 Agentflow 与 External Agent 桥接使用。
/// The in-process live interaction channel: publishes a request and waits in memory for its answer, used by Agentflow and External Agent bridges.
/// </summary>
public sealed class InProcessInteractionSession : IInteractionHandler, IHumanInteractionChannel
{
    private readonly Lock _sync = new();
    private readonly Dictionary<string, PendingInteraction> _pending = new(StringComparer.Ordinal);
    private readonly Dictionary<Guid, PermissionStateRegistration> _permissionStates = [];
    private readonly IExecutionMessageSink _sink;
    private readonly InteractionPermissionState _permissions;
    private readonly bool _allowInteraction;
    private readonly ExecutionTelemetry? _telemetry;
    private bool _closed;
    public IInteractionRequestRegistry Requests { get; } = new InteractionRequestRegistry();
    internal InteractionPermissionState PermissionState => _permissions;

    internal void RegisterPermissionState(
        Guid executionId,
        InteractionPermissionState state,
        Func<bool, IReadOnlyList<string>, CancellationToken, ValueTask>? observeInteractionWaitAsync = null
    )
    {
        ArgumentNullException.ThrowIfNull(state);
        lock (_sync)
        {
            if (_permissionStates.TryGetValue(executionId, out var registration))
            {
                if (!ReferenceEquals(registration.State, state))
                    throw new AgwException(
                        ErrorCodes.AgentExecutionFailed,
                        "The execution permission state is already registered."
                    );
                _permissionStates[executionId] = registration with
                {
                    ObserveInteractionWaitAsync =
                        observeInteractionWaitAsync ?? registration.ObserveInteractionWaitAsync,
                };
            }
            else
            {
                _permissionStates.Add(executionId, new PermissionStateRegistration(state, observeInteractionWaitAsync));
            }
        }
    }

    internal void UnregisterPermissionState(Guid executionId)
    {
        lock (_sync)
        {
            if (!_permissionStates.Remove(executionId))
                throw new AgwException(ErrorCodes.HumanInteractionNotFound);
        }
    }

    public InProcessInteractionSession(
        IExecutionMessageSink sink,
        AgwPermissionMode? permissionMode = null,
        bool allowInteraction = true
    )
        : this(sink, new InteractionPermissionState(permissionMode), telemetry: null, allowInteraction) { }

    /// <param name="telemetry">
    /// 绑定本会话的执行作用域的链路追踪状态；External Agent 的交互回调不在执行作用域中运行，所以显式传入。
    /// The tracing state of the execution scope this session is bound to; External Agent interaction callbacks do not run inside the execution scope, so it is passed explicitly.
    /// </param>
    internal InProcessInteractionSession(
        IExecutionMessageSink sink,
        InteractionPermissionState permissions,
        ExecutionTelemetry? telemetry,
        bool allowInteraction = true
    )
    {
        _sink = sink;
        _permissions = permissions;
        _telemetry = telemetry;
        _allowInteraction = allowInteraction;
    }

    public async ValueTask<InteractionResolution> ResolveAsync(
        InteractionRequest request,
        CancellationToken cancellationToken
    )
    {
        ArgumentNullException.ThrowIfNull(request);
        cancellationToken.ThrowIfCancellationRequested();
        PendingInteraction pending;
        lock (_sync)
        {
            if (_closed)
                throw new AgwException(ErrorCodes.AgentExecutionFailed, "The interaction session has ended.");
            // 交互不可用时就地拒绝，不挂起也不推送请求；Agent 拿到结果后继续本轮。
            // Decline in place when interaction is unavailable: nothing is queued or streamed, and the Agent continues.
            if (!_allowInteraction)
                return new InteractionResolution.Resolved(InteractionRules.Decline(request));

            pending = new PendingInteraction(request, new(TaskCreationOptions.RunContinuationsAsynchronously));
            if (!_pending.TryAdd(request.InteractionId, pending))
                throw new AgwException(ErrorCodes.InvalidParam, "This interaction is already pending.");
        }

        _telemetry?.RecordInteractionRequested(request);
        var waitObserver = GetWaitObserver(request.Source);
        var waitWasPublished = false;
        try
        {
            // A response can arrive while WriteAsync is still running.
            await _sink
                .WriteAsync(
                    InteractionMessageMapper.Create(request, Guid.CreateVersion7().ToString("N")),
                    cancellationToken
                )
                .ConfigureAwait(false);
            if (!pending.Completion.Task.IsCompleted)
            {
                await ObserveInteractionWaitAsync(
                        waitObserver,
                        waiting: true,
                        [request.InteractionId],
                        cancellationToken
                    )
                    .ConfigureAwait(false);
                waitWasPublished = true;
            }
            var response = await pending.Completion.Task.WaitAsync(cancellationToken).ConfigureAwait(false);
            _telemetry?.RecordInteractionsAnswered([request.InteractionId]);
            return new InteractionResolution.Resolved(
                InteractionRules.ValidateAndNormalize(request, response, GetPermissionState(request.Source).Current)
            );
        }
        finally
        {
            lock (_sync)
            {
                if (_pending.TryGetValue(request.InteractionId, out var current) && ReferenceEquals(current, pending))
                {
                    _pending.Remove(request.InteractionId);
                }
            }
            if (waitWasPublished)
                await ObserveInteractionWaitAsync(
                        waitObserver,
                        waiting: false,
                        [request.InteractionId],
                        CancellationToken.None
                    )
                    .ConfigureAwait(false);
        }
    }

    public async ValueTask<UserInputResponse> RequestAsync(
        UserInputRequest request,
        CancellationToken cancellationToken
    )
    {
        var interaction = new UserInputInteraction
        {
            InteractionId = Guid.CreateVersion7().ToString("N"),
            Prompt = request.Prompt,
            Source = request.Source,
            InputKind = request.InputKind,
            Payload = request.Payload,
        };
        var result = await ResolveAsync(interaction, cancellationToken).ConfigureAwait(false);
        return (UserInputResponse)((InteractionResolution.Resolved)result).Response;
    }

    public ValueTask<bool> TrySubmitAsync(InteractionResponse response, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(response);
        if (cancellationToken.IsCancellationRequested)
            return ValueTask.FromResult(false);
        lock (_sync)
        {
            if (!_pending.TryGetValue(response.InteractionId, out var pending))
                return ValueTask.FromResult(false);
            var decision = InteractionRules.ValidateAndNormalize(
                pending.Request,
                response,
                GetPermissionStateLocked(pending.Request.Source).Current
            );
            _pending.Remove(response.InteractionId);
            pending.Completion.TrySetResult(decision);
            return ValueTask.FromResult(true);
        }
    }

    public void CancelAll()
    {
        lock (_sync)
        {
            _closed = true;
            foreach (var pending in _pending.Values)
                pending.Completion.TrySetCanceled();
            _pending.Clear();
        }
    }

    internal IReadOnlyList<string> GetPendingInteractionIds()
    {
        lock (_sync)
            return _pending.Keys.ToArray();
    }

    private InteractionPermissionState GetPermissionState(InteractionSource source)
    {
        if (source.ExecutionId is not { } executionId)
            return _permissions;
        lock (_sync)
            return GetPermissionStateLocked(source);
    }

    private InteractionPermissionState GetPermissionStateLocked(InteractionSource source) =>
        source.ExecutionId is not { } executionId || _permissionStates.Count == 0 ? _permissions
        : _permissionStates.TryGetValue(executionId, out var registration) ? registration.State
        : throw new AgwException(ErrorCodes.HumanInteractionNotFound);

    private Func<bool, IReadOnlyList<string>, CancellationToken, ValueTask>? GetWaitObserver(InteractionSource source)
    {
        if (source.ExecutionId is { } executionId)
        {
            lock (_sync)
            {
                if (
                    _permissionStates.TryGetValue(executionId, out var registration)
                    && registration.ObserveInteractionWaitAsync is { } observer
                )
                    return observer;
            }
        }
        return ExecutionScope.Current?.ObserveInteractionWaitAsync;
    }

    private static ValueTask ObserveInteractionWaitAsync(
        Func<bool, IReadOnlyList<string>, CancellationToken, ValueTask>? observer,
        bool waiting,
        IReadOnlyList<string> interactionIds,
        CancellationToken cancellationToken
    ) => observer?.Invoke(waiting, interactionIds, cancellationToken) ?? ValueTask.CompletedTask;

    private sealed record PermissionStateRegistration(
        InteractionPermissionState State,
        Func<bool, IReadOnlyList<string>, CancellationToken, ValueTask>? ObserveInteractionWaitAsync
    );

    private sealed record PendingInteraction(
        InteractionRequest Request,
        TaskCompletionSource<InteractionResponse> Completion
    );
}
