using System.Text;
using System.Text.Json;
using Agw.Projects.Application.ExecutionTraces;
using Agw.Projects.Application.Persistence;
using Agw.Projects.Infrastructure.ExecutionTraces;
using Agw.Testing;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

namespace Agw.Projects.Tests.ExecutionTraces;

public class TempoExecutionTraceReaderTests
{
    private const string TraceId = "5b8efff798038103d269b633813fc700";
    private const string TraceIdBase64 = "W47/95gDgQPSabYzgT/HAA==";
    private const string RootSpanIdBase64 = "7uGbfsPBsQA=";

    [Fact]
    public async Task ReadAsync_ValidResponse_ParsesSpansAndUsesTempoQueryRequest()
    {
        var observedPath = string.Empty;
        var observedAuthorization = string.Empty;
        var observedTenant = string.Empty;
        var observedAccept = string.Empty;
        using var server = CreateServer(async context =>
        {
            observedPath = $"{context.Request.Path}{context.Request.QueryString}";
            observedAuthorization = context.Request.Headers.Authorization.ToString();
            observedTenant = context.Request.Headers["X-Scope-OrgID"].ToString();
            observedAccept = context.Request.Headers.Accept.ToString();
            context.Response.ContentType = "application/json";
            await context.Response.WriteAsync(CreateResponse(), context.RequestAborted);
        });
        using var services = CreateServiceProvider(
            server,
            new Dictionary<string, string?>
            {
                [$"{TempoExecutionTraceReaderOptions.SectionName}:Username"] = "tempo-user",
                [$"{TempoExecutionTraceReaderOptions.SectionName}:Password"] = "tempo-password",
                [$"{TempoExecutionTraceReaderOptions.SectionName}:TenantId"] = "agw-trace-test",
            }
        );
        var reader = services.GetRequiredService<IExecutionTraceReader>();

        var result = await reader.ReadAsync(TraceId, TestContext.Current.CancellationToken);

        Assert.Equal(ExecutionTraceDataState.Available, result.State);
        Assert.Null(result.Reason);
        Assert.Equal(4, result.Spans.Count);
        Assert.Equal("/api/v2/traces/5b8efff798038103d269b633813fc700?span_pruning=false", observedPath);
        Assert.Equal(
            $"Basic {Convert.ToBase64String(Encoding.UTF8.GetBytes("tempo-user:tempo-password"))}",
            observedAuthorization
        );
        Assert.Equal("agw-trace-test", observedTenant);
        Assert.Contains("application/json", observedAccept, StringComparison.OrdinalIgnoreCase);

        var root = result.Spans[0];
        Assert.Equal(TraceId, root.TraceId);
        Assert.Equal("eee19b7ec3c1b100", root.SpanId);
        Assert.Null(root.ParentSpanId);
        Assert.Equal("turn", root.Name);
        Assert.Equal("Agw.Execution", root.InstrumentationScopeName);
        Assert.Equal(2, root.StatusCode);
        Assert.Equal("execution failed", root.StatusDescription);
        Assert.Equal(JsonValueKind.Number, root.Attributes["agw.step.index"].ValueKind);
        Assert.Equal(42, root.Attributes["agw.step.index"].GetInt32());
        Assert.Equal(JsonValueKind.String, root.Attributes["gen_ai.output.messages"].ValueKind);
        Assert.Equal(
            "[{\"role\":\"assistant\",\"content\":\"done\"}]",
            root.Attributes["gen_ai.output.messages"].GetString()
        );

        Assert.Equal(result.Spans[1].SpanId, result.Spans[2].SpanId);
    }

