import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HubConnectionBuilder, HttpTransportType, LogLevel } from "@microsoft/signalr";
import { expect, type APIRequestContext } from "@playwright/test";

import { executionTraceServices } from "./execution-trace-services";
import { readApiResult, standaloneHostTest as test } from "./standalone-host";

const { ollama, tempo, jaeger } = executionTraceServices;
const toolName = "diff";
const userMessage = `Call ${toolName} once with before=alpha and after=bravo. Report the result. /no_think`;

type TraceNode = {
  key: string;
  parentKey?: string | null;
  kind: string;
  label: string;
  detailKey?: string | null;
};
type TraceDetail = {
  summary: { turnId: string; projectId: string; conversationId: string; traceId: string };
  traceDataState: string;
  reason?: string | null;
  nodes: TraceNode[];
};
type Content = { recorded: boolean; value?: string | null };
type NodeDetail = {
  modelResponses: { input: { userMessages: Content }; response: Content }[];
  toolCalls: { name: string; status: string; arguments: Content; response: Content }[];
};

for (const { provider, capture, flow } of [
  { provider: "Database", capture: true, flow: false },
  { provider: "Database", capture: false, flow: false },
  { provider: "Database", capture: true, flow: true },
  { provider: "Tempo", capture: true, flow: false },
  { provider: "Jaeger", capture: true, flow: false },
] as const) {
  test.describe(`${provider}, capture=${capture}, agentflow=${flow}`, () => {
    test.skip(
      () => test.info().project.name !== "desktop-chromium",
      "The API is viewport-independent.",
    );
    test.skip(!ollama, "Configure Ollama in .scratch/execution-trace-services.json.");
    test.skip(
      provider === "Jaeger" && !jaeger,
      "Configure Jaeger in .scratch/execution-trace-services.json.",
    );
    test.setTimeout(150_000);
    const backend = provider === "Tempo" ? tempo : provider === "Jaeger" ? jaeger : undefined;
    test.use({
      standaloneServerArgs: [
        `--Traces:Provider=${provider}`,
        `--OpenTelemetry:CaptureMessageContent=${capture}`,
        ...(backend
          ? [
              `--Traces:${provider}:Endpoint=${backend.query}`,
              `--OpenTelemetry:OtlpEndpoint=${backend.grpc}`,
            ]
          : ["--OpenTelemetry:OtlpEndpoint="]),
      ],
    });

    test("reads spans from a completed Turn and uses the selected storage", async ({
      page,
      standaloneHost,
    }) => {
      const { origin, root } = standaloneHost;
      const client = page.request;
      const token = await createToken(client, origin);
      const headers = { Authorization: `Bearer ${token}` };
      const post = async <T>(path: string, data: unknown) =>
        readApiResult<T>(await client.post(origin + path, { headers, data }));
      const { id: projectId } = await post<{ id: string }>("/api/projects", {
        name: "Trace project",
        workspace: root,
      });
      const agentId = await createAgent(post);
      const targetId = flow
        ? await createAgentflow(client, origin, headers, post, agentId)
        : agentId;
      const conversationId = randomUUID();
      const turnId = randomUUID();
      await runTurn(origin, token, { projectId, conversationId, turnId, targetId, flow });

      const detail = await readTrace(client, origin, headers, turnId);
      expect(detail.summary).toMatchObject({ turnId, projectId, conversationId });
      expect(detail.summary.traceId).toMatch(/^[a-f0-9]{32}$/);
      assertTraceTree(detail.nodes, flow);
      await assertTraceContent(client, origin, headers, detail, capture);
      assertTraceStorage(root, detail.summary, provider, flow);
    });
  });
}

async function createToken(client: APIRequestContext, origin: string) {
  const { requestToken } = await readApiResult<{ requestToken: string }>(
    await client.get(`${origin}/api/auth/antiforgery`),
  );
  const { token } = await readApiResult<{ token: string }>(
    await client.post(`${origin}/api/auth/tokens`, {
      headers: { "X-CSRF-TOKEN": requestToken },
      data: { name: "execution-trace-e2e" },
    }),
  );
  return token;
}

type Post = <T>(path: string, data: unknown) => Promise<T>;

