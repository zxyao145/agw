using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Agw.Projects.Application.Persistence;
using Agw.Projects.Infrastructure.ExecutionTraces.JaegerQueryService;
using Agw.Shared.Exceptions;
using Google.Protobuf;
using Grpc.Core;
using Grpc.Net.ClientFactory;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using OpenTelemetry.Proto.Common.V1;
using OpenTelemetry.Proto.Trace.V1;
using static Agw.Projects.Application.Persistence.ExecutionTraceReadResult;
using OtlpStatus = OpenTelemetry.Proto.Trace.V1.Status;

namespace Agw.Projects.Infrastructure.ExecutionTraces;

public sealed class JaegerExecutionTraceReader : IExecutionTraceReader
{
    public const string ClientName = "Agw.ExecutionTraces.Jaeger";

    private readonly GrpcClientFactory _grpcClientFactory;
    private readonly IOptionsMonitor<JaegerExecutionTraceReaderOptions> _options;
    private readonly TimeProvider _timeProvider;
    private readonly ILogger<JaegerExecutionTraceReader> _logger;

    public JaegerExecutionTraceReader(
        GrpcClientFactory grpcClientFactory,
        IOptionsMonitor<JaegerExecutionTraceReaderOptions> options,
        TimeProvider timeProvider,
        ILogger<JaegerExecutionTraceReader> logger
    )
    {
        _grpcClientFactory = grpcClientFactory;
        _options = options;
        _timeProvider = timeProvider;
        _logger = logger;
    }

    public async Task<ExecutionTraceReadResult> ReadAsync(string traceId, CancellationToken cancellationToken)
    {
        var expectedTraceId = ExecutionTraceQueryValidation.NormalizeTraceId(traceId);
        if (expectedTraceId is null)
        {
            return Failure(ExecutionTraceDataState.Unavailable, InvalidTraceIdReason);
        }

        var options = _options.CurrentValue;
        if (string.IsNullOrWhiteSpace(options.Endpoint))
        {
            return Failure(ExecutionTraceDataState.NotConfigured, QueryEndpointNotConfiguredReason);
        }

        using var timeoutCancellation = new CancellationTokenSource(
            TimeSpan.FromSeconds(options.TimeoutSeconds),
            _timeProvider
        );
        using var linkedCancellation = CancellationTokenSource.CreateLinkedTokenSource(
            cancellationToken,
            timeoutCancellation.Token
        );

        try
        {
            return await QueryAsync(expectedTraceId, options, linkedCancellation.Token);
        }
        catch (OperationCanceledException exception)
            when (!cancellationToken.IsCancellationRequested && timeoutCancellation.IsCancellationRequested)
        {
            return LogFailure(RequestTimeoutReason, expectedTraceId, exception);
        }
        catch (RpcException exception) when (exception.StatusCode == StatusCode.NotFound)
        {
            _logger.LogWarning(exception, "Jaeger did not find trace {ExecutionTraceId}", expectedTraceId);
            return Failure(ExecutionTraceDataState.NotFound, null);
        }
        catch (RpcException exception) when (cancellationToken.IsCancellationRequested)
        {
            _logger.LogWarning(exception, "Jaeger query canceled for trace {ExecutionTraceId}", expectedTraceId);
            return await Task.FromCanceled<ExecutionTraceReadResult>(cancellationToken);
        }
        catch (RpcException exception)
            when (!cancellationToken.IsCancellationRequested && timeoutCancellation.IsCancellationRequested)
        {
            return LogFailure(RequestTimeoutReason, expectedTraceId, exception);
        }
        catch (RpcException exception) when (exception.StatusCode == StatusCode.ResourceExhausted)
        {
            return LogFailure(ResponseTooLargeReason, expectedTraceId, exception);
        }
        catch (RpcException exception)
        {
            return LogFailure(UpstreamErrorReason, expectedTraceId, exception);
        }
        catch (IOException exception)
        {
            return LogFailure(UpstreamErrorReason, expectedTraceId, exception);
        }
        catch (AgwException exception) when (exception.Code == ErrorCodes.ExecutionTraceUnavailable.Code)
        {
            return LogFailure(InvalidResponseReason, expectedTraceId, exception);
        }
    }

    private async Task<ExecutionTraceReadResult> QueryAsync(
        string traceId,
        JaegerExecutionTraceReaderOptions options,
        CancellationToken cancellationToken
    )
    {
        var client = _grpcClientFactory.CreateClient<QueryService.QueryServiceClient>(ClientName);
        using var call = client.GetTrace(
            new GetTraceRequest { TraceId = traceId, RawTraces = true },
            cancellationToken: cancellationToken
        );
        return await ReadResponsesAsync(
            call.ResponseStream.ReadAllAsync(cancellationToken),
            traceId,
            options.MaxResponseBytes,
            cancellationToken
        );
    }

    internal async Task<ExecutionTraceReadResult> ReadResponsesAsync(
        IAsyncEnumerable<TracesData> responses,
        string traceId,
        int maxResponseBytes,
        CancellationToken cancellationToken
    )
    {
        var responseBytes = 0L;
        var spans = new List<ExecutionTraceSpan>();
        await foreach (var response in responses.WithCancellation(cancellationToken))
        {
            var messageBytes = response.CalculateSize();
            if (messageBytes > maxResponseBytes - responseBytes)
            {
                return LogFailure(ResponseTooLargeReason, traceId);
            }

            responseBytes += messageBytes;
            foreach (var resourceSpans in response.ResourceSpans)
            {
                foreach (var scopeSpans in resourceSpans.ScopeSpans)
                {
                    var scopeName = scopeSpans.Scope?.Name ?? string.Empty;
                    foreach (var span in scopeSpans.Spans)
                    {
                        var spanTraceId = ReadIdentifier(span.TraceId, 16);
                        if (!string.Equals(spanTraceId, traceId, StringComparison.Ordinal))
                        {
                            return Failure(
                                ExecutionTraceDataState.Unavailable,
                                ExecutionTraceReadResult.IdentityMismatchReason
                            );
                        }

                        spans.Add(ReadSpan(span, scopeName, spanTraceId));
                    }
                }
            }
        }

        cancellationToken.ThrowIfCancellationRequested();
        return spans.Count == 0
            ? Failure(ExecutionTraceDataState.NotFound, null)
            : new ExecutionTraceReadResult(ExecutionTraceDataState.Available, null, spans);
    }

