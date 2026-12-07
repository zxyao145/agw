import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { HubConnectionBuilder, HttpTransportType, LogLevel } from "@microsoft/signalr";
import WebSocket, { type RawData } from "ws";
import { expect, type Page } from "@playwright/test";

import {
  agentflowTest,
  createFlow,
  graphEdge,
  publishFlow,
  sequentialDefinition,
  type AgentflowDefinition,
} from "./agentflow-editor-fixture";
import { readApiResult, standaloneHostTest as test } from "./standalone-host";

const a2aServerProject = resolve(
  __dirname,
  "../../../../tests/Agw.A2A.TestServer/Agw.A2A.TestServer.csproj",
);
const postgresConfigPath = resolve(
  __dirname,
  "../../../../.scratch/agentflow-distributed-postgres.json",
);

agentflowTest(
  "Chat saves node mode and permission choices before the first turn",
  async ({ page, standaloneHost, requestToken }) => {
    const { origin, root } = standaloneHost;
    const project = await readApiResult<{ id: string; name: string }>(
      await page.request.post(`${origin}/api/projects`, {
        headers: { "X-CSRF-TOKEN": requestToken },
        data: { name: "Node settings project", workspace: root },
      }),
    );
    const agent = await readApiResult<{ id: string }>(
      await page.request.post(`${origin}/api/agents`, {
        headers: { "X-CSRF-TOKEN": requestToken },
        data: {
          displayName: "Claude node settings",
          name: "claude-node-settings",
          description: "Agent for the pre-turn node settings e2e.",
          systemPrompt: "No model execution is required by this test.",
          modelProviderId: null,
          tools: [{ kind: "toolBlock", definition: { name: "mode", options: {} } }],
          type: 1,
          externalAgentKind: 1,
        },
      }),
    );
    const flow = await createFlow(
      page,
      origin,
      requestToken,
      "Node settings flow",
      sequentialDefinition(agent.id),
    );
    await readApiResult(
      await page.request.put(`${origin}/api/agentflows/enabled`, {
        headers: { "X-CSRF-TOKEN": requestToken },
        data: { agentflowId: flow.id, enable: true },
      }),
    );
    await publishFlow(page, origin, requestToken, flow.id, flow.latestRevision);
    await proxyExecutionHub(page, origin);

    const agentflowsResponse = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/agentflows",
    );
    await page.goto(`/chat/?projectId=${project.id}`);
    const agentflows = await readApiResult<{ id: string; name: string }[]>(
      await agentflowsResponse,
    );
    expect(agentflows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: flow.id, name: "Node settings flow" }),
      ]),
    );
    await expect(page.getByRole("combobox", { name: "Select project" })).toHaveText(project.name);
    const target = page.getByRole("combobox", { name: "Select target" });
    await target.click();
    const flowOption = page.getByRole("option", { name: "Node settings flow", exact: true });
    await expect(flowOption).toBeVisible();
    await flowOption.click();

    await expect(page.getByRole("button", { name: "Node permission modes" })).toBeVisible();
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByText("Node mode", { exact: true })).toBeVisible();
    const nodeMode = page.getByRole("menuitem").filter({ hasText: "Draft" });
    await expect(nodeMode).toContainText("Execute");
    await nodeMode.click();

    await page.getByRole("button", { name: "Add", exact: true }).click();
    const plannedNodeMode = page.getByRole("menuitem").filter({ hasText: "Draft" });
    await expect(plannedNodeMode).toContainText("Plan");
    await expect(plannedNodeMode).toContainText("Next execution");
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Node permission modes" }).click();
    await expect(page.getByText("Node permissions", { exact: true })).toBeVisible();
    const alwaysAsk = page.getByRole("menuitemradio", { name: "Always ask", exact: true });
    await expect(alwaysAsk).toBeEnabled();
    await alwaysAsk.click();

    await page.getByRole("button", { name: "Node permission modes" }).click();
    await expect(
      page.getByRole("menuitemradio", { name: "Always ask", exact: true }),
    ).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await expect(page.locator('textarea[role="combobox"]')).toHaveValue("");
    await expect(page.getByRole("button", { name: "Stop execution" })).toHaveCount(0);
  },
);

