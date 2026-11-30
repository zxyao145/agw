import type {
  ContextProject,
  ExtensionApi,
  FeatureRepository,
  RepositoryBranchList,
  RepositoryWorkspaceState,
  WorkspaceFeature,
  WorkspaceRepository,
} from "@agw/extension-sdk";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Download,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitMerge,
  Network,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Undo2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { CloneDialog, FeatureDialog, SwitchBranchDialog, isoDate } from "./dialogs";
import { MergeDialog } from "./operation-dialogs";
import { readProxyUrl } from "./proxy-settings";
import { ProxySettingsForm } from "./proxy-settings-form";
import { errorMessage, type OpenRequest } from "./view";
import { broadcastRefsChanged, listenForRefsChanged } from "./refs-events";
import { fetchRepositoryRefs } from "./repository-refs";
import { openHistory } from "./repository-views";
import { Badge as UiBadge, Button, IconButton, InlineAlert, Spinner } from "./ui";

/**
 * 侧边栏打开管理视图时的参数：打开弹窗或选中 feature。Params when the sidebar opens the management view: open a dialog
 * or select a feature.
 */
export type ManageParams = { action?: "clone" | "feature"; feature?: string; section?: "proxy" };

type Selection = { kind: "main" } | { kind: "proxy" } | { kind: "feature"; name: string };

type Dialog =
  | { kind: "clone" }
  | { kind: "feature"; feature?: string }
  | { kind: "switch"; feature: string; repo: FeatureRepository; branches: string[] }
  | {
      kind: "merge";
      repo: string;
      source: string;
      target: string;
      branches: RepositoryBranchList;
      sourceDirty: boolean;
    };

const DIALOG = "dialog";
const DELETE_FEATURE = "delete-feature";

function without(errors: Readonly<Record<string, string>>, key: string) {
  const next = { ...errors };
  delete next[key];
  return next;
}

function isRepositoryWorkspaceState(value: unknown): value is RepositoryWorkspaceState {
  return (
    typeof value === "object" && value !== null && "repositories" in value && "features" in value
  );
}

function offDefault(repo: WorkspaceRepository): boolean {
  return !repo.error && repo.branch !== repo.defaultBranch;
}

function needsAttention(repo: WorkspaceRepository | FeatureRepository): boolean {
  return Boolean(repo.error) || ("defaultBranch" in repo && offDefault(repo));
}

