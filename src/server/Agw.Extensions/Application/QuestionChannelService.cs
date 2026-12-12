using Agw.Extensions.Contracts;
using Agw.Settings.Contracts;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.Logging;

namespace Agw.Extensions.Application;

public sealed class QuestionChannelService : IQuestionChannelFacade
{
    private const string SettingsKey = "tools.ask_user_question.channels";
    private readonly ISettingsStore _settings;
    private readonly IExtensionGenerationCatalog _catalog;
    private readonly IExtensionInvoker _invoker;
    private readonly ILogger<QuestionChannelService> _logger;

    public QuestionChannelService(
        ISettingsStore settings,
        IExtensionGenerationCatalog catalog,
        IExtensionInvoker invoker,
        ILogger<QuestionChannelService> logger
    )
    {
        _settings = settings;
        _catalog = catalog;
        _invoker = invoker;
        _logger = logger;
    }

    public async Task<IReadOnlyList<QuestionChannelAddress>> GetEnabledAsync(CancellationToken cancellationToken) =>
        (await _settings.GetCurrentUserAsync<QuestionChannelSelection>(SettingsKey, cancellationToken))
            ?.Value
            .EnabledChannels
        ?? [];

    public async Task<QuestionChannelSettings> GetAsync(CancellationToken cancellationToken)
    {
        var saved = await _settings.GetCurrentUserAsync<QuestionChannelSelection>(SettingsKey, cancellationToken);
        var enabled = (saved?.Value.EnabledChannels ?? []).ToHashSet();
        var channels = new List<QuestionChannelOption>();
        foreach (var snapshot in _catalog.GetSnapshots().Where(s => s.State == ExtensionGenerationState.Active))
        {
            foreach (var descriptor in snapshot.QuestionChannels)
            {
                var id = snapshot.GenerationId.ExtensionId;
                try
                {
                    await using var lease = await _catalog.AcquireCurrentAsync(id, cancellationToken);
                    var targets = await _invoker.InvokeQuestionChannelAsync(
                        lease,
                        descriptor.Id,
                        static (channel, token) => channel.ListTargetsAsync(token),
                        cancellationToken
                    );
                    foreach (var target in targets.DistinctBy(t => t.TargetId))
                    {
                        var address = new QuestionChannelAddress(id, descriptor.Id, target.TargetId);
                        channels.Add(new(address, $"{descriptor.Name} / {target.Name}", true, enabled.Remove(address)));
                    }
                }
                catch (AgwException exception)
                {
                    _logger.LogWarning(
                        "Question channel discovery failed for extension {ExtensionId} with {ErrorCode}",
                        id,
                        exception.Code
                    );
                }
            }
        }
        channels.AddRange(
            enabled.Select(address => new QuestionChannelOption(
                address,
                $"{address.ChannelId} / {address.TargetId}",
                false,
                true
            ))
        );
        return new(saved?.Version, channels);
    }

    public async Task SaveAsync(QuestionChannelUpdateRequest request, CancellationToken cancellationToken)
    {
        var current = await GetAsync(cancellationToken);
        if (current.Version != request.Version)
            throw new AgwException(ErrorCodes.ExtensionOperationConflict);
        var known = current.Channels.Select(c => c.Address).ToHashSet();
        if (request.EnabledChannels is null || request.EnabledChannels.Any(address => !known.Remove(address)))
            throw new AgwException(ErrorCodes.InvalidParam);
        var selection = new QuestionChannelSelection(request.EnabledChannels);
        var saved = request.Version is long version
            ? await _settings.TryUpdateCurrentUserAsync(SettingsKey, selection, version, cancellationToken)
            : await _settings.TryCreateCurrentUserAsync(SettingsKey, selection, cancellationToken);
        if (!saved)
            throw new AgwException(ErrorCodes.ExtensionOperationConflict);
    }

    public async Task<QuestionDeliveryResult> SendAsync(
        QuestionChannelAddress address,
        QuestionChannelRequest request,
        CancellationToken cancellationToken
    )
    {
        await using var lease = await _catalog.AcquireCurrentAsync(address.ExtensionId, cancellationToken);
        var result = await _invoker.InvokeQuestionChannelAsync(
            lease,
            address.ChannelId,
            (channel, token) => channel.SendAsync(request, token),
            cancellationToken
        );
        if (string.IsNullOrWhiteSpace(result.ExternalMessageId))
            throw new AgwException(ErrorCodes.ExtensionUnavailable);
        return result;
    }

    public async Task UpdateAsync(
        QuestionChannelAddress address,
        QuestionChannelUpdate update,
        CancellationToken cancellationToken
    )
    {
        await using var lease = await _catalog.AcquireCurrentAsync(address.ExtensionId, cancellationToken);
        await _invoker.InvokeQuestionChannelAsync(
            lease,
            address.ChannelId,
            async (channel, token) =>
            {
                await channel.UpdateAsync(update, token);
                return true;
            },
            cancellationToken
        );
    }
}
