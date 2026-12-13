import assert from "node:assert/strict";
import test from "node:test";

import {
  buildTraceTree,
  buildExecutionTraceQuery,
  buildTraceDetailHref,
  buildTraceListHref,
  EMPTY_TRACE_FILTERS,
  findTraceNode,
  formatTraceDuration,
  formatTraceDateTime,
  getDefaultTraceNode,
  getPaginationMeta,
  getTraceCallNumbers,
  getTraceNodeAncestors,
  getTraceNodeDetailKey,
  getTraceReturnTo,
  getTraceStatusLabel,
  getTraceTargetLabel,
  groupTraceTreeRows,
  parseTraceListState,
  shortenTraceId,
} from "./trace-utils.ts";

test("buildExecutionTraceQuery uses Conversation UUID, target filters, UTC values, and pagination", () => {
  const query = buildExecutionTraceQuery({
    filters: {
      projectId: " project-id ",
      conversationId: " conversation-id ",
      targetType: "agentflow",
      agentflowId: " flow-id ",
      fromUtc: "2026-07-13T09:00:00.000Z",
      toUtc: "2026-07-13T10:00:00.000Z",
    },
    pageIndex: 2,
  });

  assert.deepEqual(query, {
    projectId: "project-id",
    conversationId: "conversation-id",
    targetType: "agentflow",
    agentflowId: "flow-id",
    fromUtc: "2026-07-13T09:00:00.000Z",
    toUtc: "2026-07-13T10:00:00.000Z",
    pageIndex: 2,
    pageSize: 20,
  });
});

test("buildExecutionTraceQuery omits filters that do not apply", () => {
  assert.deepEqual(
    buildExecutionTraceQuery({
      filters: { ...EMPTY_TRACE_FILTERS, agentflowId: "ignored" },
      pageIndex: 1,
    }),
    { pageIndex: 1, pageSize: 20 },
  );
});

test("parseTraceListState reads supported query values and normalizes invalid pagination", () => {
  assert.deepEqual(
    parseTraceListState(
      "?projectId=p&conversationId=c&targetType=agentflow&agentflowId=f&fromUtc=bad&pageIndex=0&pageSize=100",
    ),
    {
      filters: {
        projectId: "p",
        conversationId: "c",
        targetType: "agentflow",
        agentflowId: "f",
        fromUtc: "",
        toUtc: "",
      },
      pageIndex: 1,
    },
  );
});

test("buildTraceListHref preserves applied filters and pagination", () => {
  assert.equal(
    buildTraceListHref("/traces", {
      filters: {
        projectId: "project id",
        conversationId: "conversation-id",
        targetType: "agent",
        agentflowId: "hidden-flow",
        fromUtc: "2026-07-13T09:00:00.000Z",
        toUtc: "",
      },
      pageIndex: 3,
    }),
    "/traces?projectId=project+id&conversationId=conversation-id&targetType=agent&fromUtc=2026-07-13T09%3A00%3A00.000Z&pageIndex=3",
  );
});

test("trace detail routes use the fixed page and accept only trace list return targets", () => {
  assert.equal(
    buildTraceDetailHref("turn-id", "/dashboard?pageIndex=1&pageSize=10", "node key"),
    "/traces/detail?turnId=turn-id&returnTo=%2Fdashboard%3FpageIndex%3D1%26pageSize%3D10&node=node+key",
  );
  assert.equal(getTraceReturnTo("/dashboard/?pageIndex=2"), "/dashboard?pageIndex=2");
  assert.equal(getTraceReturnTo("/traces?targetType=agent"), "/traces?targetType=agent");
  assert.equal(getTraceReturnTo("https://example.test/traces"), "/traces");
  assert.equal(getTraceReturnTo("//example.test/traces"), "/traces");
  assert.equal(getTraceReturnTo("traces"), "/traces");
  assert.equal(getTraceReturnTo("/traces/detail?turnId=x"), "/traces");
});

