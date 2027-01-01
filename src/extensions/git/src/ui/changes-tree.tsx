import type {
  RepositoryChange,
  RepositoryCommitFile,
  WorkspaceMenuAnchor,
} from "@agw/extension-sdk";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { ChevronDown, ChevronRight, File, Folder, FolderOpen } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  changesNodePath,
  changesTreeRows,
  type ChangeGroupScope,
  type ChangesNode,
  type ChangesTreeRow,
} from "../git/changes-tree";
import { Button } from ".";
import { contextMenuAnchor, isContextMenuKey } from "./workspace-menu";

type Change = RepositoryChange | RepositoryCommitFile;
export type ChangesMode = "list" | "tree";

const statusLabels: Record<Change["status"], string> = {
  added: "Added",
  copied: "Copied",
  conflicted: "Conflicted",
  deleted: "Deleted",
  modified: "Modified",
  renamed: "Renamed",
  typeChanged: "Type changed",
  untracked: "Untracked",
};

export const CHANGE_STATUS_LETTERS: Record<Change["status"], string> = {
  added: "A",
  copied: "C",
  conflicted: "!",
  deleted: "D",
  modified: "M",
  renamed: "R",
  typeChanged: "T",
  untracked: "U",
};

export function ChangesModeButtons({
  mode,
  onChange,
}: {
  mode: ChangesMode;
  onChange(mode: ChangesMode): void;
}) {
  return (
    <div className="changes-mode" role="group" aria-label="Changes view">
      <Button
        size="sm"
        variant={mode === "list" ? "default" : "ghost"}
        aria-pressed={mode === "list"}
        onClick={() => onChange("list")}
      >
        List
      </Button>
      <Button
        size="sm"
        variant={mode === "tree" ? "default" : "ghost"}
        aria-pressed={mode === "tree"}
        onClick={() => onChange("tree")}
      >
        Tree
      </Button>
    </div>
  );
}

function rowKey({ node, pathKey }: ChangesTreeRow<Change>) {
  return node.kind === "file" ? `file:${node.file.status}:${pathKey}` : `${node.kind}:${pathKey}`;
}

type TreeFocus = { key: string; filePath?: string; pathKey?: string };

function rowFocus(row: ChangesTreeRow<Change>): TreeFocus {
  return row.node.kind === "file"
    ? { key: rowKey(row), filePath: row.node.path, pathKey: row.pathKey }
    : { key: rowKey(row) };
}

function findFocusedRow(rows: readonly ChangesTreeRow<Change>[], focus: TreeFocus | null) {
  if (!focus) return -1;
  let matchingIndex = -1;
  let matchingGroupIndex = -1;
  let matchingPaths = 0;
  for (const [index, row] of rows.entries()) {
    if (rowKey(row) === focus.key) return index;
    const { node } = row;
    if (node.kind === "file" && node.path === focus.filePath) {
      if (row.pathKey !== node.path && row.pathKey === focus.pathKey) matchingGroupIndex = index;
      matchingIndex = index;
      matchingPaths += 1;
    }
  }
  if (matchingGroupIndex >= 0) return matchingGroupIndex;
  return matchingPaths === 1 ? matchingIndex : -1;
}

function isCommitFile(file: Change): file is RepositoryCommitFile {
  return "additions" in file;
}

type ChangesTreeProps<T extends Change> = {
  nodes: readonly ChangesNode<T>[];
  collapsed: ReadonlySet<string>;
  selectedPath: string;
  selectedGroup?: ChangeGroupScope | null;
  label: string;
  renderAction?(row: ChangesTreeRow<T>): ReactNode;
  onMenu?(row: ChangesTreeRow<T>, anchor: WorkspaceMenuAnchor): void;
  onCollapsedChange(paths: ReadonlySet<string>): void;
  onOpen(file: T, row: ChangesTreeRow<T>): void;
  onPin?(file: T, row: ChangesTreeRow<T>): void;
};

export function ChangesTree<T extends Change>(props: ChangesTreeProps<T>) {
  const { rows, treeRef, activeIndex, selectedIndex, virtualizer, clickRow, handleKeyDown } =
    useChangesTree(props);
  const id = useId();
  return (
    <div
      ref={treeRef}
      className="ui-virtual-list changes-tree"
      role="tree"
      aria-label={props.label}
      aria-activedescendant={rows.length ? `${id}-${activeIndex}` : undefined}
      tabIndex={rows.length ? 0 : -1}
      onFocus={(event) => {
        if (rows.length && event.currentTarget.matches(":focus-visible"))
          virtualizer.scrollToIndex(activeIndex);
      }}
      onKeyDown={handleKeyDown}
    >
      <div
        className="ui-virtual-list-content"
        role="presentation"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {virtualizer.getVirtualItems().map(({ index, key, start }) => (
          <ChangesTreeItem
            key={key}
            id={`${id}-${index}`}
            row={rows[index]!}
            start={start}
            active={index === activeIndex}
            collapsed={props.collapsed}
            selected={index === selectedIndex}
            action={props.renderAction?.(rows[index]!)}
            onMenu={props.onMenu}
            onActivate={clickRow}
            onPin={props.onPin}
          />
        ))}
      </div>
    </div>
  );
}

