using System.Globalization;
using System.Text.Json;
using Agw.Projects.Application.ExecutionTraces;
using Agw.Projects.Application.Persistence;
using Agw.Shared.Diagnostics;

namespace Agw.Projects.Tests;

public class ExecutionTraceProjectionTests
{
    private const string TraceId = "11111111111111111111111111111111";
    private const long Second = 1_000_000_000;

    [Fact]
    public void Project_DuplicateSpanIds_UsesMostCompleteLatestSpanCaseInsensitively()
    {
        var spans = new[]
        {
            Root(),
            Segment(2, 1, 1, Second, 9 * Second, "in_process", "Maf"),
            StepSpan(3, 2, 1, 2 * Second, 8 * Second),
            Duplicate("zulu", 6 * Second, true, 0, true),
            Duplicate("beta", 8 * Second, false, 0, true),
            Duplicate("alpha", 8 * Second, true, 2, true),
            Duplicate("alpha", 8 * Second, false, 0, true),
            Duplicate("aardvark", 20 * Second, false, 0, false),
        };

        var result = Project(spans, "step:" + Id(3));

        var winner = Assert.Single(Assert.IsType<ExecutionTraceNodeDetail>(result.Detail).ToolCalls);
        Assert.Equal("alpha", winner.Name);
        Assert.Equal(5_000d, winner.DurationMs);
        Assert.Equal("failed", winner.Status);

        ExecutionTraceSpan Duplicate(string name, long end, bool uppercaseId, int status, bool moreAttributes)
        {
            var attributes = new List<(string Key, object? Value)>
            {
                Tag(AgwTelemetry.Attributes.ToolCallId, "call-1"),
            };
            if (moreAttributes)
                attributes.Add(Tag("extra", true));

            return ToolSpan(
                10,
                3,
                name,
                3 * Second,
                end,
                status,
                status == 0 ? null : "failed",
                attributes.ToArray()
            ) with
            {
                SpanId = uppercaseId ? Id(10).ToUpperInvariant() : Id(10),
            };
        }
    }

