using System.Text.Json.Nodes;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.ConfigurationTransfer;
using Agw.Shared.Contracts.ConfigurationTransfer;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Exceptions;
using Agw.Shared.Tooling;

namespace Agw.Agents.Tests;

public sealed class AgentConfigurationTransferTests
{
    [Fact]
    public void ExportAndReadAgent_BackgroundAgents_PreservesPortableReferences()
    {
        var agentId = Guid.CreateVersion7();
        var modelId = Guid.CreateVersion7();
        var agent = new Agent
        {
            Id = Guid.CreateVersion7(),
            Name = "reviewer",
            DisplayName = "Reviewer",
            ModelProviderId = modelId,
            Tools =
            [
                new ToolBlockValue
                {
                    Definition = new BackgroundAgentsToolBlockDefinition
                    {
                        Options = new BackgroundAgentsToolBlockOptions { AllowedAgentIds = [agentId] },
                    },
                },
            ],
            EnvironmentVariables = new() { ["TOKEN"] = "private-value" },
        };

        var data = AgentConfigurationTransfer.ExportAgent(agent);

        Assert.Equal("private-value", data["environmentVariables"]!["TOKEN"]!["$secret"]!.GetValue<string>());
        Assert.Equal(
            agentId.ToString(),
            data["tools"]![0]!["definition"]!["options"]!["allowedAgentRefs"]![0]!.GetValue<string>()
        );
        data["environmentVariables"] = new JsonObject { ["TOKEN"] = "resolved-value" };
        var (restored, _) = AgentConfigurationTransfer.ReadAgent(new TransferWrite("Agent", agent.Id, data, false));
        var tool = Assert.IsType<BackgroundAgentsToolBlockDefinition>(
            Assert.IsType<ToolBlockValue>(Assert.Single(restored.Tools)).Definition
        );
        Assert.Equal([agentId], tool.Options.AllowedAgentIds);
        Assert.Equal(modelId, restored.ModelProviderId);
        Assert.Equal("resolved-value", restored.EnvironmentVariables["TOKEN"]);
    }

    [Fact]
    public void ExportAgent_ExternalSettings_RedactsCredentialsAndDropsSessionState()
    {
        var agent = new Agent
        {
            Name = "codex",
            Type = AgentType.External,
            ExternalAgentKind = EngineKind.Codex,
            Extra = """
                {"codexOptions":{"apiKey":"key","env":{"TOKEN":"value"},"config":{"sessionId":"keep"}},
                 "threadId":"runtime-thread","isResume":true}
                """,
        };

        var extra = AgentConfigurationTransfer.ExportAgent(agent)["extra"]!;

        Assert.Equal("key", extra["codexOptions"]!["apiKey"]!["$secret"]!.GetValue<string>());
        Assert.Equal("value", extra["codexOptions"]!["env"]!["TOKEN"]!["$secret"]!.GetValue<string>());
        Assert.Equal("keep", extra["codexOptions"]!["config"]!["sessionId"]!.GetValue<string>());
        Assert.Null(extra["threadId"]);
        Assert.Null(extra["isResume"]);
    }

    [Fact]
    public void ExportAgent_DottedAndNestedProviderCredentials_NeverOutputsPlaintext()
    {
        var agent = new Agent
        {
            Id = Guid.CreateVersion7(),
            Type = AgentType.External,
            ExternalAgentKind = EngineKind.Codex,
            Name = "codex",
            Extra = """
                {"codexOptions":{"config":{
                  "model_providers.custom.experimental_bearer_token":"dotted-private",
                  "model_providers.demo.http_headers.X-Api-Key":"header-private",
                  "mcp_servers":{"example":{"http_headers":{"X-Token":"nested-private"}}}
                }}}
                """,
        };
        var node = new TransferNode("Agent", agent.Id.ToString(), AgentConfigurationTransfer.ExportAgent(agent));
        var graph = new TransferGraph([node]);
        graph.Select([node.Token], [], true);
        foreach (var mode in new[] { "omit", "encrypted" })
        {
            var yaml = TransferPackage.Export(
                graph,
                new ExportConfigurationRequest { CredentialMode = mode, Password = "password" }
            );
            var text = System.Text.Encoding.UTF8.GetString(yaml);
            Assert.DoesNotContain("dotted-private", text);
            Assert.DoesNotContain("nested-private", text);
            Assert.DoesNotContain("header-private", text);
            Assert.Contains("secretRef", text);
        }
    }

