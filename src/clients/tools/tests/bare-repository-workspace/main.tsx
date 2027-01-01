import {
  connect,
  createExtensionApi,
  RpcEndpoint,
  type ExtensionWelcome,
  type RepositoryBranchList,
  type RepositoryCommit,
  type RpcPort,
  type WorkspaceRepository,
  type WorkspaceMenuRequest,
} from "../../../packages/extension-sdk/src";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { WorkspaceActionMenu } from "../../../desktop/renderer/src/runtime/components/workspace/workspace-action-menu";
import {
  repositoryRequestBody,
  repositoryRpcResult,
  RepositoryStore,
} from "../../../desktop/renderer/src/runtime/extensions/repository-store";
import { createExtensionRpcPort } from "../../../desktop/src/shared/extension-transport";
import { relayExtensionPage } from "../../../desktop/src/preload/extension-page-relay";
import { CloneDialog, FeatureDialog } from "../../../../extensions/git/src/dialogs";
import {
  CherryPickDialog,
  MergeDialog,
  NewBranchDialog,
  UpdateRemoteDialog,
} from "../../../../extensions/git/src/operation-dialogs";
import { ProjectWorkspace } from "../../../../extensions/git/src/project-workspace";
import { writeProxyUrl } from "../../../../extensions/git/src/proxy-settings";
import { openCompare, openHistory } from "../../../../extensions/git/src/repository-views";
import {
  GitDialogContent,
  type GitDialogRequest,
  type GitDialogResult,
} from "../../../../extensions/git/src/workspace-dialog";
import "../../../../extensions/git/src/ui/styles.css";
import "./workspace-menu.css";

const search = new URLSearchParams(location.search);
const view = search.get("view") ?? "clone";
const repositories: WorkspaceRepository[] = [
  {
    name: "project",
    path: view === "root-feature" ? "" : "project",
    defaultBranch: "main",
    branch: "main",
    dirty: false,
    ahead: 0,
    behind: 0,
    error: null,
  },
];

const projectId = search.get("projectId")!;
const repository = "project";
const newest = search.get("newer")!;

declare global {
  interface Window {
    requestRepositoryFixture(method: string, input: unknown): Promise<unknown>;
    openRepositoryView(params?: { ref: string } | { left: string; right: string }): Promise<void>;
    onRepositoryRefsChanged(data: unknown): Promise<void>;
  }
}

function repositoryWelcome(): ExtensionWelcome {
  return {
    frame: {
      frameId: "component-test",
      kind: view === "settings" ? "settings" : "mainView",
      viewId: "repositories",
      params: {},
    },
    manifest: {
      manifestVersion: 1,
      id: "bare-repository",
      name: "Bare Repository",
      version: "1.0.0",
    },
    context: {
      app: { version: "1.0.0", platform: "darwin", architecture: "arm64" },
      extension: {
        id: "bare-repository",
        version: "1.0.0",
        manifestVersion: 1,
        storageUri: search.get("storageUri")!,
      },
      server: { id: "local", name: "Local", kind: "local" },
      ...(view !== "settings" && {
        project: { id: projectId, name: "Project A", description: null, directories: [] },
      }),
      workspace: { sidebarVisible: true, activeSidebarViewId: "", activeMainViewId: "" },
    },
    theme: { id: "default", title: "Default", kind: "light", tokens: {} },
    themeStyleId: null,
  };
}

