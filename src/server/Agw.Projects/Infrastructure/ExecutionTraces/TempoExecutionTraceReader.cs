using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Agw.Projects.Application.ExecutionTraces;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Agw.Projects.Infrastructure.ExecutionTraces;

public sealed class TempoExecutionTraceReader : IExecutionTraceReader
{
    public const string HttpClientName = "Agw.ExecutionTraces.Tempo";

    private const string ResponseTooLargeReason = "responseTooLarge";
    private const string InvalidResponseReason = "invalidResponse";
    private const string UpstreamErrorReason = "upstreamError";
    private const string RequestTimeoutReason = "requestTimeout";
    private const string InvalidTraceIdReason = "invalidTraceId";

    private readonly IHttpClientFactory _httpClientFactory;
    private readonly IOptionsMonitor<TempoExecutionTraceReaderOptions> _options;
    private readonly TimeProvider _timeProvider;
    private readonly ILogger<TempoExecutionTraceReader> _logger;

    public TempoExecutionTraceReader(
        IHttpClientFactory httpClientFactory,
        IOptionsMonitor<TempoExecutionTraceReaderOptions> options,
        TimeProvider timeProvider,
        ILogger<TempoExecutionTraceReader> logger
    )
    {
        _httpClientFactory = httpClientFactory;
        _options = options;
        _timeProvider = timeProvider;
        _logger = logger;
    }

    public async Task<ExecutionTraceReadResult> ReadAsync(string traceId, CancellationToken cancellationToken)
    {
        var expectedTraceId = NormalizeRequestedTraceId(traceId);
        if (expectedTraceId == null)
        {
            return Failure(ExecutionTraceDataState.Unavailable, InvalidTraceIdReason);
        }

        var options = _options.CurrentValue;
        if (string.IsNullOrWhiteSpace(options.Endpoint))
        {
            return Failure(ExecutionTraceDataState.NotConfigured, "queryEndpointNotConfigured");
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
            return LogFailure(exception, expectedTraceId, RequestTimeoutReason);
        }
        catch (HttpRequestException exception)
        {
            return LogFailure(exception, expectedTraceId, UpstreamErrorReason);
        }
        catch (IOException exception)
        {
            return LogFailure(exception, expectedTraceId, UpstreamErrorReason);
        }
        catch (JsonException exception)
        {
            return LogFailure(exception, expectedTraceId, InvalidResponseReason);
        }
        catch (AgwException exception) when (exception.Code == ErrorCodes.ExecutionTraceUnavailable.Code)
        {
            return LogFailure(exception, expectedTraceId, InvalidResponseReason);
        }
    }

    private async Task<ExecutionTraceReadResult> QueryAsync(
        string traceId,
        TempoExecutionTraceReaderOptions options,
        CancellationToken cancellationToken
    )
    {
        using var client = _httpClientFactory.CreateClient(HttpClientName);
        using var request = new HttpRequestMessage(HttpMethod.Get, CreateTraceUri(options.Endpoint!, traceId));
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        AddAuthentication(request, options);

        using var response = await client.SendAsync(
            request,
            HttpCompletionOption.ResponseHeadersRead,
            cancellationToken
        );
        if (response.StatusCode == HttpStatusCode.NotFound)
            return Failure(ExecutionTraceDataState.NotFound, null);
        if (response.StatusCode is HttpStatusCode.RequestEntityTooLarge or HttpStatusCode.UnprocessableEntity)
            return Failure(ExecutionTraceDataState.Unavailable, ResponseTooLargeReason);
        if (!response.IsSuccessStatusCode)
        {
            _logger.LogWarning(
                "Tempo returned HTTP {StatusCode} for trace {TraceId}",
                (int)response.StatusCode,
                traceId
            );
            return Failure(ExecutionTraceDataState.Unavailable, UpstreamErrorReason);
        }
        if (response.Content.Headers.ContentLength > options.MaxResponseBytes)
            return Failure(ExecutionTraceDataState.Unavailable, ResponseTooLargeReason);

        var responseBytes = await ReadResponseAsync(response.Content, options.MaxResponseBytes, cancellationToken);
        if (responseBytes is null)
            return Failure(ExecutionTraceDataState.Unavailable, ResponseTooLargeReason);

        var result = ParseResponse(responseBytes, traceId, response.StatusCode == HttpStatusCode.PartialContent);
        cancellationToken.ThrowIfCancellationRequested();
        return result;
    }

    private ExecutionTraceReadResult LogFailure(Exception exception, string traceId, string reason)
    {
        _logger.LogWarning(exception, "Tempo query failed for trace {TraceId} with reason {Reason}", traceId, reason);
        return Failure(ExecutionTraceDataState.Unavailable, reason);
    }

