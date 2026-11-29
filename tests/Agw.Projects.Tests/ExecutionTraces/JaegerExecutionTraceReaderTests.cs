using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using Agw.Projects.Application.Persistence;
using Agw.Projects.Infrastructure.ExecutionTraces;
using Agw.Projects.Infrastructure.ExecutionTraces.JaegerQueryService;
using Agw.Shared.Exceptions;
using Agw.Testing;
using Agw.Tests;
using Google.Protobuf;
using Grpc.Core;
using Grpc.Net.ClientFactory;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using OpenTelemetry.Proto.Common.V1;
using OpenTelemetry.Proto.Trace.V1;
using OtlpStatus = OpenTelemetry.Proto.Trace.V1.Status;

namespace Agw.Projects.Tests.ExecutionTraces;

public sealed class JaegerExecutionTraceReaderTests
{
    private const string TraceId = "5b8efff798038103d269b633813fc700";

    public static bool JaegerEnabled => IsolatedTestConnections.JaegerQueryEndpoint is not null;

    [Fact]
    public void Options_Defaults_UseProposalLimits()
    {
        var options = new JaegerExecutionTraceReaderOptions();

        Assert.Equal(15, options.TimeoutSeconds);
        Assert.Equal(8 * 1024 * 1024, options.MaxResponseBytes);
        Assert.True(JaegerExecutionTraceReaderOptions.IsValid(options));
    }

    [Theory]
    [InlineData("grpc://jaeger.test:16685", 15, 8 * 1024 * 1024)]
    [InlineData("http://jaeger.test:16685?tenant=one", 15, 8 * 1024 * 1024)]
    [InlineData("http://jaeger.test:16685", 0, 8 * 1024 * 1024)]
    [InlineData("http://jaeger.test:16685", 15, 0)]
    public void Options_InvalidValues_AreRejected(string endpoint, int timeoutSeconds, int maxResponseBytes)
    {
        var options = new JaegerExecutionTraceReaderOptions
        {
            Endpoint = endpoint,
            TimeoutSeconds = timeoutSeconds,
            MaxResponseBytes = maxResponseBytes,
        };

        Assert.False(JaegerExecutionTraceReaderOptions.IsValid(options));
    }

    [Fact]
    public async Task ReadAsync_ValidTraceIdWithoutEndpoint_ReturnsNotConfigured()
    {
        using var services = new ServiceCollection()
            .AddLogging()
            .AddJaegerExecutionTraceReader(new ConfigurationBuilder().Build())
            .BuildServiceProvider();
        var reader = services.GetRequiredService<IExecutionTraceReader>();

        var result = await reader.ReadAsync(TraceId, TestContext.Current.CancellationToken);

        Assert.Equal(ExecutionTraceDataState.NotConfigured, result.State);
        Assert.Equal("queryEndpointNotConfigured", result.Reason);
    }