    [Fact]
    public async Task ReadAsync_ToolErrorEvent_ProjectsRecordedErrorWithoutResult()
    {
        using var server = CreateServer(async context =>
        {
            context.Response.ContentType = "application/json";
            await context.Response.WriteAsync(CreateResponse(), context.RequestAborted);
        });
        using var services = CreateServiceProvider(server);
        var reader = services.GetRequiredService<IExecutionTraceReader>();

        var result = await reader.ReadAsync(TraceId, TestContext.Current.CancellationToken);
        const string stepKey = "step:0000000000000002";
        var projection = ExecutionTraceProjection.Project(result.Spans, result.Spans[0].SpanId, 100, 4096, stepKey);

        var detail = Assert.IsType<ExecutionTraceNodeDetail>(projection.GetDetail(stepKey));
        var tool = Assert.Single(detail.ToolCalls);
        Assert.Equal("failed", tool.Status);
        Assert.Equal("4090001", tool.ErrorCode);
        Assert.Equal("tool invocation failed", tool.ErrorDescription);
        Assert.False(tool.Response.Recorded);
    }

    [Theory]
    [InlineData("\"PARTIAL\"")]
    [InlineData("1")]
    public async Task ReadAsync_PartialTempoStatus_ReturnsPartialAndRetainsSpans(string status)
    {
        using var server = CreateServer(async context =>
        {
            context.Response.ContentType = "application/json";
            await context.Response.WriteAsync(CreateResponse(status: status), context.RequestAborted);
        });
        using var services = CreateServiceProvider(server);
        var reader = services.GetRequiredService<IExecutionTraceReader>();

        var result = await reader.ReadAsync(TraceId, TestContext.Current.CancellationToken);

        Assert.Equal(ExecutionTraceDataState.Partial, result.State);
        Assert.Equal(4, result.Spans.Count);
    }

    [Fact]
    public async Task ReadAsync_PartialHttpStatus_ReturnsPartialAndRetainsSpans()
    {
        using var server = CreateServer(async context =>
        {
            context.Response.StatusCode = StatusCodes.Status206PartialContent;
            context.Response.ContentType = "application/json";
            await context.Response.WriteAsync(CreateResponse(), context.RequestAborted);
        });
        using var services = CreateServiceProvider(server);
        var reader = services.GetRequiredService<IExecutionTraceReader>();

        var result = await reader.ReadAsync(TraceId, TestContext.Current.CancellationToken);

        Assert.Equal(ExecutionTraceDataState.Partial, result.State);
        Assert.Equal(4, result.Spans.Count);
    }

    [Fact]
    public async Task ReadAsync_MismatchedTraceIdentity_ReturnsUnavailableWithoutSpans()
    {
        using var server = CreateServer(async context =>
        {
            context.Response.ContentType = "application/json";
            await context.Response.WriteAsync(
                CreateResponse(traceId: "AQEBAQEBAQEBAQEBAQEBAQ=="),
                context.RequestAborted
            );
        });
        using var services = CreateServiceProvider(server);
        var reader = services.GetRequiredService<IExecutionTraceReader>();

        var result = await reader.ReadAsync(TraceId, TestContext.Current.CancellationToken);

        Assert.Equal(ExecutionTraceDataState.Unavailable, result.State);
        Assert.Equal("identityMismatch", result.Reason);
        Assert.Empty(result.Spans);
    }

    [Fact]
    public async Task ReadAsync_UpstreamNotFound_ReturnsNotFound()
    {
        using var server = CreateServer(context =>
        {
            context.Response.StatusCode = StatusCodes.Status404NotFound;
            return Task.CompletedTask;
        });
        using var services = CreateServiceProvider(server);
        var reader = services.GetRequiredService<IExecutionTraceReader>();

        var result = await reader.ReadAsync(TraceId, TestContext.Current.CancellationToken);

        Assert.Equal(ExecutionTraceDataState.NotFound, result.State);
        Assert.Null(result.Reason);
        Assert.Empty(result.Spans);
    }

