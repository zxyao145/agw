using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Agw.Agents.Execution.HumanInteraction;
using Agw.Agents.Execution.HumanInteraction.Application;
using Agw.Shared.Exceptions;
using Agw.Shared.Utils;
using Agw.Tools.Impl.Tools.Basic;
using Microsoft.Agents.AI;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging;
using OpenAI.CodexSdk.AppServer.Protocol.V1;

namespace Agw.Agents.Execution.Agents.ExternalAgents.Codex;

internal sealed class CodexRequestUserInputBridge(
    HumanInteractionContextAccessor accessor,
    ILogger logger,
    bool allowInteraction
)
{
    private const string ToolName = "request_user_input";
    private const string Mask = "******";
    private Binding? _active;

    public Task<ToolRequestUserInputResponse> HandleAsync(ToolRequestUserInputParams request, CancellationToken token)
    {
        var binding = Volatile.Read(ref _active);
        return HandleAsync(
            request,
            binding?.Channel,
            binding?.Source ?? accessor.Source,
            binding?.MaskedResults,
            token
        );
    }

    internal async Task<ToolRequestUserInputResponse> HandleAsync(
        ToolRequestUserInputParams request,
        IHumanInteractionChannel? channel,
        InteractionSource source,
        ConcurrentDictionary<string, ToolRequestUserInputResponse>? maskedResults,
        CancellationToken token
    )
    {
        if (channel == null || channel is ResolvedHumanInteractionChannel { AllowsInteraction: false })
        {
            logger.LogWarning(
                "Codex request {ItemId} on execution {ExecutionId} at node {NodePath} requires an active interactive channel.",
                request.ItemId,
                source.ExecutionId,
                source.NodePath
            );
            throw new AgwException(
                ErrorCodes.AgentExecutionFailed,
                "request_user_input requires an active interactive channel."
            );
        }
        if (
            request.Questions.Select(question => question.Question).Distinct(StringComparer.Ordinal).Count()
            != request.Questions.Count
        )
            throw new AgwException(ErrorCodes.InvalidParam, "Question text must be unique in request_user_input.");
        var input = new UserInputRequest(
            "questions",
            "The agent needs your input to continue.",
            JsonSerializer.SerializeToElement(
                new
                {
                    questions = request
                        .Questions.Select(question => new
                        {
                            id = question.Id,
                            header = question.Header,
                            question = question.Question,
                            options = question.Options.IsDefined ? question.Options.Value ?? [] : [],
                            multiSelect = false,
                            allowOther = question.IsOther.IsDefined && question.IsOther.Value,
                            secret = question.IsSecret.IsDefined && question.IsSecret.Value,
                        })
                        .ToArray(),
                },
                WebJsonOptions.Default
            )
        )
        {
            Source = source with { ToolName = ToolName, CallId = request.ItemId },
        };
        var answer = await channel.RequestAsync(input, token).ConfigureAwait(false);
        logger.LogDebug(
            "Codex request {ItemId} on execution {ExecutionId} at node {NodePath} received interaction response {InteractionId} with cancellation {Cancelled}.",
            request.ItemId,
            source.ExecutionId,
            source.NodePath,
            answer.InteractionId,
            answer.Cancelled
        );
        if (answer.Cancelled)
            return new ToolRequestUserInputResponse { Answers = new Dictionary<string, ToolRequestUserInputAnswer>() };

        var data =
            answer.ResponseData?.Deserialize<QuestionAnswers>(WebJsonOptions.Default)
            ?? throw new AgwException(ErrorCodes.InvalidParam, "A request_user_input answer is required.");
        var answers = new Dictionary<string, ToolRequestUserInputAnswer>(StringComparer.Ordinal);
        var masked = new Dictionary<string, ToolRequestUserInputAnswer>(StringComparer.Ordinal);
        foreach (var question in request.Questions)
        {
            if (!data.Answers.TryGetValue(question.Question, out var text))
                throw new AgwException(ErrorCodes.InvalidParam, "A response is required for each question.");
            var note = data.Annotations?.GetValueOrDefault(question.Question)?.Notes;
            IReadOnlyList<string> values = string.IsNullOrWhiteSpace(note) ? [text] : [text, $"user_note: {note}"];
            answers.Add(question.Id, new ToolRequestUserInputAnswer { Answers = values });
            masked.Add(
                question.Id,
                new ToolRequestUserInputAnswer
                {
                    Answers =
                        question.IsSecret.IsDefined && question.IsSecret.Value
                            ? values.Select(_ => Mask).ToArray()
                            : values,
                }
            );
        }
        if (
            maskedResults != null
            && request.Questions.Any(question => question.IsSecret.IsDefined && question.IsSecret.Value)
        )
            maskedResults[request.ItemId] = new ToolRequestUserInputResponse { Answers = masked };
        return new ToolRequestUserInputResponse { Answers = answers };
    }

    public async Task<AgentResponse> BindRunAsync(
        IEnumerable<ChatMessage> messages,
        AgentSession? session,
        AgentRunOptions? options,
        AIAgent innerAgent,
        CancellationToken token
    )
    {
        var binding = Bind();
        try
        {
            var response = await innerAgent.RunAsync(messages, session, options, token).ConfigureAwait(false);
            foreach (var message in response.Messages)
                MaskResults(message.Contents, binding.MaskedResults);
            return response;
        }
        finally
        {
            Volatile.Write(ref _active, null);
        }
    }

    public async IAsyncEnumerable<AgentResponseUpdate> BindRunStreamingAsync(
        IEnumerable<ChatMessage> messages,
        AgentSession? session,
        AgentRunOptions? options,
        AIAgent innerAgent,
        [EnumeratorCancellation] CancellationToken token
    )
    {
        var binding = Bind();
        try
        {
            await foreach (
                var update in innerAgent.RunStreamingAsync(messages, session, options, token).ConfigureAwait(false)
            )
            {
                MaskResults(update.Contents, binding.MaskedResults);
                yield return update;
            }
        }
        finally
        {
            Volatile.Write(ref _active, null);
        }
    }

    private Binding Bind()
    {
        var binding = new Binding(allowInteraction ? accessor.Current : null, accessor.Source);
        return Interlocked.CompareExchange(ref _active, binding, null) == null
            ? binding
            : throw new AgwException(
                ErrorCodes.AgentExecutionFailed,
                "Concurrent Codex runs cannot share a human interaction bridge."
            );
    }

    internal static void MaskResults(
        IList<AIContent> contents,
        IReadOnlyDictionary<string, ToolRequestUserInputResponse> maskedResults
    )
    {
        for (var index = 0; index < contents.Count; index++)
            if (
                contents[index] is FunctionResultContent result
                && maskedResults.TryGetValue(result.CallId, out var masked)
            )
                contents[index] = new FunctionResultContent(result.CallId, masked)
                {
                    AdditionalProperties = result.AdditionalProperties,
                };
    }

    private sealed record QuestionAnswers(
        Dictionary<string, string> Answers,
        Dictionary<string, AskUserQuestionAnnotation>? Annotations
    );

    private sealed record Binding(IHumanInteractionChannel? Channel, InteractionSource Source)
    {
        public ConcurrentDictionary<string, ToolRequestUserInputResponse> MaskedResults { get; } =
            new(StringComparer.Ordinal);
    }
}