    [Fact]
    public void ExportAgent_A2A_ExcludesCachedCardAndProtectsHeaders()
    {
        var agent = new Agent
        {
            Name = "remote",
            Type = AgentType.External,
            ExternalAgentKind = EngineKind.A2A,
            A2AEndpoint = new AgentA2AEndpoint
            {
                CardUrl = "https://example.com/card",
                InterfaceUrl = "https://example.com/interface",
                Credentials = new() { ["https://example.com:443"] = """{"Authorization":"token"}""" },
                Extra = new AgentA2AEndpointExtra(),
            },
        };

        var data = AgentConfigurationTransfer.ExportAgent(agent);
        var endpoint = data["a2aEndpoint"]!;
        Assert.Equal("https://example.com/card", endpoint["cardUrl"]!.GetValue<string>());
        Assert.Equal(
            "token",
            endpoint["credentials"]![0]!["headers"]!["Authorization"]!["$secret"]!.GetValue<string>()
        );
        Assert.Null(endpoint["interfaceUrl"]);
        Assert.Null(endpoint["extra"]);
        endpoint["credentials"]![0]!["headers"] = new JsonObject { ["Authorization"] = "resolved" };
        var (_, command) = AgentConfigurationTransfer.ReadAgent(
            new TransferWrite("Agent", Guid.CreateVersion7(), data, false)
        );
        Assert.Equal("resolved", Assert.Single(command.A2AEndpoint!.Credentials!).Headers["Authorization"]);
    }

    [Fact]
    public void ExportServer_HeadersAndEnvironment_ProtectsValues()
    {
        var server = new McpServer
        {
            Name = "docs",
            TransportType = "http",
            Url = "https://example.com/mcp",
            Headers = new() { ["Authorization"] = "token" },
            EnvironmentVariables = new() { ["API_KEY"] = "key" },
        };

        var data = AgentConfigurationTransfer.ExportServer(server);

        Assert.Equal("token", data["headers"]!["Authorization"]!["$secret"]!.GetValue<string>());
        Assert.Equal("key", data["environmentVariables"]!["API_KEY"]!["$secret"]!.GetValue<string>());
        data["headers"] = new JsonObject { ["Authorization"] = "resolved-token" };
        data["environmentVariables"] = new JsonObject { ["API_KEY"] = "resolved-key" };
        var restored = AgentConfigurationTransfer.ReadServer(data);
        Assert.Equal(server.Url, restored.Url);
        Assert.Equal("resolved-token", restored.Headers["Authorization"]);
        Assert.Equal("resolved-key", restored.EnvironmentVariables["API_KEY"]);
    }

    [Fact]
    public void MergeSecrets_ChangedService_RequiresCredentialsAgain()
    {
        var previous = new Dictionary<string, string> { ["Authorization"] = "saved", ["Other"] = "retained" };
        var supplied = new Dictionary<string, string> { ["Authorization"] = "new" };

        Assert.Equal("retained", AgentConfigurationTransfer.MergeSecrets(previous, supplied, true, true)["Other"]);
        Assert.Equal(
            ErrorCodes.InvalidParam.Code,
            Assert
                .Throws<AgwException>(() => AgentConfigurationTransfer.MergeSecrets(previous, supplied, true, false))
                .Code
        );
        Assert.Empty(AgentConfigurationTransfer.MergeSecrets(previous, [], true, false));
    }

    [Fact]
    public void PreserveAgentSecrets_ChangedEndpoint_RejectsReusingOldCredentials()
    {
        var previous = new Agent
        {
            Type = AgentType.External,
            ExternalAgentKind = EngineKind.Codex,
            Extra = """{"codexOptions":{"baseUrl":"https://old.example","apiKey":"saved","env":{"TOKEN":"old"}}}""",
        };
        var incoming = new Agent
        {
            Type = AgentType.External,
            ExternalAgentKind = EngineKind.Codex,
            Extra = """{"codexOptions":{"baseUrl":"https://new.example"}}""",
        };
        var write = new TransferWrite(
            "Agent",
            Guid.CreateVersion7(),
            JsonNode.Parse("""{"extra":{}}""")!.AsObject(),
            true
        );

        Assert.Equal(
            ErrorCodes.InvalidParam.Code,
            Assert
                .Throws<AgwException>(() =>
                    AgentConfigurationTransfer.PreserveAgentSecrets(write, incoming, new AgentCreateCommand(), previous)
                )
                .Code
        );
    }

    [Fact]
    public void PreserveAgentSecrets_SameEndpoint_RetainsOmittedCredentials()
    {
        var previous = new Agent
        {
            Type = AgentType.External,
            ExternalAgentKind = EngineKind.Codex,
            Extra = """{"codexOptions":{"baseUrl":"https://same.example","apiKey":"saved","env":{"TOKEN":"old"}}}""",
        };
        var incoming = new Agent
        {
            Type = AgentType.External,
            ExternalAgentKind = EngineKind.Codex,
            Extra = """{"codexOptions":{"baseUrl":"https://same.example","env":{"NEW":"value"}}}""",
        };
        var write = new TransferWrite(
            "Agent",
            Guid.CreateVersion7(),
            JsonNode.Parse("""{"extra":{}}""")!.AsObject(),
            true
        );

        AgentConfigurationTransfer.PreserveAgentSecrets(write, incoming, new AgentCreateCommand(), previous);
        var extra = JsonNode.Parse(incoming.Extra!)!;
        Assert.Equal("saved", extra["codexOptions"]!["apiKey"]!.GetValue<string>());
        Assert.Equal("old", extra["codexOptions"]!["env"]!["TOKEN"]!.GetValue<string>());
        Assert.Equal("value", extra["codexOptions"]!["env"]!["NEW"]!.GetValue<string>());
    }
}