test("getPaginationMeta covers empty, middle, and out-of-range pages", () => {
  assert.deepEqual(getPaginationMeta(0, 1, 20), {
    pageIndex: 1,
    start: 0,
    end: 0,
    totalPages: 1,
    canGoPrevious: false,
    canGoNext: false,
  });
  assert.deepEqual(getPaginationMeta(41, 2, 20), {
    pageIndex: 2,
    start: 21,
    end: 40,
    totalPages: 3,
    canGoPrevious: true,
    canGoNext: true,
  });
  assert.deepEqual(getPaginationMeta(15, 4, 10), {
    pageIndex: 2,
    start: 11,
    end: 15,
    totalPages: 2,
    canGoPrevious: true,
    canGoNext: false,
  });
});

test("trace summaries use local timestamps and Turn lifecycle duration", () => {
  const localTime = new Date(2026, 6, 13, 9, 0, 0);
  assert.equal(formatTraceDateTime(localTime.toISOString()), "2026-07-13 09:00:00");
  assert.equal(formatTraceDateTime("invalid"), "—");
  assert.equal(formatTraceDuration("2026-07-13T09:00:00Z"), "—");
  assert.equal(formatTraceDuration("2026-07-13T09:00:00Z", "2026-07-13T09:00:12.300Z"), "12.3 s");
});

test("trace labels keep the target type, ID, and lifecycle status visible", () => {
  assert.equal(
    getTraceTargetLabel("agentflow", "Review flow", "flow-id"),
    "Agentflow · Review flow",
  );
  assert.equal(getTraceTargetLabel("agent", null, "agent-id"), "Agent · agent-id");
  assert.equal(getTraceStatusLabel("interrupted"), "Interrupted");
  assert.equal(shortenTraceId("af93c210c621d8410099af93c210c210"), "af93…c210");
});

test("node selection chooses a real Step and resolves aliases", () => {
  const nodes = [
    { key: "superstep", kind: "superstep", label: "Superstep 1", detailKey: "superstep-detail" },
    { key: "step-1", kind: "step", label: "Step 1", parentKey: "superstep" },
    {
      key: "model",
      kind: "modelResponse",
      label: "Model response",
      parentKey: "step-1",
      detailKey: "step-detail",
      aliases: ["old-model"],
    },
  ];

  assert.equal(getDefaultTraceNode(nodes)?.key, "step-1");
  assert.equal(getTraceNodeDetailKey(nodes[1], nodes), "step-detail");
  assert.equal(getTraceNodeDetailKey(nodes[0], nodes), "superstep-detail");
  assert.equal(findTraceNode(nodes, "old-model")?.key, "model");
  assert.deepEqual(getTraceNodeAncestors(nodes, "model"), ["step-1", "superstep"]);
});

test("trace tree preserves parent groups and keeps broken or cyclic nodes reachable", () => {
  const tree = buildTraceTree([
    { key: "step", kind: "step", label: "Step 1" },
    { key: "input", kind: "modelInput", label: "Model input", parentKey: "step" },
    { key: "orphan", kind: "toolCall", label: "Recovered tool", parentKey: "missing" },
    { key: "cycle-a", kind: "step", label: "Step Cycle A", parentKey: "cycle-b" },
    { key: "cycle-b", kind: "step", label: "Step Cycle B", parentKey: "cycle-a" },
  ]);

  assert.deepEqual(
    tree.map((item) => item.node.key),
    ["step", "orphan", "cycle-a", "cycle-b"],
  );
  assert.deepEqual(
    tree[0].children.map((item) => item.node.key),
    ["input"],
  );
  assert.equal(getTraceNodeDetailKey(tree[2].node, [tree[2].node, tree[3].node]), undefined);
});