agentflowTest(
  "Chat shows the right sidebar after the first Agentflow message",
  async ({ page, standaloneHost, requestToken, agentIds }, testInfo) => {
    agentflowTest.skip(
      testInfo.project.name === "mobile-chromium",
      "The sidebar needs a wide chat area.",
    );
    await page.setViewportSize({ width: 1728, height: 900 });
    const { origin, root } = standaloneHost;
    const project = await readApiResult<{ id: string }>(
      await page.request.post(`${origin}/api/projects`, {
        headers: { "X-CSRF-TOKEN": requestToken },
        data: { name: "Sidebar project", workspace: root },
      }),
    );
    const definition = sequentialDefinition(agentIds[0]!);
    const humanPrompt = "Continue to the agent?";
    definition.nodes.splice(1, 0, {
      nodeId: "approval",
      kind: "humanGate",
      name: "Approval",
      routingStrategy: "choice",
      position: { x: 240, y: 80 },
      humanPrompt,
      choices: [{ choiceId: "continue", label: "Continue" }],
      allowResponseText: false,
    });
    definition.edges.splice(0, 1, graphEdge("to-approval", "input", "approval"), {
      ...graphEdge("to-draft", "approval", "draft"),
      choiceId: "continue",
    });
    const flow = await createFlow(page, origin, requestToken, "Sidebar flow", definition);
    await publishFlow(page, origin, requestToken, flow.id, flow.latestRevision);
    await proxyExecutionHub(page, origin);

    const agentflowsResponse = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/agentflows" && response.ok(),
    );
    await page.goto(`/chat/?projectId=${project.id}`);
    await agentflowsResponse;
    const target = page.getByRole("combobox", { name: "Select target" });
    await expect(target).not.toHaveAttribute("data-list-empty", "");
    await target.click();
    const flowOption = page.getByRole("option", { name: flow.name, exact: true });
    await expect(flowOption).toBeVisible();
    await flowOption.click();
    await expect(target).toContainText(flow.name);
    const sidebar = page.getByLabel("Current conversation details");
    await expect(sidebar).toHaveCount(0);

    const prompt = "Show the conversation sidebar";
    await page.locator('textarea[role="combobox"]').fill(prompt);
    await expect(sidebar).toHaveCount(0);
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText(prompt, { exact: true })).toBeVisible();
    await expect(sidebar).toBeVisible();
    await expect(sidebar.getByText("Token usage", { exact: true })).toBeVisible();
    await expect(sidebar.getByLabel("Agentflow nodes")).toBeVisible();
    await expect(page.getByText(humanPrompt, { exact: true })).toBeVisible();
  },
);

test("Agentflow replies to a live A2A question through the chat composer", async ({
  page,
  standaloneHost,
}) => {
  test.setTimeout(180_000);
  await runA2AReplyScenario(page, standaloneHost);
});

