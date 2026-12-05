using System.Text.Json;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Agents.Execution.HumanInteraction.InProcess;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Tests;

public class ResolvedHumanInteractionChannelTests
{
    [Fact]
    public async Task ResolvedHumanInteractionChannel_SameNodeDifferentExecution_DoesNotMatch()
    {
        var turnId = Guid.CreateVersion7();
        var firstExecutionId = Guid.CreateVersion7();
        var secondExecutionId = Guid.CreateVersion7();
        var request = InteractionTestData.Input("input", "node", "call") with
        {
            Source = InteractionTestData.Input("input", "node", "call").Source with { ExecutionId = firstExecutionId },
        };
        var identity = InteractionIdentity.Create(
            turnId,
            firstExecutionId,
            "node",
            0,
            1,
            "provider-request",
            "call"
        ) with
        {
            InteractionId = request.InteractionId,
        };
        var answer = new UserInputResponse
        {
            InteractionId = request.InteractionId,
            Cancelled = false,
            ResponseData = JsonSerializer.SerializeToElement(new { answer = "yes" }),
        };
        var snapshot = new PendingInteractionSnapshot(
            [
                new PendingInteractionEntry(
                    "batch",
                    identity,
                    request,
                    PendingInteractionStatus.Answered,
                    answer,
                    AgwPermissionMode.AlwaysAsk
                ),
            ],
            new Dictionary<Guid, int>()
        );
        var channel = new ResolvedHumanInteractionChannel(new InMemoryPendingInteractionSet(null, snapshot));

        await Assert.ThrowsAsync<AgwException>(async () =>
            await channel.RequestAsync(
                new UserInputRequest(request.InputKind, request.Prompt, request.Payload)
                {
                    Source = request.Source with { ExecutionId = secondExecutionId },
                },
                TestContext.Current.CancellationToken
            )
        );

        Assert.Same(
            answer,
            await channel.RequestAsync(
                new UserInputRequest(request.InputKind, request.Prompt, request.Payload) { Source = request.Source },
                TestContext.Current.CancellationToken
            )
        );
    }
}