    [Fact]
    public void Project_SystemAgentStep_PairsChatAndRepeatedToolSpans()
    {
        var input =
            """[{"role":"system","parts":[{"type":"text","content":"system message"}]},{"role":"user","parts":[{"type":"text","content":"first request"}]},{"role":"assistant","parts":[{"type":"text","content":"prior assistant"}]},{"role":"user","parts":[{"type":"text","content":"second request"}]}]""";
        var output =
            """[{"role":"assistant","content":"answer"},{"role":"assistant","parts":[{"type":"tool_call","name":"lookup_order","arguments":{"secret":"do not show"}}]}]""";
        var spans = new[]
        {
            Root(),
            Segment(2, 1, 1, 1 * Second, 10 * Second, "in_process", "Maf"),
            StepSpan(3, 2, 1, 2 * Second, 9 * Second),
            Span(
                4,
                3,
                "chat test-model",
                AgwTelemetry.GenAISourceName,
                3 * Second,
                4 * Second,
                0,
                null,
                Tag(AgwTelemetry.Attributes.OperationName, "chat"),
                Tag("gen_ai.system_instructions", "system instruction"),
                Tag("gen_ai.input.messages", input),
                Tag("gen_ai.output.messages", output),
                Tag("gen_ai.response.model", "test-model")
            ),
            ToolSpan(
                5,
                3,
                "lookup_order",
                5 * Second,
                6 * Second,
                0,
                null,
                Tag(AgwTelemetry.Attributes.ToolCallId, "call-1"),
                Tag("gen_ai.tool.call.arguments", "{\"orderId\":17}"),
                Tag("gen_ai.tool.call.result", "{\"ok\":true}")
            ),
            ToolSpan(
                6,
                3,
                "lookup_order",
                7 * Second,
                8 * Second,
                2,
                "tool failed",
                Tag(AgwTelemetry.Attributes.ToolCallId, "call-2"),
                Tag("gen_ai.tool.call.arguments", "{\"orderId\":18}"),
                Tag("gen_ai.tool.call.result", "{\"isError\":true,\"code\":409,\"message\":\"denied\"}")
            ),
            Finish(7, 1, 10 * Second, 10 * Second),
        };

        var result = Project(spans, "step:" + Id(3));

        Assert.True(result.HasRootSpan);
        Assert.True(result.HasTerminalSpan);
        var step = Assert.Single(result.Tree, node => node.Kind == "step");
        var inputNode = Assert.Single(result.Tree, node => node.Kind == "model-input");
        var responseNode = Assert.Single(result.Tree, node => node.Kind == "model-response");
        var toolNodes = result.Tree.Where(node => node.Kind == "tool").ToArray();
        Assert.Equal(2, toolNodes.Length);
        Assert.Equal(step.Key, inputNode.DetailKey);
        Assert.Equal(step.Key, responseNode.DetailKey);
        Assert.All(toolNodes, node => Assert.Equal(step.Key, node.DetailKey));
        Assert.Equal(new[] { "tool:0000000000000005", "tool:0000000000000006" }, toolNodes.Select(node => node.Key));

        var detail = Assert.IsType<ExecutionTraceNodeDetail>(result.Detail);
        var model = Assert.Single(detail.ModelResponses);
        Assert.Equal("test-model", model.Model);
        Assert.Equal("chat", model.Input.Source);
        Assert.Equal("system instruction", model.Input.SystemInstructions.Value);
        Assert.Equal(new[] { "system" }, MessageRoles(model.Input.SystemMessages));
        Assert.Equal(new[] { "user", "user" }, MessageRoles(model.Input.UserMessages));
        Assert.Equal("answer", ResponseText(model.Response));
        Assert.DoesNotContain("do not show", model.Response.Value, StringComparison.Ordinal);

        Assert.Equal(2, detail.ToolCalls.Count);
        Assert.Equal(new[] { "call-1", "call-2" }, detail.ToolCalls.Select(tool => tool.CallId));
        Assert.Equal("{\"orderId\":17}", detail.ToolCalls[0].Arguments.Value);
        Assert.Equal("{\"ok\":true}", detail.ToolCalls[0].Response.Value);
        Assert.Equal("succeeded", detail.ToolCalls[0].Status);
        Assert.Equal("failed", detail.ToolCalls[1].Status);
        Assert.Equal("409", detail.ToolCalls[1].ErrorCode);
        Assert.Equal("denied", detail.ToolCalls[1].ErrorDescription);
    }

    [Fact]
    public void Project_PromptAttachments_PreservesModelAndToolContentWithinBudget()
    {
        var image = Convert.ToBase64String(new byte[300 * 1024]);
        var input = $$"""
            [
              {"role":"system","parts":[{"type":"file","file_id":"file-1","mime_type":"application/pdf","modality":"document"}]},
              {"role":"user","parts":[{"type":"text","content":"Check this image"},{"type":"blob","content":"{{image}}","mime_type":"image/png","modality":"image"}]},
              {"role":"user","parts":[{"type":"uri","uri":"https://example.test/image.png","mime_type":"image/png"}]},
              {"role":"user","parts":[{"type":"file","name":"notes.pdf","media_type":"application/pdf"}]},
              {"role":"user","parts":[{"type":"uri","uri":"data:image/png;base64,{{image}}","mime_type":"image/png"}]}
            ]
            """;
        var spans = new[]
        {
            Root(),
            Segment(2, 1, 1, Second, 10 * Second, "in_process", "Maf"),
            StepSpan(3, 2, 1, 2 * Second, 9 * Second),
            Chat(4, 3, 3 * Second, 4 * Second) with
            {
                Attributes = new Dictionary<string, JsonElement>
                {
                    [AgwTelemetry.Attributes.InputMessages] = JsonSerializer.SerializeToElement(input),
                    [AgwTelemetry.Attributes.OutputMessages] = JsonSerializer.SerializeToElement(
                        """[{"role":"assistant","content":"The image is ready."}]"""
                    ),
                },
            },
            ToolSpan(5, 3, "inspect", 4 * Second, 5 * Second, 1, null, Tag("gen_ai.tool.call.result", "true")),
        };
        var stepKey = "step:" + Id(3);

        var projection = Project(spans, stepKey, maxContentBytes: 256 * 1024);

        var detail = Assert.IsType<ExecutionTraceNodeDetail>(projection.Detail);
        var model = Assert.Single(detail.ModelResponses);
        Assert.False(model.Input.UserMessages.Truncated);
        using var users = JsonDocument.Parse(model.Input.UserMessages.Value!);
        var parts = users.RootElement[0].GetProperty("parts");
        Assert.Equal("Check this image", parts[0].GetProperty("content").GetString());
        Assert.Equal("blob", parts[1].GetProperty("type").GetString());
        Assert.Equal("image/png", parts[1].GetProperty("mime_type").GetString());
        Assert.Equal("image", parts[1].GetProperty("modality").GetString());
        Assert.False(parts[1].TryGetProperty("content", out _));
        Assert.Equal(
            "https://example.test/image.png",
            users.RootElement[1].GetProperty("parts")[0].GetProperty("uri").GetString()
        );
        Assert.Equal(
            "application/pdf",
            users.RootElement[2].GetProperty("parts")[0].GetProperty("mime_type").GetString()
        );
        Assert.False(users.RootElement[3].GetProperty("parts")[0].TryGetProperty("uri", out _));
        using var systems = JsonDocument.Parse(model.Input.SystemMessages.Value!);
        Assert.Equal("file-1", systems.RootElement[0].GetProperty("parts")[0].GetProperty("file_id").GetString());
        Assert.Equal("The image is ready.", ResponseText(model.Response));
        Assert.Equal("true", Assert.Single(detail.ToolCalls).Response.Value);
        Assert.False(detail.Truncated);
    }

