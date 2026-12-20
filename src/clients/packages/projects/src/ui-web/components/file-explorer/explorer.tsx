import {
  listFiles,
  statFile,
  type FileItem,
  type FileTreeChange,
  type GitDiffScope,
  type SubscribeFileChanges,
} from "../../../services/files";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "@agw/components";
import type { ProjectDirectoryOption } from "@agw/projects-core";
import { ProjectFileScopeContext } from "./project-file-scope";
import ExplorerHeader from "./explorer-header";
import ExplorerFileError from "./explorer-file-error";
import ExplorerFileEmpty from "./explorer-file-empty";
import { ExplorerFileTree, ExplorerGitChangeTree, ProjectFileTree } from "./explorer-file-tree";
import React from "react";
import { buildGitChangeGroups } from "./git-change-tree";
import type { FileTreeSelectionHandler, GitChangeGroup } from "./types";
import type { ExplorerContextMenuArgs, ExtensionMenuItem } from "../../../lib/extension-menu";

const ROOT_RELOAD_DEBOUNCE_MS = 150;

export default function Explorer({
  projectId,
  directoryId,
  directories = [],
  onDirectoryChange,
  rootDirectory,
  onlyDiff,
  recursiveMode,
  onOnlyDiffChange,
  onFileDeleted,
  onFileSelected,
  selectedFilePath,
  selectedDiffScope,
  onFileReseted,
  onFileGitScopeChanged,
  contextMenuItems,
  refreshSignal,
  subscribeFileChanges,
}: {
  projectId: string;
  directoryId?: string | null;
  directories?: readonly ProjectDirectoryOption[];
  onDirectoryChange?: (directoryId: string | null) => void;
  rootDirectory: string;
  onlyDiff: boolean;
  recursiveMode: boolean;
  onOnlyDiffChange?: (value: boolean) => void;

  onFileDeleted: (filePath: string) => void;
  onFileSelected: FileTreeSelectionHandler;
  selectedFilePath?: string | null;
  selectedDiffScope?: GitDiffScope | null;
  onFileReseted: (filePath: string | null) => void;
  onFileGitScopeChanged: (path: string, targetScope: GitDiffScope) => void;
  /** 右键菜单的扩展菜单项，非空时列在内置项之后。Extension context menu items listed after the built-in ones when non-empty. */
  contextMenuItems?: readonly ExtensionMenuItem<ExplorerContextMenuArgs>[];
  /** 变化时重新加载根目录，已展开的目录重新读取子项；第一次的值不触发。Reloads the root and expanded directories when it changes; the first value does not. */
  refreshSignal?: number;
  subscribeFileChanges?: SubscribeFileChanges;
}): React.ReactNode {
  const selectedDirectory = directories.find((directory) => directory.id === (directoryId ?? null));
  const [rootItems, setRootItems] = React.useState<FileItem[]>([]);
  const [changeGroups, setChangeGroups] = React.useState<GitChangeGroup[]>([]);
  const [isLoading, setIsLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const reloadTimeoutRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const diffLoadRef = React.useRef<{ pending: boolean } | null>(null);
  const rootLoadGenerationRef = React.useRef(0);
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      rootLoadGenerationRef.current += 1;
    };
  }, []);

  const cancelScheduledReload = React.useCallback(() => {
    if (reloadTimeoutRef.current !== null) {
      clearTimeout(reloadTimeoutRef.current);
      reloadTimeoutRef.current = null;
    }
  }, []);

  const loadRootDirectory = React.useCallback(async (): Promise<void> => {
    cancelScheduledReload();
    const generation = ++rootLoadGenerationRef.current;
    diffLoadRef.current = onlyDiff ? { pending: false } : null;
    setIsLoading(true);
    setError(null);

    try {
      const data = await listFiles(projectId, "", onlyDiff, recursiveMode, undefined, directoryId);
      if (generation !== rootLoadGenerationRef.current) {
        return;
      }
      const items = data.items || [];

      if (recursiveMode && onlyDiff) {
        setChangeGroups(buildGitChangeGroups(items, ""));
        setRootItems([]);
      } else {
        setChangeGroups([]);
        setRootItems(items);
      }
    } catch (err) {
      if (generation !== rootLoadGenerationRef.current) {
        return;
      }
      console.error("Error loading root directory:", err);
      setError((err as Error).message);
      setRootItems([]);
      setChangeGroups([]);
    } finally {
      if (generation === rootLoadGenerationRef.current) {
        const pending = diffLoadRef.current?.pending;
        diffLoadRef.current = null;
        if (pending) void loadRootDirectory();
        else setIsLoading(false);
      }
    }
  }, [projectId, directoryId, rootDirectory, onlyDiff, recursiveMode, cancelScheduledReload]);

  React.useEffect(() => {
    loadRootDirectory();
    return cancelScheduledReload;
  }, [loadRootDirectory, cancelScheduledReload]);

  const scheduleRootDirectoryReload = React.useCallback(() => {
    // Diff 请求期间的通知合并为一次后续读取。Coalesce changes during a diff request into one follow-up read.
    if (diffLoadRef.current) {
      diffLoadRef.current.pending = true;
      return;
    }
    cancelScheduledReload();
    reloadTimeoutRef.current = setTimeout(() => {
      reloadTimeoutRef.current = null;
      void loadRootDirectory();
    }, ROOT_RELOAD_DEBOUNCE_MS);
  }, [loadRootDirectory, cancelScheduledReload]);

  const observedRefreshSignalRef = React.useRef(refreshSignal);
  const applyRootChange = React.useEffectEvent((change: FileTreeChange) => {
    if (change.directoryId !== (directoryId ?? null)) return;
    if (change.kind === "revoked") {
      cancelScheduledReload();
      diffLoadRef.current = null;
      rootLoadGenerationRef.current++;
      setRootItems([]);
      setChangeGroups([]);
      setIsLoading(false);
      return;
    }
    if (onlyDiff || change.kind === "resync" || (change.kind === "directory" && !change.path)) {
      scheduleRootDirectoryReload();
      return;
    }
    if (change.kind === "git" || change.kind === "directory" || change.path.includes("/")) return;
    if (!rootItems.some((item) => item.path === change.path)) return scheduleRootDirectoryReload();
    const generation = rootLoadGenerationRef.current;
    const apply = (item: FileItem) => {
      if (generation === rootLoadGenerationRef.current)
        setRootItems((items) => items.map((row) => (row.path === change.path ? item : row)));
    };
    if (change.item) apply(change.item);
    else
      void statFile(projectId, change.path, undefined, directoryId).then(
        apply,
        scheduleRootDirectoryReload,
      );
  });
  React.useEffect(
    () => subscribeFileChanges?.((change) => applyRootChange(change)),
    [subscribeFileChanges],
  );
  React.useEffect(() => {
    if (observedRefreshSignalRef.current === refreshSignal) return;
    observedRefreshSignalRef.current = refreshSignal;
    scheduleRootDirectoryReload();
  }, [refreshSignal, scheduleRootDirectoryReload]);

  const handleFileDeleted = React.useCallback(
    (path: string) => {
      if (!mountedRef.current) return;
      if (!subscribeFileChanges || onlyDiff || !path.includes("/")) void loadRootDirectory();
      onFileDeleted(path);
    },
    [loadRootDirectory, onFileDeleted, onlyDiff, subscribeFileChanges],
  );

  const handleFileReset = React.useCallback(
    (path: string) => {
      if (!mountedRef.current) return;
      onFileReseted(path);
      loadRootDirectory();
    },
    [onFileReseted, loadRootDirectory],
  );

  const handleGitScopeChanged = React.useCallback(
    (path: string, targetScope: GitDiffScope) => {
      if (!mountedRef.current) return;
      onFileGitScopeChanged(path, targetScope);
      scheduleRootDirectoryReload();
    },
    [onFileGitScopeChanged, scheduleRootDirectoryReload],
  );

  const scope = React.useMemo(
    () => ({ projectId, directoryId, directoryName: selectedDirectory?.name }),
    [projectId, directoryId, selectedDirectory?.name],
  );
  return (
    <ProjectFileScopeContext.Provider value={scope}>
      <div className="agw-file-explorer flex h-full min-h-0 flex-1 flex-col">
        {directories.length > 1 && onDirectoryChange && (
          <div className="agw-file-directory border-b px-3 py-2">
            <Select
              value={directoryId ?? "primary"}
              onValueChange={(value) => onDirectoryChange(value === "primary" ? null : value)}
            >
              <SelectTrigger aria-label="Project directory" className="w-full">
                <SelectValue>
                  {selectedDirectory?.name}
                  {selectedDirectory?.isPrimary ? " · Primary" : ""}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {directories.map((directory) => (
                  <SelectItem
                    key={directory.id ?? "primary"}
                    value={directory.id ?? "primary"}
                    textValue={`${directory.name}${directory.isPrimary ? " · Primary" : ""}`}
                  >
                    <span className="flex min-w-0 flex-col">
                      <span>
                        {directory.name}
                        {directory.isPrimary ? " · Primary" : ""}
                      </span>
                      <span className="truncate text-xs text-muted-foreground">
                        {directory.path}
                      </span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <ExplorerHeader
          isLoading={isLoading}
          loadRootDirectory={loadRootDirectory}
          rootDirectory={rootDirectory}
          onlyDiff={onlyDiff}
          onOnlyDiffChange={onOnlyDiffChange}
        />

        <div className="agw-file-scroll flex-1 min-h-0 overflow-y-auto agw-scrollbar">
          <div className="p-2">
            {error && <ExplorerFileError message={error} />}

            {!error && !isLoading && rootItems.length === 0 && changeGroups.length === 0 && (
              <ExplorerFileEmpty rootDirectory={rootDirectory} />
            )}

            {!error && changeGroups.length > 0 && (
              <ExplorerGitChangeTree
                projectId={projectId}
                groups={changeGroups}
                onFileSelect={onFileSelected}
                selectedPath={selectedFilePath}
                selectedDiffScope={selectedDiffScope}
                onFileDeleted={handleFileDeleted}
                onFileReset={handleFileReset}
                onGitScopeChanged={handleGitScopeChanged}
                contextMenuItems={contextMenuItems}
              />
            )}

            {!error && rootItems.length > 0 && subscribeFileChanges && !onlyDiff ? (
              <ProjectFileTree
                key={JSON.stringify([projectId, directoryId])}
                projectId={projectId}
                rootItems={rootItems}
                subscribe={subscribeFileChanges}
                onFileSelect={onFileSelected}
                selectedPath={selectedFilePath}
                onFileDeleted={handleFileDeleted}
                onFileReset={handleFileReset}
                contextMenuItems={contextMenuItems}
                refreshSignal={refreshSignal}
              />
            ) : (
              !error &&
              rootItems.length > 0 && (
                <ExplorerFileTree
                  projectId={projectId}
                  rootItems={rootItems}
                  onlyDiff={onlyDiff}
                  recursiveMode={recursiveMode}
                  onFileSelect={onFileSelected}
                  selectedPath={selectedFilePath}
                  onFileDeleted={handleFileDeleted}
                  onFileReset={handleFileReset}
                  contextMenuItems={contextMenuItems}
                  refreshSignal={refreshSignal}
                />
              )
            )}
          </div>
        </div>
      </div>
    </ProjectFileScopeContext.Provider>
  );
}
