using Agw.Agents.Execution.Outbound;
using Agw.Agents.Execution.Turns;
using Agw.Extensions.Contracts;

namespace Agw.Agents.Execution.HumanInteraction.InProcess;

internal sealed class InProcessQuestions : IExecutionMessageSink
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, Pending> _pending = new(StringComparer.Ordinal);
    private readonly QuestionDispatcher _dispatcher;
    private readonly TurnBroadcast _broadcast;
    private bool _closed;

    public InProcessQuestions(TurnBroadcast broadcast, QuestionDispatcher dispatcher)
    {
        _broadcast = broadcast;
        _dispatcher = dispatcher;
        broadcast.AddSink(this);
    }

    public ValueTask WriteAsync(AgwMessage message, CancellationToken cancellationToken)
    {
        if (QuestionDelivery.ReadRequest(message) is not { } input)
            return ValueTask.CompletedTask;
        var pending = new Pending(input);
        lock (_gate)
        {
            if (_closed || !_pending.TryAdd(input.InteractionId, pending))
                return ValueTask.CompletedTask;
        }
        _ = _dispatcher.DispatchAsync(
            _broadcast.TurnId,
            _broadcast.UserId,
            input,
            (delivery, _) =>
            {
                lock (_gate)
                {
                    if (pending.State == QuestionState.Pending && delivery.ExternalMessageId != null)
                        pending.Deliveries.Add(delivery);
                    return Task.FromResult(pending.State);
                }
            }
        );
        return ValueTask.CompletedTask;
    }

    public QuestionResponseStatus Validate(
        Guid extensionId,
        QuestionChannelResponse response,
        out UserInputResponse? input
    )
    {
        input = null;
        lock (_gate)
        {
            if (!_pending.TryGetValue(response.InteractionId, out var pending))
                return QuestionResponseStatus.AlreadyHandled;
            if (!pending.Deliveries.Any(d => d.Matches(extensionId, response)))
                return QuestionResponseStatus.Unavailable;
            input = QuestionDelivery.Bind(pending.Request, response);
            return input == null ? QuestionResponseStatus.Invalid : QuestionResponseStatus.Accepted;
        }
    }

    public ValueTask ResolveAsync(UserInputResponse response)
    {
        Pending? pending;
        lock (_gate)
        {
            if (!_pending.Remove(response.InteractionId, out pending))
                return ValueTask.CompletedTask;
            pending.State = QuestionState.Resolve(pending.Request, response);
        }
        _dispatcher.Close(_broadcast.UserId, pending.Deliveries, pending.State);
        return _broadcast.WriteAsync(
            InteractionMessageMapper.Resolved(_broadcast.TurnId, response),
            CancellationToken.None
        );
    }

    public void Close()
    {
        _broadcast.RemoveSink(this);
        lock (_gate)
        {
            _closed = true;
            foreach (var pending in _pending.Values)
            {
                pending.State = QuestionState.Cancelled;
                _dispatcher.Close(_broadcast.UserId, pending.Deliveries, pending.State);
            }
            _pending.Clear();
        }
    }

    private sealed record Pending(UserInputInteraction Request)
    {
        public List<QuestionDelivery> Deliveries { get; } = [];
        public QuestionState State { get; set; } = QuestionState.Pending;
    }
}