    private static ExecutionTraceReadResult ParseResponse(
        byte[] responseBytes,
        string expectedTraceId,
        bool responsePartial
    )
    {
        using var document = JsonDocument.Parse(responseBytes);
        var response = document.RootElement;
        if (response.ValueKind != JsonValueKind.Object)
        {
            throw InvalidResponse();
        }

        var isPartial = responsePartial || ReadTempoPartialStatus(response);
        if (!response.TryGetProperty("trace", out var trace) || trace.ValueKind == JsonValueKind.Null)
            return Failure(isPartial ? ExecutionTraceDataState.Partial : ExecutionTraceDataState.NotFound, null);

        var spans = new List<ExecutionTraceSpan>();
        var scopeSpans = ReadOptionalArray(trace, "resourceSpans")
            .SelectMany(resourceSpan => ReadOptionalArray(resourceSpan, "scopeSpans"));
        foreach (var scopeSpan in scopeSpans)
        {
            var scopeItems = ReadOptionalArray(scopeSpan, "spans");
            var scopeName = ReadScopeName(scopeSpan);
            foreach (var span in scopeItems)
            {
                var spanTraceId = ReadIdentifier(RequiredStringProperty(span, "traceId"), 16);
                if (!string.Equals(spanTraceId, expectedTraceId, StringComparison.Ordinal))
                    return Failure(
                        ExecutionTraceDataState.Unavailable,
                        ExecutionTraceReadResult.IdentityMismatchReason
                    );
                spans.Add(ReadSpan(span, spanTraceId, scopeName));
            }
        }

        var state =
            isPartial ? ExecutionTraceDataState.Partial
            : spans.Count > 0 ? ExecutionTraceDataState.Available
            : ExecutionTraceDataState.NotFound;
        return new ExecutionTraceReadResult(state, null, spans);
    }

    private static IEnumerable<JsonElement> ReadOptionalArray(JsonElement parent, string name)
    {
        if (parent.ValueKind != JsonValueKind.Object)
            throw InvalidResponse();
        if (!parent.TryGetProperty(name, out var array))
            return [];
        if (array.ValueKind != JsonValueKind.Array)
            throw InvalidResponse();
        return array.EnumerateArray();
    }

    private static ExecutionTraceSpan ReadSpan(JsonElement span, string traceId, string instrumentationScopeName)
    {
        var spanId = ReadIdentifier(RequiredStringProperty(span, "spanId"), 8);
        var parentSpanId = ReadParentSpanId(span);
        var name = RequiredStringProperty(span, "name");
        var startTimeUnixNano = ReadInt64(RequiredProperty(span, "startTimeUnixNano"));
        var endTimeUnixNano = ReadInt64(RequiredProperty(span, "endTimeUnixNano"));
        if (startTimeUnixNano <= 0 || endTimeUnixNano < startTimeUnixNano)
        {
            throw InvalidResponse();
        }

        return new ExecutionTraceSpan(
            traceId,
            spanId,
            parentSpanId,
            name,
            instrumentationScopeName,
            startTimeUnixNano,
            endTimeUnixNano,
            ReadStatusCode(span),
            ReadStatusDescription(span),
            ReadAttributes(span)
        )
        {
            Events = ReadOptionalArray(span, "events")
                .Select(item => new ExecutionTraceEvent(RequiredStringProperty(item, "name"), ReadAttributes(item)))
                .ToArray(),
        };
    }

    private static bool ReadTempoPartialStatus(JsonElement response)
    {
        if (!response.TryGetProperty("status", out var status) || status.ValueKind == JsonValueKind.Null)
        {
            return false;
        }

        if (status.ValueKind == JsonValueKind.Number && status.TryGetInt32(out var numericStatus))
        {
            return numericStatus switch
            {
                0 => false,
                1 => true,
                _ => throw InvalidResponse(),
            };
        }

        if (status.ValueKind == JsonValueKind.String)
        {
            return status.GetString() switch
            {
                "COMPLETE" => false,
                "PARTIAL" => true,
                _ => throw InvalidResponse(),
            };
        }

        throw InvalidResponse();
    }

    private static IReadOnlyDictionary<string, JsonElement> ReadAttributes(JsonElement parent)
    {
        var attributes = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        if (!parent.TryGetProperty("attributes", out var attributesElement))
        {
            return attributes;
        }

        if (attributesElement.ValueKind != JsonValueKind.Array)
        {
            throw InvalidResponse();
        }

        foreach (var attribute in attributesElement.EnumerateArray())
        {
            var key = RequiredStringProperty(attribute, "key");
            if (
                string.IsNullOrEmpty(key)
                || !attributes.TryAdd(key, DecodeAnyValue(RequiredProperty(attribute, "value")))
            )
            {
                throw InvalidResponse();
            }
        }

        return attributes;
    }