test("trace tree displays the only Segment's children at the top level", () => {
  const nodes = [
    { key: "segment", kind: "segment", label: "Segment 0", detailKey: "segment" },
    { key: "step", kind: "step", label: "Step 1", parentKey: "segment" },
    { key: "tool", kind: "toolCall", label: "Inspect order", parentKey: "step" },
    { key: "unassigned", kind: "unassigned", label: "Unassigned spans" },
  ];

  const tree = buildTraceTree(nodes);

  assert.deepEqual(tree, [
    { node: nodes[1], children: [{ node: nodes[2], children: [] }] },
    { node: nodes[3], children: [] },
  ]);
  assert.equal(findTraceNode(nodes, "segment"), nodes[0]);
  assert.equal(nodes[1].parentKey, "segment");
});

test("trace tree keeps same-numbered Steps in their own Segments", () => {
  const nodes = [
    { key: "segment-0", kind: "segment", label: "Segment 0" },
    { key: "step-a", kind: "step", label: "Step 1", parentKey: "segment-0" },
    { key: "segment-1", kind: "segment", label: "Segment 1" },
    { key: "step-b", kind: "step", label: "Step 1", parentKey: "segment-1" },
  ];

  assert.deepEqual(buildTraceTree(nodes), [
    { node: nodes[0], children: [{ node: nodes[1], children: [] }] },
    { node: nodes[2], children: [{ node: nodes[3], children: [] }] },
  ]);
});

test("call rows pair matching spans in tree order and keep same-name tools and partial calls", () => {
  const firstInput = { key: "model-input:one", kind: "model-input", label: "Model input" };
  const firstResponse = {
    key: "model-response:one",
    kind: "model-response",
    label: "Model response",
  };
  const secondInput = { key: "model-input:two", kind: "model-input", label: "Model input" };
  const secondResponse = {
    key: "model-response:two",
    kind: "model-response",
    label: "Model response",
  };
  const thirdResponse = {
    key: "model-response:three",
    kind: "model-response",
    label: "Model response",
  };
  const firstTool = { key: "tool:one", kind: "tool", label: "inspect_order" };
  const secondTool = { key: "tool:two", kind: "tool", label: "inspect_order" };
  const tree = buildTraceTree([
    firstInput,
    secondInput,
    firstResponse,
    secondResponse,
    firstTool,
    secondTool,
    thirdResponse,
  ]);

  assert.deepEqual(groupTraceTreeRows(tree), [
    { kind: "model-call", key: "one", input: firstInput, response: firstResponse },
    { kind: "model-call", key: "two", input: secondInput, response: secondResponse },
    { kind: "node", item: { node: firstTool, children: [] } },
    { kind: "node", item: { node: secondTool, children: [] } },
    { kind: "model-call", key: "three", response: thirdResponse },
  ]);

  assert.deepEqual(
    getTraceCallNumbers([
      { ...firstInput, detailKey: "step" },
      { ...firstResponse, detailKey: "step" },
      { ...secondInput, detailKey: "step", parentKey: firstTool.key },
      { ...secondResponse, detailKey: "step", parentKey: firstTool.key },
      { ...thirdResponse, detailKey: "another-step" },
    ]),
    new Map([
      [firstInput.key, 1],
      [firstResponse.key, 1],
      [secondInput.key, 2],
      [secondResponse.key, 2],
      [thirdResponse.key, 1],
    ]),
  );
});

test("without a Step, selection uses the first detail group and skips Segment wrappers", () => {
  const segment = { key: "segment", kind: "segment", label: "Segment 2", detailKey: "segment" };
  const tools = { key: "tools", kind: "tool-group", label: "Resumed tools", detailKey: "tools" };
  const node = { key: "node", kind: "node", label: "Step routing", detailKey: "node" };

  assert.equal(getDefaultTraceNode([segment, tools, node]), tools);
  assert.equal(getDefaultTraceNode([segment, node]), node);
  assert.equal(getDefaultTraceNode([segment]), undefined);
});
