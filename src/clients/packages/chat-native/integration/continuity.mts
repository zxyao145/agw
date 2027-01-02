import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { userInfo } from "node:os";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createBearerApiClient, type components } from "@agw/api";
import { buildWorkflowGateResponse } from "@agw/chat-core";
import { ChatHttpClient, ExecutionSessionManager } from "@agw/chat-runtime";
import { createProjectFilesService, getConversationActivity } from "@agw/projects-core";
import { NativeConversation, readRecent } from "../src/native-conversation";

const repo = resolve(import.meta.dirname, "../../../../..");
const assembly = resolve(
  process.argv.slice(2).find((arg) => !arg.startsWith("--")) ??
    resolve(repo, "src/server/Agw.Standalone.Host/bin/Debug/net10.0/agw-server.dll"),
);
assert.ok(existsSync(assembly), "Build Agw.Standalone.Host or pass its DLL path.");
const scratch = resolve(repo, ".scratch");
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(resolve(scratch, "mobile-continuity-"));
const descriptor = resolve(root, "data/runtime/server.json");
const distributed = process.argv.includes("--distributed");
const pg = resolve(root, "pg");
if (distributed) {
  execFileSync("initdb", [
    "-D",
    pg,
    "--auth-local=trust",
    "--auth-host=reject",
    "--encoding=UTF8",
    "--locale=C",
  ]);
  execFileSync("pg_ctl", [
    "-D",
    pg,
    "-l",
    resolve(root, "pg.log"),
    "-o",
    `-h '' -k '${root}'`,
    "-w",
    "start",
  ]);
}
const database = distributed
  ? [
      "--Database:Provider=postgres",
      `--Database:ConnectionString=Host=${root};Database=postgres;Username=${userInfo().username};Pooling=false`,
      "--DistributedLock:Provider=postgres",
      "--Execution:Provider=Distributed",
      "--Execution:Distributed:EventStream:Provider=Postgres",
    ]
  : [
      "--Database:Provider=sqlite",
      "--Database:ConnectionString=Data Source=" + resolve(root, "data.db"),
      "--Execution:Provider=InProcess",
    ];
const server = spawn(
  "dotnet",
  [
    assembly,
    "--environment=Production",
    "--urls=http://127.0.0.1:0",
    "--AgwDataDir=" + resolve(root, "data"),
    "--AgwLogDir=" + resolve(root, "logs"),
    ...database,
    "--Setup:AdminPassword=" + randomUUID(),
  ],
  { cwd: root, stdio: ["ignore", "ignore", "inherit"] },
);
const sessions: NativeConversation[] = [];

async function until(condition: () => boolean, label: string) {
  const deadline = Date.now() + 30000;
  while (!condition()) {
    assert.equal(server.exitCode, null, "Standalone Host terminated");
    assert.ok(
      Date.now() < deadline,
      label +
        " " +
        JSON.stringify(sessions.map((s) => [s.error, s.executing, s.queue.pauseReason])),
    );
    await delay(40);
  }
}

