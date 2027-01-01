import type {
  ContextProject,
  ExtensionApi,
  FeatureRepository,
  RepositoryBranch,
  RepositoryBranchList,
  RepositoryChange,
  RepositoryTreeEntry,
  RepositoryWorkspaceState,
  WorkspaceFeature,
  WorkspaceRepository,
} from "@agw/extension-sdk";
import { Textarea } from "@agw/extension-sdk/ui";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  CloudDownload,
  CloudUpload,
  Download,
  File,
  Folder,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Home,
  Minus,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Undo2,
  Sparkles,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { readCommitMessageSettings } from "./commit-message-settings";
import { repositoryFileTabOptions } from "./file-tab-options";
import { confirmDeleteFeature } from "./dialogs";
import { copyText } from "./git/copy";
import { previewStaging, reconcileChanges, StagingQueue, type StageAction } from "./git/staging";
import {
  buildChangesTree,
  changesNodePath,
  changesTreeRows,
  indexChangeStatuses,
  type ChangeGroupScope,
} from "./git/changes-tree";
import { CHANGE_STATUS_LETTERS, ChangesTree } from "./ui/changes-tree";
import { FileTree } from "./ui/file-tree";
import { errorMessage, startView } from "./view";
import { broadcastRefsChanged, listenForRefsChanged } from "./refs-events";
import {
  fetchRepositoryRefs,
  findRemoteBranch,
  loadLocalBranches,
  remoteBranchName,
  selectRemote,
  useRemoteBranches,
  useRepositoryWatch,
} from "./repository-refs";
import { readProxyUrl } from "./proxy-settings";
import { openCompare, openHistory } from "./repository-views";
import type { ReferenceAction } from "./reference-actions";
import type { FileAction } from "./file-actions";
import {
  readSidebarSelection,
  saveSidebarSelection,
  type SidebarSelection,
} from "./sidebar-selection";
import {
  Button,
  EmptyState,
  IconButton,
  InlineAlert,
  MoreBranches,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Spinner,
  Tabs,
} from "./ui";
import {
  contextMenuAnchor,
  isContextMenuKey,
  useWorkspaceMenu,
  WorkspaceMenuButton,
  type WorkspaceMenuAction,
} from "./ui/workspace-menu";
import {
  GitWorkspaceDialog,
  type GitDialogRequest,
  type GitDialogResult,
} from "./workspace-dialog";
import "./ui/styles.css";

type BranchRowData = {
  branch: RepositoryBranch;
  kind: "worktree" | "local" | "remote";
  location?: string;
  feature?: string;
  detached?: boolean;
};
type SidebarDialog =
  | ReferenceAction
  | FileAction
  | { kind: "clone" }
  | { kind: "feature" }
  | { kind: "merge"; target: string; source?: string }
  | { kind: "rebase"; target: string; upstream?: string }
  | { kind: "new-branch"; startPoint?: string }
  | { kind: "update-remote"; target: string }
  | { kind: "switch"; feature: string; repo: FeatureRepository };

function cloudUri(serverId: string, projectId: string, path: string): string {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  return `agw-cloud://${serverId}/${projectId}/workspace/${encoded}`;
}

function branchRows(
  state: RepositoryWorkspaceState,
  repository: WorkspaceRepository,
  branches: RepositoryBranchList,
): { worktrees: BranchRowData[]; local: BranchRowData[]; remote: Map<string, BranchRowData[]> } {
  const featureByPath = new Map<string, string>();
  const detached: BranchRowData[] = [];
  if (!repository.branch) detached.push(detachedWorktree(repository.path));
  for (const feature of state.features) {
    const item = feature.repositories.find((item) => item.name === repository.name && !item.error);
    if (!item) continue;
    featureByPath.set(item.path, feature.name);
    if (!item.branch) detached.push(detachedWorktree(item.path, feature.name));
  }

  const worktrees: BranchRowData[] = branches.local
    .filter((branch) => branch.checkout !== null)
    .map((branch) => ({
      branch,
      kind: "worktree" as const,
      location: branch.checkout ?? "",
      feature: featureByPath.get(branch.checkout ?? ""),
    }));
  worktrees.unshift(...detached);
  const local = branches.local
    .filter((branch) => branch.checkout === null)
    .map((branch) => ({ branch, kind: "local" as const }));
  const remote = new Map<string, BranchRowData[]>();
  for (const branch of branches.remote) {
    const remoteName = branch.name.split("/", 1)[0] ?? "Remote";
    const values = remote.get(remoteName) ?? [];
    values.push({ branch, kind: "remote" });
    remote.set(remoteName, values);
  }
  return { worktrees, local, remote };
}

function detachedWorktree(path: string, feature?: string): BranchRowData {
  return {
    branch: {
      name: "detached HEAD",
      head: "",
      subject: "",
      committedAt: "",
      upstream: null,
      ahead: null,
      behind: null,
      upstreamGone: false,
      checkout: path,
      checkedOutOutsideProject: false,
      linkedWorktreePaths: [],
    },
    kind: "worktree",
    location: path,
    feature,
    detached: true,
  };
}

function branchCounts(branch: RepositoryBranch): string {
  const values = [
    ...(branch.ahead ? [`↑${branch.ahead}`] : []),
    ...(branch.behind ? [`↓${branch.behind}`] : []),
    ...(branch.upstreamGone ? ["gone"] : []),
  ];
  return values.join(" ");
}

function branchTitle(branch: RepositoryBranch): string {
  return `${branch.subject} · ${new Date(branch.committedAt).toLocaleString()}`;
}

function branchDirty(
  state: RepositoryWorkspaceState,
  repository: WorkspaceRepository,
  row: BranchRowData,
): boolean {
  if (row.feature)
    return Boolean(
      state.features
        .find((feature) => feature.name === row.feature)
        ?.repositories.find((item) => item.name === repository.name)?.dirty,
    );
  if (row.detached) return repository.dirty;
  return (
    row.location === repository.path && repository.branch === row.branch.name && repository.dirty
  );
}

function groupByFilter(rows: readonly BranchRowData[], filter: string): readonly BranchRowData[] {
  if (!filter) return rows;
  const query = filter.trim().toLocaleLowerCase();
  return rows.filter((row) =>
    `${row.branch.name} ${row.location ?? ""} ${row.feature ?? ""}`
      .toLocaleLowerCase()
      .includes(query),
  );
}

