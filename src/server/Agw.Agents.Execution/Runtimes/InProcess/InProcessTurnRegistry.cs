using Agw.Agents.Contracts.Execution;
using Agw.Agents.Execution.HumanInteraction;
using Agw.Agents.Execution.HumanInteraction.InProcess;
using Agw.Agents.Execution.Turns;

namespace Agw.Agents.Execution.Runtimes.InProcess;

internal sealed class InProcessTurnRegistry : IInProcessExtensionExecutionUsage
{
    private readonly Lock _gate = new();
    private readonly Dictionary<(string UserId, Guid TurnId), InProcessTurnTarget> _turns = [];
    private readonly Dictionary<(string UserId, Guid ConversationId), InProcessTurnTarget> _conversations = [];
    private readonly QuestionDispatcher? _dispatcher;

    public InProcessTurnRegistry(QuestionDispatcher? dispatcher = null)
    {
        _dispatcher = dispatcher;
    }

    public void Register(
        Guid projectId,
        Guid conversationId,
        TurnBroadcast broadcast,
        IReadOnlyList<Guid>? extensionIds = null
    )
    {
        var target = new InProcessTurnTarget(projectId, conversationId, broadcast)
        {
            Questions = _dispatcher == null ? null : new InProcessQuestions(broadcast, _dispatcher),
            ExtensionIds = extensionIds ?? [],
        };
        lock (_gate)
        {
            _turns.Add((broadcast.UserId, broadcast.TurnId), target);
            _conversations[(broadcast.UserId, conversationId)] = target;
        }
    }

    public IReadOnlyList<ExtensionExecutionUsage> ListNonterminalExecutions(Guid extensionId)
    {
        lock (_gate)
            return _turns
                .Values.Where(target => !target.Broadcast.IsFinished && target.ExtensionIds.Contains(extensionId))
                .Select(target => new ExtensionExecutionUsage(
                    target.Broadcast.TurnId,
                    target.ActiveTurn?.GetPendingInteractionIds().Count > 0 ? "WaitingForInteraction" : "Running"
                ))
                .ToArray();
    }

    public InProcessTurnTarget? Find(Guid turnId, string userId)
    {
        lock (_gate)
            return _turns.GetValueOrDefault((userId, turnId));
    }

    public InProcessTurnTarget? FindConversation(Guid conversationId, string userId)
    {
        lock (_gate)
            return _conversations.GetValueOrDefault((userId, conversationId));
    }

    public void Release(Guid turnId, string userId)
    {
        lock (_gate)
        {
            if (!_turns.Remove((userId, turnId), out var target))
                return;
            var key = (userId, target.ConversationId);
            if (ReferenceEquals(_conversations.GetValueOrDefault(key), target))
                _conversations.Remove(key);
            target.Release();
        }
    }
}

internal sealed class InProcessTurnTarget
{
    private readonly Lock _gate = new();
    private readonly TaskCompletionSource _released = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private ActiveTurn? _activeTurn;
    private bool _interruptRequested;

    public InProcessTurnTarget(Guid projectId, Guid conversationId, TurnBroadcast broadcast)
    {
        ProjectId = projectId;
        ConversationId = conversationId;
        Broadcast = broadcast;
    }

    public Guid ProjectId { get; }
    public Guid ConversationId { get; }
    public TurnBroadcast Broadcast { get; }
    public IReadOnlyList<Guid> ExtensionIds { get; init; } = [];
    public InProcessQuestions? Questions { get; init; }
    public Task Released => _released.Task;

    public ActiveTurn? ActiveTurn
    {
        get
        {
            lock (_gate)
                return _activeTurn;
        }
    }

    public void Bind(ActiveTurn turn)
    {
        bool interrupt;
        lock (_gate)
        {
            _activeTurn = turn;
            interrupt = _interruptRequested;
        }
        if (interrupt)
            turn.RequestInterrupt();
    }

    public void RequestInterrupt()
    {
        ActiveTurn? turn;
        lock (_gate)
        {
            if (_interruptRequested)
                return;
            _interruptRequested = true;
            turn = _activeTurn;
        }
        turn?.RequestInterrupt();
    }

    public void Release()
    {
        Questions?.Close();
        _released.TrySetResult();
    }
}