const distributedAgentflowTest = test.extend<{
  testDatabase: { connectionString: string };
  standaloneServerArgs: string[];
}>({
  testDatabase: async ({ browserName: _browserName }, use) => {
    const config = JSON.parse(await readFile(postgresConfigPath, "utf8")) as {
      maintenanceUri?: string;
    };
    if (!config.maintenanceUri) throw new Error("The PostgreSQL maintenance URI is required.");
    const maintenanceUrl = new URL(config.maintenanceUri);
    if (
      (maintenanceUrl.protocol !== "postgres:" && maintenanceUrl.protocol !== "postgresql:") ||
      !maintenanceUrl.hostname ||
      !maintenanceUrl.username ||
      maintenanceUrl.password ||
      maintenanceUrl.search
    ) {
      throw new Error(
        "The PostgreSQL maintenance URI must use a host, user, and database without a password or query.",
      );
    }
    const maintenanceDatabase = decodeURIComponent(maintenanceUrl.pathname.slice(1));
    if (!maintenanceDatabase) throw new Error("The PostgreSQL maintenance database is required.");
    const databaseName = `agw_reply_${randomUUID().replaceAll("-", "")}`;
    const connectionArgs = [
      "--no-password",
      "--host",
      maintenanceUrl.hostname,
      "--port",
      maintenanceUrl.port || "5432",
      "--username",
      decodeURIComponent(maintenanceUrl.username),
    ];
    await runPostgresCommand("createdb", [
      ...connectionArgs,
      "--maintenance-db",
      maintenanceDatabase,
      databaseName,
    ]);
    try {
      await use({
        connectionString: `Host=${maintenanceUrl.hostname};Port=${maintenanceUrl.port || "5432"};Database=${databaseName};Username=${decodeURIComponent(maintenanceUrl.username)};Pooling=false`,
      });
    } finally {
      await runPostgresCommand("dropdb", [
        ...connectionArgs,
        "--maintenance-db",
        maintenanceDatabase,
        "--if-exists",
        databaseName,
      ]);
    }
  },
  standaloneServerArgs: async ({ testDatabase }, use) => {
    await use([
      "--Database:Provider=postgres",
      `--Database:ConnectionString=${testDatabase.connectionString}`,
      "--DistributedLock:Provider=postgres",
      "--Execution:Provider=Distributed",
      "--Execution:Distributed:EventStream:Provider=Postgres",
    ]);
  },
});

const a2aBackedTest = test.extend<{
  a2aAgentServer: Awaited<ReturnType<typeof startA2AAgentServer>>;
}>({
  a2aAgentServer: async ({ browserName: _browserName }, use) => {
    const server = await startA2AAgentServer();
    try {
      await use(server);
    } finally {
      await server.close();
    }
  },
});

test.describe("Distributed Agentflow replies", () => {
  test.skip(
    !existsSync(postgresConfigPath),
    "Add the ignored local PostgreSQL config to enable this test.",
  );

  distributedAgentflowTest(
    "reloads and replies to a live A2A question",
    async ({ page, standaloneHost }) => {
      distributedAgentflowTest.setTimeout(180_000);
      await runA2AReplyScenario(page, standaloneHost);
    },
  );
});

test("ordinary A2A agent replies to a live question through the chat composer", async ({
  page,
  standaloneHost,
}) => {
  test.setTimeout(180_000);
  await runA2AReplyScenario(page, standaloneHost, "agent");
});

test("ordinary A2A agent can be stopped while waiting for a reply", async ({
  page,
  standaloneHost,
}) => {
  test.setTimeout(180_000);
  await runA2AReplyScenario(page, standaloneHost, "agent", "stop");
});

