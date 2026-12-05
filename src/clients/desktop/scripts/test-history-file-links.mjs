import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Readable } from "node:stream";
import electron from "electron";
import { build } from "esbuild";

import {
  confirmationBuildOptions,
  floatingChatBuildOptions,
  mainBuildOptions,
} from "./build-main.mjs";
import { buildExtensionSdk, extensionSdkDirectory } from "./build-extension-sdk.mjs";

// Desktop 集成数据保存在仓库的 `.scratch/` 中。
// Desktop integration data stays under the repository's `.scratch/` directory.
const desktopDirectory = resolve(".");
const repositoryRoot = resolve(desktopDirectory, "..", "..", "..");
const directory = resolve(repositoryRoot, ".scratch", `history-file-links-${randomUUID()}`);
const appDirectory = join(directory, "app");
const userData = join(directory, "user-data");
const serverData = join(directory, "server-data");
const workspace = join(directory, "workspace");
const otherWorkspace = join(directory, "other-workspace");
const hostUrl = `http://127.0.0.1:${await freePort()}`;
const databaseFile = join(serverData, "database", "agw.db");
const adminPassword = randomUUID();
// 集成测试使用本机 Ollama 模型。The integration uses a model served by local Ollama.
const model = process.argv[2] ?? "qwen3:0.6b";
const ollamaUrl = new URL("http://127.0.0.1:11434");
const pnpmCommand = process.platform === "win32" ? "cmd.exe" : "pnpm";
const pnpmArguments = process.platform === "win32" ? ["/d", "/s", "/c", "pnpm.cmd"] : [];
const fileContent = "History file link integration content from the Standalone Host.";
const markdownExtensionId = "01a173b5-526c-74d8-864c-2fa2035185e4";
const remoteProfile = {
  id: "history-file-links",
  kind: "remote",
  name: "History file links",
  baseUrl: hostUrl,
  apiMajorVersion: 1,
  allowInsecureHttp: true,
};
const otherProfile = {
  ...remoteProfile,
  id: "history-file-links-other",
  name: "Other test Server",
};
let serverProcess;
let electronProcess;
let modelProxy;
let serverOutput = "";
let passed = false;