function BranchRow({
  api,
  row,
  selected,
  dirty,
  defaultBranch,
  onSelect,
  actions,
}: {
  api: ExtensionApi;
  row: BranchRowData;
  selected: boolean;
  dirty: boolean;
  defaultBranch: string;
  onSelect(pinned: boolean): void;
  actions: readonly WorkspaceMenuAction[];
}) {
  const branch = row.branch;
  const label = row.kind === "remote" ? remoteBranchName(branch.name) : branch.name;
  const { open } = useWorkspaceMenu(api);
  const showContextMenu = (event: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>) => {
    if (actions.length === 0) return;
    event.preventDefault();
    const button =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>("button:not(:disabled)")
        : null;
    const trigger =
      button ?? event.currentTarget.querySelector<HTMLElement>(".branch-row:not(:disabled)");
    open(trigger ?? event.currentTarget, contextMenuAnchor(event), actions);
  };
  return (
    <div
      className="branch-row-wrap"
      tabIndex={row.detached && actions.length > 0 ? -1 : undefined}
      onContextMenu={showContextMenu}
      onKeyDown={(event) => {
        if (isContextMenuKey(event)) showContextMenu(event);
      }}
    >
      <div className="branch-row-container">
        <Button
          variant="ghost"
          size="sm"
          type="button"
          className="branch-row"
          data-branch={branch.name}
          data-selected={selected || undefined}
          aria-current={selected ? "true" : undefined}
          aria-haspopup={actions.length > 0 ? "menu" : undefined}
          title={
            row.detached
              ? "Detached HEAD"
              : row.kind === "worktree"
                ? `${row.location || "Project root"}\n${branchTitle(branch)}`
                : branchTitle(branch)
          }
          disabled={row.detached}
          onClick={() => onSelect(false)}
          onDoubleClick={() => onSelect(true)}
        >
          {row.kind === "worktree" ? (
            row.feature ? (
              <FolderGit2 size={13} />
            ) : (
              <Home size={13} />
            )
          ) : row.kind === "remote" ? (
            <Cloud size={13} />
          ) : (
            <GitBranch size={13} />
          )}
          <span className="branch-row-name">{label}</span>
          {row.kind === "worktree" && (
            <span className="branch-row-path" title={row.location || "Project root"}>
              {row.location || "Project root"}
            </span>
          )}
          {branchCounts(branch) && (
            <span className="branch-row-counts">{branchCounts(branch)}</span>
          )}
          {branch.name === defaultBranch && <span className="branch-row-default">default</span>}
          {dirty && <i className="branch-row-dirty" title="Uncommitted changes" />}
        </Button>
        <WorkspaceMenuButton
          api={api}
          aria-label={`Actions for ${branch.name}`}
          tooltip="Branch actions"
          className="branch-row-menu-trigger"
          disabled={actions.length === 0}
          entries={actions}
        >
          <MoreHorizontal size={14} />
        </WorkspaceMenuButton>
      </div>
    </div>
  );
}

