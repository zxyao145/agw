import type {
  ContextProject,
  ExtensionApi,
  RepositoryBlob,
  RepositoryBranchList,
  RepositoryCommit,
  RepositoryCommitDetail,
  RepositoryFileDiff,
  RepositoryLogFilter,
  RepositoryTreeEntry,
} from "@agw/extension-sdk";
import {
  ChevronDown,
  ChevronRight,
  CloudDownload,
  Copy,
  GitCompareArrows,
  FileCode2,
  Folder,
  Search,
  RotateCcw,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  Avatar,
  Badge,
  Button,
  EmptyState,
  IconButton,
  InlineAlert,
  RefChip,
  RefPicker,
  SplitPane,
  Spinner,
  Tabs,
  TextField,
  Tooltip,
  useRowResizeHandle,
  VirtualList,
} from "./ui";
import { contextMenuAnchor, isContextMenuKey, useWorkspaceMenu } from "./ui/workspace-menu";
import { CodeLines, renderHighlightedLine } from "./git/code-lines";
import { copyText } from "./git/copy";
import { buildChangesTree, changesTreeRows } from "./git/changes-tree";
import {
  CHANGE_STATUS_LETTERS,
  ChangesModeButtons,
  ChangesTree,
  type ChangesMode,
} from "./ui/changes-tree";
import { FileTree } from "./ui/file-tree";
import {
  splitDiffRows,
  unifiedDiffRows,
  type DiffHunkRow,
  type DiffLine,
  type SplitDiffRow,
  type UnifiedDiffRow,
} from "./git/diff-rows";
import { graphCommits, type GraphState } from "./git/graph";
import { GraphView, graphColumnWidth } from "./git/graph-view";
import type { highlightLines } from "./git/highlight";
import { formatCommitDate, formatCommitDateTooltip, formatHistoryListDate } from "./git/time";
import {
  DEFAULT_HISTORY_COLUMN_WIDTHS,
  MIN_DESCRIPTION_WIDTH,
  MIN_HISTORY_COLUMN_WIDTHS,
  readHistoryColumnWidths,
  saveHistoryColumnWidths,
  type HistoryColumn,
  type HistoryColumnWidths,
} from "./history-columns";
import { GitWorkspaceDialog, type GitDialogRequest } from "./workspace-dialog";
import type { HistoryAction } from "./history-actions";
import { listenForRefsChanged } from "./refs-events";
import { openCompare, openHistory, type HistoryParams } from "./repository-views";
import {
  branchRefGroups,
  useRemoteBranch,
  useRepositoryWatch,
  useFetchAndRefresh,
  useRepositoryBranches,
} from "./repository-refs";
import { repositoryFileTabOptions } from "./file-tab-options";
import { errorMessage, startView, type OpenRequest } from "./view";
import "./history.css";
import "./ui/styles.css";

type DiffMode = "unified" | "split";
type DetailTab = "changes" | "tree";
type HighlightedLines = ReturnType<typeof highlightLines>;

const PAGE_SIZE = 200;
const MIN_DETAIL_HEADER_HEIGHT = 34;
const MIN_DETAIL_CONTENT_HEIGHT = 100;
const EMPTY_GRAPH: GraphState = { lanes: [], colors: [], nextColor: 0 };
const NO_COLLAPSED_CHANGES: ReadonlySet<string> = new Set();

function isHistoryParams(value: unknown): value is HistoryParams {
  const params = value as Partial<HistoryParams> | null;
  return Boolean(params?.repository && params.ref);
}

function historyKey(params: HistoryParams | null): string {
  return params
    ? JSON.stringify([params.repository, params.ref, params.commit, params.filter])
    : "";
}

function historyGraph(
  commits: RepositoryCommit[],
  filter?: RepositoryLogFilter,
  state?: GraphState,
) {
  // 筛选结果可能缺少父提交。Filtered results can omit parents, so show independent markers.
  return filter && Object.values(filter).some(Boolean)
    ? graphCommits(commits.map(({ id }) => ({ id, parents: [] })))
    : graphCommits(commits, state);
}

function CommitRefs({
  commit,
  branches,
  compact = false,
}: {
  commit: RepositoryCommit;
  branches: RepositoryBranchList | null;
  compact?: boolean;
}) {
  const visible = compact ? commit.refs.slice(0, 3) : commit.refs;
  const hiddenCount = commit.refs.length - visible.length;
  return (
    <span className="commit-ref-list">
      {visible.map((ref) => (
        <RefChip
          key={`${ref.kind}:${ref.name}`}
          kind={ref.kind}
          checkedOut={
            ref.kind === "local" &&
            Boolean(
              branches?.local.some(
                (branch) => branch.name === ref.name && branch.checkout !== null,
              ),
            )
          }
          tooltip={compact ? ref.name : undefined}
        >
          {ref.name}
        </RefChip>
      ))}
      {hiddenCount > 0 && (
        <Tooltip
          content={
            <span className="commit-ref-tooltip">
              {commit.refs.map((ref) => ref.name).join("\n")}
            </span>
          }
        >
          <span className="commit-ref-more">+{hiddenCount}</span>
        </Tooltip>
      )}
    </span>
  );
}

/** 拖动或用方向键调整尺寸，双击恢复默认值。Drag or use the arrow keys to resize, double-click to reset. */
function HistoryResizeHandle({
  label,
  edge,
  size,
  min,
  room,
  onResize,
  onReset,
}: {
  label: string;
  edge: "start" | "end" | "bottom";
  size: number;
  min: number;
  room(): number;
  onResize(size: number): void;
  onReset(): void;
}) {
  const drag = useRef<{ position: number; size: number; max: number } | null>(null);
  const bottom = edge === "bottom";
  const rowHandle = useRowResizeHandle(size, size <= min, bottom && room() <= 0);
  const coordinate = bottom ? "clientY" : "clientX";
  const direction = edge === "start" ? -1 : 1;
  const resize = (value: number, max: number) =>
    onResize(Math.round(Math.min(max, Math.max(min, value))));
  const end = () => {
    drag.current = null;
  };
  return (
    <span
      role="separator"
      aria-orientation={bottom ? "horizontal" : "vertical"}
      aria-label={label}
      aria-valuemin={min}
      aria-valuenow={size}
      tabIndex={0}
      {...(bottom
        ? rowHandle
        : { className: `history-column-resizer history-column-resizer-${edge}` })}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        event.preventDefault();
        if (!bottom) event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { position: event[coordinate], size, max: size + room() };
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start) resize(start.size + direction * (event[coordinate] - start.position), start.max);
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={onReset}
      onKeyDown={(event) => {
        const backward = bottom ? "ArrowUp" : "ArrowLeft";
        const forward = bottom ? "ArrowDown" : "ArrowRight";
        if (event.key !== backward && event.key !== forward) return;
        event.preventDefault();
        resize(size + direction * (event.key === forward ? 8 : -8), size + room());
      }}
    />
  );
}

