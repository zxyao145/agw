import type { RepositoryChange, RepositoryCommitFile } from "@agw/extension-sdk";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { ChevronDown, ChevronRight, File, Folder, FolderOpen } from "lucide-react";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { changesTreeRows, type ChangesNode, type ChangesTreeRow } from "../git/changes-tree";
import { Button } from ".";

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

export function changeKey(change: Change) {
  return `${change.status}:${change.path}`;
}

function nodeKey(node: ChangesNode<Change>) {
  return node.kind === "directory" ? `directory:${node.path}` : `file:${changeKey(node.file)}`;
}

type TreeFocus = { key: string; filePath?: string };

function nodeFocus(node: ChangesNode<Change>): TreeFocus {
  return { key: nodeKey(node), filePath: node.kind === "file" ? node.path : undefined };
}

function findFocusedRow(rows: readonly ChangesTreeRow<Change>[], focus: TreeFocus | null) {
  if (!focus) return -1;
  let matchingIndex = -1;
  let matchingPaths = 0;
  for (const [index, { node }] of rows.entries()) {
    if (nodeKey(node) === focus.key) return index;
    if (node.kind === "file" && node.path === focus.filePath) {
      matchingIndex = index;
      matchingPaths += 1;
    }
  }
  return matchingPaths === 1 ? matchingIndex : -1;
}

function isCommitFile(file: Change): file is RepositoryCommitFile {
  return "additions" in file;
}

type ChangesTreeProps<T extends Change> = {
  nodes: readonly ChangesNode<T>[];
  collapsed: ReadonlySet<string>;
  selectedPath: string;
  label: string;
  isDisabled?(file: T): boolean;
  onCollapsedChange(paths: ReadonlySet<string>): void;
  onOpen(file: T): void;
  onPin?(file: T): void;
};

export function ChangesTree<T extends Change>(props: ChangesTreeProps<T>) {
  const { rows, treeRef, activeIndex, virtualizer, clickRow, handleKeyDown } =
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
            selectedPath={props.selectedPath}
            isDisabled={props.isDisabled}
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
  isDisabled,
  onCollapsedChange,
  onOpen,
}: ChangesTreeProps<T>) {
  const treeRef = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState<TreeFocus | null>(null);
  const rows = useMemo(() => changesTreeRows(nodes, collapsed), [nodes, collapsed]);
  const selectedIndex = rows.findIndex(
    ({ node }) => node.kind === "file" && node.path === selectedPath && !isDisabled?.(node.file),
  );
  const selectedKey = selectedIndex < 0 ? "" : nodeKey(rows[selectedIndex]!.node);
  const focusedIndex = findFocusedRow(rows, focus);
  const focusedKey = focusedIndex >= 0 ? nodeKey(rows[focusedIndex]!.node) : "";
  const activeIndex = focusedIndex >= 0 ? focusedIndex : Math.max(0, selectedIndex);
  const virtualizer = useChangesVirtualizer(rows, treeRef, activeIndex);

  useEffect(() => {
    if (focus && focusedKey && focus.key !== focusedKey) setFocus({ ...focus, key: focusedKey });
  }, [focus, focusedKey]);

  useEffect(() => {
    if (selectedIndex >= 0 && document.activeElement !== treeRef.current) {
      setFocus({ key: selectedKey, filePath: selectedPath });
      virtualizer.scrollToIndex(selectedIndex);
    }
  }, [selectedIndex, selectedKey, selectedPath, virtualizer]);

  function activate(node: ChangesNode<T>) {
    if (node.kind === "directory") {
      const paths = new Set(collapsed);
      if (!paths.delete(node.path)) paths.add(node.path);
      onCollapsedChange(paths);
    } else if (!isDisabled?.(node.file)) {
      onOpen(node.file);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const row = rows[activeIndex];
    if (!row) return;
    const target = treeKeyTarget(
      event.key,
      row,
      activeIndex,
      rows.length - 1,
      collapsed.has(row.node.path),
    );
    if (target === undefined) return;
    event.preventDefault();
    if (target === "activate") activate(row.node);
    const next = target === "activate" ? activeIndex : target;
    setFocus(nodeFocus(rows[next]!.node));
    virtualizer.scrollToIndex(next);
  }

  function clickRow(node: ChangesNode<T>) {
    setFocus(nodeFocus(node));
    treeRef.current!.focus({ preventScroll: true });
    activate(node);
  }

  return { rows, treeRef, activeIndex, virtualizer, clickRow, handleKeyDown };
}

function useChangesVirtualizer<T extends Change>(
  rows: readonly ChangesTreeRow<T>[],
  treeRef: RefObject<HTMLDivElement | null>,
  activeIndex: number,
) {
  return useVirtualizer({
    count: rows.length,
    getScrollElement: () => treeRef.current,
    estimateSize: () => 28,
    getItemKey: (index) => nodeKey(rows[index]!.node),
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
      if (node.kind === "file") return current;
      return collapsed ? "activate" : current + 1;
    case "ArrowLeft":
      if (node.kind === "directory" && !collapsed) return "activate";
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
  selectedPath,
  isDisabled,
  onActivate,
  onPin,
}: {
  id: string;
  row: ChangesTreeRow<T>;
  start: number;
  active: boolean;
  collapsed: ReadonlySet<string>;
  selectedPath: string;
  isDisabled?(file: T): boolean;
  onActivate(node: ChangesNode<T>): void;
  onPin?(file: T): void;
}) {
  const { node, depth, position, siblingCount } = row;
  const folder = node.kind === "directory";
  const expanded = folder && !collapsed.has(node.path);
  const disabled = !folder && isDisabled?.(node.file);
  const fullPath = folder
    ? node.path.slice(0, node.path.lastIndexOf("/") + 1) + node.name
    : node.path;
  const stats = !folder && isCommitFile(node.file) ? node.file : null;
  return (
    <div
      id={id}
      className="ui-virtual-list-row tree-item changes-tree-row"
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
      aria-selected={folder || disabled ? undefined : selectedPath === node.path}
      aria-disabled={disabled || undefined}
      data-active={active ? "true" : undefined}
      data-testid={stats ? "history-file" : undefined}
      data-path={node.path}
      title={fullPath}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onActivate(node)}
      onDoubleClick={() => {
        if (!folder && !disabled) onPin?.(node.file);
      }}
    >
      <ChangesTreeItemContent node={node} stats={stats} expanded={expanded} />
    </div>
  );
}

function describeChange(node: ChangesNode<Change>, stats: RepositoryCommitFile | null) {
  if (node.kind === "directory")
    return `${node.fileCount} ${node.fileCount === 1 ? "file" : "files"}`;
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
  const folder = node.kind === "directory";
  const Chevron = expanded ? ChevronDown : ChevronRight;
  const Icon = folder ? (expanded ? FolderOpen : Folder) : File;
  return (
    <>
      {folder ? (
        <Chevron className="changes-tree-chevron" size={14} aria-hidden="true" />
      ) : (
        <span className="chevron-space" />
      )}
      <Icon className="changes-tree-icon" size={16} aria-hidden="true" />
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