function BranchGroup({
  title,
  rows,
  collapsed,
  onToggle,
  renderRow,
}: {
  title: string;
  rows: readonly BranchRowData[];
  collapsed: boolean;
  onToggle(): void;
  renderRow(row: BranchRowData): React.ReactNode;
}) {
  return (
    <section className="branch-group" aria-label={title}>
      <Button
        variant="ghost"
        size="sm"
        className="branch-group-heading"
        aria-expanded={!collapsed}
        onClick={onToggle}
      >
        {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
        <span>{title}</span>
        <small>{rows.length}</small>
      </Button>
      {!collapsed &&
        rows.map((row) => (
          <div key={`${row.branch.name}:${row.location ?? ""}`}>{renderRow(row)}</div>
        ))}
      {!collapsed && rows.length === 0 && <p className="branch-group-empty">No branches.</p>}
    </section>
  );
}

function RepositorySidebar({
  api,
  serverId,
  project,
}: {
  api: ExtensionApi;
  serverId: string;
  project: ContextProject;
}) {
  const [state, setState] = useState<RepositoryWorkspaceState | null>(null);
  const [selection, setSelection] = useState<SidebarSelection | null>(() =>
    readSidebarSelection(project.id),
  );
  const repositories = state?.repositories.filter((repo) => !repo.error) ?? [];
  const singleRoot = state?.repositories.some((repo) => repo.path === "") ?? false;
  const repo = repositories.find((item) => item.name === selection?.repository) ?? repositories[0];
  const branch =
    repo && selection?.repository === repo.name && selection.branch
      ? selection.branch
      : repo?.branch || repo?.defaultBranch || "";
  const currentTarget = useRef({ repository: repo?.name, branch });
  const [branchList, setBranchList] = useState<RepositoryBranchList | null>(null);
  const [error, setError] = useState("");
  const [treeError, setTreeError] = useState("");
  const [changesError, setChangesError] = useState("");
  const [localBusy, setBusy] = useState(false);
  const [remoteOperation, setRemoteOperation] = useState<"fetch" | "push" | null>(null);
  const operationBusy = localBusy || remoteOperation !== null;
  const pushBranch = branchList?.local.find((item) => item.name === branch);
  const [staging] = useState(() => new StagingQueue());
  const [queued, setQueued] = useState<StageAction[]>([]);
  const pending = useMemo(
    () => queued.filter((action) => action.repository === repo?.name && action.branch === branch),
    [queued, repo?.name, branch],
  );
  const writing = operationBusy || pending.length > 0;
  const selectionRef = useRef(selection);
  const refreshPending = useRef(false);
  const { offline } = useRepositoryWatch(api, project.id, () => {
    if (writing) refreshPending.current = true;
    else return refresh();
  });
  const busy = writing || offline;
  const [tab, setTab] = useState("branches");
  const [filter, setFilter] = useState("");
  const [tree, setTree] = useState<ReadonlyMap<string, RepositoryTreeEntry[]>>(new Map());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [checkout, setCheckout] = useState<string | null>(null);
  const changeMenu = useRef<AbortController | null>(null);
  useEffect(
    () => () => changeMenu.current?.abort(),
    [project.id, repo?.name, branch, checkout, tab],
  );
  const [confirmedChanges, setChanges] = useState<RepositoryChange[]>([]);
  const changes = useMemo(
    () => previewStaging(confirmedChanges, pending),
    [confirmedChanges, pending],
  );
  const [commitMessage, setCommitMessage] = useState("");
  const commitMessageInput = useRef<HTMLTextAreaElement>(null);
  const [generatingMessage, setGeneratingMessage] = useState(false);
  const [collapsedChanges, setCollapsedChanges] = useState<ReadonlySet<string>>(new Set());
  const hasStagedChanges = useMemo(() => changes.some((change) => change.stagedStatus), [changes]);
  const commitUnavailable = busy || checkout === null;
  const canCommit = !commitUnavailable && hasStagedChanges && !!commitMessage.trim();
  const changesTree = useMemo(() => {
    if (tab !== "changes") return [];
    return (
      [
        ["staged", "Staged", "stagedStatus"],
        ["unstaged", "Unstaged", "unstagedStatus"],
      ] as const
    ).map(([id, label, scope]) => {
      const files = changes.flatMap((change) => {
        const status = change[scope];
        return status ? [{ ...change, status }] : [];
      });
      return {
        kind: "group" as const,
        path: id,
        name: label,
        fileCount: files.length,
        children: buildChangesTree(files),
      };
    });
  }, [changes, tab]);
  const [selectedPath, setSelectedPath] = useState("");
  const [selectedDiffScope, setSelectedDiffScope] = useState<ChangeGroupScope | null>(null);
  const [dialog, setDialog] = useState<SidebarDialog | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const generation = useRef(0);
  const directoryVersion = useRef(0);
  const changesRequests = useRef({ issued: 0, handled: 0 });
  const branchesGeneration = useRef(0);
  const appliedSnapshot = useRef<SidebarSelection | null>(null);
  const active = useRef(true);

  const notifyOperationError = useCallback(
    (caught: unknown) => {
      if (active.current) api.ui.notify({ type: "error", message: errorMessage(caught) });
    },
    [api],
  );

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      generation.current += 1;
      branchesGeneration.current += 1;
    };
  }, []);

  const remotePage = useRemoteBranches(
    repo && branchList
      ? { api, projectId: project.id, repository: repo.name, branches: branchList }
      : undefined,
    filter,
  );
  const checkouts = useMemo(() => {
    if (!state || !repo || !branchList)
      return { worktrees: [], local: [], remote: new Map<string, BranchRowData[]>() };
    return branchRows(state, repo, { ...branchList, remote: remotePage.remote });
  }, [state, repo, branchList, remotePage.remote]);

  const loadDirectory = useCallback(
    async (
      path: string,
      gen: number,
      onError = (caught: unknown) => setTreeError(errorMessage(caught)),
    ) => {
      if (!repo || !branch) return null;
      const version = directoryVersion.current;
      try {
        const value = await api.repositories.tree({
          projectId: project.id,
          repository: repo.name,
          ref: branch,
          path,
        });
        if (gen !== generation.current || version !== directoryVersion.current) return null;
        setTree((previous) => new Map(previous).set(path, value.entries));
        if (path === "") {
          setCheckout(value.checkout);
          setTreeError("");
        }
        return value;
      } catch (caught) {
        if (gen !== generation.current || version !== directoryVersion.current) return null;
        onError(caught);
        if (path !== "")
          setExpanded((previous) => {
            const next = new Set(previous);
            next.delete(path);
            return next;
          });
        return null;
      }
    },
    [api, project.id, repo?.name, branch],
  );

  const loadChanges = useCallback(
    async (onError = (caught: unknown) => setChangesError(errorMessage(caught))) => {
      if (!repo || !branch) return;
      const gen = generation.current;
      const requests = changesRequests.current;
      const requestId = ++requests.issued;
      const acceptResponse = () => {
        if (gen !== generation.current || requestId <= requests.handled) return false;
        requests.handled = requestId;
        return true;
      };
      try {
        const value = await api.repositories.changes({
          projectId: project.id,
          repository: repo.name,
          branch,
        });
        if (acceptResponse()) {
          setChanges((previous) => reconcileChanges(previous, value));
          setChangesError("");
        }
      } catch (caught) {
        if (acceptResponse()) onError(caught);
      }
    },
    [api, project.id, repo?.name, branch],
  );

  const refresh = useCallback(
    async (onError = (caught: unknown) => setError(errorMessage(caught)), fresh = false) => {
      const selected = selectionRef.current;
      const requests = changesRequests.current;
      const id = ++requests.issued;
      const current = () =>
        active.current && selected === selectionRef.current && id > requests.handled;
      try {
        const snapshot = await api.repositories.snapshot({
          projectId: project.id,
          ...selected,
          fresh,
        });
        if (!current()) return;
        const branches =
          snapshot.repository && snapshot.branches
            ? await loadLocalBranches(
                api,
                project.id,
                snapshot.repository,
                snapshot.branches,
                fresh,
              )
            : null;
        if (!current()) return;
        requests.handled = id;
        const sameTarget = snapshot.repository === repo?.name && snapshot.branch === branch;
        setState(snapshot.state);
        setBranchList(branches);
        setError("");
        setChangesError("");
        setTreeError("");
        setChanges((previous) => reconcileChanges(previous, snapshot.changes));
        setCheckout(snapshot.tree?.checkout ?? null);
        directoryVersion.current += 1;
        const gen = generation.current;
        setTree((previous) => {
          const next = sameTarget ? new Map(previous) : new Map<string, RepositoryTreeEntry[]>();
          if (snapshot.tree) next.set("", snapshot.tree.entries);
          return next;
        });
        if (!sameTarget) {
          const target =
            snapshot.repository && snapshot.branch
              ? { repository: snapshot.repository, branch: snapshot.branch }
              : null;
          selectionRef.current = target;
          appliedSnapshot.current = target;
          setSelection(target);
        } else {
          await Promise.all([...expanded].map((path) => loadDirectory(path, gen, onError)));
        }
      } catch (caught) {
        if (current()) onError(caught);
      }
    },
    [api, project.id, repo?.name, branch, expanded, loadDirectory],
  );

  function refreshFromToolbar() {
    let reported = false;
    void refresh((caught) => {
      if (reported) return;
      reported = true;
      notifyOperationError(caught);
    }, true);
  }

  useEffect(() => {
    const switchedRepo = currentTarget.current.repository !== repo?.name;
    currentTarget.current = { repository: repo?.name, branch };
    const gen = ++generation.current;
    if (switchedRepo) branchesGeneration.current += 1;
    setExpanded(new Set());
    setCommitMessage("");
    setCollapsedChanges(new Set());
    setTreeError("");
    setChangesError("");
    setSelectedPath("");
    setSelectedDiffScope(null);
    if (
      appliedSnapshot.current?.repository === repo?.name &&
      appliedSnapshot.current?.branch === branch
    ) {
      appliedSnapshot.current = null;
      return;
    }
    setTree(new Map());
    setCheckout(null);
    setChanges([]);
    if (!repo || !branch) return;
    if (switchedRepo) {
      setBranchList(null);
      void refresh();
      return;
    }
    void loadDirectory("", gen);
    if (branchList?.local.some((item) => item.name === branch && item.checkout !== null))
      void loadChanges();
  }, [repo?.name, branch]);

  useEffect(() => {
    if (tab !== "changes") return;
    setCollapsedChanges((previous) => {
      if (previous.size === 0) return previous;
      const paths = new Set(
        changesTreeRows(changesTree).flatMap(({ node, pathKey }) =>
          node.kind !== "file" && previous.has(pathKey) ? [pathKey] : [],
        ),
      );
      return paths.size === previous.size ? previous : paths;
    });
  }, [changesTree, tab]);

  useEffect(() => {
    if (busy || !refreshPending.current) return;
    refreshPending.current = false;
    void refresh();
  }, [busy, refresh]);

  function select(repository: string, branch: string) {
    const value = { repository, branch };
    selectionRef.current = value;
    setSelection(value);
    saveSidebarSelection(project.id, value);
  }

  useEffect(
    () =>
      listenForRefsChanged(api, project.id, (repository, branchToSelect) => {
        if (branchToSelect) {
          const value = { repository, branch: branchToSelect };
          selectionRef.current = value;
          setSelection(value);
        }
        void refresh();
      }),
    [api, project.id, refresh],
  );

  async function setChangesStaged(staged: boolean, path?: string, directory?: boolean) {
    if (!repo || checkout === null || operationBusy || offline) return;
    const action = { repository: repo.name, branch, path, staged, directory };
    const isCurrent = () =>
      active.current &&
      currentTarget.current.repository === repo.name &&
      currentTarget.current.branch === branch;
    setQueued((previous) => [...previous, action]);
    setError("");
    try {
      await staging.enqueue(action, async () => {
        const value = await api.repositories.setChangesStaged({
          projectId: project.id,
          ...action,
        });
        if (!isCurrent()) return;
        const requests = changesRequests.current;
        requests.handled = requests.issued;
        setChanges(value);
        setChangesError("");
      });
    } catch (caught) {
      notifyOperationError(caught);
      if (isCurrent()) void loadChanges();
    } finally {
      if (active.current) setQueued((previous) => previous.filter((item) => item !== action));
    }
  }

  async function commitChanges({ amend = false, noVerify = false } = {}) {
    if (!repo || commitUnavailable) return;
    if (!amend && !hasStagedChanges) {
      api.ui.notify({ type: "info", message: "Stage changes before committing." });
      return;
    }
    const message = commitMessage.trim();
    if (!amend && !message) {
      api.ui.notify({ type: "info", message: "Enter a commit message." });
      return;
    }
    const gen = generation.current;
    setBusy(true);
    try {
      const input = {
        projectId: project.id,
        repository: repo.name,
        branch,
        message,
      };
      if (amend || noVerify)
        await api.repositories.commitChangesWithOptions({ ...input, amend, noVerify });
      else await api.repositories.commitChanges(input);
      if (!active.current) return;
      if (gen === generation.current) {
        const requests = changesRequests.current;
        requests.handled = requests.issued;
        setCommitMessage((draft) => (draft === commitMessage ? "" : draft));
        await loadChanges(notifyOperationError);
      }
      api.ui.notify({ type: "success", message: amend ? "Commit amended." : "Changes committed." });
      broadcastRefsChanged(api, project.id, repo.name);
    } catch (caught) {
      notifyOperationError(caught);
    } finally {
      if (active.current) setBusy(false);
    }
  }

  async function generateCommitMessage(trigger: HTMLButtonElement) {
    if (!repo || checkout === null || !hasStagedChanges || busy) return;
    const gen = generation.current;
    const isCurrent = () => active.current && gen === generation.current;
    setBusy(true);
    setGeneratingMessage(true);
    try {
      const { modelProviderId, instructions } = await readCommitMessageSettings(api, serverId);
      if (!isCurrent() || !trigger.isConnected) return;
      if (!modelProviderId) {
        api.ui.notify({
          type: "info",
          message: "Choose a commit message model in Git settings.",
        });
        return;
      }
      const message = await api.repositories.generateCommitMessage({
        projectId: project.id,
        repository: repo.name,
        branch,
        modelProviderId,
        instructions,
      });
      if (isCurrent()) {
        setCommitMessage((draft) => (draft === commitMessage ? message : draft));
        const { activeElement } = document;
        if (trigger.isConnected && (activeElement === trigger || activeElement === document.body)) {
          commitMessageInput.current?.focus();
        }
      }
    } catch (caught) {
      if (isCurrent()) notifyOperationError(caught);
    } finally {
      if (active.current) {
        setGeneratingMessage(false);
        setBusy(false);
      }
    }
  }

  async function openFile(
    path: string,
    pinned: boolean,
    diffScope: ChangeGroupScope | null = null,
  ) {
    if (!repo) return;
    setSelectedPath(path);
    setSelectedDiffScope(diffScope);
    try {
      const treeGeneration = generation.current;
      if (diffScope) await staging.waitForPath(repo.name, branch, path);
      // 管理页切换工作树会立即清除宿主缓存。Switching a worktree in Manage invalidates the host cache immediately.
      const root = await api.repositories.tree({
        projectId: project.id,
        repository: repo.name,
        ref: branch,
        path: "",
      });
      if (treeGeneration !== generation.current || !active.current) return;
      if (root.checkout !== null)
        await api.workspace.openFile(
          cloudUri(serverId, project.id, root.checkout === "" ? path : `${root.checkout}/${path}`),
          { preview: !pinned, ...(diffScope && { diffScope }) },
        );
      else {
        const file = { repository: repo.name, ref: branch, path };
        const options = await repositoryFileTabOptions(file, !pinned);
        if (treeGeneration !== generation.current) return;
        await api.workspace.openMainView("file", file, options);
      }
    } catch (caught) {
      notifyOperationError(caught);
    }
  }

  function toggle(path: string) {
    if (expanded.has(path)) {
      setExpanded((previous) => {
        const next = new Set(previous);
        next.delete(path);
        return next;
      });
      return;
    }
    setExpanded((previous) => new Set(previous).add(path));
    if (!tree.has(path)) void loadDirectory(path, generation.current, notifyOperationError);
  }

  async function runWorkspace(
    operation: () => Promise<RepositoryWorkspaceState>,
    successMessage: string,
    changedRepositories: readonly string[],
  ): Promise<RepositoryWorkspaceState | null> {
    setBusy(true);
    setError("");
    try {
      const value = await operation();
      setState(value);
      api.ui.notify({ type: "success", message: successMessage });
      const repositoriesToRefresh = changedRepositories.length
        ? changedRepositories
        : value.repositories.map((repository) => repository.name);
      for (const repository of new Set(repositoriesToRefresh))
        broadcastRefsChanged(api, project.id, repository);
      return value;
    } catch (caught) {
      notifyOperationError(caught);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function runFetch() {
    if (!repo) return;
    setRemoteOperation("fetch");
    setError("");
    const gen = branchesGeneration.current;
    try {
      const remote = await selectRemote(api, project.id, repo.name, "Fetch");
      if (!remote) return;
      const first = await fetchRepositoryRefs(api, project.id, repo.name, { remote });
      const value = await loadLocalBranches(api, project.id, repo.name, first);
      if (gen === branchesGeneration.current) setBranchList(value);
      api.ui.notify({ type: "success", message: `Fetched ${repo.name}.` });
    } catch (caught) {
      notifyOperationError(caught);
    } finally {
      setRemoteOperation(null);
    }
  }

  async function runPush(source: RepositoryBranch) {
    if (!repo || !branchList || busy) return;
    const repository = repo.name;
    let destination = source.name;
    const gen = branchesGeneration.current;
    setRemoteOperation("push");
    setError("");
    try {
      const current = await api.repositories.branches({
        projectId: project.id,
        repository,
        query: source.name,
        exact: true,
        fresh: true,
      });
      const local = current.local.find((item) => item.name === source.name);
      if (!local) throw new Error(`Branch ${source.name} no longer exists.`);
      const remote = await selectRemote(api, project.id, repository, "Push", local.upstream);
      if (!remote) return;
      const target = local.upstream?.startsWith(remote + "/")
        ? local.upstream.slice(remote.length + 1)
        : source.name;
      destination = `${remote}/${target}`;
      const remoteHead = (await findRemoteBranch(api, project.id, repository, destination))?.head;
      if (!active.current || gen !== branchesGeneration.current) return;
      const confirmed = await api.ui.showWorkspaceDialog<GitDialogResult>("operation-dialog", {
        kind: "push",
        repository,
        source: source.name,
        destination,
        setUpstream: !local.upstream,
      } satisfies GitDialogRequest);
      if (confirmed?.pushMode !== "normal" && confirmed?.pushMode !== "force") return;
      if (!active.current || gen !== branchesGeneration.current) return;
      const proxyUrl = await readProxyUrl(api);
      const value = await api.repositories.push({
        projectId: project.id,
        repository,
        branch: source.name,
        remote,
        destination: target,
        proxyUrl,
        forceWithLease: confirmed.pushMode === "force" ? (remoteHead ?? "") : undefined,
      });
      const branches = await loadLocalBranches(api, project.id, repository, value);
      if (gen === branchesGeneration.current) setBranchList(branches);
      broadcastRefsChanged(api, project.id, repository);
      api.ui.notify({ type: "success", message: `Pushed ${source.name} to ${destination}.` });
    } catch (caught) {
      notifyOperationError(new Error(`Push to ${destination} failed. ${errorMessage(caught)}`));
    } finally {
      setRemoteOperation(null);
    }
  }

  async function openHistoryFor(row: BranchRowData, pinned: boolean) {
    if (!repo || row.detached) return;
    select(repo.name, row.branch.name);
    try {
      await openHistory(api, { repository: repo.name, ref: row.branch.name }, !pinned);
    } catch (caught) {
      notifyOperationError(caught);
    }
  }

  async function showDialog(
    kind: "merge" | "rebase" | "new-branch" | "update-remote",
    row?: BranchRowData,
    target?: string,
    source?: string,
  ) {
    if (!repo || !branchList) return;
    if (kind === "merge")
      setDialog({
        kind,
        target:
          target ??
          (row?.kind === "remote" ? branchList.defaultBranch : row?.branch.name) ??
          branchList.defaultBranch,
        source: source ?? (row?.kind === "remote" ? row.branch.name : undefined),
      });
    else if (kind === "rebase")
      setDialog({
        kind,
        target: target ?? row?.branch.name ?? branchList.defaultBranch,
        upstream: row?.branch.upstream ?? undefined,
      });
    else if (kind === "new-branch") setDialog({ kind, startPoint: row?.branch.name });
    else
      setDialog({
        kind,
        target: target ?? row?.branch.name ?? branchList.defaultBranch,
      });
  }

  function compareWith(row: BranchRowData) {
    if (!repo || !branchList) return;
    const right = row.branch.upstream ?? branchList.defaultBranch;
    void openCompare(api, { repository: repo.name, left: row.branch.name, right }).catch(
      notifyOperationError,
    );
  }

  async function deleteFeature(feature: WorkspaceFeature) {
    try {
      const confirmed = await confirmDeleteFeature(api, feature);
      if (!confirmed) return;
      await runWorkspace(
        () =>
          api.repositories.deleteFeature({
            projectId: project.id,
            feature: feature.name,
            ...confirmed,
          }),
        `Feature ${feature.name} deleted.`,
        feature.repositories.map((item) => item.name),
      );
    } catch (caught) {
      notifyOperationError(caught);
    }
  }

  async function deleteBranch(row: BranchRowData) {
    if (!repo || row.kind === "remote" || row.detached) return;
    const repository = repo.name;
    const name = row.branch.name;
    const worktrees = row.branch.linkedWorktreePaths;
    const detail = [
      "Unmerged commits may be lost.",
      row.location === repo.path && `The main directory will switch to ${repo.defaultBranch}.`,
      worktrees.length > 0 && ["Worktree directories to delete", ...worktrees].join("\n"),
    ]
      .filter(Boolean)
      .join("\n\n");
    const gen = branchesGeneration.current;
    setBusy(true);
    setError("");
    try {
      const confirmed = await api.dialog.showMessageBox({
        type: "warning",
        message: `Force delete local branch "${name}"?`,
        detail,
        buttons: ["Cancel", "Force delete"],
        defaultId: 0,
        cancelId: 0,
      });
      if (confirmed !== 1 || !active.current) return;
      const value = await api.repositories.deleteBranch({
        projectId: project.id,
        repository,
        name,
        expectedWorktreePaths: worktrees,
      });
      const branches = await loadLocalBranches(api, project.id, repository, value);
      if (gen === branchesGeneration.current) {
        branchesGeneration.current += 1;
        setBranchList(branches);
      }
      api.ui.notify({ type: "success", message: `Branch ${name} deleted.` });
      if (selectionRef.current?.repository === repository && selectionRef.current.branch === name) {
        const fallbackBranch =
          value.local.find((branch) => branch.checkout === repo.path)?.name ?? value.defaultBranch;
        select(repository, fallbackBranch);
      }
      broadcastRefsChanged(api, project.id, repository);
    } catch (caught) {
      notifyOperationError(caught);
      if (active.current) await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function checkoutBranch(row: BranchRowData) {
    if (!repo) return;
    const repository = repo.name;
    const previousSelection = selectionRef.current;
    const value = await runWorkspace(
      () =>
        api.repositories.checkout({
          projectId: project.id,
          repository,
          name: row.branch.name,
          remote: row.kind === "remote",
        }),
      `Checked out ${row.branch.name}.`,
      [repository],
    );
    const branch = value?.repositories.find((item) => item.name === repository)?.branch;
    if (
      branch &&
      (selectionRef.current === previousSelection ||
        selectionRef.current?.repository === repository)
    )
      select(repository, branch);
  }

  async function removeWorktree(repository: string, checkout: string) {
    try {
      const decision = await api.dialog.showMessageBox({
        type: "warning",
        message: `Delete directory ${checkout}?`,
        detail:
          "This removes the worktree directory. Local branches are kept. Commit or stash any changes before removing it.",
        buttons: ["Cancel", "Delete Directory"],
        defaultId: 0,
        cancelId: 0,
      });
      if (decision !== 1 || !active.current) return;
      await runWorkspace(
        () => api.repositories.removeWorktree({ projectId: project.id, repository, checkout }),
        `Removed worktree ${checkout}.`,
        [repository],
      );
    } catch (caught) {
      notifyOperationError(caught);
    }
  }

  function actionsFor(row: BranchRowData): WorkspaceMenuAction[] {
    if (!repo || !branchList) return [];
    const checkout = row.location;
    const isLinkedWorktree = row.kind === "worktree" && !!checkout && checkout !== repo.path;
    const canDeleteBranch =
      row.kind !== "remote" && !row.detached && row.branch.name !== branchList.defaultBranch;
    const removeActions: WorkspaceMenuAction[] = [];
    if (isLinkedWorktree) {
      removeActions.push({
        id: "delete-directory",
        label: "Delete Directory",
        icon: "Trash",
        disabled: busy,
        destructive: true,
        run: () => void removeWorktree(repo.name, checkout),
      });
      if (canDeleteBranch)
        removeActions.push({
          id: "delete-directory-and-branch",
          label: "Delete Directory & Branch",
          icon: "Trash",
          disabled: busy,
          destructive: true,
          run: () => void deleteBranch(row),
        });
    }
    if (row.detached) {
      if (!row.feature) return removeActions;
      const feature = state!.features.find((item) => item.name === row.feature)!;
      return [
        ...removeActions,
        {
          id: "delete-feature",
          label: "Delete feature…",
          icon: "Trash",
          run: () => void deleteFeature(feature),
        },
      ];
    }
    const isMainCheckout = row.kind === "worktree" && !row.feature && row.location === repo.path;
    const sourceCheckout = row.kind === "worktree" ? row.feature : undefined;
    const actions: WorkspaceMenuAction[] = [
      {
        id: "checkout",
        label: "Checkout",
        icon: "GitBranch",
        disabled: busy,
        run: () => void checkoutBranch(row),
      },
      {
        id: "show-history",
        label: "Show history",
        icon: "GitBranch",
        run: () => void openHistoryFor(row, true),
      },
      { id: "compare", label: "Compare with…", icon: "GitMerge", run: () => compareWith(row) },
      ...(row.kind === "remote"
        ? [
            {
              id: "delete-remote-branch",
              label: "Delete remote branch…",
              destructive: true,
              disabled: busy,
              run: () =>
                setDialog({
                  kind: "delete-remote-branch",
                  branch: row.branch.name,
                  head: row.branch.head,
                }),
            },
          ]
        : [
            {
              id: "rename-branch",
              label: "Rename branch…",
              disabled: busy,
              run: () => setDialog({ kind: "rename-branch", branch: row.branch.name }),
            },
            {
              id: "set-upstream",
              label: "Set upstream…",
              disabled: busy,
              run: () =>
                setDialog({
                  kind: "set-upstream",
                  branch: row.branch.name,
                  upstream: row.branch.upstream ?? undefined,
                }),
            },
          ]),
      ...(row.kind === "remote"
        ? []
        : [
            {
              id: "update-remote",
              label: "Update from remote…",
              icon: "RefreshCw",
              run: () => void showDialog("update-remote", row),
            },
            {
              id: "push",
              label: "Push…",
              icon: "CloudUpload",
              disabled: busy,
              run: () => void runPush(row.branch),
            },
          ]),
      {
        id: "merge",
        label: "Merge into",
        icon: "GitMerge",
        run: () => void showDialog("merge", row),
      },
      ...(row.kind === "remote"
        ? []
        : [
            {
              id: "rebase",
              label: "Rebase",
              icon: "GitBranch",
              run: () => void showDialog("rebase", row),
            },
          ]),
      {
        id: "new-branch",
        label: "New branch",
        icon: "Plus",
        run: () => void showDialog("new-branch", row),
      },
      {
        id: "copy-branch",
        label: "Copy branch name",
        icon: "Copy",
        run: () => void copyText(api, row.branch.name, `Copied ${row.branch.name}.`),
      },
    ];
    if (sourceCheckout) {
      const feature = state!.features
        .find((item) => item.name === sourceCheckout)!
        .repositories.find((item) => item.name === repo.name)!;
      actions.push(
        {
          id: "merge-default",
          label: "Merge into default branch",
          icon: "GitMerge",
          run: () => void showDialog("merge", row, repo.defaultBranch, row.branch.name),
        },
        {
          id: "switch-branch",
          label: "Switch branch…",
          icon: "GitBranch",
          disabled: busy,
          run: () =>
            setDialog({
              kind: "switch",
              feature: sourceCheckout,
              repo: feature,
            }),
        },
      );
    }
    if (isMainCheckout && row.branch.name !== repo.defaultBranch) {
      actions.push({
        id: "restore-default",
        label: "Restore default branch",
        icon: "Undo2",
        disabled: busy,
        run: () =>
          void runWorkspace(
            () =>
              api.repositories.restoreDefaultBranch({
                projectId: project.id,
                repository: repo.name,
              }),
            `${repo.name} is back on ${repo.defaultBranch}.`,
            [repo.name],
          ),
      });
    }
    if (canDeleteBranch && !isLinkedWorktree) {
      actions.push({
        id: "delete-branch",
        label: "Delete",
        icon: "Trash",
        destructive: true,
        disabled: busy,
        run: () => void deleteBranch(row),
      });
    }
    actions.push(...removeActions);
    return actions;
  }

  if (!state)
    return (
      <main className="sidebar" aria-busy={!error && !offline}>
        {error || offline ? (
          <EmptyState
            title="Cannot read repositories"
            description={error || "Connection lost. Reconnecting…"}
            action={<Button onClick={() => void refresh()}>Try again</Button>}
          />
        ) : (
          <Skeleton rows={8} />
        )}
      </main>
    );

  const allWorktrees = groupByFilter(checkouts.worktrees, filter);
  const allLocal = groupByFilter(checkouts.local, filter);
  let form: GitDialogRequest | null = null;
  if (dialog?.kind === "clone") {
    if (!singleRoot) form = { kind: "clone", notifyErrors: true };
  } else if (dialog?.kind === "feature") {
    form = {
      kind: "feature",
      notifyErrors: true,
      repositories: repositories.filter((item) => !item.error),
      existingFeatures: state.features.map((item) => item.name),
      selectedRepository: repo?.name,
    };
  } else if (dialog?.kind === "switch") {
    form = {
      kind: "switch",
      notifyErrors: true,
      feature: dialog.feature,
      repository: dialog.repo.name,
      current: dialog.repo.branch,
    };
  } else if (dialog && repo) {
    form = {
      ...dialog,
      repository: repo.name,
      notifyErrors: true,
      ...(dialog.kind === "merge" && {
        sourceDirty: state.features.some((feature) =>
          feature.repositories.some(
            (item) => item.name === repo.name && item.branch === dialog.source && item.dirty,
          ),
        ),
      }),
    };
  }

  return (
    <main className="sidebar" aria-busy={busy}>
      <header className="sidebar-head">
        {repo && (
          <Select
            value={repo.name}
            onValueChange={(name) => {
              const next = repositories.find((item) => item.name === name)!;
              select(next.name, next.branch || next.defaultBranch);
            }}
          >
            <SelectTrigger aria-label="Repository" className="sidebar-repository">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" side="bottom" align="start" avoidCollisions={false}>
              {repositories.map((item) => (
                <SelectItem key={item.name} value={item.name}>
                  {item.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <div className="actions">
          {repo && (
            <IconButton
              aria-label="Fetch"
              tooltip="Fetch from remote"
              disabled={busy}
              onClick={() => void runFetch()}
            >
              {remoteOperation === "fetch" ? (
                <Spinner label="Fetching" />
              ) : (
                <CloudDownload size={15} />
              )}
            </IconButton>
          )}
          {repo && (
            <IconButton
              aria-label="Push"
              tooltip={pushBranch ? `Push ${pushBranch.name}` : "Select a local branch to push"}
              disabled={busy || !pushBranch}
              onClick={() => pushBranch && void runPush(pushBranch)}
            >
              {remoteOperation === "push" ? <Spinner label="Pushing" /> : <CloudUpload size={15} />}
            </IconButton>
          )}
          <IconButton aria-label="Refresh" tooltip="Refresh" onClick={refreshFromToolbar}>
            <RotateCcw size={15} />
          </IconButton>
          <WorkspaceMenuButton
            api={api}
            aria-label="New"
            tooltip="New"
            disabled={!repo}
            entries={[
              {
                id: "new-branch",
                label: "New branch…",
                icon: "GitBranch",
                disabled: !repo,
                run: () => void showDialog("new-branch"),
              },
              {
                id: "new-feature",
                label: "New feature…",
                icon: "FolderGit2",
                disabled: !repo,
                run: () => setDialog({ kind: "feature" }),
              },
              {
                id: "clone",
                label: "Clone repository…",
                icon: "Download",
                disabled: singleRoot,
                disabledReason: singleRoot
                  ? "The Project root is already a repository."
                  : undefined,
                run: () => setDialog({ kind: "clone" }),
              },
            ]}
          >
            <Plus size={15} />
          </WorkspaceMenuButton>
          <WorkspaceMenuButton
            api={api}
            aria-label="More"
            tooltip="More"
            entries={[
              {
                id: "manage-repositories",
                label: "Manage repositories",
                icon: "Settings2",
                run: () =>
                  void api.workspace.openMainView("repositories", {}).catch(notifyOperationError),
              },
              {
                id: "remotes",
                label: "Remotes…",
                icon: "Network",
                disabled: !repo || busy,
                run: () => setDialog({ kind: "remotes" }),
              },
              {
                id: "tags",
                label: "Tags…",
                icon: "Tag",
                disabled: !repo || busy || !branch,
                run: () => setDialog({ kind: "tags", ref: branch }),
              },
              {
                id: "proxy-settings",
                label: "Proxy settings",
                icon: "Network",
                run: () =>
                  void api.workspace
                    .openMainView("repositories", { section: "proxy" })
                    .catch(notifyOperationError),
              },
            ]}
          >
            <MoreHorizontal size={15} />
          </WorkspaceMenuButton>
        </div>
      </header>
      {offline && (
        <InlineAlert tone="warning">Reconnecting. Repository data may be out of date.</InlineAlert>
      )}
      {error && (
        <InlineAlert className="inset" tone="error">
          {error}
        </InlineAlert>
      )}
      {!repo ? (
        <div className="sidebar-empty">
          <p>No repositories found in this Project.</p>
          <Button
            variant="primary"
            disabled={singleRoot}
            onClick={() => setDialog({ kind: "clone" })}
          >
            <Download size={15} /> Clone a repository
          </Button>
        </div>
      ) : (
        <>
          <div className="sidebar-tabs">
            <Tabs
              label="Repository views"
              value={tab}
              onValueChange={setTab}
              variant="segmented"
              items={[
                { value: "branches", label: "Branches" },
                { value: "files", label: "Files" },
                {
                  value: "changes",
                  label: "Changes",
                  count: changes.length || undefined,
                  disabled: checkout === null,
                  disabledReason:
                    checkout === null
                      ? "Only checked-out branches have uncommitted changes."
                      : undefined,
                },
              ]}
            />
          </div>
          {tab === "branches" ? (
            <>
              <input
                className="branch-filter"
                type="search"
                aria-label="Filter branches"
                placeholder="Filter branches"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
              {!branchList ? (
                <Skeleton className="sidebar-branch-groups" rows={7} />
              ) : (
                <div className="sidebar-branch-groups">
                  <BranchGroup
                    title="Worktrees"
                    rows={allWorktrees}
                    collapsed={collapsed.has("worktrees")}
                    onToggle={() =>
                      setCollapsed((previous) => toggleCollapsed(previous, "worktrees"))
                    }
                    renderRow={(row) => (
                      <BranchRow
                        api={api}
                        row={row}
                        selected={branch === row.branch.name}
                        dirty={branchDirty(state, repo, row)}
                        defaultBranch={branchList.defaultBranch}
                        onSelect={(pinned) => void openHistoryFor(row, pinned)}
                        actions={actionsFor(row)}
                      />
                    )}
                  />
                  <BranchGroup
                    title="Local"
                    rows={allLocal}
                    collapsed={collapsed.has("local")}
                    onToggle={() => setCollapsed((previous) => toggleCollapsed(previous, "local"))}
                    renderRow={(row) => (
                      <BranchRow
                        api={api}
                        row={row}
                        selected={branch === row.branch.name}
                        dirty={false}
                        defaultBranch={branchList.defaultBranch}
                        onSelect={(pinned) => void openHistoryFor(row, pinned)}
                        actions={actionsFor(row)}
                      />
                    )}
                  />
                  {[...checkouts.remote].map(([remote, remoteRows]) => {
                    const rows = groupByFilter(remoteRows, filter);
                    return (
                      <BranchGroup
                        key={remote}
                        title={`Remote ${remote}`}
                        rows={rows}
                        collapsed={collapsed.has(`remote:${remote}`)}
                        onToggle={() =>
                          setCollapsed((previous) => toggleCollapsed(previous, `remote:${remote}`))
                        }
                        renderRow={(row) => (
                          <BranchRow
                            api={api}
                            row={row}
                            selected={branch === row.branch.name}
                            dirty={false}
                            defaultBranch={branchList.defaultBranch}
                            onSelect={(pinned) => void openHistoryFor(row, pinned)}
                            actions={actionsFor(row)}
                          />
                        )}
                      />
                    );
                  })}
                  <MoreBranches page={remotePage} />
                </div>
              )}
            </>
          ) : (
            <>
              <div className="location">
                <GitBranch size={13} />
                <span className="location-branch" title={branch}>
                  {branch}
                </span>
                <span className="location-detail">
                  {checkout === null
                    ? "Committed tree · read-only"
                    : `On disk · ${checkout || "Project root"}`}
                </span>
              </div>
              {tab === "changes" ? (
                <>
                  <form
                    className="sidebar-commit-form"
                    aria-label="Commit changes"
                    onKeyDown={(event) => {
                      if (
                        event.key !== "Enter" ||
                        !(event.metaKey || event.ctrlKey) ||
                        event.nativeEvent.isComposing
                      )
                        return;
                      event.preventDefault();
                      if (!event.repeat) void commitChanges();
                    }}
                  >
                    <div className="sidebar-commit-message">
                      <Textarea
                        ref={commitMessageInput}
                        aria-label="Commit message"
                        aria-keyshortcuts="Meta+Enter Control+Enter"
                        placeholder={`Message (${navigator.platform.startsWith("Mac") ? "⌘Enter" : "Ctrl+Enter"} to commit)`}
                        rows={1}
                        value={commitMessage}
                        onChange={(event) => setCommitMessage(event.target.value)}
                        disabled={checkout === null}
                      />
                      <IconButton
                        variant="ghost"
                        aria-label="Generate commit message"
                        aria-busy={generatingMessage}
                        tooltip="Generate commit message from staged changes"
                        disabled={busy || checkout === null || !hasStagedChanges}
                        onClick={(event) => void generateCommitMessage(event.currentTarget)}
                      >
                        {generatingMessage ? (
                          <Spinner label="Generating commit message" />
                        ) : (
                          <Sparkles size={14} />
                        )}
                      </IconButton>
                    </div>
                    <div className="sidebar-commit-actions">
                      <Button
                        type="button"
                        variant="primary"
                        disabled={!canCommit}
                        onClick={() => void commitChanges()}
                      >
                        <Check size={14} aria-hidden="true" />
                        Commit
                      </Button>
                      <WorkspaceMenuButton
                        key={JSON.stringify([repo.name, branch])}
                        api={api}
                        aria-label="Commit options"
                        tooltip="Commit options"
                        variant="primary"
                        size="md"
                        disabled={commitUnavailable}
                        entries={[
                          {
                            id: "commit",
                            label: "Commit",
                            disabled: !canCommit,
                            run: () => void commitChanges(),
                          },
                          {
                            id: "amend",
                            label: "Commit (Amend)",
                            run: () => void commitChanges({ amend: true }),
                          },
                          {
                            id: "no-verify",
                            label: "Commit (No Verify)",
                            disabled: !canCommit,
                            run: () => void commitChanges({ noVerify: true }),
                          },
                          {
                            id: "amend-no-verify",
                            label: "Commit (Amend, No Verify)",
                            run: () => void commitChanges({ amend: true, noVerify: true }),
                          },
                        ]}
                      >
                        <ChevronDown size={14} aria-hidden="true" />
                      </WorkspaceMenuButton>
                    </div>
                  </form>
                  {changesError ? (
                    <InlineAlert tone="error" className="inset">
                      {changesError}
                    </InlineAlert>
                  ) : (
                    <>
                      {changes.length === 0 && <p className="hint">No uncommitted changes.</p>}
                      <ChangesTree
                        key={JSON.stringify([repo.name, branch])}
                        nodes={changesTree}
                        collapsed={collapsedChanges}
                        label="Uncommitted changes"
                        selectedPath={selectedPath}
                        selectedGroup={selectedDiffScope}
                        renderAction={({ node, group }) =>
                          group && (
                            <>
                              {group === "unstaged" &&
                                node.kind === "file" &&
                                node.file.status !== "conflicted" && (
                                  <IconButton
                                    variant="ghost"
                                    aria-label={`Discard changes to ${node.path}`}
                                    tooltip="Discard changes"
                                    disabled={busy}
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      setDialog({
                                        kind: "discard",
                                        branch,
                                        path: node.path,
                                        status: node.file.status,
                                      });
                                    }}
                                  >
                                    <Undo2 size={14} />
                                  </IconButton>
                                )}
                              <ChangeIndexButton
                                staged={group === "unstaged"}
                                path={node.kind === "group" ? undefined : changesNodePath(node)}
                                directory={node.kind === "directory"}
                                disabled={
                                  operationBusy ||
                                  checkout === null ||
                                  (node.kind === "group" && node.fileCount === 0)
                                }
                                onChange={setChangesStaged}
                              />
                            </>
                          )
                        }
                        onCollapsedChange={setCollapsedChanges}
                        onMenu={({ node }, anchor) => {
                          if (busy || checkout === null) return;
                          changeMenu.current?.abort();
                          const controller = new AbortController();
                          changeMenu.current = controller;
                          void api.ui
                            .showRepositoryChangeMenu(
                              {
                                anchor,
                                projectId: project.id,
                                repository: repo.name,
                                branch,
                                checkout,
                                path: changesNodePath(node),
                                directory: node.kind === "directory",
                              },
                              { signal: controller.signal },
                            )
                            .catch((error: unknown) => {
                              if (!controller.signal.aborted) notifyOperationError(error);
                            });
                        }}
                        onOpen={(change, row) => void openFile(change.path, false, row.group)}
                        onPin={(change, row) => void openFile(change.path, true, row.group)}
                      />
                    </>
                  )}
                </>
              ) : (
                <div className="tree">
                  {treeError && (
                    <InlineAlert tone="error" className="inset">
                      {treeError}
                    </InlineAlert>
                  )}
                  {tree.has("") ? (
                    <SidebarFiles
                      tree={tree}
                      expanded={expanded}
                      selectedPath={selectedPath}
                      changes={checkout !== null ? changes : []}
                      onToggle={toggle}
                      onOpen={(path, pinned) => void openFile(path, pinned)}
                      api={api}
                      onHistory={(path) =>
                        void openHistory(
                          api,
                          { repository: repo.name, ref: branch, filter: { path } },
                          false,
                        ).catch(notifyOperationError)
                      }
                      onBlame={(path) => setDialog({ kind: "blame", ref: branch, path })}
                    />
                  ) : (
                    !treeError && <Skeleton rows={5} />
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}
      {form && dialog && (
        <GitWorkspaceDialog
          api={api}
          identity={dialog}
          request={form}
          onClose={() => setDialog(null)}
          onSuccess={(result) => {
            if (result.checkout) select(result.checkout.name, result.checkout.branch);
            if (form.kind !== "new-branch") void refresh();
          }}
        />
      )}
    </main>
  );
}

function toggleCollapsed(previous: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(previous);
  if (!next.delete(key)) next.add(key);
  return next;
}

function ChangeIndexButton({
  staged,
  path,
  directory,
  disabled,
  onChange,
}: {
  staged: boolean;
  path?: string;
  directory?: boolean;
  disabled: boolean;
  onChange(staged: boolean, path?: string, directory?: boolean): void;
}) {
  const label = `${staged ? "Stage" : "Unstage"} ${path ?? "All"}`;
  return (
    <IconButton
      variant="ghost"
      aria-label={label}
      tooltip={label}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onChange(staged, path, directory);
      }}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {staged ? <Plus size={14} /> : <Minus size={14} />}
    </IconButton>
  );
}

function SidebarFiles({
  api,
  onHistory,
  onBlame,
  tree,
  expanded,
  selectedPath,
  changes,
  onToggle,
  onOpen,
}: {
  api: ExtensionApi;
  onHistory(path: string): void;
  onBlame(path: string): void;
  tree: ReadonlyMap<string, RepositoryTreeEntry[]>;
  expanded: ReadonlySet<string>;
  selectedPath: string;
  changes: RepositoryChange[];
  onToggle(path: string): void;
  onOpen(path: string, pinned: boolean): void;
}) {
  const { open: openMenu } = useWorkspaceMenu(api);
  const statuses = useMemo(() => indexChangeStatuses(changes), [changes]);
  if (!tree.get("")?.length) return <p className="hint">Empty repository.</p>;
  return (
    <FileTree tree={tree} expanded={expanded} label="Files">
      {(entry, depth, open) => {
        const showMenu = (
          event: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>,
        ) => {
          if (entry.isDirectory) return;
          event.preventDefault();
          openMenu(event.currentTarget, contextMenuAnchor(event), [
            { id: "file-history", label: "File history", run: () => onHistory(entry.path) },
            { id: "blame", label: "Blame", run: () => onBlame(entry.path) },
          ]);
        };
        const status = statuses.get(entry.isDirectory ? `${entry.path}/` : entry.path);
        return (
          <Button
            variant="ghost"
            size="sm"
            className="tree-item"
            style={{ paddingLeft: 6 + depth * 12 }}
            aria-current={selectedPath === entry.path ? "true" : undefined}
            data-path={entry.path}
            onContextMenu={showMenu}
            onKeyDown={(event) => {
              if (isContextMenuKey(event)) showMenu(event);
            }}
            title={entry.path}
            onClick={() => (entry.isDirectory ? onToggle(entry.path) : onOpen(entry.path, false))}
            onDoubleClick={entry.isDirectory ? undefined : () => onOpen(entry.path, true)}
          >
            {entry.isDirectory ? (
              open ? (
                <ChevronDown size={14} />
              ) : (
                <ChevronRight size={14} />
              )
            ) : (
              <span className="chevron-space" />
            )}
            {entry.isDirectory ? (
              open ? (
                <FolderOpen size={14} />
              ) : (
                <Folder size={14} />
              )
            ) : (
              <File size={14} />
            )}
            <span className="name">{entry.name}</span>
            {status && !entry.isDirectory && (
              <span className={`status ${status}`}>{CHANGE_STATUS_LETTERS[status]}</span>
            )}
            {status && entry.isDirectory && <i className={`dot ${status}`} />}
          </Button>
        );
      }}
    </FileTree>
  );
}

startView(({ api, context, project }) => (
  <RepositorySidebar api={api} serverId={context.server.id} project={project} />
));