async function createAgent(post: Post) {
  if (!ollama) throw new Error("Ollama trace test settings are required.");
  const { id: providerId } = await post<{ id: string }>("/api/providers", {
    name: "Local Ollama",
    providerType: "OllamaNative",
    endpoint: ollama.endpoint,
    authConfigs: [],
  });
  const { id: modelId } = await post<{ id: string }>("/api/models", {
    name: ollama.model,
    maxContextWindowTokens: 8192,
    maxOutputTokens: 512,
  });
  const { id: modelProviderId } = await post<{ id: string }>("/api/model-providers", {
    providerId,
    modelId,
    inputPrice: 0,
    outputPrice: 0,
    cacheRead: 0,
    cacheWrite: 0,
    rpsLimit: 0,
  });
  const { id } = await post<{ id: string }>("/api/agents", {
    name: "trace-agent",
    displayName: "Trace agent",
    description: "Agent for execution trace tests",
    type: 0,
    modelProviderId,
    systemPrompt: `Use the ${toolName} tool to compare text. Call the tool before answering.`,
    tools: [{ kind: "tool", definition: { name: toolName, options: {} } }],
  });
  return id;
}

async function createAgentflow(
  client: APIRequestContext,
  origin: string,
  headers: Record<string, string>,
  post: Post,
  agentId: string,
) {
  const node = (nodeId: string, name: string, y: number) => ({
    kind: nodeId,
    nodeId,
    name,
    position: { x: 0, y },
    routingStrategy: "direct",
  });
  const edge = (sourceNodeId: string, targetNodeId: string) => ({
    edgeId: `${sourceNodeId}-${targetNodeId}`,
    sourceNodeId,
    targetNodeId,
    conditions: [],
  });
  const flow = await post<{ id: string; latestRevision: number; publishedRevision?: number }>(
    "/api/agentflows",
    {
      name: "Trace Agentflow",
      definition: {
        nodes: [
          node("input", "Input", 0),
          { ...node("agent", "Trace node", 100), relateId: agentId },
          { ...node("output", "Output", 200), enableSummary: false },
        ],
        edges: [edge("input", "agent"), edge("agent", "output")],
      },
    },
  );
  if (!flow.publishedRevision) {
    await readApiResult(
      await client.put(`${origin}/api/agentflows/published`, {
        headers,
        data: { agentflowId: flow.id, revision: flow.latestRevision },
      }),
    );
  }
  return flow.id;
}

async function runTurn(
  origin: string,
  token: string,
  turn: {
    projectId: string;
    conversationId: string;
    turnId: string;
    targetId: string;
    flow: boolean;
  },
) {
  const hub = new HubConnectionBuilder()
    .withUrl(`${origin}/api/hubs/exec`, {
      skipNegotiation: true,
      transport: HttpTransportType.WebSockets,
      accessTokenFactory: () => token,
    })
    .configureLogging(LogLevel.None)
    .build();
  let status: string | undefined;
  const calledTools: string[] = [];
  type Message = {
    additionalProperties?: Record<string, string>;
    contents: { type: string; additionalProperties?: { toolName?: string } }[];
  };
  hub.on("ReceiveMessage", (message: Message) => {
    const event = message.additionalProperties;
    if (event?.turnId !== turn.turnId) return;
    for (const part of message.contents) {
      if (part.type === "FunctionCallContent" && part.additionalProperties?.toolName)
        calledTools.push(part.additionalProperties.toolName);
    }
    if (event.type === "agw-turn-finished") status = event.status;
  });
  await hub.start();
  try {
    await hub.invoke("DispatchCommand", {
      type: "SettingCommand",
      projectId: turn.projectId,
      conversationId: turn.conversationId,
      permissionMode: "fullAccess",
    });
    await hub.invoke("DispatchCommand", {
      type: "ExecCommand",
      turnId: turn.turnId,
      conversationId: turn.conversationId,
      agentId: turn.targetId,
      agentType: turn.flow ? 1 : 0,
      stream: true,
      input: {
        messageId: randomUUID(),
        contents: [{ type: "TextContent", content: userMessage }],
      },
    });
    await expect.poll(() => status, { timeout: 90_000, message: "Turn completion" }).toBeDefined();
    expect(status).toBe("completed");
    expect(calledTools, "Tool calls received during the Turn").toContain(toolName);
  } finally {
    await hub.stop();
  }
}

