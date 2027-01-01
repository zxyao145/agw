import type {
  ContextProject,
  ExtensionApi,
  RepositoryBranchList,
  RepositoryCompare,
  RepositoryCompareCommit,
} from "@agw/extension-sdk";
import { ArrowLeftRight, CloudDownload, RotateCcw } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import {
  Avatar,
  Button,
  Checkbox,
  EmptyState,
  InlineAlert,
  RefPicker,
  Spinner,
  Tooltip,
  VirtualList,
} from "./ui";
import { GitWorkspaceDialog } from "./workspace-dialog";
import { formatCommitDateTooltip, formatCompareDate } from "./git/time";
import { listenForRefsChanged } from "./refs-events";
import {
  branchRefGroups,
  useFetchAndRefresh,
  useRepositoryBranches,
  useRepositoryWatch,
} from "./repository-refs";
import { openHistory, type CompareParams } from "./repository-views";
import { errorMessage, startView, type OpenRequest } from "./view";
import "./compare.css";
import "./ui/styles.css";

type CompareSide = "left" | "right";
type SelectionModifiers = Pick<MouseEvent<HTMLDivElement>, "shiftKey" | "metaKey" | "ctrlKey">;

function isCompareParams(value: unknown): value is CompareParams {
  const params = value as Partial<CompareParams> | null;
  return Boolean(params?.repository && params.left && params.right);
}

function compareKey(params: CompareParams | null): string {
  return params ? `${params.repository}\u0000${params.left}\u0000${params.right}` : "";
}

function CompareColumn({
  side,
  ref,
  other,
  commits,
  count,
  truncated,
  selection,
  onSelect,
  onShowHistory,
}: {
  side: CompareSide;
  ref: string;
  other: string;
  commits: readonly RepositoryCompareCommit[];
  count: number;
  truncated: boolean;
  selection: ReadonlySet<string>;
  onSelect(commit: RepositoryCompareCommit, index: number, event: SelectionModifiers): void;
  onShowHistory(commit: RepositoryCompareCommit): void;
}) {
  const visible = commits;
  return (
    <section className="compare-column" aria-label={`Only in ${ref}`}>
      <header className="compare-column-head">
        <strong>Only in {ref}</strong>
        <span>{count}</span>
      </header>
      <div className="compare-list-head" aria-hidden="true">
        <span>Date</span>
        <span>Author</span>
        <span>Message</span>
        <span>Commit</span>
      </div>
      <VirtualList
        items={visible}
        getItemKey={(commit) => commit.id}
        estimateSize={30}
        label={`Commits only in ${ref}`}
        className="compare-commit-list"
        renderItem={(commit, index) => (
          <div
            role="button"
            tabIndex={0}
            aria-pressed={selection.has(commit.id)}
            className={[
              "compare-commit-row",
              selection.has(commit.id) && "selected",
              commit.equivalent && "equivalent",
            ]
              .filter(Boolean)
              .join(" ")}
            data-testid="compare-commit"
            data-commit-id={commit.id}
            data-side={side}
            onClick={(event) => onSelect(commit, index, event)}
            onDoubleClick={() => onShowHistory(commit)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onSelect(commit, index, event);
              }
            }}
          >
            <Tooltip
              content={
                commit.equivalent
                  ? `The same change is also on ${other}`
                  : formatCommitDateTooltip(commit.committedAt)
              }
            >
              <span className="compare-date">
                {commit.equivalent && (
                  <span
                    className="equivalent-mark"
                    aria-label={`The same change is also on ${other}`}
                  >
                    =
                  </span>
                )}
                <time dateTime={commit.committedAt}>{formatCompareDate(commit.committedAt)}</time>
              </span>
            </Tooltip>
            <span className="compare-author">
              <Avatar name={commit.authorName} email={commit.authorEmail} />
              {commit.authorName}
            </span>
            <span className="compare-message" title={commit.subject}>
              {commit.subject}
            </span>
            <code className="compare-hash">{commit.id.slice(0, 7)}</code>
          </div>
        )}
      />
      {truncated && <p className="compare-truncated">Showing the newest 1000 of {count} commits</p>}
      {!truncated && visible.length === 0 && <EmptyState title="No unique commits" />}
    </section>
  );
}