try {
  await mkdir(join(directory, "logs"), { recursive: true });
  await mkdir(appDirectory, { recursive: true });
  await mkdir(join(workspace, "docs"), { recursive: true });
  await mkdir(otherWorkspace, { recursive: true });
  await writeFile(join(workspace, "docs", "notes#1.txt"), "Notes in the Git index.\n");
  await writeFile(join(workspace, "guide.md"), "[Notes from the viewer](docs/notes%231.txt)\n");
  await writeFile(join(workspace, "Makefile"), "all:\n");
  await run("git", ["init", "--quiet"], workspace);
  await run("git", ["add", "."], workspace);
  await writeFile(join(workspace, "docs", "notes#1.txt"), `${fileContent}\nA second file line.\n`);
  modelProxy = await startModelProxy();

  await run("dotnet", ["build", "src/server/Agw.Standalone.Host"], repositoryRoot);
  await run(
    pnpmCommand,
    [...pnpmArguments, "--filter", "@agw/extension-markdown", "build"],
    join(repositoryRoot, "src"),
  );
  await buildExtensionSdk();
  await writeFile(
    join(appDirectory, "package.json"),
    await readFile(join(desktopDirectory, "package.json")),
  );
  await Promise.all([
    build({ ...mainBuildOptions, outdir: join(appDirectory, "dist") }),
    build({ ...confirmationBuildOptions, outdir: join(appDirectory, "dist", "confirmation") }),
    build({ ...floatingChatBuildOptions, outdir: join(appDirectory, "dist", "floating-chat") }),
  ]);
  await cp(join(desktopDirectory, "assets"), join(appDirectory, "assets"), { recursive: true });
  await mkdir(join(appDirectory, "resources"), { recursive: true });
  await cp(join(desktopDirectory, "renderer", "out"), join(appDirectory, "resources", "renderer"), {
    recursive: true,
  });
  await cp(extensionSdkDirectory, join(appDirectory, "resources", "extension-sdk"), {
    recursive: true,
  });
  await cp(
    join(repositoryRoot, "src", "extensions", "markdown", "dist"),
    join(appDirectory, "resources", "extensions", markdownExtensionId),
    { recursive: true },
  );

  await mkdir(join(serverData, "database"), { recursive: true });
  serverProcess = spawn(
    "dotnet",
    [
      join(repositoryRoot, "src/server/Agw.Standalone.Host/bin/Debug/net10.0/agw-server.dll"),
      `--AgwDataDir=${serverData}`,
      `--AgwLogDir=${join(directory, "logs")}`,
      "--Database:Provider=sqlite",
      `--Database:ConnectionString=Data Source=${databaseFile}`,
      "--Execution:Provider=InProcess",
      `--Extensions:Directory=${join(directory, "server-extensions")}`,
      `--Setup:AdminPassword=${adminPassword}`,
      "--Auth:AllowedOrigins:0=agw://app",
      `--urls=${hostUrl}`,
      "--environment=Production",
    ],
    {
      cwd: repositoryRoot,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  serverProcess.stdout?.on("data", appendServerOutput);
  serverProcess.stderr?.on("data", appendServerOutput);

  await waitForServer();
  const apiToken = await createApiToken();
  const project = await createProject(apiToken, "History file links", workspace);
  const otherProject = await createProject(apiToken, "Other test Project", otherWorkspace);
  await createAgent(apiToken, modelProxy.origin);

  await mkdir(userData, { recursive: true });
  await writeFile(
    join(userData, "settings.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        closeBehavior: "quit-desktop",
        profiles: [
          {
            id: "local",
            kind: "local",
            name: "Local",
            baseUrl: "http://127.0.0.1:30816",
            apiMajorVersion: 1,
            allowInsecureHttp: true,
          },
          remoteProfile,
          otherProfile,
        ],
        activeServerId: remoteProfile.id,
        extensions: {
          [markdownExtensionId]: {
            enabled: true,
            grantedPermissions: ["chat.composer", "fs.cloud.read", "fs.cloud.write"],
            grantedHostPermissions: [],
            lastActivatedVersion: null,
          },
        },
        projectTabsByServer: {
          [remoteProfile.id]: [project.id, otherProject.id],
          [otherProfile.id]: [project.id],
        },
      },
      null,
      2,
    ),
  );
  const configPath = join(directory, "config.json");
  await writeFile(
    configPath,
    JSON.stringify(
      {
        userData,
        profileId: remoteProfile.id,
        hostUrl,
        apiToken,
        projectId: project.id,
        otherProjectId: otherProject.id,
        otherProfile,
        modelProxyUrl: modelProxy.origin,
        markdownExtensionId,
        fileContent,
      },
      null,
      2,
    ),
  );

  const entry = join(appDirectory, "main.cjs");
  await build({
    entryPoints: [join(desktopDirectory, "src/main/history-file-links.integration.ts")],
    outfile: entry,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    external: ["electron"],
    logLevel: "warning",
  });
  electronProcess = spawn(electron, [entry, configPath], {
    cwd: appDirectory,
    detached: process.platform !== "win32",
    stdio: "inherit",
  });
  const [exitCode, signal] = await once(electronProcess, "close");
  assert.equal(
    exitCode,
    0,
    `Desktop history file link integration exited with ${signal ?? exitCode}.`,
  );
  passed = true;
} finally {
  await stopProcess(electronProcess);
  await stopProcess(serverProcess);
  await modelProxy?.close();
  if (passed) await rm(directory, { recursive: true, force: true });
  else console.error(serverOutput);
}

async function createApiToken() {
  const antiforgeryResponse = await fetch(`${hostUrl}/api/auth/antiforgery`);
  assert.equal(antiforgeryResponse.status, 200);
  const antiforgery = (await antiforgeryResponse.json()).data;
  const setCookie = antiforgeryResponse.headers.get("set-cookie");
  assert.ok(setCookie);
  const response = await fetch(`${hostUrl}/api/auth/tokens`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: setCookie.split(";", 1)[0],
      "X-CSRF-TOKEN": antiforgery.requestToken,
    },
    body: JSON.stringify({ name: "Desktop history file link integration" }),
  });
  assert.equal(response.status, 200);
  const result = (await response.json()).data;
  assert.ok(result.token);
  return result.token;
}

