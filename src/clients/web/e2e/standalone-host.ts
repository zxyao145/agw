import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { expect, test, type APIResponse, type Response, type Route } from "@playwright/test";

type StandaloneHost = { root: string; origin: string; close(): Promise<void> };

const serverAssembly = resolve(
  import.meta.dirname,
  "../../../server/Agw.Standalone.Host/bin/Debug/net10.0/agw-server.dll",
);
const scratch = resolve(import.meta.dirname, "../../../../.scratch/standalone-host");

export async function readApiResult<T>(response: APIResponse | Response): Promise<T> {
  const result = (await response.json()) as { code: number; data: T };
  expect(response.ok(), JSON.stringify(result)).toBe(true);
  expect(result.code).toBe(0);
  return result.data;
}

export const standaloneHostTest = test.extend<{
  standaloneHost: StandaloneHost;
  standaloneServerArgs: string[];
}>({
  standaloneServerArgs: [[], { option: true }],
  standaloneHost: async ({ page, standaloneServerArgs }, use) => {
    const host = await startStandaloneHost(standaloneServerArgs);
    try {
      // 转发实际的 Server 响应，Web 页面使用同源 API 地址。
      // Forward real Server responses while the Web page uses same-origin API URLs.
      await page.context().route("**/api/**", async (route) => {
        const requestUrl = new URL(route.request().url());
        if (requestUrl.pathname === "/api/notifications/stream") {
          return route.continue({ url: standaloneRequestUrl(requestUrl, host.origin) });
        }
        await route.fulfill({ response: await fetchFromStandaloneHost(route, host.origin) });
      });
      await use(host);
    } finally {
      try {
        // 关闭页面会终止通知流。Closing the page ends the notification stream.
        await page.close();
      } finally {
        await host.close();
      }
    }
  },
});

export async function startStandaloneHost(extraArgs: string[] = []): Promise<StandaloneHost> {
  await access(serverAssembly);
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(resolve(scratch, "run-"));
  let server: ChildProcess | undefined;
  async function close() {
    try {
      if (server) await stopServer(server);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  try {
    const origin = await reserveOrigin();
    server = startServer(root, origin, extraArgs);
    await waitForServer(server, origin);
    return { root, origin, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function reserveOrigin() {
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  if (!address || typeof address === "string") throw new Error("The test port is unavailable.");
  const closed = once(reservation, "close");
  reservation.close();
  await closed;
  return `http://127.0.0.1:${address.port}`;
}

function startServer(root: string, origin: string, extraArgs: string[]) {
  return spawn(
    "dotnet",
    [
      serverAssembly,
      "--environment=Production",
      `--urls=${origin}`,
      `--AgwDataDir=${resolve(root, "data")}`,
      `--AgwLogDir=${resolve(root, "logs")}`,
      "--Database:Provider=sqlite",
      `--Database:ConnectionString=Data Source=${resolve(root, "agw.db")}`,
      "--Execution:Provider=InProcess",
      `--Setup:AdminPassword=${randomUUID()}`,
      ...extraArgs,
    ],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
  );
}

async function waitForServer(server: ChildProcess, origin: string) {
  let output = "";
  server.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  server.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  await once(server, "spawn");
  await expect
    .poll(
      async () => {
        if (server.exitCode !== null || server.signalCode !== null) {
          throw new Error(`Standalone Host stopped during startup.\n${output}`);
        }
        try {
          return (await fetch(`${origin}/api/server-info`)).ok;
        } catch (error) {
          if (error instanceof TypeError) return false;
          throw error;
        }
      },
      { timeout: 20_000, message: "Standalone Host readiness" },
    )
    .toBe(true);
}

export function fetchFromStandaloneHost(route: Route, origin: string) {
  const requestUrl = new URL(route.request().url());
  return route.fetch({ url: standaloneRequestUrl(requestUrl, origin), maxRedirects: 0 });
}

function standaloneRequestUrl({ pathname, search }: URL, origin: string) {
  return `${origin}${pathname}${search}`;
}

async function stopServer(server: ChildProcess) {
  if (!server.pid || server.exitCode !== null || server.signalCode !== null) return;
  const exited = once(server, "exit");
  server.kill("SIGTERM");
  await exited;
}
