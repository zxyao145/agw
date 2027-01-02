using System.Text.Json.Nodes;
using Agw.Agents.Definitions.ConfigurationTransfer;
using Agw.Shared.Data.Entities.Agentflows;
using Agw.Shared.Exceptions;

namespace Agw.Agents.Tests;

public sealed class AgentConfigurationTransferFlowTests
{
    [Fact]
    public void ExportAndImport_ReferencedNodesAndOptions_PreservesDefinition()
    {
        var agent = Guid.CreateVersion7();
        var flow = Guid.CreateVersion7();
        var model = Guid.CreateVersion7();
        var json = JsonNode
            .Parse(
                $$$$"""
                {
                  "nodes": [
                    {"nodeId":"input","kind":"Input","position":{"x":0,"y":0}},
                    {"nodeId":"agent","kind":"Agent","agentRef":"{{{{agent}}}}","position":{"x":1,"y":2},"instructions":"Keep {{{{model}}}}"},
                    {"nodeId":"workflow","kind":"WorkflowAsAgent","agentflowRef":"{{{{flow}}}}","position":{"x":3,"y":4}},
                    {"nodeId":"group","kind":"MagenticBlock","position":{"x":5,"y":6},
                     "members":[
                       {"memberId":"a","kind":"agent","agentRef":"{{{{agent}}}}","name":"Agent"},
                       {"memberId":"f","kind":"workflowAsAgent","agentflowRef":"{{{{flow}}}}","name":"Flow"}
                     ],
                     "options":{"maxRounds":5,"managerModelProviderRef":"{{{{model}}}}","managerInstructions":"Manage"}},
                    {"nodeId":"output","kind":"Output","position":{"x":7,"y":8},"instructions":"Summarize",
                     "options":{"enableSummary":true,"summaryModelProviderRef":"{{{{model}}}}"}},
                    {"nodeId":"event","kind":"PublishEvents","position":{"x":9,"y":10},"instructions":"Publish",
                     "options":{"fixedFields":{"type":"demo","data":{"agentRef":"plain text"}},
                     "generatedFields":["summary"],"modelProviderRef":"{{{{model}}}}"}}
                  ],
                  "edges":[{"edgeId":"edge","sourceNodeId":"input","targetNodeId":"agent",
                    "conditions":[{"field":"contains","value":"approved","path":""}]}]
                }
                """
            )!
            .AsObject();

        var definition = AgentConfigurationTransferFlow.Import(json);
        var exported = AgentConfigurationTransferFlow.Export(definition);
        var importedAgain = AgentConfigurationTransferFlow.Import(exported);

        Assert.True(JsonNode.DeepEquals(exported, AgentConfigurationTransferFlow.Export(importedAgain)));
        Assert.Equal(agent, definition.Nodes.Single(node => node.Kind == AgentflowNodeKind.Agent).RelateId);
        Assert.Equal(flow, definition.Nodes.Single(node => node.Kind == AgentflowNodeKind.WorkflowAsAgent).RelateId);
        Assert.Equal([agent, flow], definition.Members.Select(member => member.RelateId));
        Assert.Equal(
            model,
            definition.Nodes.Single(node => node.Kind == AgentflowNodeKind.Output).SummaryModelProviderId
        );
        var nodes = exported["nodes"]!.AsArray().ToDictionary(node => node!["nodeId"]!.GetValue<string>());
        Assert.Equal(
            "plain text",
            nodes["event"]!["options"]!["fixedFields"]!["data"]!["agentRef"]!.GetValue<string>()
        );
        Assert.Equal($"Keep {model}", nodes["agent"]!["instructions"]!.GetValue<string>());
    }

    [Fact]
    public void Import_ConflictingReferenceFields_RejectsDefinition()
    {
        var json = JsonNode
            .Parse(
                """
                {"nodes":[{"nodeId":"agent","kind":"Agent","position":{"x":0,"y":0},
                  "agentRef":"00000000-0000-0000-0000-000000000001","relateId":"00000000-0000-0000-0000-000000000002"}],"edges":[]}
                """
            )!
            .AsObject();

        Assert.Equal(
            ErrorCodes.InvalidParam.Code,
            Assert.Throws<AgwException>(() => AgentConfigurationTransferFlow.Import(json)).Code
        );
    }

    [Fact]
    public void Import_UnknownOption_RejectsDefinition()
    {
        var json = JsonNode
            .Parse(
                """
                {"nodes":[{"nodeId":"input","kind":"Input","position":{"x":0,"y":0},
                  "options":{"unexpected":true}}],"edges":[]}
                """
            )!
            .AsObject();

        Assert.Equal(
            ErrorCodes.InvalidParam.Code,
            Assert.Throws<AgwException>(() => AgentConfigurationTransferFlow.Import(json)).Code
        );
    }
}