    private static JsonElement DecodeAnyValue(JsonElement anyValue)
    {
        if (anyValue.ValueKind != JsonValueKind.Object)
        {
            throw InvalidResponse();
        }

        var properties = anyValue.EnumerateObject().ToArray();
        if (properties.Length == 0)
        {
            return JsonSerializer.SerializeToElement<object?>(null);
        }

        if (properties.Length != 1)
        {
            throw InvalidResponse();
        }

        var value = properties[0].Value;
        return properties[0].Name switch
        {
            "stringValue" when value.ValueKind == JsonValueKind.String => value.Clone(),
            "boolValue" when value.ValueKind is JsonValueKind.True or JsonValueKind.False => value.Clone(),
            "intValue" => JsonSerializer.SerializeToElement(ReadInt64(value)),
            "doubleValue" => ReadDouble(value),
            "bytesValue" when value.ValueKind == JsonValueKind.String => value.Clone(),
            "nullValue" => JsonSerializer.SerializeToElement<object?>(null),
            "arrayValue" => DecodeArrayValue(value),
            "kvlistValue" => DecodeKeyValueList(value),
            _ => throw InvalidResponse(),
        };
    }

    private static JsonElement DecodeArrayValue(JsonElement arrayValue)
    {
        var array = new JsonArray();
        if (arrayValue.ValueKind != JsonValueKind.Object)
        {
            throw InvalidResponse();
        }

        if (arrayValue.TryGetProperty("values", out var values))
        {
            if (values.ValueKind != JsonValueKind.Array)
            {
                throw InvalidResponse();
            }

            foreach (var value in values.EnumerateArray())
            {
                array.Add(JsonNode.Parse(DecodeAnyValue(value).GetRawText()));
            }
        }

        return JsonSerializer.SerializeToElement(array);
    }

    private static JsonElement DecodeKeyValueList(JsonElement keyValueList)
    {
        var objectValue = new JsonObject();
        if (keyValueList.ValueKind != JsonValueKind.Object)
        {
            throw InvalidResponse();
        }

        if (keyValueList.TryGetProperty("values", out var values))
        {
            if (values.ValueKind != JsonValueKind.Array)
            {
                throw InvalidResponse();
            }

            foreach (var value in values.EnumerateArray())
            {
                var key = RequiredStringProperty(value, "key");
                if (string.IsNullOrEmpty(key) || objectValue.ContainsKey(key))
                {
                    throw InvalidResponse();
                }

                objectValue.Add(key, JsonNode.Parse(DecodeAnyValue(RequiredProperty(value, "value")).GetRawText()));
            }
        }

        return JsonSerializer.SerializeToElement(objectValue);
    }

    private static JsonElement ReadDouble(JsonElement value)
    {
        if (value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out var numericValue))
        {
            return double.IsFinite(numericValue)
                ? JsonSerializer.SerializeToElement(numericValue)
                : JsonSerializer.SerializeToElement(numericValue.ToString("R", CultureInfo.InvariantCulture));
        }

        if (
            value.ValueKind == JsonValueKind.String
            && double.TryParse(value.GetString(), NumberStyles.Float, CultureInfo.InvariantCulture, out numericValue)
        )
        {
            return double.IsFinite(numericValue)
                ? JsonSerializer.SerializeToElement(numericValue)
                : JsonSerializer.SerializeToElement(numericValue.ToString("R", CultureInfo.InvariantCulture));
        }