    [Fact]
    public void Project_ExternalSteps_UsesForwardedInputAndLeavesToolOnlyResumeSeparate()
    {
        var forwardedInput =
            """[{"role":"system","parts":[{"type":"text","content":"provider system"}]},{"role":"assistant","parts":[{"type":"text","content":"history"}]},{"role":"user","parts":[{"type":"text","content":"current user"}]}]""";
        var spans = new[]
        {
            Root(),
            Segment(2, 1, 1, Second, 9 * Second, "distributed", "A2A"),
            StepSpan(3, 2, 1, 2 * Second, 4 * Second, false, Tag("gen_ai.input.messages", forwardedInput)),
            StepSpan(4, 2, 2, 5 * Second, 8 * Second, resumed: true),
            ToolSpan(
                5,
                4,
                "search",
                6 * Second,
                7 * Second,
                0,
                null,
                Tag(AgwTelemetry.Attributes.StepResumed, true),
                Tag(AgwTelemetry.Attributes.ToolOutcome, "no_result"),
                Tag(AgwTelemetry.Attributes.ToolCallId, "resume-call")
            ),
        };

        var resumedStepKey = "step:" + Id(4);
        var result = Project(spans, resumedStepKey);

        var steps = result.Tree.Where(node => node.Kind == "step").ToDictionary(node => node.Key);
        var externalStep = steps["step:" + Id(3)];
        var resumedStep = steps[resumedStepKey];
        Assert.Contains("Resumed", resumedStep.Label, StringComparison.Ordinal);
        Assert.DoesNotContain(result.Tree, node => node.Kind == "model-input" && node.DetailKey == resumedStepKey);
        Assert.DoesNotContain(result.Tree, node => node.Kind == "model-response" && node.DetailKey == resumedStepKey);

        var external = Project(spans, externalStep.Key);
        var externalDetail = Assert.IsType<ExecutionTraceNodeDetail>(external.Detail);
        var model = Assert.Single(externalDetail.ModelResponses);
        Assert.Equal("forwarded", model.Input.Source);
        Assert.False(model.Input.SystemInstructions.Recorded);
        Assert.Equal(new[] { "system" }, MessageRoles(model.Input.SystemMessages));
        Assert.Equal(new[] { "user" }, MessageRoles(model.Input.UserMessages));
        Assert.False(model.Response.Recorded);

        var resumedDetail = Assert.IsType<ExecutionTraceNodeDetail>(result.Detail);
        Assert.Empty(resumedDetail.ModelResponses);
        var tool = Assert.Single(resumedDetail.ToolCalls);
        Assert.Equal("no_result", tool.Status);
        Assert.Equal("no_result", tool.Outcome);
        Assert.False(tool.Response.Recorded);
    }

