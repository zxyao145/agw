using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Exceptions;

namespace Agw.Projects.Domain.Behaviors;

public sealed class ProjectConversationTurnBehavior
{
    private readonly ProjectConversationTurn _turn;

    public ProjectConversationTurnBehavior(ProjectConversationTurn turn)
    {
        _turn = turn;
    }

    /// <summary>
    /// <para>受理 Turn：Turn 从受理状态开始，起点是受理时对话的下一个序号，并记录 Turn 根 span 的 traceparent。</para>
    /// <para>Accepts the turn: it starts in the accepted state at the conversation's next sequence at acceptance and records the root span's traceparent.</para>
    /// </summary>
    public void Accept(long firstSequence, DateTimeOffset startedAt, string? traceParent)
    {
        _turn.Status = ProjectConversationTurnStatus.Accepted;
        _turn.FirstSequence = firstSequence;
        _turn.StartedAt = startedAt;
        _turn.TraceParent = traceParent;
    }

    /// <summary>
    /// <para>同一用户在同一对话重发同一 turnId 才是同一次受理。</para>
    /// <para>Only the same user resending the same turnId in the same conversation is the same acceptance.</para>
    /// </summary>
    public bool IsSameAcceptance(Guid conversationId) => _turn.ProjectConversationId == conversationId;

    public ProjectConversationTurnAsyncQuestionCard RegisterAsyncQuestionCard(
        ProjectConversationTurnAsyncQuestionCard card
    )
    {
        if (card.SourceTurnId != _turn.Id || string.IsNullOrWhiteSpace(card.CardId) || card.Questions.Count == 0)
            throw new AgwException(ErrorCodes.InvalidParam);

        var cards = _turn.Extra.AsyncQuestions?.ToList() ?? [];
        var existing = cards.FirstOrDefault(candidate => candidate.CardId == card.CardId);
        if (existing != null)
            return existing;

        cards.Add(card);
        _turn.Extra = _turn.Extra with { AsyncQuestions = cards };
        return card;
    }

    public (ProjectConversationTurnAsyncQuestionCard Card, bool Accepted) SubmitAsyncQuestionCard(
        string cardId,
        Guid requestId,
        IReadOnlyList<string>? answers,
        bool cancelled,
        Guid? deliveryId
    )
    {
        if (requestId == Guid.Empty)
            throw new AgwException(ErrorCodes.InvalidParam);

        var (cards, index, card) = FindAsyncQuestionCard(cardId);
        if (card.RequestId == requestId)
        {
            var sameCancellation = cancelled == (card.Status == "cancelled");
            var sameAnswers = cancelled
                ? answers == null || answers.Count == 0
                : answers != null
                    && card.Answers != null
                    && answers.SequenceEqual(card.Answers, StringComparer.Ordinal);
            if (!sameCancellation || !sameAnswers)
                throw new AgwException(ErrorCodes.InvalidParam);
            return (card, false);
        }
        if (card.Status != "pending")
            return (card, false);
        if (cancelled && answers is { Count: > 0 })
            throw new AgwException(ErrorCodes.InvalidParam);
        if (
            !cancelled
            && (answers == null || answers.Count != card.Questions.Count || answers.Any(string.IsNullOrWhiteSpace))
        )
            throw new AgwException(ErrorCodes.InvalidParam);
        if (!cancelled && (deliveryId == null || deliveryId == Guid.Empty))
            throw new AgwException(ErrorCodes.InvalidParam);

        var updated = card with
        {
            Status = cancelled ? "cancelled" : "sending",
            Answers = cancelled ? null : answers!.ToArray(),
            RequestId = requestId,
            DeliveryId = cancelled ? null : deliveryId,
            NextTurnId = null,
        };
        cards[index] = updated;
        _turn.Extra = _turn.Extra with { AsyncQuestions = cards };
        return (updated, true);
    }

    public ProjectConversationTurnAsyncQuestionCard ReleaseAsyncQuestionCard(string cardId, Guid requestId)
    {
        var (cards, index, card) = FindAsyncQuestionCard(cardId);
        if (card.Status != "sending" || card.RequestId != requestId)
            return card;

        var updated = card with
        {
            Status = "pending",
            Answers = null,
            RequestId = null,
            DeliveryId = null,
            NextTurnId = null,
        };
        cards[index] = updated;
        _turn.Extra = _turn.Extra with { AsyncQuestions = cards };
        return updated;
    }