        throw InvalidResponse();
    }

    private static int ReadStatusCode(JsonElement span)
    {
        if (!span.TryGetProperty("status", out var status) || status.ValueKind == JsonValueKind.Null)
        {
            return 0;
        }

        if (status.ValueKind != JsonValueKind.Object || !status.TryGetProperty("code", out var code))
        {
            return 0;
        }

        if (code.ValueKind == JsonValueKind.Null)
        {
            return 0;
        }

        if (
            code.ValueKind == JsonValueKind.Number
            && code.TryGetInt32(out var numericCode)
            && numericCode is >= 0 and <= 2
        )
        {
            return numericCode;
        }

        if (code.ValueKind == JsonValueKind.String)
        {
            return code.GetString() switch
            {
                "STATUS_CODE_UNSET" => 0,
                "STATUS_CODE_OK" => 1,
                "STATUS_CODE_ERROR" => 2,
                _ => throw InvalidResponse(),
            };
        }

        throw InvalidResponse();
    }

    private static string? ReadStatusDescription(JsonElement span)
    {
        if (!span.TryGetProperty("status", out var status) || status.ValueKind == JsonValueKind.Null)
        {
            return null;
        }

        if (status.ValueKind != JsonValueKind.Object || !status.TryGetProperty("message", out var message))
        {
            return null;
        }

        if (message.ValueKind == JsonValueKind.Null)
        {
            return null;
        }

        return message.ValueKind == JsonValueKind.String ? message.GetString() : throw InvalidResponse();
    }

    private static string ReadScopeName(JsonElement scopeSpan)
    {
        if (!scopeSpan.TryGetProperty("scope", out var scope) || scope.ValueKind == JsonValueKind.Null)
        {
            return string.Empty;
        }

        if (scope.ValueKind != JsonValueKind.Object)
        {
            throw InvalidResponse();
        }

        if (!scope.TryGetProperty("name", out var name) || name.ValueKind == JsonValueKind.Null)
        {
            return string.Empty;
        }

        return name.ValueKind == JsonValueKind.String ? name.GetString() ?? string.Empty : throw InvalidResponse();
    }

    private static string? ReadParentSpanId(JsonElement span)
    {
        if (!span.TryGetProperty("parentSpanId", out var parentSpanId) || parentSpanId.ValueKind == JsonValueKind.Null)
        {
            return null;
        }

        if (parentSpanId.ValueKind != JsonValueKind.String)
        {
            throw InvalidResponse();
        }

        var value = parentSpanId.GetString();
        return string.IsNullOrEmpty(value) ? null : ReadIdentifier(value, 8);
    }

    private static string ReadIdentifier(string value, int byteLength)
    {
        if (value.Length == byteLength * 2 && value.All(Uri.IsHexDigit))
        {
            var allZeros = value.All(character => character == '0');
            if (allZeros)
            {
                throw InvalidResponse();
            }

            return value.ToLowerInvariant();
        }

        var bytes = new byte[byteLength];
        if (
            !Convert.TryFromBase64String(value, bytes, out var written)
            || written != byteLength
            || bytes.All(item => item == 0)
        )
        {
            throw InvalidResponse();
        }

        return Convert.ToHexString(bytes).ToLowerInvariant();
    }

    private static string? NormalizeRequestedTraceId(string traceId)
    {
        if (
            string.IsNullOrEmpty(traceId)
            || traceId.Length != 32
            || !traceId.All(Uri.IsHexDigit)
            || traceId.All(character => character == '0')
        )
        {
            return null;
        }

        return traceId.ToLowerInvariant();
    }

    private static long ReadInt64(JsonElement value)
    {
        if (value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var numericValue))
        {
            return numericValue;
        }

        if (
            value.ValueKind == JsonValueKind.String
            && long.TryParse(value.GetString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out numericValue)
        )
        {
            return numericValue;
        }

        throw InvalidResponse();
    }

    private static JsonElement RequiredProperty(JsonElement element, string propertyName)
    {
        if (element.ValueKind != JsonValueKind.Object || !element.TryGetProperty(propertyName, out var value))
        {
            throw InvalidResponse();
        }

        return value;
    }

    private static string RequiredStringProperty(JsonElement element, string propertyName)
    {
        var value = RequiredProperty(element, propertyName);
        return value.ValueKind == JsonValueKind.String ? value.GetString() ?? string.Empty : throw InvalidResponse();
    }

    private static void AddAuthentication(HttpRequestMessage request, TempoExecutionTraceReaderOptions options)
    {
        if (!string.IsNullOrEmpty(options.Username))
        {
            var credentials = Encoding.UTF8.GetBytes($"{options.Username}:{options.Password}");
            request.Headers.Authorization = new AuthenticationHeaderValue("Basic", Convert.ToBase64String(credentials));
        }

        if (!string.IsNullOrEmpty(options.TenantId))
        {
            request.Headers.TryAddWithoutValidation("X-Scope-OrgID", options.TenantId);
        }
    }

    private static Uri CreateTraceUri(string endpoint, string traceId) =>
        new(
            $"{endpoint.Trim().TrimEnd('/')}/api/v2/traces/{Uri.EscapeDataString(traceId)}?span_pruning=false",
            UriKind.Absolute
        );

    private static async Task<byte[]?> ReadResponseAsync(
        HttpContent content,
        int maxResponseBytes,
        CancellationToken cancellationToken
    )
    {
        await using var responseStream = await content.ReadAsStreamAsync(cancellationToken);
        using var output = new MemoryStream();
        var buffer = new byte[64 * 1024];
        while (true)
        {
            var remaining = maxResponseBytes - output.Length;
            var readSize = (int)Math.Min(buffer.Length, remaining + 1);
            var count = await responseStream.ReadAsync(buffer.AsMemory(0, readSize), cancellationToken);
            if (count == 0)
            {
                return output.ToArray();
            }

            if (count > remaining)
            {
                return null;
            }

            await output.WriteAsync(buffer.AsMemory(0, count), cancellationToken);
        }
    }

    private static ExecutionTraceReadResult Failure(ExecutionTraceDataState state, string? reason) =>
        new(state, reason, Array.Empty<ExecutionTraceSpan>());

    private static AgwException InvalidResponse() => new(ErrorCodes.ExecutionTraceUnavailable);
}