    [Fact]
    public void Project_UnreadableInput_DoesNotExposeUnclassifiedMessagesAsPrompts()
    {
        const string input = """{"role":"assistant","content":"prior response"}""";
        var spans = new[]
        {
            Root(),
            Segment(2, 1, 1, Second, 9 * Second, "distributed", "A2A"),
            StepSpan(3, 2, 1, 2 * Second, 4 * Second, false, Tag(AgwTelemetry.Attributes.InputMessages, input)),
        };
        var stepKey = "step:" + Id(3);

        var detail = Assert.IsType<ExecutionTraceNodeDetail>(Project(spans, stepKey).Detail);

        var messages = Assert.Single(detail.ModelResponses).Input;
        Assert.Equal("unparsed", messages.Source);
        Assert.False(messages.SystemMessages.Recorded);
        Assert.False(messages.UserMessages.Recorded);
        Assert.Null(messages.UserMessages.Value);
    }

    [Fact]
    public void Project_InProcessResumedStep_MergesIntervalsAndResolvesAliases()
    {
        var spans = new[]
        {
            Root(),
            Segment(2, 1, 1, Second, 10 * Second, "in_process", "Maf"),
            StepSpan(3, 2, 2, Second, 4 * Second),
            StepSpan(4, 2, 2, 3 * Second, 6 * Second, resumed: true),
            StepSpan(5, 2, 2, 8 * Second, 9 * Second, resumed: true),
            Chat(6, 3, 2 * Second, 3 * Second),
            Chat(7, 4, 4 * Second, 5 * Second),
            Chat(8, 5, 8 * Second, 9 * Second),
            StepSpan(9, 2, 5, 10 * Second, 11 * Second, resumed: true),
            StepSpan(10, 2, 5, 11 * Second, 12 * Second, resumed: true),
        };
        var alias = "step:" + Id(4);

        var result = Project(spans, alias);

        var steps = result.Tree.Where(node => node.Kind == "step").ToArray();
        Assert.Equal(3, steps.Length);
        var step = Assert.Single(steps, node => node.Key == "step:" + Id(3));
        Assert.Equal("step:" + Id(3), step.Key);
        Assert.Equal(new[] { alias, "step:" + Id(5) }, step.Aliases);
        Assert.Equal(6_000, step.DurationMs);
        Assert.Contains("Resumed", step.Label, StringComparison.Ordinal);
        Assert.Equal(2, steps.Count(node => node.Label == "Step 5 · Resumed"));
        var detail = Assert.IsType<ExecutionTraceNodeDetail>(result.Detail);
        Assert.Equal(3, detail.ModelResponses.Count);
    }

