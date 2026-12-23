"use client";

import * as React from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useProjectFileScope } from "./project-file-scope";
import {
  Folder,
  FolderOpen,
  File,
  FileText,
  FileCode,
  FileJson,
  Image,
  ChevronRight,
  ChevronDown,
  Loader2,
  Minus,
  Plus,
  Trash2,
  RotateCcw,
} from "lucide-react";
import { Button, cn, useTextSelectionGesture } from "@agw/components";
import {
  deleteFile,
  listFiles,
  statFile,
  type FileTreeChange,
  type SubscribeFileChanges,
  resetFile,
  setFileStaged,
  type FileItem,
  type GitDiffScope,
} from "../../../services/files";
import type { ExplorerContextMenuArgs, ExtensionMenuItem } from "../../../lib/extension-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@agw/components";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@agw/components";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@agw/components";
import { toast } from "sonner";
import { handleFileTreeKey, useFileTreeKeyboard } from "./file-tree-keyboard";
import { formatFileCount } from "./git-change-tree";
import { ExplorerFileIcon } from "./explorer-icon";
import { ExplorerEntryMenu, parentOf } from "./explorer-operations";
import {
  FileItemType,
  FileTreeNodeProps,
  GitStatus,
  GitStatusBadgeLabel,
  type FileTreeItem,
  type FileTreeSelectionHandler,
  type GitChangeGroup,
} from "./types";

const getFileIcon = (fileName: string) => {
  const ext = fileName.split(".").pop()?.toLowerCase();

  switch (ext) {
    case "js":
    case "ts":
    case "jsx":
    case "tsx":
    case "py":
    case "java":
    case "cpp":
    case "c":
    case "cs":
    case "go":
    case "rs":
      return FileCode;
    case "json":
      return FileJson;
    case "txt":
    case "md":
    case "mdx":
      return FileText;
    case "png":
    case "jpg":
    case "jpeg":
    case "gif":
    case "svg":
    case "webp":
      return Image;
    default:
      return File;
  }
};

const formatFileSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

function useFileTreeSelection(
  selectedPath: string | null | undefined,
  onFileSelect: FileTreeSelectionHandler,
) {
  const [revealPath, setRevealPath] = React.useState(selectedPath);
  const [clickedPath, setClickedPath] = React.useState<string | null>(null);
  const previousPathRef = React.useRef(selectedPath);

  React.useEffect(() => {
    if (previousPathRef.current !== selectedPath) {
      previousPathRef.current = selectedPath;
      setRevealPath(selectedPath === clickedPath ? null : selectedPath);
    }
    if (clickedPath !== null) setClickedPath(null);
  }, [selectedPath, clickedPath]);

  const handleFileSelect: FileTreeSelectionHandler = (path, scope, options) => {
    if (selectedPath !== undefined) setClickedPath(path);
    onFileSelect(path, scope, options);
  };

  return {
    revealPath: revealPath === selectedPath ? revealPath : null,
    onFileSelect: handleFileSelect,
    onFileRevealed: () => setRevealPath(null),
  };
}