function useChangesTree<T extends Change>({
  nodes,
  collapsed,
  selectedPath,
  selectedGroup,
  onMenu,
  onCollapsedChange,
  onOpen,
}: ChangesTreeProps<T>) {
  const treeRef = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState<TreeFocus | null>(null);
  const rows = useMemo(() => changesTreeRows(nodes, collapsed), [nodes, collapsed]);
  const selectedIndex = useMemo(
    () =>
      rows.findIndex(
        ({ node, group }) =>
          node.kind === "file" &&
          node.path === selectedPath &&
          (selectedGroup == null || group === selectedGroup),
      ),
    [rows, selectedPath, selectedGroup],
  );
  const selectedKey = selectedIndex < 0 ? "" : rowKey(rows[selectedIndex]!);
  const selectedPathKey = rows[selectedIndex]?.pathKey;
  const focusedIndex = useMemo(() => findFocusedRow(rows, focus), [rows, focus]);
  const focusedKey = focusedIndex >= 0 ? rowKey(rows[focusedIndex]!) : "";
  const focusedPathKey = rows[focusedIndex]?.pathKey;
  const activeIndex = focusedIndex >= 0 ? focusedIndex : Math.max(0, selectedIndex);
  const virtualizer = useChangesVirtualizer(rows, treeRef, activeIndex);

  useEffect(() => {
    if (focus && focusedKey && focus.key !== focusedKey)
      setFocus({ key: focusedKey, filePath: focus.filePath, pathKey: focusedPathKey });
  }, [focus, focusedKey, focusedPathKey]);

  useEffect(() => {
    if (selectedIndex >= 0 && document.activeElement !== treeRef.current) {
      setFocus({ key: selectedKey, filePath: selectedPath, pathKey: selectedPathKey });
      virtualizer.scrollToIndex(selectedIndex);
    }
  }, [selectedIndex, selectedKey, selectedPath, selectedPathKey, virtualizer]);

  function activate(row: ChangesTreeRow<T>) {
    const { node, pathKey } = row;
    if (node.kind !== "file") {
      const paths = new Set(collapsed);
      if (!paths.delete(pathKey)) paths.add(pathKey);
      onCollapsedChange(paths);
    } else {
      onOpen(node.file, row);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget) return;
    const row = rows[activeIndex];
    if (!row) return;
    if (onMenu && row.node.kind !== "group" && isContextMenuKey(event)) {
      event.preventDefault();
      const element = event.currentTarget.querySelector('[data-active="true"]');
      const { left, bottom } = (element ?? event.currentTarget).getBoundingClientRect();
      onMenu(row, { kind: "point", x: left, y: bottom });
      return;
    }
    const target = treeKeyTarget(
      event.key,
      row,
      activeIndex,
      rows.length - 1,
      collapsed.has(row.pathKey),
    );
    if (target === undefined) return;
    event.preventDefault();
    if (target === "activate") activate(row);
    const next = target === "activate" ? activeIndex : target;
    setFocus(rowFocus(rows[next]!));
    virtualizer.scrollToIndex(next);
  }

  function clickRow(row: ChangesTreeRow<T>) {
    setFocus(rowFocus(row));
    treeRef.current!.focus({ preventScroll: true });
    activate(row);
  }

  return { rows, treeRef, activeIndex, selectedIndex, virtualizer, clickRow, handleKeyDown };
}

function useChangesVirtualizer<T extends Change>(
  rows: readonly ChangesTreeRow<T>[],
  treeRef: RefObject<HTMLDivElement | null>,
  activeIndex: number,
) {
  const getItemKey = useCallback((index: number) => rowKey(rows[index]!), [rows]);
  return useVirtualizer({
    count: rows.length,
    getScrollElement: () => treeRef.current,
    estimateSize: () => 28,
    getItemKey,
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range);
      if (activeIndex >= range.count || indexes.includes(activeIndex)) return indexes;
      return [...indexes, activeIndex].sort((a, b) => a - b);
    },
  });
}

