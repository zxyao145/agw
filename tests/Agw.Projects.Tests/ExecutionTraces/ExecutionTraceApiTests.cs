using System.Net;
using System.Security.Claims;
using System.Text.Json;
using Agw.Agents.Application.Persistence;
using Agw.Agents.Contracts.Catalog;
using Agw.Agents.Definitions.Facades;
using Agw.Auth.Application;
using Agw.Infrastructure.Data;
using Agw.Infrastructure.Projects;
using Agw.Infrastructure.Tests;
using Agw.Projects.Application.ExecutionTraces;
using Agw.Projects.Application.Persistence;
using Agw.Projects.Controllers;
using Agw.Projects.Infrastructure.ExecutionTraces;
using Agw.Shared.Configuration;
using Agw.Shared.Data.Entities.Projects;
using Agw.Shared.Results;
using Bens.Results;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Agw.Projects.Tests.ExecutionTraces;

public sealed class ExecutionTraceApiTests
{
    private const string Owner = "owner";
    private const string TraceId = "5b8efff798038103d269b633813fc700";
    private const string RootSpanId = "eee19b7ec3c1b100";
    private const string StepSpanId = "0000000000000002";
    private const string SegmentSpanId = "0000000000000003";
    private static readonly Guid ProjectId = Guid.Parse("10000000-0000-7000-8000-000000000001");
    private static readonly Guid ConversationId = Guid.Parse("20000000-0000-7000-8000-000000000001");
    private static readonly Guid TurnId = Guid.Parse("30000000-0000-7000-8000-000000000001");
    private static readonly DateTimeOffset Start = new(2026, 11, 28, 10, 20, 8, TimeSpan.Zero);