    [Fact]
    public async Task ReadResponsesAsync_SpanWithParentAttributesAndEvents_MapsOtlpFields()
    {
        var span = CreateSpan();
        span.ParentSpanId = ByteString.CopyFrom(Convert.FromHexString("0102030405060708"));
        span.Status = new OtlpStatus { Code = OtlpStatus.Types.StatusCode.Error, Message = "model error" };
        span.Attributes.Add(
            new KeyValue
            {
                Key = "gen_ai.request.model",
                Value = new AnyValue { StringValue = "model" },
            }
        );
        span.Attributes.Add(
            new KeyValue
            {
                Key = "gen_ai.usage.input_tokens",
                Value = new AnyValue { IntValue = 42 },
            }
        );
        var spanEvent = new Span.Types.Event { Name = "tool.result" };
        spanEvent.Attributes.Add(
            new KeyValue
            {
                Key = "success",
                Value = new AnyValue { BoolValue = false },
            }
        );
        span.Events.Add(spanEvent);
        using var services = CreateServices();
        var reader = Assert.IsType<JaegerExecutionTraceReader>(services.GetRequiredService<IExecutionTraceReader>());

        var result = await reader.ReadResponsesAsync(
            new[] { CreateChunk(span) }.ToAsyncEnumerable(),
            TraceId,
            new JaegerExecutionTraceReaderOptions().MaxResponseBytes,
            TestContext.Current.CancellationToken
        );

        Assert.Equal(ExecutionTraceDataState.Available, result.State);
        var mapped = Assert.Single(result.Spans);
        Assert.Equal(TraceId, mapped.TraceId);
        Assert.Equal("1020304050607080", mapped.SpanId);
        Assert.Equal("0102030405060708", mapped.ParentSpanId);
        Assert.Equal("model.request", mapped.Name);
        Assert.Equal("Agw.GenAI", mapped.InstrumentationScopeName);
        Assert.Equal((long)span.StartTimeUnixNano, mapped.StartTimeUnixNano);
        Assert.Equal((long)span.EndTimeUnixNano, mapped.EndTimeUnixNano);
        Assert.Equal((int)ActivityStatusCode.Error, mapped.StatusCode);
        Assert.Equal("model error", mapped.StatusDescription);
        Assert.Equal("model", mapped.Attributes["gen_ai.request.model"].GetString());
        Assert.Equal(42, mapped.Attributes["gen_ai.usage.input_tokens"].GetInt64());
        var mappedEvent = Assert.Single(mapped.Events);
        Assert.Equal("tool.result", mappedEvent.Name);
        Assert.False(mappedEvent.Attributes["success"].GetBoolean());
    }

    [Theory]
    [InlineData(0, ExecutionTraceDataState.Available, null, 2)]
    [InlineData(-1, ExecutionTraceDataState.Unavailable, "responseTooLarge", 0)]
    public async Task ReadResponsesAsync_SeveralChunks_AppliesLimitToEntireTrace(
        int limitAdjustment,
        ExecutionTraceDataState expectedState,
        string? expectedReason,
        int expectedSpanCount
    )
    {
        var first = CreateChunk(CreateSpan());
        var otherSpan = CreateSpan();
        otherSpan.SpanId = ByteString.CopyFrom(Convert.FromHexString("2080706050403020"));
        var second = CreateChunk(otherSpan);
        using var services = CreateServices();
        var reader = Assert.IsType<JaegerExecutionTraceReader>(services.GetRequiredService<IExecutionTraceReader>());

        var result = await reader.ReadResponsesAsync(
            new[] { first, second }.ToAsyncEnumerable(),
            TraceId,
            first.CalculateSize() + second.CalculateSize() + limitAdjustment,
            TestContext.Current.CancellationToken
        );

        Assert.Equal(expectedState, result.State);
        Assert.Equal(expectedReason, result.Reason);
        Assert.Equal(expectedSpanCount, result.Spans.Count);
    }

    [Fact]
    public async Task ReadAsync_ConnectedEndpointDoesNotRespond_ReturnsUnavailableAfterDefaultTimeout()
    {
        var token = TestContext.Current.CancellationToken;
        var time = new ManualTimeProvider();
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        using var services = CreateServices($"http://{listener.LocalEndpoint}", time);
        var reader = services.GetRequiredService<IExecutionTraceReader>();

        var pending = reader.ReadAsync(TraceId, token);
        using var connection = await listener
            .AcceptTcpClientAsync(token)
            .AsTask()
            .WaitAsync(TimeSpan.FromSeconds(10), token);
        Assert.False(pending.IsCompleted);
        time.Advance(TimeSpan.FromSeconds(14));
        Assert.False(pending.IsCompleted);
        time.Advance(TimeSpan.FromSeconds(1));
        var result = await pending.WaitAsync(TimeSpan.FromSeconds(10), token);

        Assert.Equal(ExecutionTraceDataState.Unavailable, result.State);
        Assert.Equal("requestTimeout", result.Reason);
    }