    public ProjectConversationTurnAsyncQuestionCard MarkAsyncQuestionAnswered(
        string cardId,
        Guid requestId,
        Guid? nextTurnId
    )
    {
        var (cards, index, card) = FindAsyncQuestionCard(cardId);
        if (card.RequestId != requestId)
            throw new AgwException(ErrorCodes.ConversationSessionConflict);
        if (card.Status == "answered")
        {
            if (card.NextTurnId == nextTurnId)
                return card;
            throw new AgwException(ErrorCodes.ConversationSessionConflict);
        }
        if (card.Status != "sending" || (nextTurnId != null && card.DeliveryId != nextTurnId))
            throw new AgwException(ErrorCodes.ConversationSessionConflict);

        var updated = card with { Status = "answered", NextTurnId = nextTurnId };
        cards[index] = updated;
        _turn.Extra = _turn.Extra with { AsyncQuestions = cards };
        return updated;
    }

    public bool TryMarkRunning()
    {
        if (_turn.Status != ProjectConversationTurnStatus.Accepted)
        {
            return false;
        }

        _turn.Status = ProjectConversationTurnStatus.Running;
        return true;
    }

    public bool TryCompleteStep(int stepCount)
    {
        if (IsFinished() || stepCount <= _turn.StepCount)
        {
            return false;
        }

        _turn.StepCount = stepCount;
        return true;
    }

    /// <summary>
    /// <para>以结束状态结束 Turn，lastSequence 是该 Turn 写入的最后一条对话记录序号，从 usageSettlesAt 起该 Turn 不再写入用量；已经结束的 Turn 保持第一次结束时的结果。</para>
    /// <para>Finishes the turn with a terminal status, where lastSequence is the last record sequence the turn wrote and the turn writes no usage from usageSettlesAt on; a finished turn keeps its first result.</para>
    /// </summary>
    public bool TryFinish(
        ProjectConversationTurnStatus status,
        int stepCount,
        string? errorCode,
        DateTimeOffset finishedAt,
        DateTimeOffset usageSettlesAt,
        long? lastSequence
    )
    {
        if (!IsTerminal(status))
        {
            throw new AgwException(ErrorCodes.InvalidParam, $"Turn status '{status}' is not terminal.");
        }

        if (IsFinished())
        {
            return false;
        }

        _turn.Status = status;
        _turn.StepCount = Math.Max(_turn.StepCount, stepCount);
        _turn.ErrorCode = errorCode;
        _turn.FinishedAt = finishedAt;
        _turn.UsageSettlesAt = usageSettlesAt;
        _turn.LastSequence = lastSequence;
        return true;
    }

    /// <summary>
    /// <para>执行已经退出：已结束、结算时间仍在 now 之后的 Turn 从 now 起结算；未结束或已经结算的 Turn 不变。</para>
    /// <para>The execution has exited: a finished turn whose settlement time is still after now settles at now; an unfinished or settled turn is unchanged.</para>
    /// </summary>
    public bool TrySettleUsage(DateTimeOffset now)
    {
        if (!IsFinished() || _turn.UsageSettlesAt is not { } settlesAt || settlesAt <= now)
        {
            return false;
        }

        _turn.UsageSettlesAt = now;
        return true;
    }

    private bool IsFinished() => IsTerminal(_turn.Status);

    private (
        List<ProjectConversationTurnAsyncQuestionCard> Cards,
        int Index,
        ProjectConversationTurnAsyncQuestionCard Card
    ) FindAsyncQuestionCard(string cardId)
    {
        if (string.IsNullOrWhiteSpace(cardId))
            throw new AgwException(ErrorCodes.InvalidParam);
        var cards = _turn.Extra.AsyncQuestions?.ToList() ?? [];
        var index = cards.FindIndex(candidate => candidate.CardId == cardId);
        if (index < 0)
            throw new AgwException(ErrorCodes.ResourceNotFound);
        return (cards, index, cards[index]);
    }

    private static bool IsTerminal(ProjectConversationTurnStatus status) =>
        status
            is ProjectConversationTurnStatus.Completed
                or ProjectConversationTurnStatus.Failed
                or ProjectConversationTurnStatus.Interrupted;
}