    [Fact]
    public void Project_AgentflowBackgroundAgent_KeepsNestedStepsInCallingToolScope()
    {
        var spans = new[]
        {
            Root(),
            Segment(
                2,
                1,
                1,
                Second,
                10 * Second,
                "in_process",
                null,
                Tag(AgwTelemetry.Attributes.AgentflowId, "flow-1")
            ),
            Span(
                3,
                2,
                "superstep 1",
                AgwTelemetry.ExecutionSourceName,
                2 * Second,
                9 * Second,
                0,
                null,
                Tag(AgwTelemetry.Attributes.StepIndex, 1)
            ),
            Span(
                4,
                3,
                "invoke_agent Outer",
                "Agw.Agentflow.Execution.Persistence",
                2 * Second,
                9 * Second,
                0,
                null,
                Tag(AgwTelemetry.Attributes.AgentflowId, "flow-1"),
                Tag(AgwTelemetry.Attributes.NodeId, "outer-node"),
                Tag(AgwTelemetry.Attributes.NodeName, "Outer node"),
                Tag(AgwTelemetry.Attributes.NodeKind, "Agent"),
                Tag(AgwTelemetry.Attributes.AgentEngine, "Maf"),
                Tag(AgwTelemetry.Attributes.NodeActivationIndex, 1)
            ),
            StepSpan(5, 4, 1, 3 * Second, 8 * Second),
            ToolSpan(
                6,
                5,
                "launch_agent",
                4 * Second,
                5 * Second,
                0,
                null,
                Tag(AgwTelemetry.Attributes.ToolCallId, "outer-call"),
                Tag("gen_ai.tool.call.result", "null")
            ),
            Span(
                7,
                6,
                "invoke_agent Worker",
                AgwTelemetry.ExecutionSourceName,
                5 * Second,
                8 * Second,
                0,
                null,
                Tag(AgwTelemetry.Attributes.OperationName, "invoke_agent"),
                Tag(AgwTelemetry.Attributes.AgentName, "Worker"),
                Tag(AgwTelemetry.Attributes.AgentEngine, "Maf")
            ),
            StepSpan(8, 7, 1, 5 * Second, 7 * Second),
            Chat(9, 8, 6 * Second, 7 * Second),
            Span(10, 5, "GET /health", "System.Net.Http", 4 * Second, 4 * Second, 0, null),
        };

        var outerStepKey = "step:" + Id(5);
        var innerStepKey = "step:" + Id(8);
        var result = Project(spans, outerStepKey);
        var tree = result.Tree.ToDictionary(node => node.Key);

        Assert.Equal("segment:" + Id(2), tree["superstep:" + Id(3)].ParentKey);
        Assert.Equal("superstep:" + Id(3), tree["node:" + Id(4)].ParentKey);
        Assert.Equal("node:" + Id(4), tree[outerStepKey].ParentKey);
        Assert.Equal(outerStepKey, tree["tool:" + Id(6)].ParentKey);
        Assert.Equal("tool:" + Id(6), tree["agent:" + Id(7)].ParentKey);
        Assert.Equal("agent:" + Id(7), tree[innerStepKey].ParentKey);
        Assert.DoesNotContain(result.Tree, node => node.Label == "GET /health");

        var outerDetail = Assert.IsType<ExecutionTraceNodeDetail>(result.Detail);
        Assert.Empty(outerDetail.ModelResponses);
        Assert.Equal("outer-call", Assert.Single(outerDetail.ToolCalls).CallId);

        var inner = Project(spans, innerStepKey);
        var innerDetail = Assert.IsType<ExecutionTraceNodeDetail>(inner.Detail);
        Assert.Single(innerDetail.ModelResponses);
        Assert.Empty(innerDetail.ToolCalls);
    }

    [Fact]
    public void Project_DistributedSegments_KeepSameIndexStepsAndGroupDirectTools()
    {
        var spans = new[]
        {
            Root(),
            Segment(
                2,
                1,
                1,
                Second,
                4 * Second,
                "distributed",
                null,
                Tag(AgwTelemetry.Attributes.AgentflowId, "flow-1")
            ),
            Span(
                3,
                2,
                "superstep 1",
                AgwTelemetry.ExecutionSourceName,
                2 * Second,
                4 * Second,
                0,
                null,
                Tag(AgwTelemetry.Attributes.StepIndex, 1)
            ),
            Node(4, 3, "first-node", "First node", 1, 2 * Second, 4 * Second),
            StepSpan(5, 4, 1, 3 * Second, 4 * Second),
            Segment(
                6,
                1,
                2,
                5 * Second,
                9 * Second,
                "distributed",
                null,
                Tag(AgwTelemetry.Attributes.AgentflowId, "flow-1")
            ),
            Span(
                7,
                6,
                "superstep 1",
                AgwTelemetry.ExecutionSourceName,
                6 * Second,
                8 * Second,
                0,
                null,
                Tag(AgwTelemetry.Attributes.StepIndex, 1)
            ),
            Node(8, 7, "second-node", "Second node", 1, 6 * Second, 8 * Second),
            StepSpan(9, 8, 1, 7 * Second, 8 * Second),
            ToolSpan(
                10,
                6,
                "resume_lookup",
                5 * Second + Second / 2,
                6 * Second,
                0,
                null,
                Tag(AgwTelemetry.Attributes.ToolOutcome, "no_result"),
                Tag(AgwTelemetry.Attributes.ToolCallId, "distributed-call")
            ),
        };

        var result = Project(spans, "resumed-tools:segment:" + Id(6));

        var segments = result.Tree.Where(node => node.Kind == "segment").ToArray();
        Assert.Equal(new[] { "Segment 1", "Segment 2" }, segments.Select(node => node.Label));
        Assert.Equal(2, result.Tree.Count(node => node.Kind == "step"));
        Assert.Contains(result.Tree, node => node.Key == "step:" + Id(5));
        Assert.Contains(result.Tree, node => node.Key == "step:" + Id(9));
        var resumedTools = Assert.Single(result.Tree, node => node.Kind == "tool-group");
        Assert.Equal(segments[1].Key, resumedTools.ParentKey);
        Assert.Equal(DateTimeOffset.UnixEpoch.AddSeconds(5.5), resumedTools.StartedAtUtc);
        Assert.Equal(
            [resumedTools.Key, "superstep:" + Id(7)],
            result.Tree.Where(node => node.ParentKey == segments[1].Key).Select(node => node.Key)
        );
        var tool = Assert.Single(result.Tree, node => node.Kind == "tool");
        Assert.Equal(resumedTools.Key, tool.ParentKey);
        Assert.Equal(resumedTools.Key, tool.DetailKey);
        var detail = Assert.IsType<ExecutionTraceNodeDetail>(result.Detail);
        Assert.Equal("distributed-call", Assert.Single(detail.ToolCalls).CallId);
    }