function bridgeRepositoryFixture(port: RpcPort, onOpen?: (params: unknown) => void) {
  const menuRoot = createRoot(document.getElementById("workspace-menu")!);
  const dialogRoot = createRoot(document.getElementById("workspace-dialog")!);
  let cancelMenu: (() => void) | null = null;
  let cancelDialog: (() => void) | null = null;
  let menuId = 0;
  let dialogId = 0;
  async function requestRepository(method: string, input: unknown) {
    if (method === "workspace.openFile" && view === "sidebar-inline") {
      const { uri, options } = input as { uri: string; options: { diffScope: string } };
      if (options.diffScope === "unstaged" || options.diffScope === "staged")
        (await import("./inline-diff")).openDiff(projectId, uri, options.diffScope);
    }
    if (method === "fs.writeFile") {
      const { data, ...params } = input as { data: Uint8Array };
      return window.requestRepositoryFixture(method, { ...params, data: [...data] });
    }
    if (method.startsWith("repositories.")) {
      const action = method.slice("repositories.".length);
      const body = repositoryRequestBody(action, input as Record<string, unknown>);
      return repositoryRpcResult(action, await window.requestRepositoryFixture(method, body));
    }
    const result = await window.requestRepositoryFixture(method, input);
    return method === "fs.readFile" ? Uint8Array.from(result as number[]) : result;
  }
  const store = new RepositoryStore();
  const bridge = new RpcEndpoint(port, {
    async request(method, input, signal) {
      if (method === "repositories.watch") {
        const { watchId } = input as { watchId: string };
        const url = new URL("/api/files/repositories/watch", search.get("proxyUrl")!);
        url.searchParams.set("projectId", projectId);
        return store.watch(
          projectId,
          signal,
          (change) => bridge.emit("repositories.changed", { watchId, change }),
          (signal) => fetch(url, { signal }),
        );
      }
      if (method.startsWith("repositories.")) {
        const action = method.slice("repositories.".length);
        if (
          [
            "snapshot",
            "branches",
            "tree",
            "log",
            "references",
            "blame",
            "line-diff",
            "blob",
            "commit",
            "commit-diff",
            "changes",
            "compare",
          ].includes(action)
        )
          return store.read(action, input as Record<string, unknown>, () =>
            window.requestRepositoryFixture(method, input),
          );
        return requestRepository(method, input).finally(() => store.invalidate());
      }
      if (method === "ui.showWorkspaceMenu") {
        cancelMenu?.();
        const trigger = document.activeElement;
        return new Promise<string | null>((resolve) => {
          const close = (selection: string | null, restoreFocus: boolean) => {
            if (cancelMenu !== cancel) return;
            cancelMenu = null;
            signal.removeEventListener("abort", cancel);
            menuRoot.render(null);
            if (restoreFocus && trigger instanceof HTMLElement) {
              trigger.focus({ preventScroll: true });
            }
            resolve(selection);
          };
          const cancel = () => close(null, false);
          cancelMenu = cancel;
          signal.addEventListener("abort", cancel, { once: true });
          menuRoot.render(
            <WorkspaceActionMenu
              key={++menuId}
              {...(input as WorkspaceMenuRequest)}
              boundary={document.body}
              onClose={close}
            />,
          );
        });
      }
      if (method === "ui.showWorkspaceDialog") {
        cancelDialog?.();
        const { params } = input as { view: string; params: GitDialogRequest };
        const channel = new MessageChannel();
        const bridge = new RpcEndpoint(createExtensionRpcPort(channel.port1), {
          request: requestRepository,
        });
        const endpoint = new RpcEndpoint(createExtensionRpcPort(channel.port2), {});
        const welcome = repositoryWelcome();
        welcome.frame.kind = "workspaceDialog";
        const api = createExtensionApi(endpoint, welcome, new Map());
        const trigger = document.activeElement;
        return new Promise<GitDialogResult | null>((resolve) => {
          const close = (result: GitDialogResult | null) => {
            if (cancelDialog !== cancel) return;
            cancelDialog = null;
            signal.removeEventListener("abort", cancel);
            dialogRoot.render(null);
            endpoint.close();
            bridge.close();
            if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
            resolve(result);
          };
          const cancel = () => close(null);
          cancelDialog = cancel;
          signal.addEventListener("abort", cancel, { once: true });
          dialogRoot.render(
            <GitDialogContent
              key={++dialogId}
              api={api}
              projectId={projectId}
              request={params}
              onClose={close}
            />,
          );
        });
      }
      if (method === "workspace.openMainView" && (input as { id: string }).id === view)
        onOpen?.((input as { params: unknown }).params);
      return requestRepository(method, input);
    },
  });
  return bridge;
}

function connectRepositoryDialog() {
  const { port1, port2 } = new MessageChannel();
  bridgeRepositoryFixture(port2);
  return createExtensionApi(new RpcEndpoint(port1, {}), repositoryWelcome(), new Map());
}

