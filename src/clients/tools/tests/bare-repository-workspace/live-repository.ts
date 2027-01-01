import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, get, type ServerResponse } from "node:http";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "playwright";
import { ExtensionAccessGrants } from "../../../desktop/src/main/extensions/extension-access-grants";
import { ExtensionFileSystem } from "../../../desktop/src/main/extensions/extension-file-system";
import { ReplacedFileRegistry } from "../../../desktop/src/main/extensions/replaced-file-registry";
import type { ExtensionFileSystemRequest } from "../../../desktop/src/shared/contracts";
import openApi from "../../../packages/api/openapi.json" with { type: "json" };
import { readApiResult, startStandaloneHost } from "../../../web/e2e/standalone-host";

type Host = Awaited<ReturnType<typeof startStandaloneHost>>;
type RepositoryRequest = { method: string; input: Record<string, unknown> };

/** `sidebar-detached` 场景中 detached HEAD worktree 所属的 feature。The feature whose worktree has a detached HEAD in `sidebar-detached`. */
export const DETACHED_FEATURE = "261201-detached";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export async function openLiveRepository(page: Page, host: Host, origin: string, view: string) {
  const name = `${view}-${randomUUID()}`;
  const workspace = resolve(host.root, name);
  const repository = resolve(workspace, "project");
  await mkdir(repository, { recursive: true });
  git(repository, "init", "-b", "main");
  git(repository, "config", "user.name", "Agw Tests");
  git(repository, "config", "user.email", "tests@agw.local");
  git(repository, "config", "core.autocrlf", "false");
  git(repository, "config", "commit.gpgsign", "false");
  await writeFile(resolve(repository, "README.md"), "Base\n");
  git(repository, "add", "README.md");
  git(repository, "commit", "-m", "Initial commit");
  git(repository, "branch", "A");
  git(repository, "switch", "-c", "B");
  await writeFile(resolve(repository, "older.txt"), "Older\n");
  git(repository, "add", "older.txt");
  git(repository, "commit", "--date=2026-11-29T14:00:00+08:00", "-m", "Older commit");
  const older = git(repository, "rev-parse", "HEAD");
  await writeFile(resolve(repository, "newer.txt"), "Newer\n");
  git(repository, "add", "newer.txt");
  git(repository, "commit", "--date=2026-11-28T14:00:00+08:00", "-m", "Newer commit");
  const newer = git(repository, "rev-parse", "HEAD");
  if (view === "update-rebase") {
    git(repository, "switch", "A");
    await writeFile(resolve(repository, "local.txt"), "Local\n");
    git(repository, "add", "local.txt");
    git(repository, "commit", "-m", "Local commit");
  }
  git(repository, "switch", "main");
  if (view === "sidebar-pages" || view === "sidebar-mixed-pages") {
    const refs = Array.from(
      { length: 1024 },
      (_, index) => `create refs/remotes/origin/topic/${String(index).padStart(4, "0")} ${newer}\n`,
    );
    if (view === "sidebar-mixed-pages") {
      for (let index = 0; index < 67; index++)
        refs.push(`create refs/heads/local/${index} ${older}\n`);
      git(repository, "config", "branch.main.remote", "origin");
      git(repository, "config", "branch.main.merge", "refs/heads/topic/1023");
    }
    execFileSync("git", ["update-ref", "--stdin"], { cwd: repository, input: refs.join("") });
  }
  if (view === "sidebar-feature") {
    const feature = "261130-feature";
    const checkout = resolve(workspace, ".worktrees", feature, "project");
    git(repository, "worktree", "add", "-b", feature, checkout);
  }
  if (view === "sidebar-detached")
    git(
      repository,
      "worktree",
      "add",
      "--detach",
      resolve(workspace, ".worktrees", DETACHED_FEATURE, "project"),
    );
  if (view === "sync-diverged") {
    await writeFile(resolve(repository, "local.txt"), "Local main\n");
    git(repository, "add", "local.txt");
    git(repository, "commit", "-m", "Advance local main");
  }
  if (view === "external-target")
    git(repository, "worktree", "add", resolve(host.root, "external-checkout"), "A");

  const remote = resolve(host.root, `${name}.git`);
  git(repository, "clone", "--bare", ".", remote);
  git(remote, "update-ref", "refs/heads/A", newer);
  git(remote, "update-ref", "refs/heads/main", newer);
  git(remote, "update-server-info");
  const requests: string[] = [];
  const streams = new Set<ServerResponse>();
  const proxy = createServer((request, response) => {
    const url = new URL(request.url!, "http://agw-repository.invalid");
    if (url.pathname === "/api/files/repositories/watch") {
      const upstream = get(host.origin + request.url, (stream) => {
        response.writeHead(stream.statusCode!, {
          "Access-Control-Allow-Origin": origin,
          "Content-Type": stream.headers["content-type"]!,
        });
        stream.pipe(response);
      });
      streams.add(response);
      response.on("close", () => {
        streams.delete(response);
        upstream.destroy();
      });
      upstream.on("error", () => response.destroy());
      return;
    }
    const file = resolve(remote, `.${url.pathname}`);
    if (url.hostname !== "agw-repository.invalid" || !file.startsWith(`${remote}${sep}`)) {
      response.writeHead(404).end();
      return;
    }
    requests.push(url.href);
    void readFile(file).then(
      (contents) => response.writeHead(200).end(contents),
      (error: NodeJS.ErrnoException) =>
        response.writeHead(error.code === "ENOENT" ? 404 : 500).end(),
    );
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  try {
    const address = proxy.address();
    assert.ok(address && typeof address !== "string");
    const proxyUrl = `http://127.0.0.1:${address.port}`;
    git(repository, "remote", "add", "origin", "http://agw-repository.invalid/");
    if (view === "sync-diverged") git(repository, "update-ref", "refs/remotes/origin/main", older);
    if (view !== "update-fast-forward") {
      git(repository, "config", "branch.A.remote", "origin");
      git(repository, "config", "branch.A.merge", "refs/heads/A");
    }

    const csrf = await readApiResult<{ requestToken: string }>(
      await page.request.get(`${host.origin}/api/auth/antiforgery`),
    );
    const headers = { "X-CSRF-TOKEN": csrf.requestToken };
    if (view === "sidebar-inline") {
      await page.route(`${origin}/api/**`, async (route) => {
        const url = new URL(route.request().url());
        const response = await route.fetch({ url: host.origin + url.pathname + url.search });
        await route.fulfill({ response });
      });
    }
    const { id: projectId } = await readApiResult<{ id: string }>(
      await page.request.post(`${host.origin}/api/projects`, {
        data: { name, workspace },
        headers,
      }),
    );
    const storage = resolve(host.root, `${name}-extension-storage`);
    await mkdir(storage);
    const filesystem = new ExtensionFileSystem(
      new ExtensionAccessGrants(),
      new ReplacedFileRegistry(),
    );
    const rpcRequests: RepositoryRequest[] = [];
    let beforeRequest: ((request: RepositoryRequest) => Promise<void> | void) | undefined;
    let afterRequest:
      | ((request: RepositoryRequest, response: unknown) => Promise<void> | void)
      | undefined;
    let messageBoxResponse: number | undefined;
    await page.exposeFunction(
      "requestRepositoryFixture",
      async (method: string, input: Record<string, unknown>) => {
        if (method === "ui.notify") {
          await beforeRequest?.({ method, input });
          return null;
        }
        if (method === "dialog.showMessageBox") {
          const request = { method, input };
          rpcRequests.push(request);
          await beforeRequest?.(request);
          assert.ok(messageBoxResponse !== undefined, "The test did not answer the message box.");
          return messageBoxResponse;
        }
        if (method === "workspace.openFile" || method === "workspace.openMainView") {
          const request = { method, input };
          rpcRequests.push(request);
          await beforeRequest?.(request);
          return null;
        }
        if (method === "fs.writeFile" || method === "fs.readFile" || method === "fs.exists") {
          const { data, ...params } = input;
          const result = await filesystem.execute(
            { extensionId: "bare-repository", grantedPermissions: [], storageDirectory: storage },
            method === "fs.writeFile"
              ? ({
                  ...params,
                  operation: "writeFile",
                  data: Uint8Array.from(data as number[]),
                } as ExtensionFileSystemRequest)
              : ({
                  ...params,
                  operation: method === "fs.exists" ? "exists" : "readFile",
                } as ExtensionFileSystemRequest),
          );
          return result instanceof Uint8Array ? [...result] : result;
        }

        assert.ok(method.startsWith("repositories."), method);
        const action = method.slice("repositories.".length);
        const path =
          action === "list-commit-message-models"
            ? "/api/model-providers"
            : `/api/files/repositories${action === "get" ? "" : `/${action}`}`;
        if (path !== "/api/model-providers") assert.equal(input.projectId, projectId);
        const request = { method, input };
        rpcRequests.push(request);
        await beforeRequest?.(request);
        const route = openApi.paths[path as keyof typeof openApi.paths];
        assert.ok(route, path);
        const url = `${host.origin}${path}`;
        const result = await readApiResult(
          "get" in route
            ? await page.request.get(url, { params: input as Record<string, string> })
            : await page.request.post(url, {
                data: input,
                headers,
                ...(action === "generate-commit-message" && { timeout: 90_000 }),
              }),
        );
        await afterRequest?.(request, result);
        return result;
      },
    );
    const params = new URLSearchParams({
      view,
      projectId,
      newer,
      storageUri: pathToFileURL(storage).href,
      proxyUrl,
    });
    await page.goto(`${origin}/?${params}`);
    return {
      projectId,
      proxyUrl,
      older,
      newer,
      workspace,
      remote,
      rpcRequests,
      requests,
      beforeRequest(handler: typeof beforeRequest) {
        beforeRequest = handler;
      },
      afterRequest(handler: typeof afterRequest) {
        afterRequest = handler;
      },
      answerMessageBoxes(response: number) {
        messageBoxResponse = response;
      },
      git: (...args: string[]) => git(repository, ...args),
      disconnect: () => {
        for (const stream of streams) stream.end();
      },
      close: () =>
        new Promise<void>((done, reject) => {
          proxy.close((error) => (error ? reject(error) : done()));
          proxy.closeAllConnections();
        }),
    };
  } catch (error) {
    proxy.close();
    throw error;
  }
}