    [Fact]
    public void Project_CyclicNodeParents_PreservesTreeUnderUnassignedGroup()
    {
        var spans = new[]
        {
            Root(),
            Node(2, 3, "first-node", "First node", 1, 2 * Second, 3 * Second),
            Node(3, 2, "second-node", "Second node", 1, 3 * Second, 4 * Second),
        };

        var result = Project(spans);

        Assert.True(result.HasUnassignedSpans);
        Assert.Equal(3, result.Tree.Count);
        Assert.Equal("unassigned:" + Id(1), result.Tree[0].Key);
        Assert.Null(result.Tree[0].StartedAtUtc);
        Assert.Equal(result.Tree[0].Key, result.Tree[1].ParentKey);
        Assert.Equal(result.Tree[1].Key, result.Tree[2].ParentKey);
    }

    [Fact]
    public void Project_TreeNodeLimit_ReturnsOrderedPrefixAndDetailsOnlyForVisibleGroups()
    {
        var spans = new[]
        {
            Root(),
            Segment(2, 1, 1, Second, 20 * Second, "distributed", "Maf"),
            StepSpan(3, 2, 2, 2 * Second, 8 * Second),
            StepSpan(4, 2, 1, 3 * Second, 9 * Second),
            ToolSpan(5, 4, "first", 4 * Second, 6 * Second, 0, null),
            ToolSpan(6, 3, "second", 5 * Second, 7 * Second, 0, null),
            Finish(7, 1, 19 * Second, 20 * Second),
        };
        var selected = "step:" + Id(3);
        var expected = new[] { "segment:" + Id(2), "step:" + Id(4), "tool:" + Id(5), selected, "tool:" + Id(6) };

        foreach (var limit in new[] { 1, 2, 3, 4, 5, int.MaxValue })
        {
            var result = Project(spans, selected, maxTreeNodes: limit);

            Assert.Equal(expected.Take(limit), result.Tree.Select(node => node.Key));
            Assert.Equal(limit < expected.Length, result.TreeTruncated);
            Assert.True(result.HasTerminalSpan);
            if (limit < 4)
                Assert.Null(result.Detail);
            else
            {
                var detail = Assert.IsType<ExecutionTraceNodeDetail>(result.Detail);
                Assert.Equal("second", Assert.Single(detail.ToolCalls).Name);
            }
        }
    }