function CommitDetailHeader({
  repository,
  collapsed,
  children,
}: {
  repository: string;
  collapsed: boolean;
  children: ReactNode;
}) {
  const header = useRef<HTMLElement>(null);
  const storageKey = `bare-repository:history:header-height:${repository}`;
  const [height, setHeight] = useState(() => {
    const stored = localStorage.getItem(storageKey);
    return stored === null ? undefined : Number(stored);
  });
  const [bounds, setBounds] = useState({ size: MIN_DETAIL_HEADER_HEIGHT, max: Infinity });
  const size = height === undefined ? bounds.size : Math.min(height, bounds.max);

  useEffect(() => {
    if (height === undefined) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, String(height));
  }, [height, storageKey]);

  useEffect(() => {
    const element = header.current!;
    const pane = element.parentElement!;
    const observer = new ResizeObserver(() => {
      setBounds({
        size: element.offsetHeight,
        max: Math.max(MIN_DETAIL_HEADER_HEIGHT, pane.clientHeight - MIN_DETAIL_CONTENT_HEIGHT),
      });
    });
    observer.observe(element);
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <header
        ref={header}
        className="history-detail-header"
        data-collapsed={collapsed || undefined}
        style={!collapsed && height !== undefined ? { height: size, maxHeight: "none" } : undefined}
      >
        {children}
      </header>
      {!collapsed && (
        <HistoryResizeHandle
          label="Resize commit details"
          edge="bottom"
          size={size}
          min={MIN_DETAIL_HEADER_HEIGHT}
          room={() => bounds.max - size}
          onResize={setHeight}
          onReset={() => setHeight(undefined)}
        />
      )}
    </>
  );
}

function HunkHeading({ row }: { row: DiffHunkRow }) {
  return (
    <div className="diff-hunk" role="presentation">
      <code>{row.header}</code>
      {row.context && <span>{row.context}</span>}
    </div>
  );
}

function renderDiffContent(
  line: DiffLine | null,
  side: "old" | "new",
  oldHighlighted: HighlightedLines,
  newHighlighted: HighlightedLines,
) {
  if (!line) return null;
  const lineNumber = side === "old" ? line.oldLine : line.newLine;
  const highlighted = side === "old" ? oldHighlighted : newHighlighted;
  return lineNumber !== null && highlighted
    ? renderHighlightedLine(highlighted[lineNumber - 1] ?? [])
    : line.content || " ";
}

function DiffRow({
  row,
  oldHighlighted,
  newHighlighted,
}: {
  row: UnifiedDiffRow | SplitDiffRow;
  oldHighlighted: HighlightedLines;
  newHighlighted: HighlightedLines;
}) {
  if (row.type === "hunk") return <HunkHeading row={row} />;
  if (row.type === "line") {
    const side = row.line.type === "deletion" ? "old" : "new";
    return (
      <div className={`diff-line diff-line-${row.line.type}`}>
        <span className="diff-number">{row.line.oldLine ?? ""}</span>
        <span className="diff-number">{row.line.newLine ?? ""}</span>
        <code className="diff-code">
          {renderDiffContent(row.line, side, oldHighlighted, newHighlighted)}
          {row.line.noNewline && (
            <span className="diff-no-newline"> No newline at end of file</span>
          )}
        </code>
      </div>
    );
  }

  return (
    <div className="diff-split-row">
      {[row.old, row.new].map((line, index) => {
        const side = index === 0 ? "old" : "new";
        return (
          <div
            key={side}
            className={`diff-cell ${line ? `diff-line-${line.type}` : "diff-cell-empty"}`}
          >
            <span className="diff-number">
              {line ? ((side === "old" ? line.oldLine : line.newLine) ?? "") : ""}
            </span>
            <code className="diff-code">
              {renderDiffContent(line, side, oldHighlighted, newHighlighted)}
              {line?.noNewline && (
                <span className="diff-no-newline"> No newline at end of file</span>
              )}
            </code>
          </div>
        );
      })}
    </div>
  );
}

function HistoryFiles({
  tree,
  expanded,
  selectedPath,
  onToggle,
  onSelect,
}: {
  tree: ReadonlyMap<string, RepositoryTreeEntry[]>;
  expanded: ReadonlySet<string>;
  selectedPath: string;
  onToggle(path: string): void;
  onSelect(path: string): void;
}) {
  if (!tree.get("")?.length) return <p className="history-tree-hint">Empty tree.</p>;
  return (
    <FileTree tree={tree} expanded={expanded} label="Files at this commit">
      {(entry, depth, open) => (
        <Button
          variant="ghost"
          size="sm"
          className={`history-tree-item${selectedPath === entry.path ? " selected" : ""}`}
          style={{ paddingLeft: 8 + depth * 14 }}
          data-testid={entry.isDirectory ? "history-tree-directory" : "history-tree-file"}
          data-path={entry.path}
          title={entry.path}
          onClick={() => (entry.isDirectory ? onToggle(entry.path) : onSelect(entry.path))}
        >
          {entry.isDirectory ? (
            open ? (
              <ChevronDown size={14} />
            ) : (
              <ChevronRight size={14} />
            )
          ) : (
            <span className="history-tree-spacer" />
          )}
          {entry.isDirectory ? <Folder size={14} /> : <FileCode2 size={14} />}
          <span>{entry.name}</span>
        </Button>
      )}
    </FileTree>
  );
}

