using System.Runtime.CompilerServices;
using Agw.Agents.Execution.Context;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Persistence.Durable;

internal sealed class RecordedModelCallChatClient : DelegatingChatClient
{
    private readonly Func<UsageDetails, Task> _recordUsageAsync;
    private readonly ILogger<RecordedModelCallChatClient> _logger;

    public RecordedModelCallChatClient(
        IChatClient innerClient,
        Func<UsageDetails, Task> recordUsageAsync,
        ILogger<RecordedModelCallChatClient> logger
    )
        : base(innerClient)
    {
        _recordUsageAsync = recordUsageAsync;
        _logger = logger;
    }

    public override async Task<ChatResponse> GetResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        CancellationToken cancellationToken = default
    )
    {
        var call = RecordedFlowModelCall.Begin(ExecutionScope.Current, relativeNodeId: null);
        if (call != null && await call.ReadAsync<ChatResponse>(cancellationToken).ConfigureAwait(false) is { } existing)
        {
            LogResume(call);
            return existing;
        }
        var response = await base.GetResponseAsync(messages, options, cancellationToken).ConfigureAwait(false);
        if (response.Usage is { } usage)
            await _recordUsageAsync(usage).ConfigureAwait(false);
        if (call != null)
            await call.RecordAsync(response, cancellationToken).ConfigureAwait(false);
        return response;
    }

    public override async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        [EnumeratorCancellation] CancellationToken cancellationToken = default
    )
    {
        var call = RecordedFlowModelCall.Begin(ExecutionScope.Current, relativeNodeId: null);
        if (
            call != null
            && await call.ReadAsync<ChatResponseUpdate[]>(cancellationToken).ConfigureAwait(false) is { } existing
        )
        {
            LogResume(call);
            foreach (var update in existing)
                yield return update;
            yield break;
        }
        var updates = call == null ? null : new List<ChatResponseUpdate>();
        UsageDetails? usage = null;
        try
        {
            await foreach (
                var update in base.GetStreamingResponseAsync(messages, options, cancellationToken).ConfigureAwait(false)
            )
            {
                foreach (var content in update.Contents.OfType<UsageContent>())
                {
                    usage ??= new UsageDetails();
                    usage.Add(content.Details);
                }
                updates?.Add(update);
                yield return update;
            }
        }
        finally
        {
            if (usage is not null)
                await _recordUsageAsync(usage).ConfigureAwait(false);
        }
        if (call != null)
            await call.RecordAsync(updates!, cancellationToken).ConfigureAwait(false);
    }

    private void LogResume(RecordedFlowModelCall call) =>
        _logger.LogDebug(
            "Reused Magentic manager response for node {NodePath}, segment {SegmentIndex}, call {CallIndex}",
            ExecutionScope.Required.Context.Node!.NodePath,
            call.SegmentIndex,
            call.CallIndex
        );
}