    [Fact]
    public void Project_UnknownAncestors_ResolvesDistributedToolScopeAndStopsAtCycles()
    {
        var spans = new[]
        {
            Root(),
            Segment(2, 1, 1, Second, 20 * Second, "distributed", "Maf"),
            Span(3, 2, "other", "external", Second, 8 * Second, 0, null),
            ToolSpan(4, 3, "resumed", 3 * Second, 4 * Second, 0, null),
            ToolSpan(5, 4, "nested", 3 * Second, 4 * Second, 0, null),
            Span(6, 7, "other", "external", Second, 8 * Second, 0, null),
            Span(7, 6, "other", "external", Second, 8 * Second, 0, null),
            ToolSpan(8, 6, "orphan", 5 * Second, 6 * Second, 0, null),
        };

        var result = Project(spans);
        var nodes = result.Tree.ToDictionary(node => node.Key);

        Assert.Equal("resumed-tools:segment:" + Id(2), nodes["tool:" + Id(4)].ParentKey);
        Assert.Equal("tool:" + Id(4), nodes["tool:" + Id(5)].ParentKey);
        Assert.Equal("unassigned:" + Id(1), nodes["tool:" + Id(8)].ParentKey);
        Assert.True(result.HasUnassignedSpans);
    }

    [Fact]
    public void Project_LargeToolDetail_StopsAtContentBudget()
    {
        var spans = new List<ExecutionTraceSpan>
        {
            Root(),
            Segment(2, 1, 1, Second, 30 * Second, "in_process", "Maf"),
            StepSpan(3, 2, 1, 2 * Second, 29 * Second),
        };
        for (var index = 0; index < 20; index++)
        {
            spans.Add(
                ToolSpan(
                    4 + index,
                    3,
                    "tool-" + index.ToString(CultureInfo.InvariantCulture),
                    (3 + index) * Second,
                    (4 + index) * Second,
                    0,
                    null,
                    Tag(AgwTelemetry.Attributes.ToolCallId, "call-" + index.ToString(CultureInfo.InvariantCulture)),
                    Tag(AgwTelemetry.Attributes.ToolOutcome, "no_result")
                )
            );
        }

        var result = Project(spans, "step:" + Id(3), maxContentBytes: 1_024, maxTreeNodes: 3);

        var detail = Assert.IsType<ExecutionTraceNodeDetail>(result.Detail);
        Assert.True(detail.Truncated);
        Assert.InRange(detail.ToolCalls.Count, 1, 3);
        Assert.InRange(
            JsonSerializer.SerializeToUtf8Bytes(detail, new JsonSerializerOptions(JsonSerializerDefaults.Web)).Length,
            1,
            1_024
        );
        Assert.True(result.Tree.Count < spans.Count);
        Assert.True(result.TreeTruncated);
    }

    private static ExecutionTraceProjectionResult Project(
        IEnumerable<ExecutionTraceSpan> spans,
        string? detailKey = null,
        int maxTreeNodes = 200,
        int maxContentBytes = 64 * 1024
    ) => ExecutionTraceProjection.Project(spans.ToArray(), Id(1), maxTreeNodes, maxContentBytes, detailKey);

    private static ExecutionTraceSpan Root() =>
        Span(1, null, AgwTelemetry.TurnSpanName, AgwTelemetry.ExecutionSourceName, 0, 30 * Second, 0, null);

    private static ExecutionTraceSpan Finish(int spanId, int parentId, long start, long end) =>
        Span(spanId, parentId, AgwTelemetry.TurnFinishSpanName, AgwTelemetry.ExecutionSourceName, start, end, 0, null);

    private static ExecutionTraceSpan Segment(
        int id,
        int parentId,
        int index,
        long start,
        long end,
        string provider,
        string? engine,
        params (string Key, object? Value)[] extra
    )
    {
        var attributes = new List<(string Key, object? Value)>
        {
            Tag(AgwTelemetry.Attributes.SegmentIndex, index),
            Tag(AgwTelemetry.Attributes.ExecutionProvider, provider),
            Tag(AgwTelemetry.Attributes.OperationName, "invoke_agent"),
        };
        if (engine != null)
            attributes.Add(Tag(AgwTelemetry.Attributes.AgentEngine, engine));
        attributes.AddRange(extra);
        return Span(
            id,
            parentId,
            "invoke_agent Agent",
            AgwTelemetry.ExecutionSourceName,
            start,
            end,
            0,
            null,
            attributes.ToArray()
        );
    }

