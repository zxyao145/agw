using System.Security.Claims;
using Agw.Auth.Contracts;
using Agw.Extensions.Contracts;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.HumanInteraction;

internal sealed class QuestionDispatcher : IDisposable
{
    private readonly IServiceScopeFactory _scopes;
    private readonly ILogger<QuestionDispatcher> _logger;
    private readonly TimeProvider _clock;
    private readonly CancellationTokenSource _shutdown = new();
    private readonly CancellationToken _stopping;

    public QuestionDispatcher(IServiceScopeFactory scopes, ILogger<QuestionDispatcher> logger, TimeProvider clock)
    {
        _scopes = scopes;
        _logger = logger;
        _clock = clock;
        _stopping = _shutdown.Token;
    }

    public void Dispose()
    {
        _shutdown.Cancel();
        _shutdown.Dispose();
    }

    public async Task DispatchAsync(
        Guid turnId,
        string userId,
        UserInputInteraction input,
        Func<QuestionDelivery, CancellationToken, Task<QuestionState>> checkOrRecord
    )
    {
        await Task.Yield();
        try
        {
            using var owner = PushOwner(userId);
            await using var scope = _scopes.CreateAsyncScope();
            var channels = scope.ServiceProvider.GetRequiredService<IQuestionChannelFacade>();
            var addresses = await channels.GetEnabledAsync(_stopping);
            if (addresses.Count == 0)
                return;
            var targetMode = QuestionDelivery.TargetMode(input);
            var questions = targetMode == null ? QuestionDelivery.Questions(input) : [];
            await Task.WhenAll(
                addresses.Select(async address =>
                {
                    var request = new QuestionChannelRequest(
                        turnId,
                        input.InteractionId,
                        Guid.CreateVersion7(),
                        address.TargetId,
                        questions
                    )
                    {
                        TargetMode = targetMode,
                    };
                    await RetryAsync(
                        userId,
                        request.DeliveryId,
                        "send",
                        async (channel, token) =>
                        {
                            var delivery = new QuestionDelivery(request.DeliveryId, address);
                            if (await checkOrRecord(delivery, token) != QuestionState.Pending)
                                return;
                            var receipt = await channel.SendAsync(address, request, token);
                            delivery = delivery with { ExternalMessageId = receipt.ExternalMessageId };
                            // 发送期间用户可能已在另一渠道作答。A different channel may have answered during delivery.
                            var state = await checkOrRecord(delivery, token);
                            if (state != QuestionState.Pending)
                                Close(userId, [delivery], state);
                        }
                    );
                })
            );
        }
        catch (OperationCanceledException) when (_stopping.IsCancellationRequested)
        {
            _logger.LogDebug("Question delivery stopped for turn {TurnId}", turnId);
        }
        catch (Exception exception)
        {
            _logger.LogError(
                "Question delivery failed for turn {TurnId} with {ErrorType}",
                turnId,
                exception.GetType().Name
            );
        }
    }

    public void Close(string userId, IReadOnlyList<QuestionDelivery> deliveries, QuestionState state)
    {
        foreach (var delivery in deliveries)
        {
            if (delivery.ExternalMessageId == null)
                continue;
            var update = new QuestionChannelUpdate(
                delivery.Address.TargetId,
                delivery.DeliveryId,
                delivery.ExternalMessageId,
                state.IsCancelled
            )
            {
                Answers = state.Answers,
                TargetMode = state.TargetMode,
            };
            _ = RetryAsync(
                userId,
                delivery.DeliveryId,
                "update",
                (channel, token) => channel.UpdateAsync(delivery.Address, update, token)
            );
        }
    }

    private async Task RetryAsync(
        string userId,
        Guid deliveryId,
        string operation,
        Func<IQuestionChannelFacade, CancellationToken, Task> action
    )
    {
        await Task.Yield();
        using var owner = PushOwner(userId);
        for (var attempt = 1; attempt <= 3; attempt++)
        {
            try
            {
                if (attempt > 1)
                    await Task.Delay(TimeSpan.FromSeconds(attempt - 1), _clock, _stopping);
                await using var scope = _scopes.CreateAsyncScope();
                await action(scope.ServiceProvider.GetRequiredService<IQuestionChannelFacade>(), _stopping);
                return;
            }
            catch (OperationCanceledException) when (_stopping.IsCancellationRequested)
            {
                return;
            }
            catch (Exception exception)
            {
                if (attempt == 3)
                    _logger.LogError(
                        "Question {Operation} failed for delivery {DeliveryId} after {Attempts} attempts with {ErrorType}",
                        operation,
                        deliveryId,
                        attempt,
                        exception.GetType().Name
                    );
            }
        }
    }

    private static IDisposable PushOwner(string userId) =>
        UserInfoUtil.Push(
            new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, userId)], "question"))
        );
}
