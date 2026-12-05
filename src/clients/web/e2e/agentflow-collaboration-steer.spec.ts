import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { HubConnectionBuilder, HttpTransportType, LogLevel } from "@microsoft/signalr";
import WebSocket, { type RawData } from "ws";
import { expect, type Page } from "@playwright/test";

import {
  createFlow,
  graphEdge,
  publishFlow,
  type AgentflowDefinition,
} from "./agentflow-editor-fixture";
import { readApiResult, standaloneHostTest as test } from "./standalone-host";

const SteerText = "Continue by checking the updated requirement.";
const TargetFinalText = "target final after steer";
const PlanRevisionText = "REVISION FEEDBACK: preserve the requested output format.";

test("Steer reaches a selected concurrent block member and preserves its output downstream", async ({
  page,
  standaloneHost,
}) => {
  test.setTimeout(60_000);
  const model = await startModelServer();
  let hubStarted = false;
  const { origin, root } = standaloneHost;
  const { requestToken } = await readApiResult<{ requestToken: string }>(
    await page.request.get(`${origin}/api/auth/antiforgery`),
  );
  const headers = { "X-CSRF-TOKEN": requestToken };
  const project = await readApiResult<{ id: string }>(
    await page.request.post(`${origin}/api/projects`, {
      headers,
      data: { name: "Concurrent Steer project", workspace: root },
    }),
  );
  const provider = await readApiResult<{ id: string }>(
    await page.request.post(`${origin}/api/providers`, {
      headers,
      data: {
        name: "Concurrent Steer provider",
        providerType: "OpenAIChatCompletions",
        endpoint: model.endpoint,
        authConfigs: [{ authType: "ApiKey", apiKey: "test-key", enable: true }],
      },
    }),
  );
  const createModelProvider = async (name: string) => {
    const { id: modelId } = await readApiResult<{ id: string }>(
      await page.request.post(`${origin}/api/models`, {
        headers,
        data: { name, maxContextWindowTokens: 8192, maxOutputTokens: 512 },
      }),
    );
    const { id: modelProviderId } = await readApiResult<{ id: string }>(
      await page.request.post(`${origin}/api/model-providers`, {
        headers,
        data: {
          providerId: provider.id,
          modelId,
          inputPrice: 0,
          outputPrice: 0,
          cacheRead: 0,
          cacheWrite: 0,
          rpsLimit: 0,
        },
      }),
    );
    return modelProviderId;
  };
  const createAgent = async (name: string, modelProviderId: string) =>
    readApiResult<{ id: string }>(
      await page.request.post(`${origin}/api/agents`, {
        headers,
        data: {
          name,
          displayName: name,
          description: "Agent for concurrent block Steer coverage.",
          systemPrompt: "Complete the assigned work.",
          type: 0,
          modelProviderId,
          tools: [],
        },
      }),
    );
  const targetAgent = await createAgent("Steer target", await createModelProvider("target-model"));
  const otherAgent = await createAgent("Other member", await createModelProvider("other-model"));
  const downstreamAgent = await createAgent(
    "Downstream verifier",
    await createModelProvider("downstream-model"),
  );
  const definition: AgentflowDefinition = {
    nodes: [
      {
        nodeId: "input",
        kind: "input",
        name: "Input",
        routingStrategy: "direct",
        position: { x: 80, y: 80 },
      },
      {
        nodeId: "team",
        kind: "concurrentBlock",
        name: "Team",
        routingStrategy: "direct",
        position: { x: 360, y: 80 },
        instructions: "Run both members.",
        members: [
          {
            memberId: "target",
            kind: "agent",
            relateId: targetAgent.id,
            name: "Steer target",
            instructions: null,
          },
          {
            memberId: "other",
            kind: "agent",
            relateId: otherAgent.id,
            name: "Other member",
            instructions: null,
          },
        ],
      },
      {
        nodeId: "downstream",
        kind: "agent",
        name: "Downstream verifier",
        routingStrategy: "direct",
        position: { x: 640, y: 80 },
        relateId: downstreamAgent.id,
        instructions: "Verify the target member's final response.",
      },
      {
        nodeId: "output",
        kind: "output",
        name: "Output",
        routingStrategy: "direct",
        position: { x: 920, y: 80 },
        enableSummary: false,
        summaryModelProviderId: null,
      },
    ],
    edges: [
      graphEdge("input-team", "input", "team"),
      graphEdge("team-downstream", "team", "downstream"),
      graphEdge("downstream-output", "downstream", "output"),
    ],
  };
  const flow = await createFlow(page, origin, requestToken, "Concurrent member Steer", definition);
  await publishFlow(page, origin, requestToken, flow.id, flow.latestRevision);

  const { token } = await readApiResult<{ token: string }>(
    await page.request.post(`${origin}/api/auth/tokens`, {
      headers,
      data: { name: "concurrent-member-steer-e2e" },
    }),
  );
  const conversationId = randomUUID();
  const turnId = randomUUID();
  const hub = new HubConnectionBuilder()
    .withUrl(`${origin}/api/hubs/exec`, {
      skipNegotiation: true,
      transport: HttpTransportType.WebSockets,
      accessTokenFactory: () => token,
    })
    .configureLogging(LogLevel.None)
    .build();
  let finishedStatus: string | undefined;
  hub.on("ReceiveMessage", (message: { additionalProperties?: Record<string, unknown> }) => {
    const event = message.additionalProperties;
    if (event?.type === "agw-turn-finished" && event.turnId === turnId) {
      finishedStatus = typeof event.status === "string" ? event.status : undefined;
    }
  });

  try {
    await hub.start();
    hubStarted = true;
    await hub.invoke("DispatchCommand", {
      type: "SettingCommand",
      projectId: project.id,
      conversationId,
      permissionMode: "fullAccess",
    });
    await hub.invoke("DispatchCommand", {
      type: "ExecCommand",
      turnId,
      conversationId,
      agentId: flow.id,
      agentType: 1,
      stream: true,
      input: {
        messageId: randomUUID(),
        contents: [{ type: "TextContent", content: "Start both team members." }],
      },
    });

    await model.waitForMembers();
    const hubRelay = await proxyExecutionHub(page, origin);
    await page.goto(`/chat/?projectId=${project.id}&conversationId=${conversationId}`);
    await expect.poll(() => hubRelay.opened, { timeout: 15_000 }).toBeGreaterThan(0);
    const targetSelector = page.getByRole("combobox", { name: "Steer target" });
    await expect(targetSelector).toBeVisible({ timeout: 30_000 });
    await targetSelector.click();
    const targetOption = page.getByRole("option").filter({ hasText: "Steer target" });
    await expect(targetOption).toHaveCount(1);
    await targetOption.click();
    await expect(targetSelector).toContainText("Steer target");

    const composer = page.locator('textarea[role="combobox"]');
    await composer.fill(SteerText);
    await page.getByRole("button", { name: "More send options" }).click();
    await page.getByRole("menuitemradio", { name: /Steer/ }).click();
    await page.getByRole("button", { name: "Steer running task" }).click();
    await expect(page.getByRole("region", { name: "Steering messages" })).toContainText(SteerText);
    model.releaseMembers();

    await expect.poll(() => finishedStatus, { timeout: 45_000 }).toBe("completed");
    const targetRequests = model.requests("target-model");
    expect(targetRequests).toHaveLength(2);
    expect(targetRequests[0]!.text).not.toContain(SteerText);
    expect(targetRequests[1]!.text).toContain(SteerText);
    expect(model.requests("other-model")).toHaveLength(1);
    expect(model.requests("other-model")[0]!.text).not.toContain(SteerText);
    expect(model.requests("downstream-model")).toHaveLength(1);
    expect(model.requests("downstream-model")[0]!.text).toContain(TargetFinalText);
    await expect(page.getByText(TargetFinalText, { exact: true }).first()).toBeVisible();
  } finally {
    model.releaseMembers();
    if (hubStarted) await hub.stop();
    await model.close();
  }
});