async function startRepositoryView() {
  const { port1, port2 } = new MessageChannel();
  const relay = relayExtensionPage(port1);
  let openParams: unknown = {};
  const endpoint = bridgeRepositoryFixture(createExtensionRpcPort(port2), (params) => {
    openParams = params;
  });
  const transferPort = (event: MessageEvent) => {
    if (event.source !== window || event.data?.type !== "agw-extension/hello") return;
    window.removeEventListener("message", transferPort);
    window.postMessage({ type: "agw-extension/port" }, location.origin, [relay.port]);
    endpoint.emit("welcome", repositoryWelcome());
  };
  window.addEventListener("message", transferPort);
  if (view === "history") await import("../../../../extensions/git/src/history-view");
  else if (view === "compare") await import("../../../../extensions/git/src/compare-view");
  else if (view === "settings") await import("../../../../extensions/git/src/settings");
  else await import("../../../../extensions/git/src/sidebar");
  const api = await connect();
  if (view === "history") await openHistory(api, { repository, ref: "A" });
  if (view === "compare") await openCompare(api, { repository, left: "A", right: "B" });
  await endpoint.request("view.onLoad", { params: openParams });
  await endpoint.request("view.onShow", { params: openParams });
  window.openRepositoryView = async (params) => {
    await endpoint.request("view.onHide", {});
    if (params && "ref" in params) await openHistory(api, { repository, ...params });
    if (params && "left" in params) await openCompare(api, { repository, ...params });
    await endpoint.request("view.onShow", { params: openParams });
  };
}

function OperationFixture() {
  const [open, setOpen] = useState(true);
  const [api] = useState(connectRepositoryDialog);
  const [branches, setBranches] = useState<RepositoryBranchList | null>(null);
  const [commits, setCommits] = useState<RepositoryCommit[]>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    void (async () => {
      await writeProxyUrl(api, search.get("proxyUrl")!);
      if (view === "sync")
        await api.repositories.fetch({ projectId, repository, proxyUrl: search.get("proxyUrl")! });
      if (view === "cherry-pick") {
        const log = await api.repositories.log({ projectId, repository, ref: "B", limit: 2 });
        setCommits(log.commits.reverse());
      }
      setBranches(await api.repositories.branches({ projectId, repository }));
    })().catch((error: unknown) => setError(String(error)));
  }, [api]);

  if (error) return <div role="alert">{error}</div>;
  if (!branches) return null;
  if (view === "sync" || view === "sync-diverged")
    return (
      <ProjectWorkspace
        api={api}
        project={api.context.get().project!}
        request={{ params: {}, sequence: 1 }}
      />
    );
  const props = { api, projectId, repository, branches, open, onClose: () => setOpen(false) };
  return (
    <>
      {(view === "merge" || view === "external-target") && (
        <MergeDialog {...props} initialTarget="A" initialSource="B" />
      )}
      {view.startsWith("update-") && <UpdateRemoteDialog {...props} initialTarget="A" />}
      {view === "cherry-pick" && (
        <CherryPickDialog {...props} initialTarget="A" commits={commits} />
      )}
      {view === "create-branch" && <NewBranchDialog {...props} initialStartPoint="A" />}
      {view === "create-from-commit" && (
        <NewBranchDialog {...props} initialStartPoint={newest} fixedStartPoint />
      )}
    </>
  );
}

function App() {
  const [event, setEvent] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState(false);
  const operation = useRef<AbortSignal | null>(null);
  return (
    <>
      {!closed &&
        (view === "clone" ? (
          <CloneDialog
            busy={busy}
            error={undefined}
            onSubmit={(input, signal) => {
              operation.current = signal;
              setEvent(input);
              setBusy(true);
            }}
            onClose={() => {
              setEvent({ closed: true, aborted: operation.current?.aborted ?? false });
              setClosed(true);
            }}
          />
        ) : (
          <FeatureDialog
            repositories={repositories}
            busy={false}
            error={undefined}
            onSubmit={setEvent}
            onClose={() => setClosed(true)}
          />
        ))}
      <output aria-label="Submitted event">{JSON.stringify(event)}</output>
    </>
  );
}

if (view === "history" || view === "compare" || view === "settings" || view.startsWith("sidebar"))
  void startRepositoryView();
else
  createRoot(document.getElementById("root")!).render(
    view === "clone" || view.endsWith("-feature") ? <App /> : <OperationFixture />,
  );