    [Theory]
    [InlineData("{\"trace\":{\"resourceSpans\":[]}}")]
    [InlineData("{\"trace\":{}}")]
    [InlineData("{}")]
    public async Task ReadAsync_EmptyTempoTrace_ReturnsNotFound(string responseBody)
    {
        using var server = CreateServer(async context =>
        {
            context.Response.ContentType = "application/json";
            await context.Response.WriteAsync(responseBody, context.RequestAborted);
        });
        using var services = CreateServiceProvider(server);
        var reader = services.GetRequiredService<IExecutionTraceReader>();

        var result = await reader.ReadAsync(TraceId, TestContext.Current.CancellationToken);

        Assert.Equal(ExecutionTraceDataState.NotFound, result.State);
        Assert.Empty(result.Spans);
    }

    [Fact]
    public async Task ReadAsync_TempoTraceTooLarge_ReturnsUnavailable()
    {
        using var server = CreateServer(async context =>
        {
            context.Response.StatusCode = StatusCodes.Status422UnprocessableEntity;
            await context.Response.WriteAsync("trace too large", context.RequestAborted);
        });
        using var services = CreateServiceProvider(server);
        var reader = services.GetRequiredService<IExecutionTraceReader>();

        var result = await reader.ReadAsync(TraceId, TestContext.Current.CancellationToken);

        Assert.Equal(ExecutionTraceDataState.Unavailable, result.State);
        Assert.Equal("responseTooLarge", result.Reason);
        Assert.Empty(result.Spans);
    }

    [Fact]
    public async Task ReadAsync_ResponseExceedsLimit_ReturnsUnavailableWithoutSpans()
    {
        using var server = CreateServer(async context =>
        {
            context.Response.ContentType = "application/json";
            await context.Response.WriteAsync(new string('x', 200), context.RequestAborted);
        });
        using var services = CreateServiceProvider(
            server,
            new Dictionary<string, string?>
            {
                [$"{TempoExecutionTraceReaderOptions.SectionName}:MaxResponseBytes"] = "64",
            }
        );
        var reader = services.GetRequiredService<IExecutionTraceReader>();

        var result = await reader.ReadAsync(TraceId, TestContext.Current.CancellationToken);

        Assert.Equal(ExecutionTraceDataState.Unavailable, result.State);
        Assert.Equal("responseTooLarge", result.Reason);
        Assert.Empty(result.Spans);
    }

    [Fact]
    public async Task ReadAsync_UpstreamFailure_ReturnsSafeUnavailableReason()
    {
        using var server = CreateServer(async context =>
        {
            context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
            await context.Response.WriteAsync("upstream body with sensitive detail", context.RequestAborted);
        });
        using var services = CreateServiceProvider(server);
        var reader = services.GetRequiredService<IExecutionTraceReader>();

        var result = await reader.ReadAsync(TraceId, TestContext.Current.CancellationToken);

        Assert.Equal(ExecutionTraceDataState.Unavailable, result.State);
        Assert.Equal("upstreamError", result.Reason);
        Assert.DoesNotContain("sensitive", result.Reason ?? string.Empty, StringComparison.OrdinalIgnoreCase);
        Assert.Empty(result.Spans);
    }

    [Fact]
    public async Task ReadAsync_InvalidJson_ReturnsSafeUnavailableReason()
    {
        using var server = CreateServer(async context =>
        {
            context.Response.ContentType = "application/json";
            await context.Response.WriteAsync("invalid body secret", context.RequestAborted);
        });
        using var services = CreateServiceProvider(server);
        var reader = services.GetRequiredService<IExecutionTraceReader>();

        var result = await reader.ReadAsync(TraceId, TestContext.Current.CancellationToken);

        Assert.Equal(ExecutionTraceDataState.Unavailable, result.State);
        Assert.Equal("invalidResponse", result.Reason);
        Assert.DoesNotContain("secret", result.Reason ?? string.Empty, StringComparison.OrdinalIgnoreCase);
        Assert.Empty(result.Spans);
    }