test("Magentic plan review can be revised and approved from the browser chat", async ({
  page,
  standaloneHost,
}) => {
  test.setTimeout(60_000);
  const model = await startModelServer();
  let hubStarted = false;
  const { origin, root } = standaloneHost;
  const { requestToken } = await readApiResult<{ requestToken: string }>(
    await page.request.get(`${origin}/api/auth/antiforgery`),
  );
  const headers = { "X-CSRF-TOKEN": requestToken };
  const project = await readApiResult<{ id: string }>(
    await page.request.post(`${origin}/api/projects`, {
      headers,
      data: { name: "Magentic review project", workspace: root },
    }),
  );
  const provider = await readApiResult<{ id: string }>(
    await page.request.post(`${origin}/api/providers`, {
      headers,
      data: {
        name: "Magentic review provider",
        providerType: "OpenAIChatCompletions",
        endpoint: model.endpoint,
        authConfigs: [{ authType: "ApiKey", apiKey: "test-key", enable: true }],
      },
    }),
  );
  const createModelProvider = async (name: string) => {
    const { id: modelId } = await readApiResult<{ id: string }>(
      await page.request.post(`${origin}/api/models`, {
        headers,
        data: { name, maxContextWindowTokens: 8192, maxOutputTokens: 512 },
      }),
    );
    const { id: modelProviderId } = await readApiResult<{ id: string }>(
      await page.request.post(`${origin}/api/model-providers`, {
        headers,
        data: {
          providerId: provider.id,
          modelId,
          inputPrice: 0,
          outputPrice: 0,
          cacheRead: 0,
          cacheWrite: 0,
          rpsLimit: 0,
        },
      }),
    );
    return modelProviderId;
  };
  const createAgent = async (name: string, modelProviderId: string) =>
    readApiResult<{ id: string }>(
      await page.request.post(`${origin}/api/agents`, {
        headers,
        data: {
          name,
          displayName: name,
          description: "Agent for Magentic plan review browser coverage.",
          systemPrompt: "Complete the assigned work.",
          type: 0,
          modelProviderId,
          tools: [],
        },
      }),
    );
  const managerModelProviderId = await createModelProvider("manager-model");
  const workerModelProviderId = await createModelProvider("worker-model");
  const workerA = await createAgent("Worker A", workerModelProviderId);
  const workerB = await createAgent("Worker B", workerModelProviderId);
  const definition: AgentflowDefinition = {
    nodes: [
      {
        nodeId: "input",
        kind: "input",
        name: "Input",
        routingStrategy: "direct",
        position: { x: 80, y: 80 },
      },
      {
        nodeId: "team",
        kind: "magenticBlock",
        name: "Team",
        routingStrategy: "direct",
        position: { x: 400, y: 80 },
        instructions: "Coordinate the team.",
        members: [
          {
            memberId: "worker-a",
            kind: "agent",
            relateId: workerA.id,
            name: "Worker A",
            instructions: null,
          },
          {
            memberId: "worker-b",
            kind: "agent",
            relateId: workerB.id,
            name: "Worker B",
            instructions: null,
          },
        ],
        maxRounds: 5,
        maxStalls: 2,
        maxResets: 2,
        requirePlanSignoff: true,
        managerModelProviderId,
        managerInstructions: "Coordinate the team.",
      },
      {
        nodeId: "output",
        kind: "output",
        name: "Output",
        routingStrategy: "direct",
        position: { x: 760, y: 80 },
        enableSummary: false,
        summaryModelProviderId: null,
      },
    ],
    edges: [graphEdge("input-team", "input", "team"), graphEdge("team-output", "team", "output")],
  };
  const flow = await createFlow(page, origin, requestToken, "Magentic browser review", definition);
  await publishFlow(page, origin, requestToken, flow.id, flow.latestRevision);

  const { token } = await readApiResult<{ token: string }>(
    await page.request.post(`${origin}/api/auth/tokens`, {
      headers,
      data: { name: "magentic-plan-review-e2e" },
    }),
  );
  const conversationId = randomUUID();
  const turnId = randomUUID();
  const hub = new HubConnectionBuilder()
    .withUrl(`${origin}/api/hubs/exec`, {
      skipNegotiation: true,
      transport: HttpTransportType.WebSockets,
      accessTokenFactory: () => token,
    })
    .configureLogging(LogLevel.None)
    .build();
  const reviews: {
    interactionId: string;
    prompt: string;
    inputPreview: string;
    source?: { nodePath?: string; toolName?: string };
  }[] = [];
  let finishedStatus: string | undefined;
  hub.on("ReceiveMessage", (message: { additionalProperties?: Record<string, unknown> }) => {
    const event = message.additionalProperties;
    const interaction = event?.interaction as
      | {
          interactionId?: unknown;
          kind?: unknown;
          prompt?: unknown;
          inputPreview?: unknown;
          source?: { nodePath?: unknown; toolName?: unknown };
        }
      | undefined;
    if (
      event?.type === "interaction-request" &&
      interaction?.kind === "workflow-gate" &&
      interaction.source?.toolName === "RequestPlanReview" &&
      typeof interaction.interactionId === "string" &&
      typeof interaction.prompt === "string" &&
      typeof interaction.inputPreview === "string"
    ) {
      reviews.push({
        interactionId: interaction.interactionId,
        prompt: interaction.prompt,
        inputPreview: interaction.inputPreview,
        source: {
          nodePath:
            typeof interaction.source.nodePath === "string"
              ? interaction.source.nodePath
              : undefined,
          toolName:
            typeof interaction.source.toolName === "string"
              ? interaction.source.toolName
              : undefined,
        },
      });
    }
    if (event?.type === "agw-turn-finished" && event.turnId === turnId) {
      finishedStatus = typeof event.status === "string" ? event.status : undefined;
    }
  });

  try {
    await hub.start();
    hubStarted = true;
    await hub.invoke("DispatchCommand", {
      type: "SettingCommand",
      projectId: project.id,
      conversationId,
      permissionMode: "fullAccess",
    });
    await hub.invoke("DispatchCommand", {
      type: "ExecCommand",
      turnId,
      conversationId,
      agentId: flow.id,
      agentType: 1,
      stream: true,
      input: {
        messageId: randomUUID(),
        contents: [{ type: "TextContent", content: "Complete the task after plan review." }],
      },
    });
    await expect.poll(() => reviews.length, { timeout: 30_000 }).toBe(1);
    expect(reviews[0]).toMatchObject({
      prompt: "Review the plan for Team.",
      inputPreview: "Initial plan",
      source: { nodePath: "team", toolName: "RequestPlanReview" },
    });
    expect(model.requests("worker-model")).toHaveLength(0);

    const hubRelay = await proxyExecutionHub(page, origin);
    await page.goto(`/chat/?projectId=${project.id}&conversationId=${conversationId}`);
    await expect.poll(() => hubRelay.opened, { timeout: 15_000 }).toBeGreaterThan(0);
    await expect(page.getByText("Review the plan for Team.", { exact: true })).toBeVisible();
    await expect(page.getByText("Initial plan", { exact: true })).toBeVisible();
    await page.getByRole("textbox", { name: "Response" }).fill(PlanRevisionText);
    await page.getByRole("button", { name: "Revise", exact: true }).click();

    await expect.poll(() => reviews.length, { timeout: 30_000 }).toBe(2);
    expect(reviews[1]).toMatchObject({ inputPreview: "Revised plan" });
    expect(model.requests("worker-model")).toHaveLength(0);
    await expect(page.getByText("Revised plan", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Approve", exact: true }).click();

    await expect.poll(() => finishedStatus, { timeout: 45_000 }).toBe("completed");
    expect(
      model.requests("manager-model").some((request) => request.text.includes(PlanRevisionText)),
    ).toBe(true);
    expect(model.requests("worker-model").length).toBeGreaterThan(0);
    await expect(page.getByText("work complete", { exact: true }).first()).toBeVisible();
  } finally {
    model.releaseMembers();
    if (hubStarted) await hub.stop();
    await model.close();
  }
});

type ModelRequest = {
  model?: string;
  messages?: { content?: string | { text?: string }[] | null }[];
  stream?: boolean;
  response_format?: { type?: string };
};

type RecordedModelRequest = { model: string; text: string };

async function startModelServer() {
  const targetStarted = deferred();
  const otherStarted = deferred();
  const releaseTarget = deferred();
  const releaseOther = deferred();
  const recorded: RecordedModelRequest[] = [];
  const server = createServer((request, response) => {
    void handleModelRequest(request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("The model fixture address is unavailable.");
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    requests: (model: string) => recorded.filter((request) => request.model === model),
    waitForMembers: () => Promise.all([targetStarted.promise, otherStarted.promise]),
    releaseMembers: () => {
      releaseTarget.resolve();
      releaseOther.resolve();
    },
    close: () => closeServer(server),
  };

  async function handleModelRequest(request: IncomingMessage, response: ServerResponse) {
    if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
      response.writeHead(404).end();
      return;
    }
    const body = JSON.parse(await readRequestBody(request)) as ModelRequest;
    const modelName = body.model;
    if (!modelName) throw new Error("The model request omitted its model name.");
    const text = requestText(body);
    const modelCalls = recorded.filter((call) => call.model === modelName).length;
    recorded.push({ model: modelName, text });

    let content: string;
    if (modelName === "target-model" && modelCalls === 0) {
      targetStarted.resolve();
      await releaseTarget.promise;
      content = "target initial response";
    } else if (modelName === "target-model") {
      content = text.includes(SteerText) ? TargetFinalText : "target final without steer";
    } else if (modelName === "other-model" && modelCalls === 0) {
      otherStarted.resolve();
      await releaseOther.promise;
      content = "other final response";
    } else if (modelName === "other-model") {
      content = "other final response";
    } else if (modelName === "downstream-model") {
      content = text.includes(TargetFinalText)
        ? "downstream saw target final"
        : "downstream missed target final";
    } else if (modelName === "manager-model") {
      const participantHasRun = recorded.some((call) => call.model === "worker-model");
      const isProgressRequest =
        text.includes("is_request_satisfied") ||
        body.response_format?.type === "json_object" ||
        body.response_format?.type === "json_schema";
      content = isProgressRequest
        ? progressResponse(participantHasRun)
        : text.includes(PlanRevisionText)
          ? "Revised plan"
          : "Initial plan";
    } else if (modelName === "worker-model") {
      content = "work complete";
    } else {
      throw new Error(`Unexpected model '${modelName}'.`);
    }

    const id = `${modelName}-${randomUUID()}`;
    if (body.stream) {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created: 1,
          model: modelName,
          choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }],
        })}\n\ndata: [DONE]\n\n`,
      );
      response.end();
      return;
    }

    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        id,
        object: "chat.completion",
        created: 1,
        model: modelName,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      }),
    );
  }
}

function progressResponse(participantHasRun: boolean) {
  return JSON.stringify({
    is_request_satisfied: {
      answer: participantHasRun,
      reason: "The participant work determines completion.",
    },
    is_in_loop: { answer: false, reason: "No loop was detected." },
    is_progress_being_made: { answer: true, reason: "The workflow is progressing." },
    next_speaker: { answer: "Worker A", reason: "Select the team worker." },
    instruction_or_question: {
      answer: "Perform the assigned work.",
      reason: "The task needs participant work.",
    },
  });
}

function requestText(request: ModelRequest) {
  return (request.messages ?? [])
    .map(({ content }) => {
      if (typeof content === "string") return content;
      if (Array.isArray(content)) return content.map((item) => item.text ?? "").join("\n");
      return "";
    })
    .join("\n");
}

async function readRequestBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function closeServer(server: ReturnType<typeof createServer>) {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

async function proxyExecutionHub(page: Page, origin: string) {
  const status = { opened: 0 };
  await page.routeWebSocket("**/api/hubs/exec", async (route) => {
    const source = new URL(route.url());
    const upstreamUrl = new URL(source.pathname + source.search, origin);
    upstreamUrl.protocol = upstreamUrl.protocol === "https:" ? "wss:" : "ws:";
    const cookies = await page.context().cookies(origin);
    const cookieHeader = cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
    const upstream = new WebSocket(upstreamUrl, route.protocols(), {
      origin,
      ...(cookieHeader ? { headers: { Cookie: cookieHeader } } : {}),
    });
    upstream.on("open", () => status.opened++);
    const pendingMessages: (string | Buffer)[] = [];
    route.onMessage((message) => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(message);
      else pendingMessages.push(message);
    });
    upstream.on("open", () => {
      for (const message of pendingMessages) upstream.send(message);
      pendingMessages.length = 0;
    });
    upstream.on("message", (message: RawData, isBinary: boolean) =>
      route.send(isBinary ? toBuffer(message) : toBuffer(message).toString("utf8")),
    );
    upstream.on("close", (code, reason) => {
      void route.close({ code, reason: reason.toString() });
    });
    upstream.on("error", () => {
      void route.close({ code: 1011, reason: "Upstream WebSocket failed." });
    });
    route.onClose((code, reason) => {
      if (upstream.readyState === WebSocket.OPEN) {
        if (code === undefined) upstream.close();
        else upstream.close(code, reason);
      } else {
        upstream.terminate();
      }
    });
  });
  return status;
}

function toBuffer(message: RawData): Buffer {
  if (Array.isArray(message)) return Buffer.concat(message);
  if (Buffer.isBuffer(message)) return message;
  return Buffer.from(new Uint8Array(message));
}
