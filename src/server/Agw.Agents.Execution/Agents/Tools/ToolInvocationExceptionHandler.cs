using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Serialization;
using Agw.Agents.Execution.Agents.Context.Workspace;
using Agw.Agents.Execution.Context;
using Agw.Agents.Execution.Diagnostics;
using Agw.Shared.Diagnostics;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Agents.Tools;

/// <summary>
/// Converts Tool invocation failures into model-visible results while preserving caller cancellation.
/// </summary>
internal sealed class ToolInvocationExceptionHandler
{
    private readonly ILogger<ToolInvocationExceptionHandler> _logger;
    private readonly bool _captureMessageContent;

    private readonly AgentsMdContext? _agentsMd;

    public ToolInvocationExceptionHandler(
        ILogger<ToolInvocationExceptionHandler> logger,
        bool captureMessageContent,
        AgentsMdContext? agentsMd = null
    )
    {
        _agentsMd = agentsMd;
        _logger = logger;
        _captureMessageContent = captureMessageContent;
    }

    public async ValueTask<object?> InvokeAsync(FunctionInvocationContext context, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(context);
        cancellationToken.ThrowIfCancellationRequested();

        // 工具 span 以当前 Step span 为父 span，工具执行期间它是 Activity.Current。
        // The tool span is parented to the current step span and is Activity.Current while the tool runs.
        var scope = ExecutionScope.Current;
        using var activity = ExecutionActivities.StartTool(
            scope?.Telemetry.EnsureStep(scope.StepIndex),
            context.Function.Name,
            context.CallContent.CallId,
            context.Function.Description,
            scope?.Context.ProjectConversationId.ToString()
        );
        if (activity != null)
        {
            Activity.Current = activity;
            if (_captureMessageContent)
                activity.SetTag(
                    AgwTelemetry.Attributes.ToolCallArguments,
                    GenAIMessageSerializer.SerializeValue(context.Arguments)
                );
        }

        try
        {
            var result =
                _agentsMd != null && await _agentsMd.ShouldDeferAsync(context, cancellationToken)
                    ? new ToolExecutionErrorResult(
                        true,
                        ErrorCodes.ProjectInstructionsReviewRequired.Code,
                        ErrorCodes.ProjectInstructionsReviewRequired.Message
                    )
                    : await context.Function.InvokeAsync(context.Arguments, cancellationToken).ConfigureAwait(false);
            if (activity != null && _captureMessageContent)
                activity.SetTag(AgwTelemetry.Attributes.ToolCallResult, GenAIMessageSerializer.SerializeValue(result));
            return result;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception exception)
        {
            cancellationToken.ThrowIfCancellationRequested();

            var result = CreateResult(exception);
            LogFailure(context, exception, result);
            Activity.Current?.SetStatus(ActivityStatusCode.Error, result.Message);
            Activity.Current?.AddEvent(
                new ActivityEvent(
                    "agw.tool.error",
                    tags: new ActivityTagsCollection
                    {
                        { "agw.tool.name", context.Function.Name },
                        { "agw.tool.error.code", result.Code },
                    }
                )
            );
            return result;
        }
    }

    internal static bool IsErrorResult(object? result)
    {
        if (result is ToolExecutionErrorResult { IsError: true })
        {
            return true;
        }

        return result is JsonElement { ValueKind: JsonValueKind.Object } element
            && element.TryGetProperty("isError", out var isError)
            && isError.ValueKind == JsonValueKind.True;
    }

    private static ToolExecutionErrorResult CreateResult(Exception exception)
    {
        return exception switch
        {
            AgwException agwException => new ToolExecutionErrorResult(
                IsError: true,
                Code: agwException.Code,
                Message: agwException.Message
            ),
            _ => new ToolExecutionErrorResult(
                IsError: true,
                Code: ErrorCodes.ToolExecutionFailed.Code,
                Message: ErrorCodes.ToolExecutionFailed.Message
            ),
        };
    }

    private void LogFailure(FunctionInvocationContext context, Exception exception, ToolExecutionErrorResult result)
    {
        var callId = context.CallContent?.CallId;
        if (exception is AgwException)
        {
            _logger.LogWarning(
                exception,
                "Tool invocation failed with a handled error. ToolName={ToolName} CallId={CallId} ErrorCode={ErrorCode}",
                context.Function.Name,
                callId,
                result.Code
            );
            return;
        }

        _logger.LogError(
            exception,
            "Tool invocation failed with an unhandled error. ToolName={ToolName} CallId={CallId} ErrorCode={ErrorCode}",
            context.Function.Name,
            callId,
            result.Code
        );
    }
}

internal sealed record ToolExecutionErrorResult(
    [property: JsonPropertyName("isError")] bool IsError,
    [property: JsonPropertyName("code")] int Code,
    [property: JsonPropertyName("message")] string Message
);