    [Fact]
    public async Task ReadAsync_TimeoutDuringBodyRead_ReturnsUnavailable()
    {
        var headersSent = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var time = new ManualTimeProvider();
        using var server = CreateServer(async context =>
        {
            context.Response.ContentType = "application/json";
            await context.Response.StartAsync(context.RequestAborted);
            headersSent.SetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, context.RequestAborted);
        });
        using var services = CreateServiceProvider(
            server,
            new Dictionary<string, string?>
            {
                [$"{TempoExecutionTraceReaderOptions.SectionName}:TimeoutSeconds"] = "1",
            },
            time
        );
        var reader = services.GetRequiredService<IExecutionTraceReader>();
        var token = TestContext.Current.CancellationToken;

        var read = reader.ReadAsync(TraceId, token);
        await headersSent.Task.WaitAsync(TimeSpan.FromSeconds(5), token);
        time.Advance(TimeSpan.FromSeconds(1));
        var result = await read.WaitAsync(TimeSpan.FromSeconds(5), token);

        Assert.Equal(ExecutionTraceDataState.Unavailable, result.State);
        Assert.Equal("requestTimeout", result.Reason);
        Assert.Empty(result.Spans);
    }

    [Fact]
    public async Task ReadAsync_CallerCancelsDuringBodyRead_PropagatesCancellation()
    {
        var headersSent = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var server = CreateServer(async context =>
        {
            await context.Response.StartAsync(context.RequestAborted);
            headersSent.SetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, context.RequestAborted);
        });
        using var services = CreateServiceProvider(server);
        var reader = services.GetRequiredService<IExecutionTraceReader>();
        var token = TestContext.Current.CancellationToken;
        using var caller = CancellationTokenSource.CreateLinkedTokenSource(token);

        var read = reader.ReadAsync(TraceId, caller.Token);
        await headersSent.Task.WaitAsync(TimeSpan.FromSeconds(5), token);
        await caller.CancelAsync();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => read.WaitAsync(TimeSpan.FromSeconds(5), token));
    }

    [Fact]
    public async Task ReadAsync_InvalidTraceId_DoesNotSendRequest()
    {
        var requestCount = 0;
        using var server = CreateServer(context =>
        {
            requestCount++;
            return Task.CompletedTask;
        });
        using var services = CreateServiceProvider(server);
        var reader = services.GetRequiredService<IExecutionTraceReader>();

        var result = await reader.ReadAsync("invalid", TestContext.Current.CancellationToken);

        Assert.Equal(ExecutionTraceDataState.Unavailable, result.State);
        Assert.Equal("invalidTraceId", result.Reason);
        Assert.Empty(result.Spans);
        Assert.Equal(0, requestCount);
    }

    [Fact]
    public async Task ReadAsync_QueryEndpointNotConfigured_ReturnsNotConfigured()
    {
        var requestCount = 0;
        using var server = CreateServer(context =>
        {
            requestCount++;
            return Task.CompletedTask;
        });
        using var services = CreateServiceProvider(
            server,
            new Dictionary<string, string?> { [$"{TempoExecutionTraceReaderOptions.SectionName}:Endpoint"] = "" }
        );
        var reader = services.GetRequiredService<IExecutionTraceReader>();

        var result = await reader.ReadAsync(TraceId, TestContext.Current.CancellationToken);

        Assert.Equal(ExecutionTraceDataState.NotConfigured, result.State);
        Assert.Equal("queryEndpointNotConfigured", result.Reason);
        Assert.Empty(result.Spans);
        Assert.Equal(0, requestCount);
    }

    private static string CreateResponse(string traceId = TraceIdBase64, string status = "0") =>
        $$"""
            {
              "status": {{status}},
              "trace": {
                "resourceSpans": [
                  {
                    "scopeSpans": [
                      {
                        "scope": { "name": "Agw.Execution" },
                        "spans": [
                          {
                            "traceId": "{{traceId}}",
                            "spanId": "{{RootSpanIdBase64}}",
                            "name": "turn",
                            "startTimeUnixNano": "1689969302000000000",
                            "endTimeUnixNano": "1689969303000000000",
                            "attributes": [
                              { "key": "agw.project.id", "value": { "stringValue": "1a9e7cb2-a810-47df-8744-53799219185e" } },
                              { "key": "agw.turn.id", "value": { "stringValue": "09de1c77-bc51-4560-8361-7a8cd48a571f" } },
                              { "key": "agw.step.index", "value": { "intValue": "42" } },
                              { "key": "gen_ai.output.messages", "value": { "stringValue": "[{\"role\":\"assistant\",\"content\":\"done\"}]" } }
                            ],
                            "status": { "code": "STATUS_CODE_ERROR", "message": "execution failed" }
                          },
                          {
                            "traceId": "{{traceId}}",
                            "spanId": "AAAAAAAAAAI=",
                            "parentSpanId": "{{RootSpanIdBase64}}",
                            "name": "step 1",
                            "startTimeUnixNano": "1689969302100000000",
                            "endTimeUnixNano": "1689969302200000000",
                            "status": {}
                          },
                          {
                            "traceId": "{{traceId}}",
                            "spanId": "AAAAAAAAAAI=",
                            "parentSpanId": "{{RootSpanIdBase64}}",
                            "name": "step 1 duplicate",
                            "startTimeUnixNano": "1689969302100000000",
                            "endTimeUnixNano": "1689969302200000000",
                            "status": {}
                          },
                          {
                            "traceId": "{{traceId}}",
                            "spanId": "AAAAAAAAAAM=",
                            "parentSpanId": "AAAAAAAAAAI=",
                            "name": "execute_tool lookup_order",
                            "startTimeUnixNano": "1689969302110000000",
                            "endTimeUnixNano": "1689969302190000000",
                            "status": { "code": "STATUS_CODE_ERROR", "message": "tool invocation failed" },
                            "events": [
                              {
                                "name": "agw.tool.error",
                                "timeUnixNano": "1689969302180000000",
                                "attributes": [
                                  { "key": "agw.tool.name", "value": { "stringValue": "lookup_order" } },
                                  { "key": "agw.tool.error.code", "value": { "intValue": "4090001" } }
                                ]
                              }
                            ]
                          }
                        ]
                      }
                    ]
                  }
                ]
              }
            }
            """;

    private static TempoTestServer CreateServer(RequestDelegate handler) => new(handler);

    private static ServiceProvider CreateServiceProvider(
        TempoTestServer server,
        IReadOnlyDictionary<string, string?>? overrides = null,
        TimeProvider? timeProvider = null
    )
    {
        var settings = new Dictionary<string, string?>
        {
            [$"{TempoExecutionTraceReaderOptions.SectionName}:Endpoint"] = "http://tempo.test",
        };
        if (overrides != null)
        {
            foreach (var item in overrides)
            {
                settings[item.Key] = item.Value;
            }
        }

        var configuration = new ConfigurationBuilder().AddInMemoryCollection(settings).Build();
        var services = new ServiceCollection();
        services.AddLogging();
        if (timeProvider is not null)
            services.AddSingleton(timeProvider);
        services.AddTempoExecutionTraceReader(configuration);
        services
            .AddHttpClient(TempoExecutionTraceReader.HttpClientName)
            .ConfigurePrimaryHttpMessageHandler(server.CreateHandler);
        return services.BuildServiceProvider();
    }

    internal sealed class TempoTestServer : IDisposable
    {
        private readonly IHost _host;
        private readonly TestServer _server;

        public TempoTestServer(RequestDelegate handler)
        {
            _host = new HostBuilder()
                .ConfigureWebHost(webHost => webHost.UseTestServer().Configure(application => application.Run(handler)))
                .Start();
            _server = _host.GetTestServer();
        }

        public HttpMessageHandler CreateHandler() => _server.CreateHandler();

        public void Dispose() => _host.Dispose();
    }
}