function HistoryPage({
  api,
  project,
  request,
}: {
  api: ExtensionApi;
  project: ContextProject;
  request: OpenRequest;
}) {
  const { open: openWorkspaceMenu } = useWorkspaceMenu(api);
  const [params, setParams] = useState<HistoryParams | null>(() =>
    isHistoryParams(request.params) ? request.params : null,
  );
  const paramsRef = useRef(params);
  const [dialog, setDialog] = useState<GitDialogRequest>();
  const [searchOpen, setSearchOpen] = useState(Boolean(params?.filter));
  const [filter, setFilter] = useState<RepositoryLogFilter>(params?.filter ?? {});
  paramsRef.current = params;
  const loadedHistoryKey = useRef(historyKey(params));
  const historyGeneration = useRef(0);
  const treeGeneration = useRef(0);
  const treeBlobGeneration = useRef(0);
  const [commits, setCommits] = useState<RepositoryCommit[]>([]);
  const [graphRows, setGraphRows] = useState<ReturnType<typeof graphCommits>["rows"]>([]);
  const [graphState, setGraphState] = useState<GraphState>(EMPTY_GRAPH);
  const [head, setHead] = useState("");
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const { branches, loadBranches } = useRepositoryBranches(
    api,
    project.id,
    params?.repository,
    setError,
  );
  const localBranch = branches?.local.find((item) => item.name === params?.ref);
  const remoteBranch = useRemoteBranch(
    api,
    project.id,
    params?.repository,
    branches,
    localBranch ? undefined : params?.ref,
  );
  const branchHead = (localBranch ?? remoteBranch)?.head;
  const movedTo = head && branchHead !== head ? branchHead : undefined;
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const multipleSelected = selectedIds.size > 1;
  const [activeCommitId, setActiveCommitId] = useState("");
  const selectionAnchor = useRef("");
  const [loadedDetail, setDetail] = useState<RepositoryCommitDetail | null>(null);
  const detail = loadedDetail?.commit.id === activeCommitId ? loadedDetail : null;
  const [detailError, setDetailError] = useState("");
  const [detailTab, setDetailTab] = useState<DetailTab>("changes");
  const [detailsCollapsed, setDetailsCollapsed] = useState(false);
  const detailsBodyId = useId();
  const detailsToggleLabel = detailsCollapsed ? "Expand commit details" : "Collapse commit details";
  const [messageExpanded, setMessageExpanded] = useState(false);
  const messageId = useId();
  const [fileFilter, setFileFilter] = useState("");
  const [changesMode, setChangesMode] = useState<ChangesMode>("tree");
  const [collapsedChanges, setCollapsedChanges] =
    useState<ReadonlySet<string>>(NO_COLLAPSED_CHANGES);
  const [collapsedFilteredChanges, setCollapsedFilteredChanges] =
    useState<ReadonlySet<string>>(NO_COLLAPSED_CHANGES);
  const [selectedFilePath, setSelectedFilePath] = useState("");
  const [diff, setDiff] = useState<RepositoryFileDiff | null>(null);
  const [diffError, setDiffError] = useState("");
  const [oldHighlighted, setOldHighlighted] = useState<HighlightedLines>(null);
  const [newHighlighted, setNewHighlighted] = useState<HighlightedLines>(null);
  const [diffMode, setDiffMode] = useState<DiffMode>(() =>
    localStorage.getItem(`bare-repository:history:diff:${params?.repository ?? ""}`) === "split"
      ? "split"
      : "unified",
  );
  const [columnWidths, setColumnWidths] = useState<HistoryColumnWidths>(readHistoryColumnWidths);
  const descriptionHead = useRef<HTMLSpanElement>(null);
  const [newBranchOpen, setNewBranchOpen] = useState(false);
  const [newBranchStart, setNewBranchStart] = useState("");
  const [cherryPickOpen, setCherryPickOpen] = useState(false);
  const [tree, setTree] = useState<ReadonlyMap<string, RepositoryTreeEntry[]>>(new Map());
  const [expandedDirectories, setExpandedDirectories] = useState<ReadonlySet<string>>(new Set());
  const [treePath, setTreePath] = useState("");
  const [treeBlob, setTreeBlob] = useState<
    (RepositoryBlob & { highlighted: HighlightedLines }) | null
  >(null);
  const [treeError, setTreeError] = useState("");

  useEffect(() => {
    if (!isHistoryParams(request.params)) return;
    setParams(request.params);
    setSearchOpen(Boolean(request.params.filter));
    setFilter(request.params.filter ?? {});
    setActiveCommitId(request.params.commit ?? "");
    setSelectedIds(request.params.commit ? new Set([request.params.commit]) : new Set());
    selectionAnchor.current = request.params.commit ?? "";
  }, [request.sequence]);

  const loadHistory = useCallback(
    async (fresh = false) => {
      if (!params) return;
      const generation = ++historyGeneration.current;
      const requestKey = historyKey(params);
      if (historyKey(paramsRef.current) !== requestKey) return;
      if (loadedHistoryKey.current !== requestKey) {
        loadedHistoryKey.current = requestKey;
        setCommits([]);
        setGraphRows([]);
        setGraphState(EMPTY_GRAPH);
        setHead("");
        setHasMore(false);
        setSelectedIds(params.commit ? new Set([params.commit]) : new Set());
        setActiveCommitId(params.commit ?? "");
        selectionAnchor.current = params.commit ?? "";
      }
      setLoading(true);
      setLoadingMore(false);
      setError("");
      try {
        const page = await api.repositories.log({
          projectId: project.id,
          repository: params.repository,
          ref: params.ref,
          ...params.filter,
          limit: PAGE_SIZE,
          fresh,
        });
        if (
          generation !== historyGeneration.current ||
          historyKey(paramsRef.current) !== requestKey
        )
          return;
        const graph = historyGraph(page.commits, params.filter);
        setCommits(page.commits);
        setGraphRows(graph.rows);
        setGraphState(graph.state);
        setHead(page.head);
        setHasMore(page.hasMore);
        const requested = params.commit ?? "";
        setSelectedIds((current) => {
          if (requested) return new Set([requested]);
          return new Set(
            [...current].filter((id) => page.commits.some((commit) => commit.id === id)),
          );
        });
        setActiveCommitId(
          (current) =>
            requested || (page.commits.some((commit) => commit.id === current) ? current : ""),
        );
        if (requested) selectionAnchor.current = requested;
      } catch (caught) {
        if (
          generation === historyGeneration.current &&
          historyKey(paramsRef.current) === requestKey
        )
          setError(errorMessage(caught));
      } finally {
        if (
          generation === historyGeneration.current &&
          historyKey(paramsRef.current) === requestKey
        )
          setLoading(false);
      }
    },
    [api, params, project.id],
  );

  const { offline, started } = useRepositoryWatch(api, project.id, (change) => {
    if (started) return refreshOnChange(change, loadBranches);
  });

  useEffect(() => {
    if (movedTo && loadedHistoryKey.current === historyKey(params)) void loadHistory(true);
  }, [loadHistory, movedTo, params]);

  useEffect(() => {
    if (!params || !started) return;
    void loadHistory();
    void loadBranches();
  }, [loadBranches, loadHistory, params, started]);

  useEffect(() => {
    return listenForRefsChanged(api, project.id, (repository) => {
      if (repository === params?.repository) void loadBranches();
    });
  }, [api, loadBranches, params?.repository, project.id]);

  const loadMore = useCallback(async () => {
    if (!params || !head || !hasMore || loading || loadingMore) return;
    const generation = historyGeneration.current;
    const requestKey = historyKey(params);
    setLoadingMore(true);
    try {
      const page = await api.repositories.log({
        projectId: project.id,
        repository: params.repository,
        ref: head,
        ...params.filter,
        skip: commits.length,
        limit: PAGE_SIZE,
      });
      if (generation !== historyGeneration.current || historyKey(paramsRef.current) !== requestKey)
        return;
      const graph = historyGraph(page.commits, params.filter, graphState);
      setCommits((current) => [...current, ...page.commits]);
      setGraphRows((current) => [...current, ...graph.rows]);
      setGraphState(graph.state);
      setHasMore(page.hasMore);
    } catch (caught) {
      if (generation === historyGeneration.current && historyKey(paramsRef.current) === requestKey)
        setError(errorMessage(caught));
    } finally {
      if (generation === historyGeneration.current && historyKey(paramsRef.current) === requestKey)
        setLoadingMore(false);
    }
  }, [api, commits.length, graphState, hasMore, head, loading, loadingMore, params, project.id]);

  const refresh = useCallback(
    async (firstPage?: RepositoryBranchList) => {
      await Promise.all([loadHistory(true), loadBranches(true, firstPage)]);
    },
    [loadBranches, loadHistory],
  );

  useEffect(() => {
    if (params) localStorage.setItem(`bare-repository:history:diff:${params.repository}`, diffMode);
  }, [diffMode, params]);

  useEffect(() => saveHistoryColumnWidths(columnWidths), [columnWidths]);

  const activeCommit = useMemo(
    () =>
      commits.find((commit) => commit.id === activeCommitId) ??
      (detail?.commit.id === activeCommitId ? detail.commit : null),
    [activeCommitId, commits, detail],
  );
  const headerCommit = detail?.commit ?? activeCommit;
  const messageLines = detail?.message ? detail.message.split(/\r?\n/u) : null;
  const message = messageLines
    ? messageLines.slice(0, messageExpanded ? undefined : 6).join("\n")
    : detail
      ? "No commit message."
      : headerCommit?.subject;
  const selectedCommits = useMemo(
    () => commits.filter((commit) => selectedIds.has(commit.id)),
    [commits, selectedIds],
  );

  useEffect(() => {
    if (!params || !activeCommitId || multipleSelected) {
      setDetail(null);
      setDetailError("");
      return;
    }
    let active = true;
    setDetail(null);
    setDetailError("");
    setMessageExpanded(false);
    setCollapsedChanges(NO_COLLAPSED_CHANGES);
    setCollapsedFilteredChanges(NO_COLLAPSED_CHANGES);
    setSelectedFilePath("");
    void api.repositories
      .commit({ projectId: project.id, repository: params.repository, commit: activeCommitId })
      .then((value) => {
        if (active) setDetail(value);
      })
      .catch((caught: unknown) => {
        if (active) setDetailError(errorMessage(caught));
      });
    return () => {
      active = false;
    };
  }, [activeCommitId, api, multipleSelected, params, project.id]);

  useEffect(() => {
    if (!detail || detailTab !== "changes") return;
    setSelectedFilePath((current) =>
      detail.files.some((file) => file.path === current) ? current : (detail.files[0]?.path ?? ""),
    );
  }, [detail, detailTab]);

  const selectedFile = useMemo(
    () => detail?.files.find((file) => file.path === selectedFilePath) ?? null,
    [detail, selectedFilePath],
  );

  const getBlob = useCallback(
    (ref: string, path: string): Promise<RepositoryBlob> => {
      if (!params) throw new Error("A repository is required to read a commit file.");
      return api.repositories.blob({
        projectId: project.id,
        repository: params.repository,
        ref,
        path,
      });
    },
    [api, params, project.id],
  );

  useEffect(() => {
    setDiff(null);
    setOldHighlighted(null);
    setNewHighlighted(null);
    setDiffError("");
    if (!params || !detail || !selectedFile) return;
    let active = true;
    void api.repositories
      .commitDiff({
        projectId: project.id,
        repository: params.repository,
        commit: detail.commit.id,
        path: selectedFile.path,
        ...(selectedFile.oldPath ? { oldPath: selectedFile.oldPath } : {}),
      })
      .then(async (value) => {
        if (!active) return;
        setDiff(value);
        if (!value.patch || (!selectedFile.additions && !selectedFile.deletions)) return;
        // 仅为需要语法高亮的差异读取完整文件。Only fetch full files for syntax highlighting.
        const { highlightLines, languageForPath } = await import("./git/highlight");
        if (!active) return;
        const oldPath = selectedFile.oldPath ?? selectedFile.path;
        const [before, after] = await Promise.allSettled([
          detail.base && selectedFile.status !== "added" && languageForPath(oldPath)
            ? getBlob(detail.base, oldPath)
            : null,
          selectedFile.status !== "deleted" && languageForPath(selectedFile.path)
            ? getBlob(detail.commit.id, selectedFile.path)
            : null,
        ]);
        if (!active) return;
        if (before.status === "fulfilled" && before.value?.content)
          setOldHighlighted(highlightLines(before.value.content, oldPath));
        if (after.status === "fulfilled" && after.value?.content)
          setNewHighlighted(highlightLines(after.value.content, selectedFile.path));
      })
      .catch((caught: unknown) => {
        if (active) setDiffError(errorMessage(caught));
      });
    return () => {
      active = false;
    };
  }, [api, detail, getBlob, params, project.id, selectedFile]);

  const filteredFiles = useMemo(() => {
    if (!detail || !fileFilter) return detail?.files ?? [];
    const query = fileFilter.toLocaleLowerCase();
    return detail.files.filter((file) => file.path.toLocaleLowerCase().includes(query));
  }, [detail, fileFilter]);
  const changesTree = useMemo(
    () => (changesMode === "tree" ? buildChangesTree(filteredFiles) : []),
    [changesMode, filteredFiles],
  );
  const navigationFiles = useMemo(
    () =>
      changesMode === "tree"
        ? changesTreeRows(changesTree).flatMap(({ node }) =>
            node.kind === "file" ? [node.file] : [],
          )
        : (detail?.files ?? []),
    [changesMode, changesTree, detail],
  );
  const diffRows = useMemo<Array<UnifiedDiffRow | SplitDiffRow>>(() => {
    if (!diff?.patch) return [];
    return diffMode === "split" ? splitDiffRows(diff.patch) : unifiedDiffRows(diff.patch);
  }, [diff, diffMode]);

  const [treeLoading, setTreeLoading] = useState(false);
  const loadTreeDirectory = useCallback(
    async (path: string, generation = treeGeneration.current) => {
      if (!params || !activeCommitId) return;
      setTreeLoading(true);
      try {
        const result = await api.repositories.tree({
          projectId: project.id,
          repository: params.repository,
          ref: activeCommitId,
          path,
        });
        if (generation !== treeGeneration.current) return;
        setTree((current) => new Map(current).set(path, result.entries));
        setTreeError("");
      } catch (caught) {
        if (generation === treeGeneration.current) setTreeError(errorMessage(caught));
      } finally {
        if (generation === treeGeneration.current) setTreeLoading(false);
      }
    },
    [activeCommitId, api, params, project.id],
  );

  useEffect(() => {
    const generation = ++treeGeneration.current;
    treeBlobGeneration.current++;
    setTree(new Map());
    setExpandedDirectories(new Set());
    setTreePath("");
    setTreeBlob(null);
    setTreeError("");
    setTreeLoading(false);
    return () => {
      if (treeGeneration.current === generation) treeGeneration.current++;
    };
  }, [activeCommitId, loadTreeDirectory]);

  const showTree = detailTab === "tree" && activeCommitId && !multipleSelected;
  const needsRoot = showTree && !tree.has("") && !treeLoading && !treeError;
  useEffect(() => {
    if (needsRoot) void loadTreeDirectory("");
  }, [loadTreeDirectory, needsRoot]);

  const toggleDirectory = useCallback(
    (path: string) => {
      setExpandedDirectories((current) => {
        const next = new Set(current);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        return next;
      });
      if (!tree.has(path)) void loadTreeDirectory(path);
    },
    [loadTreeDirectory, tree],
  );

  const selectTreeFile = useCallback(
    async (path: string) => {
      if (!params || !activeCommitId) return;
      const generation = ++treeBlobGeneration.current;
      setTreePath(path);
      setTreeBlob(null);
      setTreeError("");
      try {
        const [value, { highlightLines }] = await Promise.all([
          getBlob(activeCommitId, path),
          import("./git/highlight"),
        ]);
        if (generation !== treeBlobGeneration.current) return;
        setTreeBlob({
          ...value,
          highlighted: value.content ? highlightLines(value.content, path) : null,
        });
      } catch (caught) {
        if (generation === treeBlobGeneration.current) setTreeError(errorMessage(caught));
      }
    },
    [activeCommitId, getBlob, params],
  );

  const openTreeFile = useCallback(async () => {
    if (!params || !activeCommitId || !treePath) return;
    const file = { repository: params.repository, ref: activeCommitId, path: treePath };
    await api.workspace.openMainView("file", file, await repositoryFileTabOptions(file, false));
  }, [activeCommitId, api, params, treePath]);

  function selectCommit(
    commit: RepositoryCommit,
    index: number,
    event: MouseEvent<HTMLDivElement>,
  ) {
    setActiveCommitId(commit.id);
    if (event.shiftKey && selectionAnchor.current) {
      const anchorIndex = commits.findIndex((item) => item.id === selectionAnchor.current);
      const start = Math.min(anchorIndex < 0 ? index : anchorIndex, index);
      const end = Math.max(anchorIndex < 0 ? index : anchorIndex, index);
      setSelectedIds(new Set(commits.slice(start, end + 1).map((item) => item.id)));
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

  function selectOnlyCommit(commitId: string) {
    setActiveCommitId(commitId);
    setSelectedIds(new Set([commitId]));
    selectionAnchor.current = commitId;
  }

  function handleListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      setSelectedIds(new Set());
      setActiveCommitId("");
      selectionAnchor.current = "";
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const currentIndex = commits.findIndex((commit) => commit.id === activeCommitId);
    const nextIndex = Math.max(
      0,
      Math.min(commits.length - 1, currentIndex + (event.key === "ArrowDown" ? 1 : -1)),
    );
    const next = commits[nextIndex];
    if (!next) return;
    event.preventDefault();
    selectOnlyCommit(next.id);
  }

  const { fetching, fetchAndRefresh, refreshOnChange } = useFetchAndRefresh(
    api,
    project.id,
    params?.repository,
    refresh,
    setError,
  );

  function copyCommitMessage(commitId: string) {
    const load =
      detail?.commit.id === commitId
        ? Promise.resolve(detail)
        : api.repositories.commit({
            projectId: project.id,
            repository: params!.repository,
            commit: commitId,
          });
    void load
      .then((value) => copyText(api, value.message, "Commit message copied."))
      .catch((caught: unknown) => setDetailError(errorMessage(caught)));
  }

  const graphColumns = useMemo(
    () =>
      graphRows.reduce(
        (count, row) =>
          row.segments.reduce(
            (columns, segment) => Math.max(columns, segment.from + 1, segment.to + 1),
            Math.max(count, row.lane + 1),
          ),
        2,
      ),
    [graphRows],
  );
  const graphWidth = columnWidths.graph ?? graphColumnWidth(graphColumns);
  const columnStyle = {
    "--history-graph-width": `${graphWidth}px`,
    "--history-author-width": `${columnWidths.author}px`,
    "--history-date-width": `${columnWidths.date}px`,
    "--history-commit-width": `${columnWidths.commit}px`,
    "--history-description-min-width": `${MIN_DESCRIPTION_WIDTH}px`,
  } as CSSProperties;
  const descriptionRoom = () =>
    Math.max(0, descriptionHead.current!.getBoundingClientRect().width - MIN_DESCRIPTION_WIDTH);
  const resizeColumn = (column: HistoryColumn, width: number | null) =>
    setColumnWidths((current) => ({ ...current, [column]: width }));
  const resizeHandle = (column: HistoryColumn, title: string, edge: "start" | "end") => (
    <HistoryResizeHandle
      label={`Resize ${title} column`}
      edge={edge}
      size={column === "graph" ? graphWidth : columnWidths[column]}
      min={MIN_HISTORY_COLUMN_WIDTHS[column]}
      room={descriptionRoom}
      onResize={(width) => resizeColumn(column, width)}
      onReset={() => resizeColumn(column, DEFAULT_HISTORY_COLUMN_WIDTHS[column])}
    />
  );
  const mergeSelected = selectedCommits.some((commit) => commit.parents.length > 1);
  const cherryPickCommits = [...selectedCommits].reverse();

  function showCommitMenu(
    event: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>,
    commit: RepositoryCommit,
  ) {
    event.preventDefault();
    const selected = selectedIds.has(commit.id);
    if (!selected) selectOnlyCommit(commit.id);
    const hasMergeCommit = selected ? mergeSelected : commit.parents.length > 1;
    if (!params) return;
    const repository = params.repository;
    const edit = (action: HistoryAction["action"], label: string) => {
      const reason = !localBranch
        ? "Select a local branch in History."
        : localBranch.checkedOutOutsideProject
          ? "This branch is checked out outside the Project."
          : action === "reset" && localBranch.checkout === null
            ? "Check out the branch before resetting."
            : (action === "rebase" || action === "drop") && commit.parents.length > 1
              ? "Select a non-merge commit."
              : undefined;
      return {
        id: action,
        label,
        disabled: !!reason,
        disabledReason: reason,
        destructive: action === "drop",
        run: () =>
          setDialog({
            kind: "edit-history",
            repository,
            action,
            branch: params.ref,
            expectedHead: head,
            commit: commit.id,
            subject: commit.subject,
            merge: commit.parents.length > 1,
          }),
      };
    };
    openWorkspaceMenu(event.currentTarget, contextMenuAnchor(event), [
      {
        id: "cherry-pick",
        label: "Cherry-pick to…",
        disabled: !branches || hasMergeCommit,
        disabledReason: !branches
          ? "Branch information is unavailable."
          : hasMergeCommit
            ? "Merge commits cannot be cherry-picked."
            : undefined,
        run: () => setCherryPickOpen(true),
      },
      {
        id: "new-branch",
        label: "New branch from this commit…",
        run: () => {
          setNewBranchStart(commit.id);
          setNewBranchOpen(true);
        },
      },
      {
        id: "tags",
        label: "Create tag…",
        run: () => setDialog({ kind: "tags", repository, ref: commit.id }),
      },
      null,
      edit("revert", "Revert…"),
      edit("reset", "Reset to this commit…"),
      edit("rebase", "Interactive rebase from here…"),
      edit("drop", "Drop commit…"),
      null,
      {
        id: "copy-hash",
        label: "Copy commit hash",
        run: () => copyText(api, commit.id, "Commit hash copied."),
      },
      { id: "copy-message", label: "Copy message", run: () => copyCommitMessage(commit.id) },
    ]);
  }

  if (!params)
    return (
      <main className="history-page">
        <EmptyState
          title="Select a repository reference"
          description="Open History from a repository or branch."
        />
      </main>
    );

  function searchHistory() {
    if (!params) return;
    const values = Object.fromEntries(Object.entries(filter).filter(([, value]) => value));
    setParams({ repository: params.repository, ref: params.ref, filter: values });
  }

  function fileActions(path: string, reference: string | null) {
    if (!path || !params) return null;
    const { repository, ref } = params;
    return (
      <>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setFilter({ path });
            setSearchOpen(true);
            setParams({ repository, ref, filter: { path } });
          }}
        >
          File history
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!reference}
          onClick={() =>
            reference && setDialog({ kind: "blame", repository, ref: reference, path })
          }
        >
          Blame
        </Button>
      </>
    );
  }

  const commitList = (
    <section
      className="history-commit-list"
      aria-label="Commit history"
      style={columnStyle}
      onKeyDown={handleListKeyDown}
    >
      <div className="history-commit-columns">
        <div className="history-list-head">
          <span className="history-column">
            <span className="history-column-title">Graph</span>
            {resizeHandle("graph", "Graph", "end")}
          </span>
          <span className="history-column" ref={descriptionHead}>
            <span className="history-column-title">Description</span>
          </span>
          <span className="history-column">
            {resizeHandle("author", "Author", "start")}
            <span className="history-column-title">Author</span>
          </span>
          <span className="history-column history-date-column">
            {resizeHandle("date", "Date", "start")}
            <span className="history-column-title">Date</span>
          </span>
          <span className="history-column">
            {resizeHandle("commit", "Commit", "start")}
            <span className="history-column-title">Commit</span>
          </span>
        </div>
        {loading && commits.length === 0 ? (
          <div className="history-loading">
            <Spinner label="Loading history" /> Loading commits…
          </div>
        ) : null}
        <VirtualList
          items={commits}
          getItemKey={(commit) => commit.id}
          estimateSize={30}
          label="Commit history"
          endReachedThreshold={30}
          onEndReached={loadMore}
          className="history-commit-virtual-list"
          renderItem={(commit, index) => {
            const graph = graphRows[index];
            if (!graph) return null;
            return (
              <div
                key={commit.id}
                role="button"
                tabIndex={0}
                aria-haspopup="menu"
                aria-pressed={selectedIds.has(commit.id)}
                className={`history-commit-row${selectedIds.has(commit.id) ? " selected" : ""}`}
                data-testid="history-commit"
                data-commit-id={commit.id}
                onClick={(event) => selectCommit(commit, index, event)}
                onContextMenu={(event) => showCommitMenu(event, commit)}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget) return;
                  if (isContextMenuKey(event)) {
                    showCommitMenu(event, commit);
                  } else if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    selectOnlyCommit(commit.id);
                  }
                }}
              >
                <GraphView row={graph} columns={graphColumns} visibleWidth={graphWidth} />
                <span className="history-commit-description">
                  <CommitRefs commit={commit} branches={branches} compact />
                  <span className="history-commit-subject" title={commit.subject}>
                    {commit.subject}
                  </span>
                </span>
                <span className="history-commit-author">
                  <Avatar name={commit.authorName} email={commit.authorEmail} />
                  <span className="history-commit-author-name">{commit.authorName}</span>
                </span>
                <Tooltip content={formatCommitDateTooltip(commit.committedAt)}>
                  <time className="history-date-column" dateTime={commit.committedAt}>
                    {formatHistoryListDate(commit.committedAt)}
                  </time>
                </Tooltip>
                <span className="history-commit-hash">
                  <code>{commit.id.slice(0, 7)}</code>
                  <IconButton
                    aria-label="Copy commit hash"
                    tooltip="Copy commit hash"
                    onClick={(event) => {
                      event.stopPropagation();
                      copyText(api, commit.id, "Commit hash copied.");
                    }}
                  >
                    <Copy size={13} />
                  </IconButton>
                </span>
              </div>
            );
          }}
        />
      </div>
      <div className="history-list-end" role="status">
        {loadingMore ? (
          <>
            <Spinner label="Loading more commits" /> Loading…
          </>
        ) : hasMore ? null : commits.length ? (
          "End of history"
        ) : (
          "No commits found."
        )}
      </div>
    </section>
  );

  const selectedIndex = navigationFiles.findIndex((file) => file.path === selectedFilePath);
  const updateCollapsedChanges = fileFilter ? setCollapsedFilteredChanges : setCollapsedChanges;
  function selectAdjacentFile(offset: number) {
    const file = navigationFiles[selectedIndex + offset];
    if (!file) return;
    if (changesMode === "tree") {
      updateCollapsedChanges((previous) => {
        const paths = new Set([...previous].filter((path) => !file.path.startsWith(`${path}/`)));
        return paths.size === previous.size ? previous : paths;
      });
    }
    setSelectedFilePath(file.path);
  }
  const detailPane =
    selectedIds.size > 1 ? (
      <section className="history-multi-selection">
        <div>
          <strong>{selectedIds.size} commits selected</strong>
          <span>Select an action for the selected commits.</span>
        </div>
        <div className="actions">
          <Button
            disabled={!branches || mergeSelected}
            disabledReason={
              !branches
                ? "Branch information is unavailable."
                : "Merge commits cannot be cherry-picked."
            }
            onClick={() => setCherryPickOpen(true)}
          >
            Cherry-pick to…
          </Button>
          <Button
            variant="ghost"
            onClick={() =>
              copyText(
                api,
                selectedCommits.map((commit) => commit.id).join("\n"),
                "Commit hashes copied.",
              )
            }
          >
            Copy hashes
          </Button>
        </div>
      </section>
    ) : !activeCommitId ? (
      <EmptyState title="Select a commit to see its changes" />
    ) : !headerCommit ? (
      detailError ? (
        <InlineAlert tone="error">{detailError}</InlineAlert>
      ) : (
        <div className="history-loading">
          <Spinner label="Loading commit details" /> Loading commit…
        </div>
      )
    ) : (
      <section className="history-detail" aria-label="Commit details">
        <CommitDetailHeader
          key={params.repository}
          repository={params.repository}
          collapsed={detailsCollapsed}
        >
          <div className="history-detail-identity">
            <IconButton
              variant="ghost"
              aria-label={detailsToggleLabel}
              tooltip={detailsToggleLabel}
              aria-expanded={!detailsCollapsed}
              aria-controls={detailsBodyId}
              onClick={() => setDetailsCollapsed((value) => !value)}
            >
              {detailsCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
            </IconButton>
            <div className="history-detail-authors">
              <div>
                <Avatar name={headerCommit.authorName} email={headerCommit.authorEmail} />
                <span>Author</span>
                <strong title={headerCommit.authorName}>{headerCommit.authorName}</strong>
                <time
                  dateTime={headerCommit.authoredAt}
                  title={formatCommitDateTooltip(headerCommit.authoredAt)}
                >
                  {formatCommitDate(headerCommit.authoredAt)}
                </time>
              </div>
              {!detailsCollapsed &&
                (headerCommit.committerName !== headerCommit.authorName ||
                  headerCommit.committedAt !== headerCommit.authoredAt) && (
                  <div>
                    <Avatar name={headerCommit.committerName} email={headerCommit.committerEmail} />
                    <span>Committer</span>
                    <strong>{headerCommit.committerName}</strong>
                    <time
                      dateTime={headerCommit.committedAt}
                      title={formatCommitDateTooltip(headerCommit.committedAt)}
                    >
                      {formatCommitDate(headerCommit.committedAt)}
                    </time>
                  </div>
                )}
            </div>
            <span className="history-full-hash">
              <code title={headerCommit.id}>{headerCommit.id}</code>
              <IconButton
                variant="ghost"
                aria-label="Copy commit hash"
                tooltip="Copy commit hash"
                onClick={() => copyText(api, headerCommit.id, "Commit hash copied.")}
              >
                <Copy size={14} />
              </IconButton>
            </span>
          </div>
          <div id={detailsBodyId} hidden={detailsCollapsed}>
            <p id={messageId} className="history-detail-message">
              {message}
            </p>
            {messageLines && messageLines.length > 6 && (
              <Button
                size="sm"
                variant="ghost"
                aria-expanded={messageExpanded}
                aria-controls={messageId}
                onClick={() => setMessageExpanded((value) => !value)}
              >
                {messageExpanded ? "Show less" : "Show more"}
              </Button>
            )}
            <div className="history-detail-refs">
              <CommitRefs commit={headerCommit} branches={branches} />
              {detail && detail.commit.parents.length > 0 && (
                <div className="history-parents">
                  <span>Parents</span>
                  {detail.commit.parents.map((parent) => (
                    <Button
                      key={parent}
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        if (commits.some((commit) => commit.id === parent)) {
                          selectOnlyCommit(parent);
                          return;
                        }
                        void openHistory(
                          api,
                          { repository: params.repository, ref: parent, commit: parent },
                          false,
                        );
                      }}
                    >
                      <code>{parent.slice(0, 7)}</code>
                    </Button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </CommitDetailHeader>
        {detailError && <InlineAlert tone="error">{detailError}</InlineAlert>}
        {!detail && !detailError ? (
          <div className="history-loading">
            <Spinner label="Loading commit details" /> Loading commit…
          </div>
        ) : null}
        {detail && (
          <>
            <Tabs
              items={[
                { value: "changes", label: "Changes", count: detail.files.length },
                { value: "tree", label: "File tree" },
              ]}
              value={detailTab}
              onValueChange={(value) => setDetailTab(value as DetailTab)}
              label="Commit details"
            />
            {detailTab === "changes" ? (
              <div className="history-changes-body" role="tabpanel" aria-label="Commit changes">
                {detail.filesTruncated && (
                  <InlineAlert tone="warning">The file list is limited by the Server.</InlineAlert>
                )}
                <SplitPane
                  id={`history-files:${params.repository}`}
                  orientation="horizontal"
                  firstDefaultSize={30}
                  firstMinSize="72px"
                  secondMinSize={25}
                  className="history-file-split"
                  first={
                    <aside className="history-file-list">
                      <input
                        aria-label="Filter changed files"
                        placeholder="Filter files"
                        value={fileFilter}
                        onChange={(event) => {
                          setFileFilter(event.target.value);
                          setCollapsedFilteredChanges(NO_COLLAPSED_CHANGES);
                        }}
                      />
                      <ChangesModeButtons mode={changesMode} onChange={setChangesMode} />
                      {changesMode === "tree" ? (
                        <ChangesTree
                          key={detail.commit.id}
                          nodes={changesTree}
                          collapsed={fileFilter ? collapsedFilteredChanges : collapsedChanges}
                          label="Changed files"
                          selectedPath={selectedFilePath}
                          onCollapsedChange={updateCollapsedChanges}
                          onOpen={(file) => setSelectedFilePath(file.path)}
                        />
                      ) : (
                        <VirtualList
                          items={filteredFiles}
                          getItemKey={(file) => file.path}
                          estimateSize={34}
                          label="Changed files"
                          renderItem={(file) => (
                            <button
                              className={`history-file-item${file.path === selectedFilePath ? " selected" : ""}`}
                              data-testid="history-file"
                              data-path={file.path}
                              onClick={() => setSelectedFilePath(file.path)}
                            >
                              <span className={`status status-${file.status}`}>
                                {CHANGE_STATUS_LETTERS[file.status]}
                              </span>
                              <span
                                className="history-file-name"
                                title={file.path.split("/").at(-1)}
                              >
                                {file.path.split("/").at(-1)}
                              </span>
                              <span className="history-file-directory">
                                {file.path.split("/").slice(0, -1).join("/")}
                              </span>
                              <span className="history-file-count">
                                +{file.additions ?? "—"} −{file.deletions ?? "—"}
                              </span>
                            </button>
                          )}
                        />
                      )}
                    </aside>
                  }
                  second={
                    <section className="history-diff-panel">
                      <header className="history-diff-header">
                        <div className="history-diff-path">
                          <strong>
                            {selectedFile?.oldPath
                              ? `${selectedFile.oldPath} → ${selectedFile.path}`
                              : (selectedFile?.path ?? "Select a file")}
                          </strong>
                          {selectedFile && (
                            <>
                              <Badge>{selectedFile.status}</Badge>
                              <span>
                                +{selectedFile.additions ?? "—"} −{selectedFile.deletions ?? "—"}
                              </span>
                            </>
                          )}
                        </div>
                        <div className="actions">
                          {selectedFile &&
                            fileActions(
                              selectedFile.path,
                              selectedFile.status === "deleted" ? detail.base : detail.commit.id,
                            )}
                          <Button
                            size="sm"
                            variant={diffMode === "unified" ? "default" : "ghost"}
                            aria-pressed={diffMode === "unified"}
                            onClick={() => setDiffMode("unified")}
                          >
                            Unified
                          </Button>
                          <Button
                            size="sm"
                            variant={diffMode === "split" ? "default" : "ghost"}
                            aria-pressed={diffMode === "split"}
                            onClick={() => setDiffMode("split")}
                          >
                            Split
                          </Button>
                          <IconButton
                            aria-label="Previous file"
                            tooltip="Previous file"
                            disabled={selectedIndex <= 0}
                            onClick={() => selectAdjacentFile(-1)}
                          >
                            <ChevronDown className="rotate-180" size={14} />
                          </IconButton>
                          <IconButton
                            aria-label="Next file"
                            tooltip="Next file"
                            disabled={
                              selectedIndex < 0 || selectedIndex >= navigationFiles.length - 1
                            }
                            onClick={() => selectAdjacentFile(1)}
                          >
                            <ChevronDown size={14} />
                          </IconButton>
                          <Button
                            size="sm"
                            disabled={!selectedFile || selectedFile.status === "deleted"}
                            onClick={async () => {
                              if (!selectedFile) return;
                              const file = {
                                repository: params.repository,
                                ref: detail.commit.id,
                                path: selectedFile.path,
                              };
                              await api.workspace.openMainView(
                                "file",
                                file,
                                await repositoryFileTabOptions(file, false),
                              );
                            }}
                          >
                            Open file
                          </Button>
                        </div>
                      </header>
                      {detail.commit.parents.length > 1 && (
                        <div className="history-diff-base">
                          Compared with first parent {detail.commit.parents[0]?.slice(0, 7)}
                        </div>
                      )}
                      {diffError ? (
                        <InlineAlert tone="error">{diffError}</InlineAlert>
                      ) : !selectedFile ? (
                        <EmptyState title="Select a changed file" />
                      ) : !diff ? (
                        <div className="history-loading">
                          <Spinner label="Loading diff" /> Loading diff…
                        </div>
                      ) : diff.isBinary ? (
                        <p className="history-diff-message">Binary file changes are not shown.</p>
                      ) : diff.tooLarge ? (
                        <p className="history-diff-message">This diff is too large to display.</p>
                      ) : diffRows.length === 0 ? (
                        <p className="history-diff-message">This file has no text changes.</p>
                      ) : (
                        <VirtualList
                          items={diffRows}
                          getItemKey={(_, index) => index}
                          estimateSize={(index) => (diffRows[index]?.type === "hunk" ? 31 : 22)}
                          label={`Diff for ${selectedFile.path}`}
                          className={`history-diff-rows history-diff-${diffMode}`}
                          renderItem={(row) => (
                            <DiffRow
                              row={row}
                              oldHighlighted={oldHighlighted}
                              newHighlighted={newHighlighted}
                            />
                          )}
                        />
                      )}
                    </section>
                  }
                />
              </div>
            ) : (
              <div className="history-tree-body" role="tabpanel" aria-label="Committed file tree">
                <SplitPane
                  id={`history-tree:${params.repository}`}
                  orientation="horizontal"
                  firstDefaultSize={28}
                  firstMinSize={18}
                  secondMinSize={25}
                  className="history-file-split"
                  first={
                    <div className="history-tree">
                      {treeError && <InlineAlert tone="error">{treeError}</InlineAlert>}
                      {treeLoading && !tree.has("") ? (
                        <p className="history-tree-hint">Loading files…</p>
                      ) : null}
                      {tree.has("") && (
                        <HistoryFiles
                          tree={tree}
                          expanded={expandedDirectories}
                          selectedPath={treePath}
                          onToggle={toggleDirectory}
                          onSelect={(path) => void selectTreeFile(path)}
                        />
                      )}
                    </div>
                  }
                  second={
                    <section className="history-tree-content">
                      <header className="history-tree-content-head">
                        <strong>{treePath || "Select a file"}</strong>
                        {fileActions(treePath, detail.commit.id)}
                        <Button
                          size="sm"
                          disabled={!treePath || !treeBlob}
                          onClick={() => void openTreeFile()}
                        >
                          Open in tab
                        </Button>
                      </header>
                      {!treePath ? (
                        <EmptyState title="Select a file to view its contents" />
                      ) : treeError ? (
                        <InlineAlert tone="error">{treeError}</InlineAlert>
                      ) : !treeBlob ? (
                        <div className="history-loading">
                          <Spinner label="Loading file" /> Loading file…
                        </div>
                      ) : treeBlob.isBinary ? (
                        <p className="history-diff-message">
                          Binary file ({treeBlob.size} bytes); its contents are not shown.
                        </p>
                      ) : treeBlob.tooLarge ? (
                        <p className="history-diff-message">
                          This file is too large to show ({treeBlob.size} bytes).
                        </p>
                      ) : treeBlob.content === null ? (
                        <p className="history-diff-message">No text content is available.</p>
                      ) : (
                        <CodeLines
                          content={treeBlob.content}
                          highlighted={treeBlob.highlighted}
                          label={`${treePath} at ${detail.commit.id}`}
                          className="file-lines"
                        />
                      )}
                    </section>
                  }
                />
              </div>
            )}
          </>
        )}
      </section>
    );

  return (
    <main className="history-page" aria-busy={loading || fetching}>
      <header className="history-toolbar">
        <div className="history-toolbar-main">
          <RefPicker
            aria-label="History reference"
            source={
              branches
                ? {
                    api,
                    projectId: project.id,
                    repository: params.repository,
                    branches,
                    groups: branchRefGroups,
                  }
                : undefined
            }
            value={params.ref}
            onValueChange={(ref) =>
              setParams((current) =>
                current ? { repository: current.repository, ref, filter: current.filter } : current,
              )
            }
            allowCommit
          />
          <span className="history-count">
            {params.filter && Object.values(params.filter).some(Boolean)
              ? `${commits.length} matching ${commits.length === 1 ? "commit" : "commits"}`
              : `${commits.length} commits loaded`}
          </span>
        </div>
        <div className="actions">
          <IconButton
            aria-label="Search history"
            tooltip="Search history"
            aria-pressed={searchOpen}
            onClick={() => setSearchOpen(!searchOpen)}
          >
            <Search size={15} />
          </IconButton>
          <Button
            size="sm"
            onClick={() => {
              const right = branches?.defaultBranch;
              if (right)
                void openCompare(
                  api,
                  { repository: params.repository, left: params.ref, right },
                  false,
                );
            }}
            disabled={!branches}
          >
            <GitCompareArrows size={15} /> Compare
          </Button>
          <IconButton
            aria-label="Fetch"
            tooltip={fetching ? "Fetching" : "Fetch from remote"}
            disabled={fetching}
            onClick={() => void fetchAndRefresh()}
          >
            {fetching ? <Spinner label="Fetching" /> : <CloudDownload size={15} />}
          </IconButton>
          <IconButton
            aria-label="Refresh history"
            tooltip="Refresh history"
            disabled={loading}
            onClick={() => void refresh()}
          >
            {loading ? <Spinner label="Refreshing history" /> : <RotateCcw size={15} />}
          </IconButton>
        </div>
      </header>
      {searchOpen && (
        <div className="history-search" role="search">
          {(
            [
              ["author", "Author"],
              ["message", "Commit message"],
              ["content", "Changed text (-S)"],
              ["path", "File path"],
            ] as const
          ).map(([key, label]) => (
            <TextField
              key={key}
              aria-label={label}
              placeholder={label}
              value={filter[key] ?? ""}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) searchHistory();
              }}
              onChange={(event) => setFilter({ ...filter, [key]: event.target.value })}
            />
          ))}
          <Button size="sm" onClick={searchHistory}>
            Search
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setFilter({});
              setParams({ repository: params.repository, ref: params.ref });
            }}
          >
            Clear
          </Button>
        </div>
      )}
      {error && (
        <InlineAlert tone="error" onRetry={() => void refresh()}>
          {error}
        </InlineAlert>
      )}
      {offline && (
        <InlineAlert tone="warning">Reconnecting. History may be out of date.</InlineAlert>
      )}
      <SplitPane
        id={`history:${params.repository}`}
        orientation="vertical"
        firstDefaultSize={42}
        firstMinSize={20}
        secondMinSize={25}
        className="history-main-split"
        first={commitList}
        second={detailPane}
      />
      {dialog && (
        <GitWorkspaceDialog
          api={api}
          request={dialog}
          onClose={() => setDialog(undefined)}
          onSuccess={() => void refresh()}
        />
      )}
      {branches && newBranchOpen && (
        <GitWorkspaceDialog
          api={api}
          request={{
            kind: "new-branch",
            repository: params.repository,
            startPoint: newBranchStart || undefined,
            fixedStartPoint: Boolean(newBranchStart),
          }}
          onClose={() => setNewBranchOpen(false)}
          onSuccess={() => void refresh()}
        />
      )}
      {branches && cherryPickOpen && (
        <GitWorkspaceDialog
          api={api}
          request={{
            kind: "cherry-pick",
            repository: params.repository,
            commits: cherryPickCommits,
          }}
          onClose={() => setCherryPickOpen(false)}
          onSuccess={() => void refresh()}
        />
      )}
    </main>
  );
}

startView(({ api, project, request }) => (
  <HistoryPage api={api} project={project} request={request} />
));
