namespace Agw.Extensions.Contracts;

public sealed record QuestionChannelDescriptor(string Id, string Name);

public sealed record QuestionChannelTarget(string TargetId, string Name);

public sealed record QuestionChannelAddress(Guid ExtensionId, string ChannelId, string TargetId);

public sealed record QuestionChannelOption(QuestionChannelAddress Address, string Name, bool Available, bool Enabled);

public sealed record QuestionChannelSettings(long? Version, IReadOnlyList<QuestionChannelOption> Channels);

public sealed record QuestionChannelSelection(IReadOnlyList<QuestionChannelAddress> EnabledChannels);

public sealed record QuestionChannelUpdateRequest(long? Version, IReadOnlyList<QuestionChannelAddress> EnabledChannels);

public sealed record ChannelQuestionOption(string Label, string? Description = null, string? Preview = null);

public enum ChannelAgentMode
{
    Plan,
    Execute,
}

public sealed record ChannelQuestion(
    string Question,
    IReadOnlyList<ChannelQuestionOption>? Options = null,
    string? Header = null,
    bool MultiSelect = false,
    bool AllowOther = true
)
{
    public bool Secret { get; init; }
}

public sealed record QuestionChannelRequest(
    Guid TurnId,
    string InteractionId,
    Guid DeliveryId,
    string TargetId,
    IReadOnlyList<ChannelQuestion> Questions
)
{
    public ChannelAgentMode? TargetMode { get; init; }
}

public sealed record QuestionDeliveryResult(string ExternalMessageId);

public sealed record ChannelQuestionResult(string Question, string Answer);

public sealed record QuestionChannelUpdate(string TargetId, Guid DeliveryId, string ExternalMessageId, bool Cancelled)
{
    public IReadOnlyList<ChannelQuestionResult> Answers { get; init; } = [];
    public ChannelAgentMode? TargetMode { get; init; }
}

public interface IExtensionQuestionChannel
{
    ValueTask<IReadOnlyList<QuestionChannelTarget>> ListTargetsAsync(CancellationToken cancellationToken);
    ValueTask<QuestionDeliveryResult> SendAsync(QuestionChannelRequest request, CancellationToken cancellationToken);
    ValueTask UpdateAsync(QuestionChannelUpdate update, CancellationToken cancellationToken);
}

public interface IQuestionChannelFacade
{
    Task<QuestionChannelSettings> GetAsync(CancellationToken cancellationToken);
    Task<IReadOnlyList<QuestionChannelAddress>> GetEnabledAsync(CancellationToken cancellationToken);
    Task<QuestionDeliveryResult> SendAsync(
        QuestionChannelAddress address,
        QuestionChannelRequest request,
        CancellationToken cancellationToken
    );
    Task UpdateAsync(QuestionChannelAddress address, QuestionChannelUpdate update, CancellationToken cancellationToken);
}
