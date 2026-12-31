import assert from "node:assert/strict";
import test from "node:test";
import { setupDomEnvironment, startApiServer } from "@agw/test-harness";
import type { FileTreeChange } from "../../../services/files";

const { React, act, fireEvent, render, screen, waitFor } = await setupDomEnvironment();
const { configureApiRuntime, resetApiRuntime } = await import("@agw/api");
const { default: Explorer } = await import("./explorer.tsx");
const { ExplorerClipboardProvider, useExplorerOperations } =
  await import("./explorer-operations.tsx");

let srcChildren = [{ name: "a.ts", path: "src/a.ts", type: "file", size: 1 }];
let rootItems = [
  { name: "src", path: "src", type: "directory" },
  { name: "README.md", path: "README.md", type: "file", size: 12 },
];
const api = await startApiServer({
  "GET /api/files/list": (request: { query: URLSearchParams }) => ({
    items: request.query.get("path") === "src" ? srcChildren : rootItems,
  }),
});
configureApiRuntime({ baseUrl: api.baseUrl, token: null });
test.after(() => resetApiRuntime());

function listRequests(path: string | null): number {
  return api.requests.filter(
    (request) => request.path === "/api/files/list" && (request.query.get("path") ?? null) === path,
  ).length;
}

test.beforeEach(() => {
  api.requests.length = 0;
});

function explorer(refreshSignal?: number) {
  return React.createElement(Explorer, {
    projectId: "project-1",
    rootDirectory: "/work",
    onlyDiff: false,
    recursiveMode: false,
    refreshSignal,
    onFileDeleted() {},
    onFileSelected() {},
    onFileReseted() {},
    onFileGitScopeChanged() {},
  });
}

async function toggle(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByText(name));
  });
}

test("the primary file clipboard survives sidebar changes and stays within its server and project", () => {
  let operations: ReturnType<typeof useExplorerOperations>;
  function Sidebar({ projectId, directoryId }: { projectId: string; directoryId?: string }) {
    operations = useExplorerOperations({
      projectId,
      directoryId,
      root: "/work",
      rename: () => assert.fail("Unexpected rename"),
      changed: () => assert.fail("Unexpected write"),
    });
    return null;
  }
  function sidebar(key: string, projectId = "project", serverId = "server", directoryId?: string) {
    return React.createElement(ExplorerClipboardProvider, {
      serverId,
      children: React.createElement(Sidebar, { key, projectId, directoryId }),
    });
  }
  const file = { name: "main.tsx", path: "src/main.tsx", type: "file" } as const;
  const view = render(sidebar("changes"));
  act(() => operations.remember(file, false));
  view.rerender(sidebar("files"));
  assert.equal(operations!.canPaste("src"), true);
  assert.equal(operations!.clipboard?.path, file.path);
  act(() => operations.remember(file, true));
  view.rerender(sidebar("changes"));
  assert.equal(operations!.canPaste("src"), false);
  assert.equal(operations!.canPaste("tests"), true);
  view.rerender(sidebar("extra", "project", "server", "extra"));
  assert.equal(operations!.clipboard, null);
  view.rerender(sidebar("files", "other"));
  assert.equal(operations!.clipboard, null);
  view.rerender(sidebar("files", "project", "different"));
  assert.equal(operations!.clipboard, null);
  view.rerender(sidebar("files"));
  act(() => operations.forget("src"));
  assert.equal(operations!.canPaste("tests"), false);
});

test("Explorer_DiffNotifications_CoalescesChangesAndCancelsQueuedReloadOnRevocation", async () => {
  const listeners = new Set<(change: FileTreeChange) => void>();
  function notify(kind: FileTreeChange["kind"]) {
    for (const listener of listeners) listener({ kind, directoryId: null, path: "" });
  }
  render(
    React.createElement(Explorer, {
      ...explorer().props,
      onlyDiff: true,
      recursiveMode: true,
      subscribeFileChanges(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    }),
  );
  await screen.findByText("Directory is empty or cannot be accessed");
  assert.equal(listRequests(null), 1);
  await act(async () => {
    notify("git");
    notify("directory");
    notify("git");
  });
  await waitFor(() => assert.equal(listRequests(null), 2));
  await screen.findByText("Directory is empty or cannot be accessed");
  await act(async () => {
    notify("git");
    notify("revoked");
  });
  await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
  assert.equal(listRequests(null), 2);
});

test("Explorer_RefreshSignalChanges_ReloadsRootAndExpandedDirectories", async () => {
  srcChildren = [{ name: "a.ts", path: "src/a.ts", type: "file", size: 1 }];
  const view = render(explorer(5));
  await screen.findByText("src");
  await toggle("src");
  await screen.findByText("a.ts");
  assert.equal(listRequests(null), 1);
  assert.equal(listRequests("src"), 1);

  // 第一次的值之外没有变化时不读取。An unchanged signal reads nothing.
  view.rerender(explorer(5));
  await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
  assert.equal(listRequests(null), 1);
  assert.equal(listRequests("src"), 1);

  srcChildren = [{ name: "b.ts", path: "src/b.ts", type: "file", size: 1 }];
  view.rerender(explorer(6));
  await waitFor(() => assert.ok(screen.queryByText("b.ts")));
  assert.equal(screen.queryByText("a.ts"), null);
  await waitFor(() => assert.equal(listRequests(null), 2));
  assert.equal(listRequests("src"), 2);
});

test("Explorer_RefreshSignalChanges_CollapsedDirectoryReadsOnNextExpand", async () => {
  srcChildren = [{ name: "a.ts", path: "src/a.ts", type: "file", size: 1 }];
  const view = render(explorer(0));
  await screen.findByText("src");
  await toggle("src");
  await screen.findByText("a.ts");
  await toggle("src");
  assert.equal(screen.queryByText("a.ts"), null);
  const rootReads = listRequests(null);
  const srcReads = listRequests("src");

  srcChildren = [{ name: "b.ts", path: "src/b.ts", type: "file", size: 1 }];
  view.rerender(explorer(1));
  await waitFor(() => assert.equal(listRequests(null), rootReads + 1));
  assert.equal(listRequests("src"), srcReads, "a collapsed directory is not read");

  await toggle("src");
  await screen.findByText("b.ts");
  assert.equal(screen.queryByText("a.ts"), null);
  assert.equal(listRequests("src"), srcReads + 1);
});