    [Fact]
    public async Task ReadAsync_CallerCancelsPendingQuery_PreservesCallerToken()
    {
        var token = TestContext.Current.CancellationToken;
        using var caller = CancellationTokenSource.CreateLinkedTokenSource(token);
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        using var services = CreateServices($"http://{listener.LocalEndpoint}");
        var reader = services.GetRequiredService<IExecutionTraceReader>();
        var pending = reader.ReadAsync(TraceId, caller.Token);
        using var connection = await listener
            .AcceptTcpClientAsync(token)
            .AsTask()
            .WaitAsync(TimeSpan.FromSeconds(10), token);

        await caller.CancelAsync();

        var exception = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            pending.WaitAsync(TimeSpan.FromSeconds(10), token)
        );
        Assert.Equal(caller.Token, exception.CancellationToken);
        Assert.True(pending.IsCanceled);
    }

    [Fact(
        SkipUnless = nameof(JaegerEnabled),
        Skip = "Set QueryEndpoint in .scratch/jaeger-tests.json for an isolated Jaeger query service."
    )]
    public async Task ReadAsync_JaegerReturnsNotFound_ReportsMissingTrace()
    {
        var token = TestContext.Current.CancellationToken;
        using var services = CreateServices(IsolatedTestConnections.JaegerQueryEndpoint);
        var traceId = ActivityTraceId.CreateRandom().ToHexString();
        var client = services
            .GetRequiredService<GrpcClientFactory>()
            .CreateClient<QueryService.QueryServiceClient>(JaegerExecutionTraceReader.ClientName);
        using var call = client.GetTrace(
            new GetTraceRequest { TraceId = traceId, RawTraces = true },
            cancellationToken: token
        );

        var error = await Assert.ThrowsAsync<RpcException>(() => call.ResponseStream.MoveNext(token));
        Assert.Equal(StatusCode.NotFound, error.StatusCode);

        var result = await services.GetRequiredService<IExecutionTraceReader>().ReadAsync(traceId, token);

        Assert.Equal(ExecutionTraceDataState.NotFound, result.State);
        Assert.Null(result.Reason);
        Assert.Empty(result.Spans);
    }

    [Fact]
    public void ValidateJaegerExecutionTraceReader_MissingEndpoint_ThrowsSetupConfigurationError()
    {
        var configuration = new ConfigurationBuilder().Build();

        var exception = Assert.Throws<AgwException>(() =>
            DependencyInjection.ValidateJaegerExecutionTraceReader(configuration)
        );

        Assert.Equal(ErrorCodes.InvalidSetupConfiguration.Code, exception.Code);
        Assert.Contains("Traces:Jaeger", exception.Message, StringComparison.Ordinal);
    }

    private static ServiceProvider CreateServices(string? endpoint = null, TimeProvider? timeProvider = null)
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection([new("Traces:Jaeger:Endpoint", endpoint)])
            .Build();
        return new ServiceCollection()
            .AddLogging()
            .AddSingleton(timeProvider ?? TimeProvider.System)
            .AddJaegerExecutionTraceReader(configuration)
            .BuildServiceProvider();
    }

    private static Span CreateSpan() =>
        new()
        {
            TraceId = ByteString.CopyFrom(Convert.FromHexString(TraceId)),
            SpanId = ByteString.CopyFrom(Convert.FromHexString("1020304050607080")),
            Name = "model.request",
            StartTimeUnixNano = 1_795_842_000_123_456_789,
            EndTimeUnixNano = 1_795_842_000_987_654_321,
        };

    private static TracesData CreateChunk(Span span) =>
        new()
        {
            ResourceSpans =
            {
                new ResourceSpans
                {
                    ScopeSpans =
                    {
                        new ScopeSpans
                        {
                            Scope = new InstrumentationScope { Name = "Agw.GenAI" },
                            Spans = { span },
                        },
                    },
                },
            },
        };
}