async function runNestedHumanGateScenario({
  page,
  standaloneHost,
  a2aAgentServer,
}: {
  page: Page;
  standaloneHost: { root: string; origin: string };
  a2aAgentServer: Awaited<ReturnType<typeof startA2AAgentServer>>;
}) {
  a2aBackedTest.setTimeout(180_000);
  const { origin, root } = standaloneHost;
  const { requestToken } = await readApiResult<{ requestToken: string }>(
    await page.request.get(`${origin}/api/auth/antiforgery`),
  );
  const headers = { "X-CSRF-TOKEN": requestToken };
  const project = await readApiResult<{ id: string }>(
    await page.request.post(`${origin}/api/projects`, {
      headers,
      data: { name: "Nested gate project", workspace: root },
    }),
  );
  const agent = await readApiResult<{ id: string }>(
    await page.request.post(`${origin}/api/agents`, {
      headers,
      data: {
        displayName: "Nested reviewer",
        name: "nested-reviewer",
        description: "A scripted A2A agent for the nested HumanGate browser test.",
        systemPrompt: "Complete the review before the HumanGate.",
        modelProviderId: null,
        type: 1,
        externalAgentKind: 4,
        a2aEndpoint: { cardUrl: a2aAgentServer.cardUrl, credentials: [] },
      },
    }),
  );
  const childDefinition: AgentflowDefinition = {
    nodes: [
      {
        nodeId: "input",
        kind: "input",
        name: "Input",
        routingStrategy: "direct",
        position: { x: 80, y: 80 },
      },
      {
        nodeId: "review",
        kind: "agent",
        name: "Nested reviewer",
        routingStrategy: "direct",
        position: { x: 320, y: 80 },
        relateId: agent.id,
        instructions: null,
      },
      {
        nodeId: "approval",
        kind: "humanGate",
        name: "Nested approval",
        routingStrategy: "choice",
        position: { x: 400, y: 80 },
        humanPrompt: "Approve the nested action?",
        choices: [{ choiceId: "approve", label: "Approve nested work" }],
        allowResponseText: true,
      },
      {
        nodeId: "output",
        kind: "output",
        name: "Output",
        routingStrategy: "direct",
        position: { x: 720, y: 80 },
        enableSummary: false,
        instructions: null,
        summaryModelProviderId: null,
      },
    ],
    edges: [
      graphEdge("to-review", "input", "review"),
      graphEdge("to-approval", "review", "approval"),
      { ...graphEdge("to-output", "approval", "output"), choiceId: "approve" },
    ],
  };
  const child = await createFlow(page, origin, requestToken, "Nested gate child", childDefinition);
  await publishFlow(page, origin, requestToken, child.id, child.latestRevision);
  const parentDefinition: AgentflowDefinition = {
    nodes: [
      {
        nodeId: "input",
        kind: "input",
        name: "Input",
        routingStrategy: "direct",
        position: { x: 80, y: 80 },
      },
      {
        nodeId: "nested",
        kind: "workflowAsAgent",
        name: "Nested workflow",
        routingStrategy: "direct",
        position: { x: 400, y: 80 },
        relateId: child.id,
        instructions: null,
      },
      {
        nodeId: "output",
        kind: "output",
        name: "Output",
        routingStrategy: "direct",
        position: { x: 720, y: 80 },
        enableSummary: false,
        instructions: null,
        summaryModelProviderId: null,
      },
    ],
    edges: [graphEdge("to-nested", "input", "nested"), graphEdge("to-output", "nested", "output")],
  };
  const parent = await createFlow(
    page,
    origin,
    requestToken,
    "Nested gate parent",
    parentDefinition,
  );
  await publishFlow(page, origin, requestToken, parent.id, parent.latestRevision);
  const { token } = await readApiResult<{ token: string }>(
    await page.request.post(`${origin}/api/auth/tokens`, {
      headers,
      data: { name: "nested-human-gate-e2e" },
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
  let gateRequest: { interactionId: string; nodePath: string; kind: string } | undefined;
  let finishedStatus: string | undefined;
  hub.on("ReceiveMessage", (message: { additionalProperties?: Record<string, unknown> }) => {
    const event = message.additionalProperties;
    const interaction = event?.interaction as
      | { kind?: unknown; interactionId?: unknown; source?: { nodePath?: unknown } }
      | undefined;
    if (
      event?.type === "interaction-request" &&
      typeof interaction?.interactionId === "string" &&
      typeof interaction.source?.nodePath === "string"
    ) {
      gateRequest = {
        interactionId: interaction.interactionId,
        nodePath: interaction.source.nodePath,
        kind: typeof interaction.kind === "string" ? interaction.kind : "",
      };
    }
    if (event?.type === "agw-turn-finished" && event.turnId === turnId) {
      finishedStatus = typeof event.status === "string" ? event.status : undefined;
    }
  });
  await proxyExecutionHub(page, origin);
  try {
    await hub.start();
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
      agentId: parent.id,
      agentType: 1,
      stream: true,
      input: {
        messageId: randomUUID(),
        contents: [{ type: "TextContent", content: "Complete for nested gate." }],
      },
    });
    await expect
      .poll(() => gateRequest, { timeout: 30_000 })
      .toMatchObject({
        kind: "workflow-gate",
        nodePath: "nested/approval",
      });
    await page.goto(`/chat/?projectId=${project.id}&conversationId=${conversationId}`);
    await expect(page.getByText("Nested approval", { exact: true })).toBeVisible();
    await expect(page.getByText("Approve the nested action?", { exact: true })).toBeVisible();
    await page.getByRole("textbox", { name: "Response" }).fill("Proceed with the nested action.");
    await page.getByRole("button", { name: "Approve nested work", exact: true }).click();
    await expect.poll(() => finishedStatus, { timeout: 30_000 }).toBe("completed");
  } finally {
    await hub.stop();
  }
}

a2aBackedTest(
  "nested HumanGate renders and resumes from the browser chat",
  runNestedHumanGateScenario,
);

async function runA2AReplyScenario(
  page: Page,
  standaloneHost: { root: string; origin: string },
  executionTarget: "agent" | "agentflow" = "agentflow",
  action: "reply" | "stop" = "reply",
) {
  const agentServer = await startA2AAgentServer();
  try {
    const { origin, root } = standaloneHost;
    const { requestToken } = await readApiResult<{ requestToken: string }>(
      await page.request.get(`${origin}/api/auth/antiforgery`),
    );
    const headers = { "X-CSRF-TOKEN": requestToken };
    const project = await readApiResult<{ id: string }>(
      await page.request.post(`${origin}/api/projects`, {
        headers,
        data: { name: "A2A reply project", workspace: root },
      }),
    );
    const agent = await readApiResult<{ id: string }>(
      await page.request.post(`${origin}/api/agents`, {
        headers,
        data: {
          displayName: "City responder",
          name: "city-responder",
          description: "A scripted A2A agent for browser interaction coverage.",
          systemPrompt: "Continue after receiving the requested reply.",
          modelProviderId: null,
          type: 1,
          externalAgentKind: 4,
          a2aEndpoint: { cardUrl: agentServer.cardUrl, credentials: [] },
        },
      }),
    );
    let executionAgentId = agent.id;
    let executionAgentType = 0;
    if (executionTarget === "agentflow") {
      const definition = sequentialDefinition(agent.id);
      definition.nodes[1]!.name = "City responder";
      const flow = await createFlow(page, origin, requestToken, "A2A reply flow", definition);
      await publishFlow(page, origin, requestToken, flow.id, flow.latestRevision);
      executionAgentId = flow.id;
      executionAgentType = 1;
    }
    const { token } = await readApiResult<{ token: string }>(
      await page.request.post(`${origin}/api/auth/tokens`, {
        headers,
        data: { name: "agentflow-a2a-reply-e2e" },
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
    let replyRequested = false;
    let finishedStatus: string | undefined;
    hub.on("ReceiveMessage", (message: { additionalProperties?: Record<string, unknown> }) => {
      const event = message.additionalProperties;
      if (event?.type === "interaction-request") replyRequested = true;
      if (event?.type === "agw-turn-finished" && event.turnId === turnId) {
        finishedStatus = typeof event.status === "string" ? event.status : undefined;
      }
    });
    const hubRelay = await proxyExecutionHub(page, origin);
    try {
      await hub.start();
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
        agentId: executionAgentId,
        agentType: executionAgentType,
        stream: true,
        input: {
          messageId: randomUUID(),
          contents: [{ type: "TextContent", content: "Ask the remote agent for its question." }],
        },
      });
      await expect.poll(() => replyRequested, { timeout: 30_000 }).toBe(true);

      await page.goto(`/chat/?projectId=${project.id}&conversationId=${conversationId}`);
      await expect.poll(() => hubRelay.opened, { timeout: 10_000 }).toBeGreaterThan(0);
      const composer = page.locator('textarea[role="combobox"]');
      await expect(page.getByLabel("Message awaiting your reply")).toContainText("Which city?");
      await expect(page.getByRole("button", { name: "Reply City responder" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Stop execution" })).toBeVisible();
      if (action === "stop") {
        await page.getByRole("button", { name: "Stop execution" }).click();
        await expect.poll(() => finishedStatus, { timeout: 30_000 }).toBe("interrupted");
        await expect(page.getByLabel("Message awaiting your reply")).toHaveCount(0);
        await expect(page.getByText(/Reply received:/)).toHaveCount(0);
        return;
      }

      const previousConnections = hubRelay.opened;
      await page.reload();
      await expect
        .poll(() => hubRelay.opened, { timeout: 10_000 })
        .toBeGreaterThan(previousConnections);
      await expect(page.getByLabel("Message awaiting your reply")).toContainText("Which city?");
      await expect(page.getByRole("button", { name: "Reply City responder" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Stop execution" })).toBeVisible();
      await composer.fill("Paris");
      await page.getByRole("button", { name: "Reply City responder" }).click();

      await expect(page.getByText("Reply received: Paris", { exact: true })).toBeVisible({
        timeout: 30_000,
      });
      await expect.poll(() => finishedStatus, { timeout: 30_000 }).toBe("completed");
    } finally {
      await hub.stop();
    }
  } finally {
    await agentServer.close();
  }
}

async function runPostgresCommand(command: string, args: string[]) {
  const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
  let output = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const [exitCode, signal] = await once(child, "close");
  if (exitCode !== 0) {
    throw new Error(`${command} failed (${signal ?? exitCode}).\n${output}`);
  }
}

async function startA2AAgentServer() {
  const port = await reservePort();
  const build = spawn("dotnet", ["build", a2aServerProject], { stdio: ["ignore", "pipe", "pipe"] });
  let buildOutput = "";
  build.stdout?.on("data", (chunk: Buffer) => {
    buildOutput += chunk.toString();
  });
  build.stderr?.on("data", (chunk: Buffer) => {
    buildOutput += chunk.toString();
  });
  await once(build, "spawn");
  const [buildExitCode] = await once(build, "exit");
  if (buildExitCode !== 0) throw new Error(`The scripted A2A server build failed.\n${buildOutput}`);
  const serverAssembly = resolve(
    __dirname,
    "../../../../tests/Agw.A2A.TestServer/bin/Debug/net10.0/Agw.A2A.TestServer.dll",
  );
  const child = spawn("dotnet", [serverAssembly, String(port)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  await once(child, "spawn");
  const origin = `http://127.0.0.1:${port}`;
  try {
    await expect
      .poll(
        async () => {
          if (child.exitCode !== null || child.signalCode !== null) {
            throw new Error(`The scripted A2A server stopped during startup.\n${output}`);
          }
          try {
            return (await fetch(`${origin}/agent/.well-known/agent-card.json`)).ok;
          } catch (error) {
            if (error instanceof TypeError) return false;
            throw error;
          }
        },
        { timeout: 90_000, message: "Scripted A2A server readiness" },
      )
      .toBe(true);
  } catch (error) {
    await stopProcess(child);
    throw error;
  }
  return {
    cardUrl: `${origin}/agent/.well-known/agent-card.json`,
    close: () => stopProcess(child),
  };
}

async function reservePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The test port is unavailable.");
  const closed = once(server, "close");
  server.close();
  await closed;
  return address.port;
}

async function stopProcess(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}

async function proxyExecutionHub(page: Page, origin: string) {
  const status = { opened: 0, httpStatuses: [] as number[], errorCodes: [] as string[] };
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
    upstream.on("unexpected-response", (_request, response) => {
      status.httpStatuses.push(response.statusCode ?? 0);
    });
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
    upstream.on("error", (error) => {
      const errorCode = "code" in error && typeof error.code === "string" ? error.code : error.name;
      status.errorCodes.push(errorCode);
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
