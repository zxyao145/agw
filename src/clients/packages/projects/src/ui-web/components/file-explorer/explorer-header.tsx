"use client";

import { useState } from "react";
import {
  Check,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FilePlus2,
  FolderPlus,
  LocateFixed,
  RotateCw,
  Search,
  X,
  type LucideIcon,
} from "lucide-react";
import { Button, Input, Label, Switch, cn } from "@agw/components";
import { createDirectory, writeFile, type FileItem } from "../../../services/files";
import { ExplorerRootMenu } from "./explorer-operations";

function Tool({
  label,
  icon: Icon,
  onClick,
  disabled,
  pressed,
}: {
  label: string;
  icon: LucideIcon;
  onClick(): void;
  disabled?: boolean;
  pressed?: boolean;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className="size-7 cursor-pointer aria-pressed:bg-accent aria-pressed:text-foreground"
    >
      <Icon />
    </Button>
  );
}

export type EntryForm = { type: FileItem["type"]; parent: string; originalName?: string };

export function FileEntryForm({
  projectId,
  directoryId,
  entry,
  onRename,
  onCreated,
  onCancel,
}: {
  projectId: string;
  directoryId?: string | null;
  entry: EntryForm;
  onRename(source: string, destination: string): Promise<void>;
  onCreated(item: FileItem): void;
  onCancel(): void;
}) {
  const folder = entry.type === "directory";
  const prefix = entry.parent ? entry.parent + "/" : "";
  const [value, setValue] = useState(entry.originalName ?? prefix);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit() {
    if (busy) return;
    const path = value.trim();
    if (entry.originalName && path.includes("/")) {
      setError("Enter a name without path separators.");
      return;
    }
    if (
      path.includes("\\") ||
      /^[a-z]:/i.test(path) ||
      path.split("/").some((part) => !part.trim() || part === "." || part === "..")
    ) {
      setError("Enter a relative path with a valid name.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      if (entry.originalName) {
        if (path === entry.originalName) return onCancel();
        await onRename(prefix + entry.originalName, prefix + path);
        return;
      }
      const item = folder
        ? await createDirectory(projectId, path, false, undefined, directoryId)
        : await writeFile(projectId, path, "", { overwrite: false }, undefined, directoryId);
      onCreated(item);
    } catch (cause) {
      setError((cause as Error).message);
      setBusy(false);
    }
  }
  return (
    <form
      className="mx-2 mb-2"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !busy && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <div className="flex items-center gap-1">
        <Input
          autoFocus
          disabled={busy}
          aria-label={entry.originalName ? "Rename" : folder ? "New folder path" : "New file path"}
          placeholder={folder ? "Folder name" : "File name"}
          value={value}
          onFocus={(event) => {
            const dot = folder ? -1 : value.lastIndexOf(".");
            event.currentTarget.setSelectionRange(
              entry.originalName ? 0 : value.length,
              entry.originalName && dot > 0 ? dot : value.length,
            );
          }}
          onChange={(event) => {
            setError("");
            setValue(event.target.value);
          }}
          className="h-8 min-w-0 flex-1 text-13"
        />
        <Button
          type="submit"
          variant="ghost"
          size="icon-sm"
          aria-label={
            entry.originalName ? "Confirm rename" : folder ? "Create folder" : "Create file"
          }
          disabled={busy}
          className="size-7 cursor-pointer"
        >
          <Check />
        </Button>
        <Tool label="Cancel" icon={X} disabled={busy} onClick={onCancel} />
      </div>
      {error && (
        <p role="alert" className="mt-1 text-xs wrap-anywhere text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}

export type ExplorerActions = {
  create(type: FileItem["type"]): void;
  search(): void;
  searching: boolean;
  reveal?: () => void;
  collapsed: boolean;
  toggleGroups(): void;
};

export default function ExplorerHeader({
  isLoading,
  loadRootDirectory,
  rootDirectory,
  onlyDiff,
  onOnlyDiffChange,
  actions,
}: {
  isLoading: boolean;
  loadRootDirectory: () => Promise<void>;
  rootDirectory: string;
  onlyDiff?: boolean;
  onOnlyDiffChange?: (value: boolean) => void;
  actions?: ExplorerActions;
}) {
  const toggle = onOnlyDiffChange && (
    <div className="agw-file-diff-toggle flex items-center gap-2">
      <Switch id="diff-mode" checked={!!onlyDiff} onCheckedChange={onOnlyDiffChange} />
      <Label htmlFor="diff-mode" className={cn("cursor-pointer", actions ? "text-xs" : "text-sm")}>
        Diff
      </Label>
    </div>
  );
  const rootName = rootDirectory.split(/[\\/]/).filter(Boolean).at(-1) || rootDirectory;
  return (
    <>
      <div className="agw-file-explorer-header agw-sidebar-header">
        <h3 className="agw-sidebar-title">{actions ? "Files" : "File Explorer"}</h3>
        <div className="agw-file-tools agw-toolbar">
          {actions ? (
            <>
              <Tool
                label="Search file contents"
                icon={Search}
                onClick={actions.search}
                pressed={actions.searching}
              />
              <Tool label="New file" icon={FilePlus2} onClick={() => actions.create("file")} />
              <Tool
                label="New folder"
                icon={FolderPlus}
                onClick={() => actions.create("directory")}
              />
              <Tool
                label="Reveal current file"
                icon={LocateFixed}
                onClick={() => actions.reveal?.()}
                disabled={!actions.reveal}
              />
              <Tool
                label={actions.collapsed ? "Expand groups" : "Collapse groups"}
                icon={actions.collapsed ? ChevronsUpDown : ChevronsDownUp}
                onClick={actions.toggleGroups}
              />
            </>
          ) : (
            toggle
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="agw-file-refresh cursor-pointer"
            aria-label="Refresh files"
            disabled={isLoading}
            onClick={loadRootDirectory}
          >
            <RotateCw className={cn(isLoading && "animate-spin text-muted-foreground")} />
          </Button>
        </div>
        {!actions && rootDirectory && (
          <p className="agw-file-root basis-full truncate text-xs text-muted-foreground">
            {rootDirectory}
          </p>
        )}
      </div>
      {actions && (
        <div className="agw-file-root mx-2 mb-0.5 flex min-h-7 items-center gap-1.5 pr-2 text-muted-foreground">
          <ExplorerRootMenu>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 min-w-0 flex-1 cursor-pointer justify-start gap-1.5 px-2 text-xs font-medium has-[>svg]:px-2"
              title={rootDirectory}
              aria-expanded={!actions.collapsed}
              onClick={actions.toggleGroups}
            >
              <ChevronRight className={cn("size-3", !actions.collapsed && "rotate-90")} />
              <span className="truncate">{rootName}</span>
            </Button>
          </ExplorerRootMenu>
          {toggle}
        </div>
      )}
    </>
  );
}