    private static ExecutionTraceSpan ReadSpan(Span span, string scopeName, string traceId)
    {
        var spanId = ReadIdentifier(span.SpanId, 8);
        var parentSpanId = span.ParentSpanId.IsEmpty ? null : ReadIdentifier(span.ParentSpanId, 8);
        var startTimeUnixNano = ReadTimestamp(span.StartTimeUnixNano);
        var endTimeUnixNano = ReadTimestamp(span.EndTimeUnixNano);
        if (endTimeUnixNano < startTimeUnixNano)
        {
            throw InvalidResponse();
        }

        var statusCode = ReadStatusCode(span.Status);
        return new ExecutionTraceSpan(
            traceId,
            spanId,
            parentSpanId,
            span.Name,
            scopeName,
            startTimeUnixNano,
            endTimeUnixNano,
            statusCode,
            string.IsNullOrEmpty(span.Status?.Message) ? null : span.Status.Message,
            ReadAttributes(span.Attributes)
        )
        {
            Events = span
                .Events.Select(item => new ExecutionTraceEvent(item.Name, ReadAttributes(item.Attributes)))
                .ToArray(),
        };
    }

    private static int ReadStatusCode(OtlpStatus? status) =>
        (status?.Code ?? OtlpStatus.Types.StatusCode.Unset) switch
        {
            OtlpStatus.Types.StatusCode.Unset => 0,
            OtlpStatus.Types.StatusCode.Ok => 1,
            OtlpStatus.Types.StatusCode.Error => 2,
            _ => throw InvalidResponse(),
        };

    private static IReadOnlyDictionary<string, JsonElement> ReadAttributes(IEnumerable<KeyValue> keyValues)
    {
        var attributes = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        foreach (var keyValue in keyValues)
        {
            if (string.IsNullOrEmpty(keyValue.Key) || !attributes.TryAdd(keyValue.Key, DecodeAnyValue(keyValue.Value)))
            {
                throw InvalidResponse();
            }
        }

        return attributes;
    }

    private static JsonElement DecodeAnyValue(AnyValue value) =>
        value.ValueCase switch
        {
            AnyValue.ValueOneofCase.None => JsonSerializer.SerializeToElement<object?>(null),
            AnyValue.ValueOneofCase.StringValue => JsonSerializer.SerializeToElement(value.StringValue),
            AnyValue.ValueOneofCase.BoolValue => JsonSerializer.SerializeToElement(value.BoolValue),
            AnyValue.ValueOneofCase.IntValue => JsonSerializer.SerializeToElement(value.IntValue),
            AnyValue.ValueOneofCase.DoubleValue => ReadDouble(value.DoubleValue),
            AnyValue.ValueOneofCase.BytesValue => JsonSerializer.SerializeToElement(
                Convert.ToBase64String(value.BytesValue.ToByteArray())
            ),
            AnyValue.ValueOneofCase.ArrayValue => DecodeArrayValue(value.ArrayValue),
            AnyValue.ValueOneofCase.KvlistValue => DecodeKeyValueList(value.KvlistValue),
            _ => throw InvalidResponse(),
        };

    private static JsonElement DecodeArrayValue(ArrayValue arrayValue)
    {
        var array = new JsonArray();
        foreach (var value in arrayValue.Values)
        {
            array.Add(JsonNode.Parse(DecodeAnyValue(value).GetRawText()));
        }

        return JsonSerializer.SerializeToElement(array);
    }

    private static JsonElement DecodeKeyValueList(KeyValueList keyValueList)
    {
        var objectValue = new JsonObject();
        foreach (var value in keyValueList.Values)
        {
            if (string.IsNullOrEmpty(value.Key) || objectValue.ContainsKey(value.Key))
            {
                throw InvalidResponse();
            }

            objectValue.Add(value.Key, JsonNode.Parse(DecodeAnyValue(value.Value).GetRawText()));
        }

        return JsonSerializer.SerializeToElement(objectValue);
    }

    private static JsonElement ReadDouble(double value) =>
        double.IsFinite(value)
            ? JsonSerializer.SerializeToElement(value)
            : JsonSerializer.SerializeToElement(value.ToString("R", CultureInfo.InvariantCulture));

    private static long ReadTimestamp(ulong value) =>
        value is > 0 and <= long.MaxValue ? (long)value : throw InvalidResponse();

    private static string ReadIdentifier(ByteString value, int byteLength)
    {
        var bytes = value.ToByteArray();
        if (bytes.Length != byteLength || bytes.All(item => item == 0))
        {
            throw InvalidResponse();
        }

        return Convert.ToHexString(bytes).ToLowerInvariant();
    }

    private ExecutionTraceReadResult LogFailure(string reason, string traceId, Exception? exception = null)
    {
        _logger.LogWarning(
            exception,
            "Jaeger query failed for trace {ExecutionTraceId} with reason {Reason}",
            traceId,
            reason
        );
        return Failure(ExecutionTraceDataState.Unavailable, reason);
    }

    private static AgwException InvalidResponse() => new(ErrorCodes.ExecutionTraceUnavailable);
}