try {
  await until(() => existsSync(descriptor), "Server startup");
  const { baseUrl } = JSON.parse(await readFile(descriptor, "utf8"));
  const csrf = await fetch(baseUrl + "/api/auth/antiforgery");
  const cookie = csrf.headers.get("set-cookie")!.split(";")[0];
  const create = await fetch(baseUrl + "/api/auth/tokens", {
    method: "POST",
    headers: {
      cookie,
      "X-CSRF-TOKEN": (await csrf.json()).data.requestToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: "Mobile continuity" }),
  });
  assert.equal(create.status, 200);
  const { token } = (await create.json()).data;
  const api = createBearerApiClient({ baseUrl, token });
  const workspace = resolve(root, "workspace");
  await mkdir(workspace);
  await writeFile(resolve(workspace, "notes.md"), "Review this change.\n");
  const project = await api.apiPost("/api/projects", {
    body: { name: "Review", workspace, description: null, extraSetting: null },
  });
  const projectId = project!.id;
  const files = createProjectFilesService(api);
  const signal = new AbortController().signal;
  const file = await files.resolveLink(projectId, { path: "notes.md", absolute: false }, signal);
  assert.equal(file.path, "notes.md");
  const search = await files.searchFileContents(projectId, null, "Review", undefined, signal);
  assert.equal(search.matches[0]?.lineNumber, 1);
  assert.equal(
    (await files.searchFiles(projectId, "", "notes")).results[0]?.relativePath,
    "notes.md",
  );
  const node = <K extends string>(nodeId: string, kind: K, x: number) => ({
    nodeId,
    kind,
    name: nodeId,
    routingStrategy: "direct" as const,
    position: { x, y: 80 },
  });
  const edge = (sourceNodeId: string, targetNodeId: string, choiceId: string | null = null) => ({
    edgeId: sourceNodeId + "-" + targetNodeId,
    sourceNodeId,
    targetNodeId,
    choiceId,
    isFanInBarrier: false,
    isSwitchDefault: false,
    switchCaseOrder: 0,
    label: null,
    conditions: [],
  });
  const definition: components["schemas"]["AgentflowDefinitionDto"] = {
    nodes: [
      node("input", "input", 80),
      {
        ...node("approval", "humanGate", 320),
        routingStrategy: "choice",
        humanPrompt: "Approve this change?",
        choices: [{ choiceId: "ok", label: "Approve" }],
        allowResponseText: false,
      },
      {
        ...node("publish", "publishEvents", 500),
        fixedFields: { type: "com.agw.reviewed", data: {} },
        generatedFields: [],
        modelProviderId: null,
        instructions: null,
      },
      {
        ...node("output", "output", 720),
        enableSummary: false,
        instructions: null,
        summaryModelProviderId: null,
      },
    ],
    edges: [
      edge("input", "approval"),
      edge("approval", "publish", "ok"),
      edge("publish", "output"),
    ],
  };
  const validation = await api.apiPost("/api/agentflows/validate", {
    body: { agentflowId: null, name: "Review", definition },
  });
  assert.deepEqual(validation?.problems, []);
  const flow = await api.apiPost("/api/agentflows", {
    body: { name: "Review", description: null, definition },
  });
  await api.apiPut("/api/agentflows/published", {
    body: { agentflowId: flow!.id, revision: flow!.latestRevision },
  });
  await api.apiPut("/api/agentflows/enabled", { body: { agentflowId: flow!.id, enable: true } });
  const target = { type: "agentflow" as const, id: flow!.id, label: "Review" };
  const client = new ChatHttpClient({
    api,
    identity: () => ({ baseUrl, token }),
    execution: () => ({ baseUrl, token, withCredentials: false }),
  });
  const open = (id: string | null) => {
    const manager = new ExecutionSessionManager((handlers, key) =>
      client.createExecutionSession(key, handlers),
    );
    const session = new NativeConversation(
      "test",
      projectId,
      id,
      manager,
      client,
      () => {},
      () => {},
      () => {},
    );
    sessions.push(session);
    return session;
  };
  const first = open(null);
  const conversationId = first.key.conversationId;
  const input = {
    target,
    conversationId,
    attachments: [],
    comments: [],
    text: "Review this",
    mode: "queue" as const,
  };
  await first.submit(input);
  await until(() => first.waiting, "First approval");
  assert.equal(first.saved, true);
  if (process.argv.includes("--components")) {
    const other = await api.apiPost("/api/projects", {
      body: { name: "Second project", workspace: root, description: null, extraSetting: null },
    });
    for (const platform of ["ios", "android"]) {
      const jest = spawn(
        "pnpm",
        [
          "exec",
          "jest",
          "--runInBand",
          "--watchman=false",
          "--preset=jest-expo/" + platform,
          "--transform=" +
            JSON.stringify({
              "\\.[jt]sx?$": [
                "babel-jest",
                {
                  presets: ["babel-preset-expo"],
                  caller: { name: "metro", bundler: "metro", platform },
                },
              ],
            }),
          "--testMatch=**/continuity.integration.tsx",
          "--cacheDirectory=" + resolve(scratch, "jest-" + platform),
          "--globals=" +
            JSON.stringify({
              testWorkspace: {
                baseUrl,
                projectId,
                otherId: other!.id,
                conversationId,
                flowId: target.id,
              },
            }),
        ],
        { cwd: resolve(repo, "src/clients/mobile"), stdio: "inherit" },
      );
      const [status] = await once(jest, "exit");
      assert.equal(status, 0, platform + " workspace");
    }
  }
  assert.equal(
    (await getConversationActivity(projectId, signal, api)).find(
      (item) => item.conversationId === conversationId,
    )?.status,
    "running",
  );
  const second = open(conversationId);
  const history = await readRecent(client, second.key, signal);
  second.hydrate(history.details, history.page);
  assert.equal(second.target, "agentflow:" + target.id);
  await second.connect();
  await until(() => second.waiting, "Restore pending approval");
  const gate = [...second.pending.values()][0];
  assert.ok(gate?.kind === "workflow-gate");
  await first.submit({ ...input, text: "Second review" });
  assert.equal(first.queue.items.length, 1);
  const approval = buildWorkflowGateResponse(gate, "ok");
  assert.deepEqual(await Promise.all([second.respond(approval), second.respond(approval)]), [
    true,
    false,
  ]);
  await until(
    () => first.waiting && !first.pending.has(gate.interactionId) && first.queue.items.length === 0,
    "Run queued task",
  );
  await until(
    () => second.waiting && !second.pending.has(gate.interactionId),
    "Receive new approval on second device",
  );
  await second.submit({ ...input, text: "Discard on stop" });
  await second.handle!.stop();
  await until(() => !second.executing && !first.executing, "Stop on second device");
  assert.equal(second.queue.items.length, 0);
  assert.equal(first.pending.size, 0);
  console.log(
    "Passed file search, link resolution, target recovery, cross-connection approval, queue and stop.",
  );
} finally {
  for (const session of sessions) session.release();
  if (server.exitCode === null) {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
  if (distributed) execFileSync("pg_ctl", ["-D", pg, "-m", "fast", "-w", "stop"]);
  await rm(root, { recursive: true, force: true });
}