function treeKeyTarget(
  key: string,
  { node, parent }: ChangesTreeRow<Change>,
  current: number,
  last: number,
  collapsed: boolean,
): number | "activate" | undefined {
  switch (key) {
    case "ArrowDown":
      return Math.min(last, current + 1);
    case "ArrowUp":
      return Math.max(0, current - 1);
    case "Home":
      return 0;
    case "End":
      return last;
    case "ArrowRight":
      if (node.kind === "file" || node.children.length === 0) return current;
      return collapsed ? "activate" : current + 1;
    case "ArrowLeft":
      if (node.kind !== "file" && !collapsed) return "activate";
      return parent < 0 ? current : parent;
    case "Enter":
    case " ":
      return "activate";
    default:
      return undefined;
  }
}

function ChangesTreeItem<T extends Change>({
  id,
  row,
  start,
  active,
  collapsed,
  selected,
  action,
  onMenu,
  onActivate,
  onPin,
}: {
  id: string;
  row: ChangesTreeRow<T>;
  start: number;
  active: boolean;
  collapsed: ReadonlySet<string>;
  selected: boolean;
  action?: ReactNode;
  onMenu?: ChangesTreeProps<T>["onMenu"];
  onActivate(row: ChangesTreeRow<T>): void;
  onPin?(file: T, row: ChangesTreeRow<T>): void;
}) {
  const { node, depth, position, siblingCount, pathKey, group } = row;
  const folder = node.kind !== "file";
  const expanded = folder && !collapsed.has(pathKey);
  const fullPath = node.kind === "group" ? node.name : changesNodePath(node);
  const stats = !folder && isCommitFile(node.file) ? node.file : null;
  return (
    <div
      id={id}
      className={`ui-virtual-list-row tree-item changes-tree-row${node.kind === "group" ? " changes-tree-group" : ""}${group ? " file-diff-row" : ""}`}
      style={{
        transform: `translateY(${start}px)`,
        paddingInlineStart: `min(${8 + depth * 14}px, var(--changes-tree-indent-limit, 40%))`,
      }}
      role="treeitem"
      aria-label={`${fullPath} (${describeChange(node, stats)})`}
      aria-level={depth + 1}
      aria-posinset={position}
      aria-setsize={siblingCount}
      aria-expanded={folder ? expanded : undefined}
      aria-selected={folder ? undefined : selected}
      data-deleted={node.kind === "file" && node.file.status === "deleted" ? true : undefined}
      data-active={active ? "true" : undefined}
      data-testid={stats ? "history-file" : undefined}
      data-path={node.path}
      title={fullPath}
      onContextMenu={(event) => {
        if (!onMenu || node.kind === "group") return;
        event.preventDefault();
        onMenu(row, contextMenuAnchor(event));
      }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onActivate(row)}
      onDoubleClick={() => {
        if (!folder) onPin?.(node.file, row);
      }}
    >
      <ChangesTreeItemContent node={node} stats={stats} expanded={expanded} />
      {action}
    </div>
  );
}

function describeChange(node: ChangesNode<Change>, stats: RepositoryCommitFile | null) {
  if (node.kind !== "file") return `${node.fileCount} ${node.fileCount === 1 ? "file" : "files"}`;
  return [
    statusLabels[node.file.status],
    stats?.additions != null && `${stats.additions} additions`,
    stats?.deletions != null && `${stats.deletions} deletions`,
  ]
    .filter(Boolean)
    .join(", ");
}

function ChangesTreeItemContent({
  node,
  stats,
  expanded,
}: {
  node: ChangesNode<Change>;
  stats: RepositoryCommitFile | null;
  expanded: boolean;
}) {
  const folder = node.kind !== "file";
  const Chevron = expanded ? ChevronDown : ChevronRight;
  const Icon = folder ? (expanded ? FolderOpen : Folder) : File;
  return (
    <>
      {folder ? (
        <Chevron className="changes-tree-chevron" size={14} aria-hidden="true" />
      ) : (
        <span className="chevron-space" />
      )}
      {node.kind !== "group" && (
        <Icon
          className={folder ? "changes-tree-icon changes-tree-folder-icon" : "changes-tree-icon"}
          size={16}
          aria-hidden="true"
        />
      )}
      <span className="name">{node.name}</span>
      {folder ? (
        <span className="changes-tree-count">{describeChange(node, null)}</span>
      ) : (
        <>
          <span
            className={`status ${node.file.status}`}
            aria-hidden="true"
            title={statusLabels[node.file.status]}
          >
            {CHANGE_STATUS_LETTERS[node.file.status]}
          </span>
          {stats && (
            <span className="changes-tree-count">
              +{stats.additions ?? "—"} −{stats.deletions ?? "—"}
            </span>
          )}
        </>
      )}
    </>
  );
}
