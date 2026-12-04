using System.Security.Claims;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Contracts;
using Agw.Auth.Contracts;
using Agw.Infrastructure.Data;
using Agw.Providers.Contracts;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Data.Entities.Providers;
using Agw.Tests;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Agw.Host.Tests;

public sealed class AgentReasoningEffortPersistenceTests
{
    [Fact]
    public async Task AgentAppService_CreateAndUpdate_ReasoningEffortRoundTripsThroughDatabase()
    {
        var cancellationToken = TestContext.Current.CancellationToken;
        await using var host = await ModuleCompositionTestHost.CreateAsync();
        var agentId = Guid.CreateVersion7();
        var modelProviderId = Guid.CreateVersion7();

        using (UserInfoUtil.Push(CreatePrincipal("tester")))
        {
            await using var scope = host.Services.CreateAsyncScope();
            var services = scope.ServiceProvider;
            var database = services.GetRequiredService<AgwDbContext>();
            var modelId = Guid.CreateVersion7();
            var providerId = Guid.CreateVersion7();
            database.Providers.Add(
                new Provider
                {
                    Id = providerId,
                    Name = "reasoning-provider",
                    ProviderType = ProviderType.OpenAIChatCompletions,
                    Endpoint = "https://example.test/v1",
                }
            );
            database.Models.Add(new AgwAiModel { Id = modelId, Name = "reasoning-model" });
            database.ModelProviders.Add(
                new ModelProviderRelation
                {
                    Id = modelProviderId,
                    ProviderId = providerId,
                    ModelId = modelId,
                }
            );
            await database.SaveChangesAsync(cancellationToken);

            var agentAppService = services.GetRequiredService<AgentAppService>();
            var created = await agentAppService.CreateAgentAsync(
                new Agent
                {
                    Id = agentId,
                    Name = "reasoning-agent",
                    DisplayName = "Reasoning Agent",
                    Type = AgentType.System,
                    ModelProviderId = modelProviderId,
                    ReasoningEffort = AgentReasoningEffort.Low,
                },
                new AgentCreateCommand(),
                cancellationToken
            );

            Assert.NotNull(created);
            Assert.Equal(
                AgentReasoningEffort.Low,
                await database
                    .Agents.AsNoTracking()
                    .Where(agent => agent.Id == agentId)
                    .Select(agent => agent.ReasoningEffort)
                    .SingleAsync(cancellationToken)
            );

            var updated = await agentAppService.UpdateAgentAsync(
                agentId,
                new AgentUpdateRequest
                {
                    DisplayName = "Reasoning Agent",
                    Description = string.Empty,
                    SystemPrompt = "Prompt",
                    ModelProviderId = modelProviderId,
                    ReasoningEffort = AgentReasoningEffort.High,
                }.ToCommand(),
                cancellationToken
            );

            Assert.NotNull(updated);
            Assert.Equal(
                AgentReasoningEffort.High,
                await database
                    .Agents.AsNoTracking()
                    .Where(agent => agent.Id == agentId)
                    .Select(agent => agent.ReasoningEffort)
                    .SingleAsync(cancellationToken)
            );

            var cleared = await agentAppService.UpdateAgentAsync(
                agentId,
                new AgentUpdateRequest
                {
                    DisplayName = "Reasoning Agent",
                    Description = string.Empty,
                    SystemPrompt = "Prompt",
                    ModelProviderId = modelProviderId,
                    ReasoningEffort = null,
                }.ToCommand(),
                cancellationToken
            );

            Assert.NotNull(cleared);
            Assert.Null(
                await database
                    .Agents.AsNoTracking()
                    .Where(agent => agent.Id == agentId)
                    .Select(agent => agent.ReasoningEffort)
                    .SingleAsync(cancellationToken)
            );
        }

        using (UserInfoUtil.Push(CreatePrincipal("another-user")))
        {
            await using var scope = host.Services.CreateAsyncScope();
            var foreignAgent = await scope
                .ServiceProvider.GetRequiredService<AgentAppService>()
                .GetAgentForCurrentUserAsync(agentId);

            Assert.Null(foreignAgent);
        }
    }

    private static ClaimsPrincipal CreatePrincipal(string userId) =>
        new(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, userId)], authenticationType: "Test"));
}