async function readTrace(
  client: APIRequestContext,
  origin: string,
  headers: Record<string, string>,
  turnId: string,
) {
  const url = `${origin}/api/execution-traces/detail?turnId=${turnId}`;
  const read = async () => readApiResult<TraceDetail>(await client.get(url, { headers }));
  await expect
    .poll(
      async () => {
        const trace = await read();
        return {
          state: trace.traceDataState,
          reason: trace.reason,
          hasTool: trace.nodes.some((node) => node.label === toolName),
        };
      },
      { timeout: 30_000, message: "Complete trace with the executed tool" },
    )
    .toMatchObject({ state: "available", hasTool: true });
  return read();
}

function assertTraceTree(nodes: TraceNode[], flow: boolean) {
  const byKey = new Map(nodes.map((node) => [node.key, node]));
  const tool = nodes.find((node) => node.kind === "tool" && node.label === toolName);
  expect(tool).toBeDefined();
  const step = byKey.get(tool!.parentKey ?? "");
  expect(step?.kind).toBe("step");
  const parent = byKey.get(step!.parentKey ?? "");
  expect(parent?.kind).toBe(flow ? "node" : "segment");
  if (flow) expect(parent?.label).toContain("Trace node");
  for (const node of nodes) {
    if (node.parentKey) expect(byKey.has(node.parentKey)).toBe(true);
  }
}

async function assertTraceContent(
  client: APIRequestContext,
  origin: string,
  headers: Record<string, string>,
  detail: TraceDetail,
  capture: boolean,
) {
  const nodeDetails = await Promise.all(
    detail.nodes
      .flatMap(({ detailKey }) => (detailKey ? [detailKey] : []))
      .map(async (detailKey) => {
        const query = new URLSearchParams({ turnId: detail.summary.turnId, detailKey });
        return readApiResult<NodeDetail>(
          await client.get(`${origin}/api/execution-traces/node?${query}`, { headers }),
        );
      }),
  );
  const responses = nodeDetails.flatMap((node) => node.modelResponses);
  const calls = nodeDetails
    .flatMap((node) => node.toolCalls)
    .filter(({ name }) => name === toolName);
  expect(responses.length).toBeGreaterThan(0);
  expect(
    responses.every(
      ({ input, response }) =>
        input.userMessages.recorded === capture && response.recorded === capture,
    ),
  ).toBe(true);
  expect(calls.length).toBeGreaterThan(0);
  if (capture) {
    const inputs = responses.map(({ input }) => input.userMessages.value);
    expect(inputs).toContainEqual(expect.stringContaining(userMessage));
    expect(
      calls.some(
        (call) =>
          call.status === "succeeded" &&
          call.arguments.recorded &&
          call.response.value?.includes("+ bravo"),
      ),
    ).toBe(true);
  } else {
    expect(calls.every((call) => !call.arguments.recorded && !call.response.recorded)).toBe(true);
  }
}

function assertTraceStorage(
  root: string,
  { turnId, projectId, conversationId, traceId }: TraceDetail["summary"],
  provider: string,
  flow: boolean,
) {
  const database = new DatabaseSync(resolve(root, "agw.db"), { readOnly: true });
  try {
    const rows = database
      .prepare(
        `SELECT lower(turn_id) AS turnId, lower(project_id) AS projectId,
              lower(conversation_id) AS conversationId, trace_id AS traceId,
              span_id AS spanId, parent_span_id AS parentSpanId, name, source FROM trace`,
      )
      .all();
    if (provider !== "Database") {
      expect(rows).toHaveLength(0);
      return;
    }
    expect(rows.length).toBeGreaterThan(0);
    const byId = new Map(rows.map((row) => [row.spanId, row]));
    for (const row of rows) {
      expect(row).toMatchObject({ turnId, projectId, conversationId, traceId });
      if (row.parentSpanId) expect(byId.has(row.parentSpanId)).toBe(true);
    }
    const chats = rows.filter((row) => row.source === "Agw.GenAI");
    expect(chats.length).toBeGreaterThan(0);
    for (const chat of chats) expect(byId.get(chat.parentSpanId)?.name).toMatch(/^step /);
    expect(
      rows.some((row) => row.source === "Agw.Execution" && row.name === `execute_tool ${toolName}`),
    ).toBe(true);
    if (flow)
      expect(rows.some((row) => row.source === "Agw.Agentflow.Execution.Persistence")).toBe(true);
  } finally {
    database.close();
  }
}