async function callApi(apiToken, path, body) {
  const response = await fetch(new URL(path, hostUrl), {
    method: body ? "POST" : "GET",
    headers: {
      "content-type": "application/json",
      Authorization: `Bearer ${apiToken}`,
    },
    body: body && JSON.stringify(body),
  });
  const payload = await response.json();
  assert.equal(response.status, 200, `${path}: ${payload.title}`);
  return payload.data;
}

function createProject(apiToken, name, workspace) {
  return callApi(apiToken, "/api/projects", { name, workspace, additionalDirectories: [] });
}

async function createAgent(apiToken, endpoint) {
  const provider = await callApi(apiToken, "/api/providers", {
    name: "history-file-link-model",
    providerType: "OllamaNative",
    endpoint,
    authConfigs: [],
    modelNames: [model],
  });
  const relations = await callApi(apiToken, "/api/model-providers");
  const relation = relations.find((item) => item.providerId === provider.id);
  assert.ok(relation);
  await callApi(apiToken, "/api/agents", {
    displayName: "File link integration",
    name: "file-link-integration",
    description: "Runs the Desktop file link integration conversation.",
    systemPrompt: "Answer in plain English. Do not repeat the user's file links.",
    modelProviderId: relation.id,
  });
}

async function startModelProxy() {
  const response = await fetch(new URL("/api/tags", ollamaUrl));
  assert.ok(response.ok, "Ollama must be running on port 11434.");
  const { models } = await response.json();
  assert.ok(
    models.some(({ name }) => name === model),
    `Ollama model required: ${model}`,
  );
  let gate;
  let waiting = false;
  const server = createServer((request, response) => {
    if (request.url === "/test/hold") {
      gate = Promise.withResolvers();
      response.writeHead(204).end();
    } else if (request.url === "/test/release") {
      gate?.resolve();
      gate = undefined;
      waiting = false;
      response.writeHead(204).end();
    } else if (request.url === "/test/waiting") {
      response.end(JSON.stringify(waiting));
    } else {
      void forwardModel(request, response, async () => {
        if (!gate || request.method !== "POST") return;
        waiting = true;
        await gate.promise;
      }).catch((error) => {
        console.error(error);
        response.destroy(error);
      });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    async close() {
      gate?.resolve();
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    },
  };
}

async function forwardModel(request, response, wait) {
  const hasBody = request.method === "POST";
  const upstream = await fetch(new URL(request.url, ollamaUrl), {
    method: request.method,
    headers: hasBody ? { "content-type": "application/json" } : {},
    body: hasBody ? Readable.toWeb(request) : undefined,
    duplex: "half",
  });
  response.writeHead(upstream.status, {
    "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
  });
  if (upstream.body) {
    for await (const chunk of upstream.body) {
      await wait();
      if (!response.write(chunk)) await once(response, "drain");
    }
  }
  response.end();
}

async function waitForServer() {
  const deadline = Date.now() + 120_000;
  let lastError;
  while (Date.now() < deadline) {
    if (serverProcess.exitCode !== null || serverProcess.signalCode !== null) {
      throw new Error(`Standalone Host exited before becoming ready.\n${serverOutput}`);
    }
    try {
      const response = await fetch(`${hostUrl}/api/server-info`);
      if (response.ok && (await response.json()).data?.initialized === true) return;
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  }
  throw new Error(`Standalone Host did not become ready: ${String(lastError)}\n${serverOutput}`);
}

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  server.close();
  await once(server, "close");
  return port;
}

async function run(command, args, cwd) {
  const child = spawn(command, args, { cwd, stdio: "inherit" });
  const [exitCode, signal] = await once(child, "close");
  assert.equal(exitCode, 0, `${command} ${args.join(" ")} exited with ${signal ?? exitCode}.`);
}

function appendServerOutput(chunk) {
  serverOutput = `${serverOutput}${chunk.toString()}`.slice(-30_000);
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "close");
  if (process.platform === "win32" || !child.pid) child.kill("SIGTERM");
  else process.kill(-child.pid, "SIGTERM");
  await closed;
}