    private static ExecutionTraceSpan StepSpan(
        int id,
        int parentId,
        int index,
        long start,
        long end,
        bool resumed = false,
        params (string Key, object? Value)[] extra
    )
    {
        var attributes = new List<(string Key, object? Value)> { Tag(AgwTelemetry.Attributes.StepIndex, index) };
        if (resumed)
            attributes.Add(Tag(AgwTelemetry.Attributes.StepResumed, true));
        attributes.AddRange(extra);
        return Span(
            id,
            parentId,
            "step " + index.ToString(CultureInfo.InvariantCulture),
            AgwTelemetry.ExecutionSourceName,
            start,
            end,
            0,
            null,
            attributes.ToArray()
        );
    }

    private static ExecutionTraceSpan Chat(int id, int parentId, long start, long end) =>
        Span(
            id,
            parentId,
            "chat test-model",
            AgwTelemetry.GenAISourceName,
            start,
            end,
            0,
            null,
            Tag(AgwTelemetry.Attributes.OperationName, "chat")
        );

    private static ExecutionTraceSpan ToolSpan(
        int id,
        int parentId,
        string name,
        long start,
        long end,
        int statusCode,
        string? statusDescription,
        params (string Key, object? Value)[] attributes
    )
    {
        var toolAttributes = new List<(string Key, object? Value)>
        {
            Tag(AgwTelemetry.Attributes.OperationName, "execute_tool"),
            Tag(AgwTelemetry.Attributes.ToolName, name),
        };
        toolAttributes.AddRange(attributes);
        return Span(
            id,
            parentId,
            "execute_tool " + name,
            AgwTelemetry.ExecutionSourceName,
            start,
            end,
            statusCode,
            statusDescription,
            toolAttributes.ToArray()
        );
    }

    private static ExecutionTraceSpan Node(
        int id,
        int parentId,
        string nodeId,
        string nodeName,
        int activationIndex,
        long start,
        long end
    ) =>
        Span(
            id,
            parentId,
            "invoke_agent " + nodeName,
            "Agw.Agentflow.Execution.Persistence",
            start,
            end,
            0,
            null,
            Tag(AgwTelemetry.Attributes.AgentflowId, "flow-1"),
            Tag(AgwTelemetry.Attributes.NodeId, nodeId),
            Tag(AgwTelemetry.Attributes.NodeName, nodeName),
            Tag(AgwTelemetry.Attributes.NodeKind, "Agent"),
            Tag(AgwTelemetry.Attributes.AgentEngine, "Maf"),
            Tag(AgwTelemetry.Attributes.NodeActivationIndex, activationIndex)
        );

    private static ExecutionTraceSpan Span(
        int id,
        int? parentId,
        string name,
        string scope,
        long start,
        long end,
        int statusCode,
        string? statusDescription,
        params (string Key, object? Value)[] attributes
    ) =>
        new(
            TraceId,
            Id(id),
            parentId.HasValue ? Id(parentId.Value) : null,
            name,
            scope,
            start,
            end,
            statusCode,
            statusDescription,
            attributes.ToDictionary(
                attribute => attribute.Key,
                attribute =>
                    JsonSerializer.SerializeToElement(attribute.Value, attribute.Value?.GetType() ?? typeof(object)),
                StringComparer.Ordinal
            )
        );

    private static (string Key, object? Value) Tag(string key, object? value) => (key, value);

    private static string Id(int id) => id.ToString("x16", CultureInfo.InvariantCulture);

    private static string[] MessageRoles(ExecutionTraceContent content)
    {
        using var document = JsonDocument.Parse(content.Value!);
        return document
            .RootElement.EnumerateArray()
            .Select(message => message.GetProperty("role").GetString()!)
            .ToArray();
    }

    private static string? ResponseText(ExecutionTraceContent content)
    {
        using var document = JsonDocument.Parse(content.Value!);
        return document.RootElement[0].GetProperty("parts")[0].GetProperty("content").GetString();
    }
}