function ComparePage({
  api,
  project,
  request,
}: {
  api: ExtensionApi;
  project: ContextProject;
  request: OpenRequest;
}) {
  const [params, setParams] = useState<CompareParams | null>(() =>
    isCompareParams(request.params) ? request.params : null,
  );
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const loadedCompareKey = useRef(compareKey(params));
  const compareGeneration = useRef(0);
  const [data, setData] = useState<RepositoryCompare | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const { branches, loadBranches } = useRepositoryBranches(
    api,
    project.id,
    params?.repository,
    setError,
  );
  const [hideEquivalent, setHideEquivalent] = useState(
    () =>
      localStorage.getItem(
        `bare-repository:compare:hide-equivalent:${params?.repository ?? ""}`,
      ) === "true",
  );
  const [selectedSide, setSelectedSide] = useState<CompareSide | null>(null);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const activeCommitId = useRef("");
  const selectionAnchor = useRef("");
  const [cherryPickOpen, setCherryPickOpen] = useState(false);

  useEffect(() => {
    if (!isCompareParams(request.params)) return;
    setParams(request.params);
    setSelectedSide(null);
    setSelectedIds(new Set());
    activeCommitId.current = "";
    selectionAnchor.current = "";
  }, [request.sequence]);

  const loadCompare = useCallback(
    async (fresh = false) => {
      if (!params) return;
      const generation = ++compareGeneration.current;
      const requestKey = compareKey(params);
      if (compareKey(paramsRef.current) !== requestKey) return;
      if (loadedCompareKey.current !== requestKey) {
        loadedCompareKey.current = requestKey;
        setData(null);
        setSelectedSide(null);
        setSelectedIds(new Set());
        activeCommitId.current = "";
        selectionAnchor.current = "";
      }
      setLoading(true);
      setError("");
      try {
        const value = await api.repositories.compare({
          projectId: project.id,
          repository: params.repository,
          left: params.left,
          right: params.right,
          fresh,
        });
        if (
          generation !== compareGeneration.current ||
          compareKey(paramsRef.current) !== requestKey
        )
          return;
        setData(value);
      } catch (caught) {
        if (
          generation === compareGeneration.current &&
          compareKey(paramsRef.current) === requestKey
        )
          setError(errorMessage(caught));
      } finally {
        if (
          generation === compareGeneration.current &&
          compareKey(paramsRef.current) === requestKey
        )
          setLoading(false);
      }
    },
    [api, params, project.id],
  );

  const refresh = useCallback(
    async (fresh = false, firstPage?: RepositoryBranchList) => {
      await Promise.all([loadBranches(fresh, firstPage), loadCompare(fresh)]);
    },
    [loadBranches, loadCompare],
  );

  const { offline, started } = useRepositoryWatch(api, project.id, (change) => {
    if (started && params) return refreshOnChange(change, refresh);
  });

  useEffect(() => {
    if (params && started) void refresh();
  }, [params, refresh, started]);

  useEffect(() => {
    if (!params) return;
    return listenForRefsChanged(api, project.id, (repository) => {
      if (repository === params.repository) void refresh();
    });
  }, [api, params, project.id, refresh]);

  useEffect(() => {
    if (params)
      localStorage.setItem(
        `bare-repository:compare:hide-equivalent:${params.repository}`,
        String(hideEquivalent),
      );
  }, [hideEquivalent, params]);

  const pickerSource =
    branches && params
      ? {
          api,
          projectId: project.id,
          repository: params.repository,
          branches,
          groups: branchRefGroups,
        }
      : undefined;
  const leftCommits = data?.left.commits ?? [];
  const rightCommits = data?.right.commits ?? [];
  const visibleLeftCommits = useMemo(
    () => (hideEquivalent ? leftCommits.filter((commit) => !commit.equivalent) : leftCommits),
    [hideEquivalent, leftCommits],
  );
  const visibleRightCommits = useMemo(
    () => (hideEquivalent ? rightCommits.filter((commit) => !commit.equivalent) : rightCommits),
    [hideEquivalent, rightCommits],
  );
  const equivalentCount = useMemo(
    () =>
      Math.max(
        leftCommits.filter((commit) => commit.equivalent).length,
        rightCommits.filter((commit) => commit.equivalent).length,
      ),
    [leftCommits, rightCommits],
  );
  const selectedSideData = selectedSide === "left" ? visibleLeftCommits : visibleRightCommits;
  const selectedCommits = useMemo(
    () => selectedSideData.filter((commit) => selectedIds.has(commit.id)),
    [selectedIds, selectedSideData],
  );
  const cherryPickCommits = useMemo(
    () => selectedCommits.filter((commit) => !commit.equivalent).reverse(),
    [selectedCommits],
  );
  const otherRef = params ? (selectedSide === "left" ? params.right : params.left) : "";
  const otherIsLocal = Boolean(branches?.local.some((branch) => branch.name === otherRef));
  const cherryPickDisabledReason = !otherIsLocal
    ? "Select a local branch as the target."
    : cherryPickCommits.length === 0
      ? "The selected changes are already on the target branch."
      : cherryPickCommits.some((commit) => commit.parents.length > 1)
        ? "Merge commits cannot be cherry-picked."
        : undefined;
  function selectCommit(
    side: CompareSide,
    commit: RepositoryCompareCommit,
    index: number,
    event: SelectionModifiers,
  ) {
    const sideCommits = side === "left" ? visibleLeftCommits : visibleRightCommits;
    setSelectedSide(side);
    activeCommitId.current = commit.id;
    if (event.shiftKey && selectionAnchor.current) {
      const anchorIndex = sideCommits.findIndex((item) => item.id === selectionAnchor.current);
      const start = Math.min(anchorIndex < 0 ? index : anchorIndex, index);
      const end = Math.max(anchorIndex < 0 ? index : anchorIndex, index);
      setSelectedIds(new Set(sideCommits.slice(start, end + 1).map((item) => item.id)));
    } else if (event.metaKey || event.ctrlKey) {
      setSelectedIds((current) => {
        const next = new Set(current);
        if (next.has(commit.id)) next.delete(commit.id);
        else next.add(commit.id);
        return next;
      });
      selectionAnchor.current = commit.id;
    } else {
      setSelectedIds(new Set([commit.id]));
      selectionAnchor.current = commit.id;
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      setSelectedSide(null);
      setSelectedIds(new Set());
      activeCommitId.current = "";
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const target =
      event.target instanceof HTMLElement
        ? event.target.closest<HTMLElement>("[data-testid='compare-commit']")
        : null;
    const side = target?.dataset.side as CompareSide | undefined;
    const id = target?.dataset.commitId;
    if (!side || !id) return;
    const commits = side === "left" ? visibleLeftCommits : visibleRightCommits;
    const index = commits.findIndex((commit) => commit.id === id);
    const nextIndex = Math.max(
      0,
      Math.min(commits.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)),
    );
    const next = commits[nextIndex];
    if (!next) return;
    event.preventDefault();
    selectCommit(side, next, nextIndex, event);
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLElement>(
          `[data-testid="compare-commit"][data-side="${side}"][data-commit-id="${next.id}"]`,
        )
        ?.focus();
    });
  }

  const { fetching, fetchAndRefresh, refreshOnChange } = useFetchAndRefresh(
    api,
    project.id,
    params?.repository,
    (firstPage) => refresh(true, firstPage),
    setError,
  );

  const compareRows = (side: CompareSide, values: readonly RepositoryCompareCommit[]) => {
    const currentRef = side === "left" ? params?.left : params?.right;
    const destination = side === "left" ? params?.right : params?.left;
    const count = side === "left" ? (data?.left.count ?? 0) : (data?.right.count ?? 0);
    const truncated =
      side === "left" ? (data?.left.truncated ?? false) : (data?.right.truncated ?? false);
    if (!currentRef || !destination) return null;
    return (
      <CompareColumn
        side={side}
        ref={currentRef}
        other={destination}
        commits={values}
        count={count}
        truncated={truncated}
        selection={selectedSide === side ? selectedIds : new Set<string>()}
        onSelect={(commit, index, event) => selectCommit(side, commit, index, event)}
        onShowHistory={(commit) =>
          void openHistory(
            api,
            { repository: params!.repository, ref: currentRef, commit: commit.id },
            false,
          )
        }
      />
    );
  };

  if (!params)
    return (
      <main className="compare-page">
        <EmptyState
          title="Select two references"
          description="Open Compare from repository history or a branch menu."
        />
      </main>
    );

  return (
    <main className="compare-page" aria-busy={loading || fetching} onKeyDown={handleKeyDown}>
      <header className="compare-toolbar">
        <RefPicker
          aria-label="Left reference"
          source={pickerSource}
          value={params.left}
          onValueChange={(left) =>
            setParams((current) => (current ? { ...current, left } : current))
          }
          allowCommit
        />
        <Button
          className="compare-swap"
          variant="ghost"
          size="sm"
          aria-label="Swap references"
          onClick={() =>
            setParams((current) =>
              current ? { ...current, left: current.right, right: current.left } : current,
            )
          }
        >
          <ArrowLeftRight size={15} />
        </Button>
        <RefPicker
          aria-label="Right reference"
          source={pickerSource}
          value={params.right}
          onValueChange={(right) =>
            setParams((current) => (current ? { ...current, right } : current))
          }
          allowCommit
        />
        <div className="compare-toolbar-actions">
          <Checkbox
            label="Hide equivalent"
            checked={hideEquivalent}
            onCheckedChange={setHideEquivalent}
          />
          <Button size="sm" onClick={() => void fetchAndRefresh()} disabled={fetching}>
            <CloudDownload size={14} />
            {fetching ? "Fetching…" : "Fetch"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-label="Refresh comparison"
            onClick={() => void refresh(true)}
            disabled={loading}
          >
            {loading ? <Spinner label="Refreshing comparison" /> : <RotateCcw size={14} />}
          </Button>
        </div>
      </header>
      {offline && (
        <InlineAlert tone="warning">Reconnecting. Comparison may be out of date.</InlineAlert>
      )}
      {error && (
        <InlineAlert tone="error" onRetry={() => void refresh()}>
          {error}
        </InlineAlert>
      )}
      <section className="compare-summary" aria-label="Comparison summary">
        <div className="compare-ancestor">
          {data?.mergeBase ? (
            <>
              <span>Common ancestor</span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  void openHistory(
                    api,
                    {
                      repository: params.repository,
                      ref: data.mergeBase!.id,
                      commit: data.mergeBase!.id,
                    },
                    false,
                  )
                }
              >
                <code>{data.mergeBase.id.slice(0, 7)}</code>
                {data.mergeBase.subject}
              </Button>
              <time>{formatCompareDate(data.mergeBase.committedAt)}</time>
            </>
          ) : data ? (
            <span>No common ancestor</span>
          ) : (
            <span>Loading comparison…</span>
          )}
        </div>
        <div className="compare-counts">
          <span>
            <strong>{data?.left.count ?? 0}</strong> in {params.left}
          </span>
          <span>
            <strong>{data?.right.count ?? 0}</strong> in {params.right}
          </span>
          <span>
            <strong>{equivalentCount}</strong>{" "}
            {data?.left.truncated || data?.right.truncated ? "equivalent shown" : "equivalent"}
          </span>
        </div>
      </section>
      <div className="compare-columns">
        {data ? (
          compareRows("left", visibleLeftCommits)
        ) : (
          <div className="compare-column-loading">
            <Spinner label="Loading comparison" /> Loading commits…
          </div>
        )}
        {data ? (
          compareRows("right", visibleRightCommits)
        ) : (
          <div className="compare-column-loading">
            <Spinner label="Loading comparison" /> Loading commits…
          </div>
        )}
      </div>
      {selectedSide && selectedCommits.length > 0 && (
        <footer className="compare-selection-bar" role="status">
          <span>{selectedCommits.length} commits selected</span>
          <div className="actions">
            <Button
              disabled={Boolean(cherryPickDisabledReason)}
              disabledReason={cherryPickDisabledReason}
              onClick={() => setCherryPickOpen(true)}
            >
              Cherry-pick {cherryPickCommits.length} to {otherRef}
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                const currentRef = selectedSide === "left" ? params.left : params.right;
                const commit =
                  selectedCommits.find((item) => item.id === activeCommitId.current) ??
                  selectedCommits[0]!;
                void openHistory(
                  api,
                  { repository: params.repository, ref: currentRef, commit: commit.id },
                  false,
                );
              }}
            >
              Show in history
            </Button>
          </div>
        </footer>
      )}
      {branches && cherryPickOpen && selectedSide && selectedCommits.length > 0 && (
        <GitWorkspaceDialog
          api={api}
          request={{
            kind: "cherry-pick",
            repository: params.repository,
            commits: cherryPickCommits,
            target: otherIsLocal ? otherRef : undefined,
          }}
          onClose={() => setCherryPickOpen(false)}
          onSuccess={() => void refresh()}
        />
      )}
    </main>
  );
}

startView(({ api, project, request }) => (
  <ComparePage api={api} project={project} request={request} />
));