function FileTreeNode({
  projectId,
  item,
  onFileSelect,
  selectedPath,
  revealPath,
  onFileRevealed,
  level,
  diffMode,
  recursiveMode,
  onFileDeleted,
  onFileReset,
  onGitScopeChanged,
  defaultExpanded,
  contextMenuItems,
  refreshSignal,
  flat,
}: FileTreeNodeProps & { flat?: { expanded: boolean; loading: boolean; toggle(): void } }) {
  const { directoryId, onCreate, operations } = useProjectFileScope();
  const { pointerHandlers, preventSelectionClick } = useTextSelectionGesture();
  const [expanded, setIsExpanded] = React.useState(
    defaultExpanded && item.type === FileItemType.Directory && (item.children?.length ?? 0) > 0,
  );
  const isExpanded = flat?.expanded ?? expanded;
  // Use item.children if available (pre-built tree), otherwise empty for lazy loading
  const initialChildren = item.children || [];
  const [children, setChildren] = React.useState<FileTreeItem[]>(initialChildren);
  const [isLoading, setIsLoading] = React.useState(false);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = React.useState(false);
  const [isDeleting, setIsDeleting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const rowRef = React.useRef<HTMLDivElement>(null);
  const childrenLoadGenerationRef = React.useRef(0);
  const childrenLoadedRef = React.useRef(false);
  // Update children when item.children change (for pre-built trees)
  React.useEffect(() => {
    if (item.children) {
      setChildren(item.children);
    }
  }, [item.children]);

  const loadChildren = async (reload = false) => {
    if (item.type !== FileItemType.Directory || (!reload && children.length > 0)) return;

    const generation = ++childrenLoadGenerationRef.current;
    setIsLoading(true);
    setError(null);

    try {
      const data = await listFiles(
        projectId,
        item.path,
        diffMode,
        recursiveMode,
        undefined,
        directoryId,
      );
      if (generation !== childrenLoadGenerationRef.current) {
        return;
      }
      setChildren(data.items || []);
      childrenLoadedRef.current = true;
    } catch (err) {
      if (generation !== childrenLoadGenerationRef.current) {
        return;
      }
      console.error("Error loading directory:", err);
      setError((err as Error).message);
    } finally {
      if (generation === childrenLoadGenerationRef.current) {
        setIsLoading(false);
      }
    }
  };

  const reveal = React.useEffectEvent(() => {
    if (item.type === FileItemType.Directory && revealPath?.startsWith(`${item.path}/`)) {
      setIsExpanded(true);
      if (!item.children && !isLoading && !childrenLoadedRef.current) void loadChildren();
    } else if (item.path === revealPath) {
      rowRef.current?.scrollIntoView?.({ block: "nearest" });
      onFileRevealed();
    }
  });
  const flatRow = flat !== undefined;
  React.useEffect(() => {
    if (!revealPath) return;
    const row = rowRef.current;
    if (!flatRow || !row || item.type !== FileItemType.File) {
      reveal();
      return;
    }
    // 标签切换时等浏览器完成布局，再检查选中行是否需要滚动。
    // On tab changes check row visibility after layout before scrolling the tree.
    const observer = new IntersectionObserver(
      ([entry]) => {
        observer.disconnect();
        if (entry.intersectionRatio < 1) reveal();
        else onFileRevealed();
      },
      { threshold: 1 },
    );
    observer.observe(row);
    return () => observer.disconnect();
  }, [revealPath, item.path, item.type, flatRow, onFileRevealed]);

  // 跳过第一次的值；已展开的目录重新读取子项，未展开的目录丢弃旧子项，下次展开时读取。
  // Skip the first value; an expanded directory rereads its children, a collapsed one drops them and reads on the next expand.
  const observedRefreshSignalRef = React.useRef(refreshSignal);
  React.useEffect(() => {
    if (observedRefreshSignalRef.current === refreshSignal) return;
    observedRefreshSignalRef.current = refreshSignal;
    if (item.type !== FileItemType.Directory || item.children) return;
    if (isExpanded) {
      void loadChildren(true);
    } else {
      childrenLoadGenerationRef.current += 1;
      childrenLoadedRef.current = false;
      setIsLoading(false);
      setChildren([]);
    }
  }, [refreshSignal]);

  const handleToggle = () => {
    if (flat) return flat.toggle();
    if (item.type === FileItemType.Directory) {
      setIsExpanded(!isExpanded);
      if (!isExpanded && children.length === 0 && !item.children) {
        loadChildren();
      }
    }
  };

  const handleClick = () => {
    if (item.type === FileItemType.File) {
      onFileSelect(item.path, item.gitScope, { pinned: false });
    } else {
      handleToggle();
    }
  };

  const handleDeleteRequest = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDeleteDialogOpen(true);
  };

  const handleDelete = async (e: React.MouseEvent) => {
    e.preventDefault();
    setIsDeleting(true);

    try {
      const result = await deleteFile(projectId, item.path, undefined, directoryId);
      if (result.success) {
        operations?.forget(item.path);
        setIsDeleteDialogOpen(false);
        toast.success(result.message);
        onFileDeleted?.(item.path);
      } else {
        toast.error(result.message || "Failed to delete");
      }
    } catch (err) {
      console.error("Error deleting:", err);
      toast.error((err as Error).message);
    } finally {
      setIsDeleting(false);
    }
  };

  const handleReset = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();

    if (item.type !== FileItemType.File) {
      toast.error("Can only reset files, not directories");
      return;
    }

    try {
      const result = await resetFile(projectId, item.path, undefined, directoryId);
      if (result.success) {
        toast.success(result.message);
        onFileReset?.(item.path);
      } else {
        toast.info(result.message || "No changes to reset");
      }
    } catch (err) {
      console.error("Error resetting:", err);
      toast.error((err as Error).message);
    }
  };

  const FileIcon = !onCreate && item.type === FileItemType.File ? getFileIcon(item.name) : null;
  const FolderIcon = isExpanded ? FolderOpen : Folder;
  const ChevronIcon = isExpanded ? ChevronDown : ChevronRight;

  const hasChildren = item.type === FileItemType.Directory && children.length > 0;
  const isSelectable = selectedPath !== undefined;
  const isFile = item.type === FileItemType.File;
  const isSelected = isFile && item.path === selectedPath;
  // 未跟踪或新暂存的文件在 HEAD 中没有可恢复的版本。An untracked or newly staged file has no HEAD version to restore.
  const canResetToHead =
    isFile &&
    item.gitStagedStatus !== GitStatus.Added &&
    item.gitUnstagedStatus !== GitStatus.Untracked;

  return (
    <div
      ref={rowRef}
      role={isSelectable ? "treeitem" : undefined}
      aria-label={isSelectable ? item.name : undefined}
      aria-selected={isSelectable && isFile ? isSelected : undefined}
      aria-expanded={isSelectable && !isFile ? isExpanded : undefined}
      aria-level={flat ? level + 1 : undefined}
      data-file-path={flat ? item.path : undefined}
      tabIndex={isSelectable ? -1 : undefined}
      className={
        isSelectable
          ? "outline-none focus-visible:[&>[data-slot=context-menu-trigger]]:ring-2 focus-visible:[&>[data-slot=context-menu-trigger]]:ring-inset focus-visible:[&>[data-slot=context-menu-trigger]]:ring-ring"
          : undefined
      }
      onKeyDown={isSelectable ? (event) => handleFileTreeKey(event, handleClick) : undefined}
    >
      {/* Avoid stacking Radix pointer locks with the delete dialog when this node unmounts. */}
      <ContextMenu modal={false}>
        <ContextMenuTrigger asChild>
          <div
            className={cn(
              "agw-file-row group",
              operations?.clipboard?.cut && operations.clipboard.path === item.path && "opacity-50",
              isSelected && "is-selected bg-accent text-accent-foreground",
            )}
            style={{ "--agw-file-depth": level } as React.CSSProperties}
            {...pointerHandlers}
            onClick={(event) => {
              if (preventSelectionClick(event)) return;
              handleClick();
            }}
            onDoubleClick={
              isFile
                ? (event) => {
                    if (preventSelectionClick(event)) return;
                    onFileSelect(item.path, item.gitScope, { pinned: true });
                  }
                : undefined
            }
          >
            {item.type === FileItemType.Directory && (
              <ChevronIcon className="agw-file-chevron h-4 w-4 shrink-0 text-muted-foreground" />
            )}
            {item.type === FileItemType.File && <div className="agw-file-chevron w-4" />}

            {item.type === FileItemType.Directory ? (
              <FolderIcon className="agw-file-folder-icon size-4 shrink-0 text-muted-foreground" />
            ) : FileIcon ? (
              <FileIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
            ) : (
              <ExplorerFileIcon name={item.name} />
            )}

            <span
              className={cn(
                "agw-file-name select-text text-sm truncate flex-1",
                item.gitStatus === GitStatus.Deleted && "line-through text-muted-foreground",
              )}
              data-selectable-text
            >
              {item.name}
            </span>

            {item.type === FileItemType.Directory && item.changeCount !== undefined && (
              <span className="agw-file-count shrink-0">{formatFileCount(item.changeCount)}</span>
            )}

            {/* Git status indicator */}
            {item.gitStatus && (
              <span
                className={cn(
                  "text-2xs font-medium px-1.5 py-0.5 rounded",
                  item.gitStatus === GitStatus.Added &&
                    "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400",
                  item.gitStatus === GitStatus.Modified &&
                    "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400",
                  item.gitStatus === GitStatus.Deleted &&
                    "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
                  item.gitStatus === GitStatus.Untracked &&
                    "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400",
                )}
              >
                {GitStatusBadgeLabel[item.gitStatus]}
              </span>
            )}

            {item.type === FileItemType.File && item.size !== undefined && !item.gitStatus && (
              <span className="agw-file-size text-xs text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity">
                {formatFileSize(item.size)}
              </span>
            )}

            {(flat?.loading ?? isLoading) && (
              <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />
            )}

            {item.gitScope && (
              <GitScopeButton
                projectId={projectId}
                scope={item.gitScope}
                items={[item]}
                label={`${item.type} ${item.name}`}
                onGitScopeChanged={onGitScopeChanged}
              />
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent
          className={operations && "animate-none! [&_[role=menuitem]]:cursor-pointer"}
        >
          <ExplorerEntryMenu item={item} />
          <ContextMenuItem onClick={handleDeleteRequest} variant="destructive">
            <Trash2 className="mr-2 h-4 w-4" />
            Delete
          </ContextMenuItem>
          {canResetToHead && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem onClick={handleReset}>
                <RotateCcw className="mr-2 h-4 w-4" />
                Reset to HEAD
              </ContextMenuItem>
            </>
          )}
          {contextMenuItems && contextMenuItems.length > 0 ? (
            <>
              <ContextMenuSeparator />
              {contextMenuItems.map((menuItem) => (
                <ContextMenuItem
                  key={menuItem.id}
                  onSelect={() =>
                    menuItem.onSelect({
                      path: item.path,
                      name: item.name,
                      type: item.type,
                      directoryId: directoryId ?? null,
                    })
                  }
                >
                  {menuItem.icon}
                  {menuItem.title}
                </ContextMenuItem>
              ))}
            </>
          ) : null}
        </ContextMenuContent>
      </ContextMenu>

      <AlertDialog open={isDeleteDialogOpen} onOpenChange={setIsDeleteDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Delete {item.type === FileItemType.Directory ? "directory" : "file"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {item.type === FileItemType.Directory
                ? `Are you sure you want to delete the directory "${item.name}" and all its contents? This action cannot be undone.`
                : `Are you sure you want to delete "${item.name}"? This action cannot be undone.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDeleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={handleDelete} disabled={isDeleting}>
              {isDeleting ? "Deleting..." : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {error && (
        <div
          className="text-xs text-destructive px-2 py-1"
          style={{ paddingLeft: `${level * 12 + 32}px` }}
        >
          Error: {error}
        </div>
      )}

      {hasChildren && isExpanded && (
        <div role={isSelectable ? "group" : undefined}>
          {children.map((child) => (
            <FileTreeNode
              projectId={projectId}
              key={child.path}
              item={child}
              onFileSelect={onFileSelect}
              selectedPath={selectedPath}
              revealPath={revealPath}
              onFileRevealed={onFileRevealed}
              level={level + 1}
              diffMode={diffMode}
              recursiveMode={recursiveMode}
              defaultExpanded={defaultExpanded}
              onFileDeleted={onFileDeleted}
              onFileReset={onFileReset}
              onGitScopeChanged={onGitScopeChanged}
              contextMenuItems={contextMenuItems}
              refreshSignal={refreshSignal}
            />
          ))}
        </div>
      )}
    </div>
  );
}

type Directory = { children: FileItem[]; pending?: symbol };
type Row = { item: FileItem; level: number };
const ProjectRow = React.memo(function ProjectRow({
  expanded,
  loading,
  toggle,
  ...row
}: FileTreeNodeProps & { expanded: boolean; loading: boolean; toggle(path: string): void }) {
  return (
    <FileTreeNode {...row} flat={{ expanded, loading, toggle: () => toggle(row.item.path) }} />
  );
});

/** 目录状态独立于可见行，行离开视口时保留展开状态。Expansion survives when rows leave the viewport. */
export function ProjectFileTree({
  rootItems,
  subscribe,
  refreshSignal,
  revealRequest,
  onRevealed,
  onFolderChange,
  ...props
}: Pick<
  FileTreeNodeProps,
  | "projectId"
  | "onFileSelect"
  | "selectedPath"
  | "onFileDeleted"
  | "onFileReset"
  | "contextMenuItems"
  | "refreshSignal"
> & {
  rootItems: FileItem[];
  subscribe: SubscribeFileChanges;
  revealRequest?: { path: string; created: boolean; movedFrom?: string } | null;
  onRevealed?: () => void;
  onFolderChange?: (path: string) => void;
}) {
  const { directoryId } = useProjectFileScope();
  const { projectId, selectedPath } = props;
  const keyboard = useFileTreeKeyboard(true);
  const selection = useFileTreeSelection(selectedPath, props.onFileSelect);
  const reveal = revealRequest?.path ?? selection.revealPath;
  const actions = React.useRef({ ...props, ...selection, reveal, onRevealed, onFolderChange });
  React.useLayoutEffect(() => {
    actions.current = { ...props, ...selection, reveal, onRevealed, onFolderChange };
  });
  const finishReveal = React.useCallback(() => {
    actions.current.onFileRevealed();
    actions.current.onRevealed?.();
  }, []);
  const [expanded, setExpanded] = React.useState(new Map<string, Directory>());
  const rows = React.useMemo(() => {
    const result: Row[] = [];
    const append = (items: FileItem[], level: number) => {
      for (const item of items) {
        result.push({ item, level });
        const directory = expanded.get(item.path);
        if (directory && item.type === "directory") append(directory.children, level + 1);
      }
    };
    append(rootItems, 0);
    return result;
  }, [rootItems, expanded]);
  const virtual = rows.length > 200;
  const getScrollElement = () =>
    keyboard.ref?.current?.closest<HTMLElement>(".agw-file-scroll") ?? null;
  const virtualizer = useVirtualizer({
    enabled: virtual,
    count: rows.length,
    overscan: 10,
    estimateSize: () => 34,
    getItemKey: (index) => rows[index].item.path,
    getScrollElement,
    initialOffset: () => getScrollElement()?.scrollTop ?? 0,
  });
  const load = React.useCallback(
    (path: string) => {
      const pending = Symbol();
      setExpanded((previous) => {
        const children = previous.get(path)?.children ?? [];
        return new Map(previous).set(path, { children, pending });
      });
      void listFiles(projectId, path, false, false, undefined, directoryId).then(
        (data) => {
          setExpanded((previous) =>
            previous.get(path)?.pending !== pending
              ? previous
              : new Map(previous).set(path, { children: data.items }),
          );
        },
        (error: Error) => {
          toast.error(error.message);
          if (actions.current.reveal?.startsWith(path + "/")) finishReveal();
          setExpanded((previous) => {
            if (previous.get(path)?.pending !== pending) return previous;
            const next = new Map(previous);
            next.delete(path);
            return next;
          });
        },
      );
    },
    [projectId, directoryId, finishReveal],
  );
  const refresh = React.useEffectEvent((change?: FileTreeChange) => {
    if (change && change.directoryId !== (directoryId ?? null)) return;
    if (!change || change.kind === "resync") {
      for (const path of expanded.keys()) load(path);
      return;
    }
    if (change.kind === "git") return;
    const parent =
      change.kind === "directory"
        ? change.path
        : change.path.slice(0, Math.max(0, change.path.lastIndexOf("/")));
    const directory = expanded.get(parent);
    if (!directory) return;
    if (change.kind === "directory" || !directory.children.some((row) => row.path === change.path))
      return load(parent);
    const update = (item: FileItem) =>
      setExpanded((previous) => {
        const current = previous.get(parent);
        if (!current || current.pending) return previous;
        return new Map(previous).set(parent, {
          children: current.children.map((row) => (row.path === item.path ? item : row)),
        });
      });
    if (change.item) update(change.item);
    else
      void statFile(projectId, change.path, undefined, directoryId).then(update, () =>
        load(parent),
      );
  });
  React.useEffect(() => subscribe((change) => refresh(change)), [subscribe]);
  React.useEffect(() => refresh(), [refreshSignal]);
  const focus = React.useRef<string | null>(null);
  const visible = virtual ? virtualizer.getVirtualItems() : [];
  React.useLayoutEffect(() => {
    if (!focus.current) return;
    const row = keyboard.ref?.current?.querySelector<HTMLElement>(
      `[data-file-path="${CSS.escape(focus.current)}"]`,
    );
    if (row) {
      focus.current = null;
      row.focus();
    }
  });
  const reloadParent = React.useEffectEvent((parent: string) => {
    if (expanded.has(parent)) load(parent);
  });
  React.useEffect(() => {
    if (!revealRequest?.created) return;
    const parent = parentOf(revealRequest.path);
    reloadParent(parent);
    const source = revealRequest.movedFrom;
    if (source) {
      if (parentOf(source) !== parent) reloadParent(parentOf(source));
      setExpanded((previous) =>
        previous.has(source)
          ? new Map(
              [...previous].filter(([path]) => path !== source && !path.startsWith(source + "/")),
            )
          : previous,
      );
    }
  }, [revealRequest]);
  // 退出搜索后等目录树重新获得可见高度再滚动。
  // Wait for a visible viewport after leaving search before scrolling to a virtual row.
  const canScroll = !virtual || !!virtualizer.scrollRect?.height;
  React.useEffect(() => {
    if (!reveal) return;
    const index = rows.findIndex((row) => row.item.path === reveal);
    if (index >= 0) {
      if (virtual && canScroll) virtualizer.scrollToIndex(index, { align: "auto" });
      return;
    }
    const ancestor = rows.find(
      (row) =>
        row.item.type === "directory" &&
        reveal.startsWith(row.item.path + "/") &&
        !expanded.has(row.item.path),
    );
    if (ancestor) load(ancestor.item.path);
  }, [reveal, rows, expanded, load, virtual, virtualizer, canScroll]);
  const move = (event: React.KeyboardEvent) => {
    const target = event.target as HTMLElement;
    if (!target.dataset.filePath || event.altKey || event.metaKey || event.ctrlKey) return;
    const index = rows.findIndex((row) => row.item.path === target.dataset.filePath);
    if (index < 0) return;
    const { item, level } = rows[index];
    let next: number;
    switch (event.key) {
      case "Home":
        next = 0;
        break;
      case "End":
        next = rows.length - 1;
        break;
      case "ArrowDown":
        next = index + 1;
        break;
      case "ArrowUp":
        next = index - 1;
        break;
      case "ArrowLeft":
        if (!level || expanded.has(item.path)) return;
        next = rows.findIndex(
          (row) => row.item.path === item.path.slice(0, item.path.lastIndexOf("/")),
        );
        break;
      case "ArrowRight":
        if (rows[index + 1]?.level !== level + 1) return;
        next = index + 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (!rows[next]) return;
    const path = rows[next].item.path;
    const element = keyboard.ref?.current?.querySelector<HTMLElement>(
      `[data-file-path="${CSS.escape(path)}"]`,
    );
    if (element) element.focus();
    else {
      focus.current = path;
      virtualizer.scrollToIndex(next);
    }
  };
  // 选中项变化只需要更新原行和新行。Changing selection updates only the previous and next rows.
  const handlers = React.useMemo(
    () => ({
      onFileSelect: (...args: Parameters<FileTreeSelectionHandler>) => {
        if (actions.current.reveal) finishReveal();
        actions.current.onFolderChange?.(args[0].split("/").slice(0, -1).join("/"));
        actions.current.onFileSelect(...args);
      },
      onFileRevealed: finishReveal,
      onFileDeleted: (path: string) => actions.current.onFileDeleted?.(path),
      onFileReset: (path: string) => actions.current.onFileReset?.(path),
    }),
    [finishReveal],
  );
  const toggle = React.useCallback(
    (path: string) => {
      actions.current.onFolderChange?.(
        expanded.has(path) ? path.split("/").slice(0, -1).join("/") : path,
      );
      if (!expanded.has(path)) return load(path);
      setExpanded(
        (previous) =>
          new Map([...previous].filter(([key]) => key !== path && !key.startsWith(path + "/"))),
      );
    },
    [expanded, load],
  );
  const render = ({ item, level }: Row) => (
    <ProjectRow
      key={item.path}
      {...handlers}
      projectId={projectId}
      contextMenuItems={props.contextMenuItems}
      item={item}
      level={level}
      diffMode={false}
      recursiveMode={false}
      expanded={expanded.has(item.path)}
      loading={!!expanded.get(item.path)?.pending}
      toggle={toggle}
      selectedPath={item.path === selectedPath ? selectedPath : null}
      revealPath={item.path === reveal ? reveal : null}
    />
  );
  return (
    <div
      className="agw-file-tree file-tree relative"
      role="tree"
      aria-label="Files"
      {...keyboard}
      onKeyDownCapture={move}
      style={virtual ? { height: virtualizer.getTotalSize() } : undefined}
    >
      {virtual
        ? visible.map((row) => (
            <div
              key={row.key}
              ref={virtualizer.measureElement}
              data-index={row.index}
              className="absolute inset-x-0 top-0"
              style={{ transform: `translateY(${row.start}px)` }}
            >
              {render(rows[row.index])}
            </div>
          ))
        : rows.map(render)}
    </div>
  );
}

export function ExplorerFileTree({
  projectId,
  rootItems,
  onFileSelect,
  selectedPath,
  onlyDiff,
  recursiveMode,
  onFileDeleted,
  onFileReset,
  contextMenuItems,
  refreshSignal,
}: {
  projectId: string;
  rootItems: FileItem[];
  onlyDiff: boolean;
  recursiveMode: boolean;
  onFileSelect: FileTreeSelectionHandler;
  selectedPath?: string | null;
  onFileDeleted: (filePath: string) => void;
  onFileReset: (filePath: string) => void;
  /** 右键菜单的扩展菜单项，非空时列在内置项之后。Extension context menu items listed after the built-in ones when non-empty. */
  contextMenuItems?: readonly ExtensionMenuItem<ExplorerContextMenuArgs>[];
  /** 变化时已展开的目录重新读取子项。Expanded directories reread their children when it changes. */
  refreshSignal?: number;
}) {
  const selection = useFileTreeSelection(selectedPath, onFileSelect);
  const keyboard = useFileTreeKeyboard(selectedPath !== undefined);
  return (
    <div
      className="agw-file-tree file-tree"
      role={selectedPath === undefined ? undefined : "tree"}
      aria-label={selectedPath === undefined ? undefined : "Files"}
      {...keyboard}
    >
      {rootItems.map((item: FileItem) => (
        <FileTreeNode
          projectId={projectId}
          key={item.path}
          item={item}
          {...selection}
          selectedPath={selectedPath}
          level={0}
          diffMode={onlyDiff}
          recursiveMode={recursiveMode}
          defaultExpanded={onlyDiff && recursiveMode}
          onFileDeleted={onFileDeleted}
          onFileReset={onFileReset}
          contextMenuItems={contextMenuItems}
          refreshSignal={refreshSignal}
        />
      ))}
    </div>
  );
}

function GitScopeButton({
  projectId,
  scope,
  items,
  label,
  onGitScopeChanged,
}: {
  projectId: string;
  scope: GitDiffScope;
  items: FileTreeItem[];
  label: string;
  onGitScopeChanged?: FileTreeNodeProps["onGitScopeChanged"];
}) {
  const { directoryId } = useProjectFileScope();
  const [updating, setUpdating] = React.useState(false);
  const stage = scope === "unstaged";
  const targetScope = stage ? "staged" : "unstaged";
  const action = stage ? "Stage" : "Unstage";
  const Icon = stage ? Plus : Minus;

  async function handleClick(event: React.MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (updating) return;
    setUpdating(true);
    try {
      for (const { path } of items) {
        const result = await setFileStaged(projectId, path, stage, undefined, directoryId);
        if (!result.success) {
          toast.error(result.message || `Failed to move changes to ${targetScope}`);
          return;
        }
        onGitScopeChanged?.(path, targetScope);
      }
    } catch (err) {
      console.error(`Error moving changes to ${targetScope}:`, err);
      toast.error((err as Error).message);
    } finally {
      setUpdating(false);
    }
  }

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className="agw-file-scope-action size-6 cursor-pointer rounded-sm opacity-0 transition-[opacity,color,background-color] group-hover:opacity-100 group-focus-within:opacity-100 hover:bg-background focus-visible:opacity-100 disabled:opacity-100 dark:hover:bg-background"
      aria-busy={updating}
      aria-label={`${action} ${label}`}
      title={`${action} changes`}
      disabled={updating}
      onClick={handleClick}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {updating ? <Loader2 className="animate-spin" /> : <Icon />}
    </Button>
  );
}

function GitChangeGroupSection({
  collapsed,
  projectId,
  group,
  onFileSelect,
  selectedPath,
  revealPath,
  onFileRevealed,
  onFileDeleted,
  onFileReset,
  onGitScopeChanged,
  contextMenuItems,
}: {
  collapsed: boolean;
  projectId: string;
  group: GitChangeGroup;
  onFileSelect: FileTreeSelectionHandler;
  selectedPath?: string | null;
  revealPath?: string | null;
  onFileRevealed: () => void;
  onFileDeleted: (filePath: string) => void;
  onFileReset: (filePath: string) => void;
  onGitScopeChanged: (path: string, targetScope: GitDiffScope) => void;
  contextMenuItems?: readonly ExtensionMenuItem<ExplorerContextMenuArgs>[];
}) {
  const [isExpanded, setIsExpanded] = React.useState(!collapsed);
  React.useEffect(() => setIsExpanded(!collapsed), [collapsed]);
  const keyboard = useFileTreeKeyboard(selectedPath !== undefined && isExpanded);
  React.useEffect(() => {
    if (revealPath) setIsExpanded(true);
  }, [revealPath]);

  return (
    <Collapsible open={isExpanded} onOpenChange={setIsExpanded}>
      <div className="agw-file-group group">
        <CollapsibleTrigger className="agw-file-group-trigger">
          {isExpanded ? (
            <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
          )}
          <span className="agw-file-group-title text-sm font-semibold">{group.label}</span>
          <span className="agw-file-count truncate">{formatFileCount(group.fileCount)}</span>
        </CollapsibleTrigger>
        <GitScopeButton
          projectId={projectId}
          scope={group.scope}
          items={group.items}
          label="all changes"
          onGitScopeChanged={onGitScopeChanged}
        />
      </div>
      <CollapsibleContent
        className="ml-4"
        role={selectedPath === undefined ? undefined : "tree"}
        aria-label={selectedPath === undefined ? undefined : group.label}
        {...keyboard}
      >
        {group.items.map((item) => (
          <FileTreeNode
            projectId={projectId}
            key={`${group.scope}:${item.path}`}
            item={item}
            onFileSelect={onFileSelect}
            selectedPath={selectedPath}
            revealPath={isExpanded ? revealPath : null}
            onFileRevealed={onFileRevealed}
            level={0}
            diffMode={true}
            recursiveMode={true}
            defaultExpanded={true}
            onFileDeleted={onFileDeleted}
            onFileReset={onFileReset}
            onGitScopeChanged={onGitScopeChanged}
            contextMenuItems={contextMenuItems}
          />
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

function containsFile(items: readonly FileTreeItem[], path: string): boolean {
  return items.some((item) => {
    if (item.type === FileItemType.File) return item.path === path;
    return path.startsWith(`${item.path}/`) && containsFile(item.children ?? [], path);
  });
}

export function ExplorerGitChangeTree({
  collapsed = false,
  projectId,
  groups,
  onFileSelect,
  selectedPath,
  selectedDiffScope,
  onFileDeleted,
  onFileReset,
  onGitScopeChanged,
  contextMenuItems,
}: {
  collapsed?: boolean;
  projectId: string;
  groups: GitChangeGroup[];
  onFileSelect: FileTreeSelectionHandler;
  selectedPath?: string | null;
  selectedDiffScope?: GitDiffScope | null;
  onFileDeleted: (filePath: string) => void;
  onFileReset: (filePath: string) => void;
  onGitScopeChanged: (path: string, targetScope: GitDiffScope) => void;
  contextMenuItems?: readonly ExtensionMenuItem<ExplorerContextMenuArgs>[];
}) {
  const [lastClicked, setLastClicked] = React.useState<{ path: string; scope: GitDiffScope }>();
  const selection = useFileTreeSelection(selectedPath, (path, scope, options) => {
    if (selectedPath !== undefined && scope) setLastClicked({ path, scope });
    onFileSelect(path, scope, options);
  });
  const selectedGroup = React.useMemo(() => {
    if (!selectedPath) return undefined;
    if (selectedDiffScope !== undefined) {
      return groups.find(
        (group) => group.scope === selectedDiffScope && containsFile(group.items, selectedPath),
      );
    }
    const matching = groups.filter((group) => containsFile(group.items, selectedPath));
    return (
      matching.find(
        (group) => lastClicked?.path === selectedPath && group.scope === lastClicked.scope,
      ) ?? matching[0]
    );
  }, [groups, lastClicked, selectedDiffScope, selectedPath]);

  return (
    <div className="agw-file-tree file-tree space-y-1">
      {groups.map((group) => (
        <GitChangeGroupSection
          collapsed={collapsed}
          projectId={projectId}
          key={group.scope}
          group={group}
          onFileSelect={selection.onFileSelect}
          onFileRevealed={selection.onFileRevealed}
          selectedPath={selectedPath === undefined || group === selectedGroup ? selectedPath : null}
          revealPath={group === selectedGroup ? selection.revealPath : null}
          onFileDeleted={onFileDeleted}
          onFileReset={onFileReset}
          onGitScopeChanged={onGitScopeChanged}
          contextMenuItems={contextMenuItems}
        />
      ))}
    </div>
  );
}
