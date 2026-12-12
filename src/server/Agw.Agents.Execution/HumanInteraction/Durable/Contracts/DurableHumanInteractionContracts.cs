namespace Agw.Agents.Execution.HumanInteraction.Durable.Contracts;

/// <summary>
/// <para>一条持久化请求及其回答。</para>
/// <para>A persisted request and its response.</para>
/// </summary>
internal sealed record DurableResolvedInteraction(InteractionRequest Request, InteractionResponse Response)
{
    public string ResumeUnitId { get; init; } = Request.InteractionId;

    public AgwPermissionMode? PermissionMode { get; init; }

    public string? ReplyMessageId { get; init; }
}

/// <summary>
/// <para>可独立恢复的一组待回答请求。</para>
/// <para>A set of pending interactions that can be resumed independently.</para>
/// </summary>
internal sealed record DurablePendingInteraction
{
    public DurablePendingInteraction(
        InteractionRequest request,
        string resumeUnitId,
        AgwPermissionMode? permissionMode,
        string? replyMessageId = null
    )
    {
        Request = request;
        ResumeUnitId = resumeUnitId;
        PermissionMode = permissionMode;
        ReplyMessageId = replyMessageId;
    }

    public InteractionRequest Request { get; init; }
    public IReadOnlyList<QuestionDelivery> Deliveries { get; init; } = [];
    public string ResumeUnitId { get; init; }
    public AgwPermissionMode? PermissionMode { get; init; }
    public string? ReplyMessageId { get; init; }
}

/// <summary>
/// <para>已经答齐的一组可恢复请求。</para>
/// <para>A resume unit whose interactions all have answers.</para>
/// </summary>
internal sealed record DurableAnsweredResumeUnit(
    string ResumeUnitId,
    Guid? ExecutionId,
    IReadOnlyList<DurableResolvedInteraction> Interactions
);

internal sealed record SubmitDurableHumanResponseRequest(Guid TurnId, InteractionResponse Response);

/// <summary>Persisted in the existing interaction JSON column; no SDK objects or delegates.</summary>
internal sealed record DurableInteractionState
{
    public IReadOnlyList<InteractionRequest> Pending { get; init; } = [];
    public IReadOnlyList<DurablePendingInteraction> PendingDetails { get; init; } = [];
    public IReadOnlyList<UserInputInteraction> InputCatalog { get; init; } = [];
    public IReadOnlyList<DurableResolvedInteraction> ResolvedInputs { get; init; } = [];
}