    [Theory]
    [InlineData(false, false, "available", null)]
    [InlineData(true, false, "partial", "incompleteSpans")]
    [InlineData(true, true, "unavailable", "identityMismatch")]
    public async Task GetAsync_TurnIdentityAndTerminalState_ReturnsOnlyVerifiedContentWithNoStore(
        bool finished,
        bool conflictingTurnId,
        string state,
        string? reason
    )
    {
        var token = TestContext.Current.CancellationToken;
        using var database = SqliteTestDatabase.Create("execution-trace-api");
        var spanTurnId = conflictingTurnId ? Guid.NewGuid() : TurnId;
        using var tempo = new TempoExecutionTraceReaderTests.TempoTestServer(context =>
            context.Response.WriteAsync(TempoResponse(spanTurnId), context.RequestAborted)
        );
        await using var app = await StartApiAsync(database.ConnectionString(), tempo, finished, token);
        var principal = new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, Owner)], "Test"));
        using var owner = UserInfoUtil.Push(principal);
        using var client = app.GetTestClient();

        using var detail = await client.GetAsync($"/api/execution-traces/detail?turnId={TurnId}", token);
        using var node = await client.GetAsync(
            $"/api/execution-traces/node?turnId={TurnId}&detailKey=step:{StepSpanId}",
            token
        );

        detail.EnsureSuccessStatusCode();
        Assert.True(detail.Headers.CacheControl?.NoStore);
        Assert.True(node.Headers.CacheControl?.NoStore);
        using var detailDocument = JsonDocument.Parse(await detail.Content.ReadAsStringAsync(token));
        var data = detailDocument.RootElement.GetProperty("data");
        Assert.Equal(state, data.GetProperty("traceDataState").GetString());
        Assert.Equal(reason, data.TryGetProperty("reason", out var reasonValue) ? reasonValue.GetString() : null);
        if (conflictingTurnId)
        {
            Assert.Empty(data.GetProperty("nodes").EnumerateArray());
            Assert.Equal(HttpStatusCode.ServiceUnavailable, node.StatusCode);
            Assert.DoesNotContain(
                "verified output",
                await node.Content.ReadAsStringAsync(token),
                StringComparison.Ordinal
            );
            return;
        }

        Assert.Contains(
            data.GetProperty("nodes").EnumerateArray(),
            item => item.GetProperty("key").GetString() == $"step:{StepSpanId}"
        );
        Assert.DoesNotContain("verified output", data.GetRawText(), StringComparison.Ordinal);
        node.EnsureSuccessStatusCode();
        Assert.Contains("verified output", await node.Content.ReadAsStringAsync(token), StringComparison.Ordinal);
    }

    private static async Task<WebApplication> StartApiAsync(
        string connectionString,
        TempoExecutionTraceReaderTests.TempoTestServer tempo,
        bool finished,
        CancellationToken cancellationToken
    )
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer(options => options.PreserveExecutionContext = true);
        builder.Logging.AddFilter("Microsoft", LogLevel.Warning);
        builder.Configuration[$"{TempoExecutionTraceReaderOptions.SectionName}:Endpoint"] = "http://tempo.test";
        var services = builder.Services;
        services.AddApiResult();
        services.AddControllers().AddApplicationPart(typeof(ExecutionTracesController).Assembly);
        services.AddDbContext<AgwDbContext>(options =>
            AgwDbContextOptionsConfigurator.Configure(options, DatabaseProvider.Sqlite, connectionString)
        );
        services.AddScoped<IUserInfoService, UserInfoService>();
        services.AddScoped<IAgentsDbContext>(provider => provider.GetRequiredService<AgwDbContext>());
        services.AddScoped<IAgentTargetNamesFacade, AgentCatalogFacade>();
        services.AddScoped<IExecutionTraceTurnStore, ExecutionTraceTurnStore>();
        services.AddScoped<ExecutionTraceQueryService>();
        services.AddTempoExecutionTraceReader(builder.Configuration);
        services
            .AddHttpClient(TempoExecutionTraceReader.HttpClientName)
            .ConfigurePrimaryHttpMessageHandler(tempo.CreateHandler);

        var app = builder.Build();
        app.UseMiddleware<AgwApiExceptionMiddleware>();
        app.MapControllers();
        await using var scope = app.Services.CreateAsyncScope();
        await SeedTurnAsync(scope.ServiceProvider.GetRequiredService<AgwDbContext>(), finished, cancellationToken);
        await app.StartAsync(cancellationToken);
        return app;
    }

    private static async Task SeedTurnAsync(AgwDbContext db, bool finished, CancellationToken cancellationToken)
    {
        await db.Database.MigrateAsync(cancellationToken);
        db.Projects.Add(
            new Project
            {
                Id = ProjectId,
                Name = "Execution traces",
                CreateBy = Owner,
            }
        );
        db.ProjectConversations.Add(
            new ProjectConversation
            {
                Id = ConversationId,
                ProjectId = ProjectId,
                ContextId = "trace",
                CreateBy = Owner,
            }
        );
        db.ProjectConversationTurns.Add(
            new ProjectConversationTurn
            {
                Id = TurnId,
                ProjectConversationId = ConversationId,
                TargetId = Guid.NewGuid(),
                RuntimeType = AgentRuntimeType.Agent,
                StartedAt = Start,
                FinishedAt = finished ? Start.AddSeconds(12) : null,
                Status = finished ? ProjectConversationTurnStatus.Completed : ProjectConversationTurnStatus.Running,
                TraceParent = $"00-{TraceId}-{RootSpanId}-01",
            }
        );
        await db.SaveChangesAsync(cancellationToken);
    }

    private static string TempoResponse(Guid spanTurnId) =>
        $$"""
            {
              "trace": {
                "resourceSpans": [{
                  "scopeSpans": [{
                    "scope": { "name": "Agw.Execution" },
                    "spans": [{
                      "traceId": "{{TraceId}}",
                      "spanId": "{{RootSpanId}}",
                      "name": "turn",
                      "startTimeUnixNano": "1689969302000000000",
                      "endTimeUnixNano": "1689969303000000000",
                      "attributes": [
                        { "key": "agw.turn.id", "value": { "stringValue": "{{spanTurnId}}" } },
                        { "key": "agw.project.id", "value": { "stringValue": "{{ProjectId}}" } }
                      ]
                    }, {
                      "traceId": "{{TraceId}}",
                      "spanId": "{{SegmentSpanId}}",
                      "parentSpanId": "{{RootSpanId}}",
                      "name": "invoke_agent",
                      "startTimeUnixNano": "1689969302100000000",
                      "endTimeUnixNano": "1689969302300000000",
                      "attributes": [{ "key": "agw.turn.segment.index", "value": { "intValue": "1" } }]
                    }, {
                      "traceId": "{{TraceId}}",
                      "spanId": "{{StepSpanId}}",
                      "parentSpanId": "{{SegmentSpanId}}",
                      "name": "step 1",
                      "startTimeUnixNano": "1689969302100000000",
                      "endTimeUnixNano": "1689969302200000000",
                      "attributes": [{
                        "key": "gen_ai.output.messages",
                        "value": { "stringValue": "[{\"role\":\"assistant\",\"content\":\"verified output\"}]" }
                      }]
                    }]
                  }]
                }]
              }
            }
            """;
}