export function ProjectWorkspace({
  api,
  project,
  request,
}: {
  api: ExtensionApi;
  project: ContextProject;
  request: OpenRequest;
}) {
  const [state, setState] = useState<RepositoryWorkspaceState | null>(null);
  const [branchLists, setBranchLists] = useState<Readonly<Record<string, RepositoryBranchList>>>(
    {},
  );
  const [loadError, setLoadError] = useState("");
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [notice, setNotice] = useState("");
  const [selection, setSelection] = useState<Selection>({ kind: "main" });
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const active = useRef(true);
  const handledRequest = useRef<OpenRequest | null>(null);
  const singleRoot = state?.repositories.some((repo) => repo.path === "") ?? false;

  const refresh = useCallback(async () => {
    setLoadError("");
    try {
      const value = await api.repositories.get(project.id);
      if (active.current) setState(value);
      const lists = await Promise.all(
        value.repositories
          .filter((repo) => !repo.error)
          .map(
            async (repo) =>
              [
                repo.name,
                await api.repositories.branches({ projectId: project.id, repository: repo.name }),
              ] as const,
          ),
      );
      if (active.current) setBranchLists(Object.fromEntries(lists));
    } catch (caught) {
      if (active.current) setLoadError(errorMessage(caught));
    }
  }, [api, project.id]);

  useEffect(() => {
    active.current = true;
    void refresh();
    return () => {
      active.current = false;
    };
  }, [refresh]);

  useEffect(
    () => listenForRefsChanged(api, project.id, () => void refresh()),
    [api, project.id, refresh],
  );

  useEffect(() => {
    if (!state || handledRequest.current === request) return;
    handledRequest.current = request;
    const params = (request.params ?? {}) as ManageParams;
    if (params.feature) setSelection({ kind: "feature", name: params.feature });
    if (params.section === "proxy") setSelection({ kind: "proxy" });
    if (params.action === "clone" && !singleRoot) setDialog({ kind: "clone" });
    if (params.action === "feature") setDialog({ kind: "feature", feature: params.feature });
  }, [request, state, singleRoot]);

  async function run<T>(
    key: string,
    operation: () => Promise<T>,
    done = "",
    changedRepositories: readonly string[] = [],
    signal?: AbortSignal,
  ): Promise<T | null> {
    setPending((previous) => new Set(previous).add(key));
    setErrors((previous) => without(previous, key));
    setNotice("");
    try {
      const value = await operation();
      if (signal?.aborted) return null;
      if (active.current) {
        if (isRepositoryWorkspaceState(value)) {
          setState(value);
          void refresh();
        } else void refresh();
        setNotice(done);
        if (done) api.ui.notify({ type: "success", message: done });
        const repositoriesToRefresh = changedRepositories.length
          ? changedRepositories
          : isRepositoryWorkspaceState(value)
            ? value.repositories.map((repo) => repo.name)
            : [];
        for (const repository of new Set(repositoriesToRefresh))
          broadcastRefsChanged(api, project.id, repository);
      }
      return value;
    } catch (caught) {
      if (active.current && !signal?.aborted)
        setErrors((previous) => ({ ...previous, [key]: errorMessage(caught) }));
      return null;
    } finally {
      if (active.current)
        setPending((previous) => {
          const next = new Set(previous);
          next.delete(key);
          return next;
        });
    }
  }

  function closeDialog() {
    setDialog(null);
    setErrors((previous) => without(previous, DIALOG));
  }

  if (!state)
    return (
      <main aria-busy={!loadError} className="centered">
        {loadError ? (
          <InlineAlert
            tone="error"
            title="Cannot read the repositories"
            onRetry={() => void refresh()}
          >
            {loadError}
          </InlineAlert>
        ) : (
          <Spinner label="Loading repositories" />
        )}
      </main>
    );

  const repositories = state.repositories;
  const feature =
    selection.kind === "feature"
      ? state.features.find((item) => item.name === selection.name)
      : undefined;
  const mainDefaults = new Map(repositories.map((repo) => [repo.name, repo]));
  const busy = pending.size > 0;
  const deleting = pending.has(DELETE_FEATURE);

  async function deleteFeature(item: WorkspaceFeature) {
    const decision = await api.dialog.showMessageBox({
      type: "warning",
      message: `Delete ${item.name}?`,
      detail:
        "Deletes all worktrees in this feature and removes its directory. Git branches are kept. Commit or stash local changes first.",
      buttons: ["Cancel", "Delete feature"],
      defaultId: 0,
      cancelId: 0,
    });
    if (decision !== 1 || !active.current) return;
    const value = await run(
      DELETE_FEATURE,
      () => api.repositories.deleteFeature({ projectId: project.id, feature: item.name }),
      `Feature ${item.name} deleted.`,
      item.repositories.map((repo) => repo.name),
    );
    if (!active.current) return;
    if (!value) {
      await refresh();
      return;
    }
    setSelection((previous) =>
      previous.kind === "feature" && previous.name === item.name ? { kind: "main" } : previous,
    );
  }

  async function merge(item: WorkspaceFeature, repo: FeatureRepository) {
    const main = mainDefaults.get(repo.name);
    if (!main || main.error || !repo.branch) return;
    setPending((previous) => new Set(previous).add(DIALOG));
    setErrors((previous) => without(previous, DIALOG));
    try {
      const branches = await api.repositories.branches({
        projectId: project.id,
        repository: repo.name,
      });
      setDialog({
        kind: "merge",
        repo: repo.name,
        source: repo.branch,
        target: main.defaultBranch,
        branches,
        sourceDirty: repo.dirty,
      });
    } catch (caught) {
      setErrors((previous) => ({ ...previous, [DIALOG]: errorMessage(caught) }));
    } finally {
      setPending((previous) => {
        const next = new Set(previous);
        next.delete(DIALOG);
        return next;
      });
    }
  }

  async function syncAll() {
    for (const repo of repositories.filter((item) => !item.error))
      if (
        !(await run(
          `main/${repo.name}`,
          () => sync(repo.name),
          `${repo.name} synced with origin/${repo.defaultBranch}.`,
          [repo.name],
        ))
      )
        return;
    if (active.current) {
      setNotice("Default branches synced.");
      api.ui.notify({ type: "success", message: "Default branches synced." });
    }
  }

  async function sync(repository: string) {
    const repo = mainDefaults.get(repository);
    if (!repo) throw new Error(`Repository ${repository} is unavailable.`);
    const branches = await fetchRepositoryRefs(api, project.id, repository);
    const remote = branches.remote.find((branch) => branch.name === `origin/${repo.defaultBranch}`);
    if (!remote) throw new Error(`origin/${repo.defaultBranch} does not exist.`);
    return api.repositories.merge({
      projectId: project.id,
      repository,
      target: repo.defaultBranch,
      source: remote.name,
      fastForward: "only",
    });
  }

  async function showHistory(repository: string, ref: string) {
    try {
      await openHistory(api, { repository, ref }, false);
    } catch (caught) {
      setErrors((previous) => ({ ...previous, [repository]: errorMessage(caught) }));
    }
  }

  async function switchBranch(featureName: string, repo: FeatureRepository) {
    setPending((previous) => new Set(previous).add(DIALOG));
    setErrors((previous) => without(previous, DIALOG));
    try {
      const branches = await api.repositories.branches({
        projectId: project.id,
        repository: repo.name,
      });
      setDialog({
        kind: "switch",
        feature: featureName,
        repo,
        branches: branches.local.map((branch) => branch.name),
      });
    } catch (caught) {
      setErrors((previous) => ({ ...previous, [DIALOG]: errorMessage(caught) }));
    } finally {
      setPending((previous) => {
        const next = new Set(previous);
        next.delete(DIALOG);
        return next;
      });
    }
  }

  const content =
    selection.kind === "proxy" ? (
      <ProxySettingsForm api={api} project={project} />
    ) : repositories.length === 0 && state.features.length === 0 ? (
      <Welcome onClone={() => setDialog({ kind: "clone" })} />
    ) : feature ? (
      <section className="panel" aria-label={feature.name}>
        <div className="panel-head">
          <div>
            <h2>{feature.name}</h2>
            <p>
              <code>.worktrees/{feature.name}</code> · branch <code>{feature.name}</code>
            </p>
          </div>
          <div className="actions feature-actions">
            {repositories.some(
              (repo) =>
                !repo.error && !feature.repositories.some((entry) => entry.name === repo.name),
            ) && (
              <Button
                size="sm"
                disabled={deleting}
                onClick={() => setDialog({ kind: "feature", feature: feature.name })}
              >
                <Plus size={16} /> Add repositories
              </Button>
            )}
            <Button size="sm" disabled={busy} onClick={() => void deleteFeature(feature)}>
              <Trash2 size={16} /> {deleting ? "Deleting…" : "Delete feature"}
            </Button>
          </div>
        </div>
        {feature.repositories.length === 0 && (
          <p className="hint">This feature has no worktrees.</p>
        )}
        <ul className="rows">
          {feature.repositories.map((repo) => {
            const key = `${feature.name}/${repo.name}`;
            const main = mainDefaults.get(repo.name);
            const mergeBlock =
              !main || main.error
                ? "The root checkout cannot be read."
                : !repo.branch
                  ? "This worktree has a detached HEAD."
                  : repo.ahead === 0
                    ? `No commits ahead of ${main.defaultBranch}.`
                    : "";
            return (
              <Row
                key={key}
                name={repo.name}
                directory={repo.path}
                busy={pending.has(key)}
                error={errors[key] ?? repo.error ?? undefined}
                status={
                  repo.error ? null : (
                    <>
                      <UiBadge tone="primary">
                        <GitBranch size={13} /> {repo.branch || "detached HEAD"}
                      </UiBadge>
                      {main && !main.error && (
                        <UiBadge title={`Compared with ${main.defaultBranch}`}>
                          <ArrowUp size={12} />
                          {repo.ahead} <ArrowDown size={12} />
                          {repo.behind} vs {main.defaultBranch}
                        </UiBadge>
                      )}
                      {repo.dirty && <UiBadge tone="warning">Uncommitted changes</UiBadge>}
                    </>
                  )
                }
                actions={
                  repo.error ? null : (
                    <>
                      <Button
                        size="sm"
                        disabled={repo.dirty || deleting}
                        title={repo.dirty ? "Commit the worktree changes first." : undefined}
                        onClick={() => void switchBranch(feature.name, repo)}
                      >
                        <GitBranch size={15} /> Switch
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={Boolean(mergeBlock) || deleting}
                        title={mergeBlock || `Merge into ${main?.defaultBranch}`}
                        onClick={() => void merge(feature, repo)}
                      >
                        <GitMerge size={15} /> Merge
                      </Button>
                      <Button size="sm" onClick={() => void showHistory(repo.name, repo.branch)}>
                        <GitBranch size={15} /> History
                      </Button>
                    </>
                  )
                }
              />
            );
          })}
        </ul>
      </section>
    ) : (
      <section className="panel" aria-label="Main checkouts">
        <div className="panel-head">
          <div>
            <h2>Main checkouts</h2>
            <p>
              Each repository at the Project root stays on its default branch. Develop in feature
              worktrees and merge back.
            </p>
          </div>
          <div className="actions">
            <Button size="sm" disabled={singleRoot} onClick={() => setDialog({ kind: "clone" })}>
              <Download size={16} /> Clone
            </Button>
            <Button
              size="sm"
              disabled={busy || repositories.length === 0}
              onClick={() => void syncAll()}
            >
              <RefreshCw size={16} /> Sync all
            </Button>
          </div>
        </div>
        {repositories.length === 0 && <p className="hint">No repositories at the Project root.</p>}
        <ul className="rows">
          {repositories.map((repo) => {
            const key = `main/${repo.name}`;
            const off = offDefault(repo);
            const hasDefaultRemote =
              branchLists[repo.name]?.remote.some(
                (branch) => branch.name === `origin/${repo.defaultBranch}`,
              ) ?? false;
            return (
              <Row
                key={key}
                name={repo.name}
                directory={repo.path || "."}
                busy={pending.has(key)}
                error={errors[key] ?? repo.error ?? undefined}
                status={
                  repo.error ? null : (
                    <>
                      <UiBadge tone={off ? "warning" : "primary"}>
                        <GitBranch size={13} />
                        {off
                          ? `${repo.branch || "detached HEAD"} (default: ${repo.defaultBranch})`
                          : repo.defaultBranch}
                      </UiBadge>
                      {repo.ahead === null ? (
                        <UiBadge tone="outline">No upstream</UiBadge>
                      ) : (
                        (repo.ahead > 0 || repo.behind! > 0) && (
                          <UiBadge title="Compared with the upstream">
                            <ArrowUp size={12} />
                            {repo.ahead} <ArrowDown size={12} />
                            {repo.behind}
                          </UiBadge>
                        )
                      )}
                      {repo.dirty && <UiBadge tone="warning">Uncommitted changes</UiBadge>}
                    </>
                  )
                }
                actions={
                  repo.error ? null : (
                    <>
                      {off && (
                        <Button
                          size="sm"
                          disabled={repo.dirty}
                          title={repo.dirty ? "Commit or stash the changes first." : undefined}
                          onClick={() =>
                            void run(
                              key,
                              () =>
                                api.repositories.restoreDefaultBranch({
                                  projectId: project.id,
                                  repository: repo.name,
                                }),
                              `${repo.name} is back on ${repo.defaultBranch}.`,
                              [repo.name],
                            )
                          }
                        >
                          <Undo2 size={15} /> Restore {repo.defaultBranch}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        disabled={!hasDefaultRemote}
                        title={
                          hasDefaultRemote
                            ? undefined
                            : `origin/${repo.defaultBranch} does not exist.`
                        }
                        onClick={() =>
                          void run(
                            key,
                            () => sync(repo.name),
                            `${repo.name} synced with origin/${repo.defaultBranch}.`,
                            [repo.name],
                          )
                        }
                      >
                        <RefreshCw size={15} /> Sync
                      </Button>
                      <Button
                        size="sm"
                        onClick={() => void showHistory(repo.name, repo.defaultBranch)}
                      >
                        <GitBranch size={15} /> History
                      </Button>
                    </>
                  )
                }
              />
            );
          })}
        </ul>
      </section>
    );

  return (
    <main aria-busy={busy}>
      <header className="top">
        <div>
          <h1>Bare Repository</h1>
          <p>{project.name}</p>
        </div>
        <div className="actions">
          <span role="status" className="notice">
            {notice}
          </span>
          <IconButton aria-label="Refresh" tooltip="Refresh" onClick={() => void refresh()}>
            <RotateCcw size={16} />
          </IconButton>
        </div>
      </header>
      {loadError && (
        <InlineAlert tone="error" className="banner">
          {loadError}
        </InlineAlert>
      )}
      {errors[DELETE_FEATURE] && (
        <InlineAlert tone="error" className="banner">
          {errors[DELETE_FEATURE]}
        </InlineAlert>
      )}
      <div className="layout">
        <nav aria-label="Workspace">
          <Button
            variant="ghost"
            className="nav-item"
            aria-current={!feature && selection.kind !== "proxy" ? "page" : undefined}
            onClick={() => setSelection({ kind: "main" })}
          >
            <FolderGit2 size={16} />
            <span>Main checkouts</span>
            {repositories.some(needsAttention) && <AlertTriangle size={14} className="warn" />}
            <small>{repositories.length}</small>
          </Button>
          <Button
            variant="ghost"
            className="nav-item"
            aria-current={selection.kind === "proxy" ? "page" : undefined}
            onClick={() => setSelection({ kind: "proxy" })}
          >
            <Network size={16} />
            <span>Proxy</span>
          </Button>
          <div className="nav-head">
            <span>Features</span>
            <IconButton
              aria-label="New feature"
              tooltip="New feature"
              disabled={repositories.length === 0}
              onClick={() => setDialog({ kind: "feature" })}
            >
              <Plus size={15} />
            </IconButton>
          </div>
          {state.features.length === 0 && <p className="hint">No features yet.</p>}
          {state.features.map((item) => (
            <Button
              variant="ghost"
              key={item.name}
              className="nav-item"
              data-feature={item.name}
              aria-current={feature?.name === item.name ? "page" : undefined}
              onClick={() => setSelection({ kind: "feature", name: item.name })}
            >
              <GitBranch size={16} />
              <span>{item.name}</span>
              {item.repositories.some(needsAttention) && (
                <AlertTriangle size={14} className="warn" />
              )}
              {item.repositories.some((repo) => repo.dirty) && (
                <i className="dot" title="Uncommitted changes" />
              )}
              <small>{item.repositories.length}</small>
            </Button>
          ))}
        </nav>
        {content}
      </div>
      {dialog?.kind === "clone" && !singleRoot && (
        <CloneDialog
          busy={pending.has(DIALOG)}
          error={errors[DIALOG]}
          onClose={closeDialog}
          onSubmit={async (input, signal) => {
            if (
              await run(
                DIALOG,
                async () =>
                  api.repositories.clone(
                    { projectId: project.id, ...input, proxyUrl: await readProxyUrl(api, signal) },
                    { signal },
                  ),
                "Repository cloned.",
                [],
                signal,
              )
            )
              closeDialog();
          }}
        />
      )}
      {dialog?.kind === "feature" && (
        <FeatureDialog
          feature={dialog.feature}
          repositories={repositories.filter(
            (repo) =>
              !repo.error &&
              !state.features
                .find((item) => item.name === dialog.feature)
                ?.repositories.some((entry) => entry.name === repo.name),
          )}
          busy={pending.has(DIALOG)}
          error={errors[DIALOG]}
          onClose={closeDialog}
          onSubmit={async (input) => {
            const before = new Set(state.features.map((item) => item.name));
            const value = await run(
              DIALOG,
              () =>
                api.repositories.createFeature({
                  projectId: project.id,
                  feature: dialog.feature,
                  date: isoDate(),
                  ...input,
                }),
              "Feature worktrees created.",
              input.repositories,
            );
            if (!value) return;
            const created =
              dialog.feature ?? value.features.find((item) => !before.has(item.name))?.name;
            if (created) setSelection({ kind: "feature", name: created });
            closeDialog();
          }}
        />
      )}
      {dialog?.kind === "switch" && (
        <SwitchBranchDialog
          repository={dialog.repo.name}
          current={dialog.repo.branch}
          branches={dialog.branches}
          busy={pending.has(DIALOG)}
          error={errors[DIALOG]}
          onClose={closeDialog}
          onSubmit={async (input) => {
            if (
              await run(
                DIALOG,
                () =>
                  api.repositories.switchBranch({
                    projectId: project.id,
                    feature: dialog.feature,
                    repository: dialog.repo.name,
                    ...input,
                  }),
                `${dialog.repo.name} switched to ${input.branch}.`,
                [dialog.repo.name],
              )
            )
              closeDialog();
          }}
        />
      )}
      {dialog?.kind === "merge" && (
        <MergeDialog
          api={api}
          projectId={project.id}
          repository={dialog.repo}
          branches={dialog.branches}
          open
          initialTarget={dialog.target}
          initialSource={dialog.source}
          sourceDirty={dialog.sourceDirty}
          onClose={closeDialog}
          onSuccess={() => void refresh()}
        />
      )}
    </main>
  );
}

function Welcome({ onClone }: { onClone: () => void }) {
  return (
    <section className="panel welcome">
      <FolderGit2 size={32} />
      <h2>Develop features with worktrees</h2>
      <p>
        Clone a repository into an empty Project directory or clone repositories into Project
        subdirectories. Existing checkouts appear automatically. Create a feature to develop on a{" "}
        <code>yyMMdd-feature</code> branch in its own worktree.
      </p>
      <p>
        A Project-root repository uses <code>.worktrees/&lt;feature&gt;</code>. Repositories in
        subdirectories use <code>.worktrees/&lt;feature&gt;/&lt;repo&gt;</code>.
      </p>
      <Button variant="primary" onClick={onClone}>
        <Download size={16} /> Clone a repository
      </Button>
    </section>
  );
}

function Row({
  name,
  directory,
  busy,
  error,
  status,
  actions,
}: {
  name: string;
  directory: string;
  busy: boolean;
  error: string | undefined;
  status: ReactNode;
  actions: ReactNode;
}) {
  return (
    <li className="row" data-repository={name} aria-busy={busy}>
      <div className="row-main">
        <div className="row-title">
          <strong>{name}</strong>
          <div className="badges">{status}</div>
        </div>
        <div className="row-dir">
          <FolderOpen size={13} />
          <code>{directory}</code>
        </div>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </div>
      <div className="actions">{busy ? <Spinner label="Working" /> : actions}</div>
    </li>
  );
}
