"use client";

import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  ClipboardPaste,
  Copy,
  FilePenLine,
  FilePlus2,
  FolderPlus,
  Link2,
  Scissors,
  TextSelect,
} from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@agw/components";
import { toast } from "sonner";
import {
  copyFile,
  listFiles,
  moveFile,
  resolveProjectFilePath,
  type FileItem,
} from "../../../services/files";
import { useProjectFileScope } from "./project-file-scope";

type Entry = Pick<FileItem, "name" | "path" | "type">;
type ClipboardEntry = Entry & { cut: boolean; projectId: string; serverId?: string };

const ExplorerClipboard = createContext<{
  serverId: string;
  state: [ClipboardEntry | null, Dispatch<SetStateAction<ClipboardEntry | null>>];
} | null>(null);

export function ExplorerClipboardProvider({
  serverId,
  children,
}: {
  serverId: string;
  children: ReactNode;
}) {
  const state = useState<ClipboardEntry | null>(null);
  return (
    <ExplorerClipboard.Provider value={{ serverId, state }}>{children}</ExplorerClipboard.Provider>
  );
}

export function parentOf(path: string) {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

function childOf(parent: string, name: string) {
  return parent ? parent + "/" + name : name;
}

function copyName(entry: Entry, siblings: FileItem[]) {
  const names = new Set(siblings.map((item) => item.name));
  if (!names.has(entry.name)) return entry.name;
  const dot = entry.type === "file" ? entry.name.lastIndexOf(".") : -1;
  const base = dot > 0 ? entry.name.slice(0, dot) : entry.name;
  const extension = entry.name.slice(base.length);
  let name = base + " copy" + extension;
  for (let i = 2; names.has(name); i++) name = base + " copy " + i + extension;
  return name;
}

export function useExplorerOperations({
  projectId,
  directoryId,
  root,
  rename,
  beforeMove,
  changed,
}: {
  projectId: string;
  directoryId?: string | null;
  root: string;
  rename(item: Entry): void;
  beforeMove?(source: string, destination: string): void;
  changed(item: FileItem, movedFrom?: string): void;
}) {
  const shared = useContext(ExplorerClipboard);
  const local = useState<ClipboardEntry | null>(null);
  const serverId = shared?.serverId;
  const [source, setClipboard] = shared && !directoryId ? shared.state : local;
  const clipboard = source?.projectId === projectId && source.serverId === serverId ? source : null;
  const [busy, setBusy] = useState(false);
  // 工作区回调更新时，保留目录树中未变化的行。
  // Keep the tree context stable when the workspace replaces its callbacks.
  const callbacks = useRef({ rename, beforeMove, changed });
  useLayoutEffect(() => {
    callbacks.current = { rename, beforeMove, changed };
  });
  return useMemo(() => {
    const canPaste = (parent: string) =>
      !!clipboard &&
      !busy &&
      !(clipboard.cut && parent === parentOf(clipboard.path)) &&
      !(
        clipboard.type === "directory" &&
        (parent === clipboard.path || parent.startsWith(clipboard.path + "/"))
      );

    function forget(source: string) {
      setClipboard((previous) =>
        previous?.projectId === projectId &&
        previous.serverId === serverId &&
        (previous.path === source || previous.path.startsWith(source + "/"))
          ? null
          : previous,
      );
    }

    async function move(source: string, destination: string) {
      callbacks.current.beforeMove?.(source, destination);
      const moved = await moveFile(projectId, source, destination, false, undefined, directoryId);
      forget(source);
      callbacks.current.changed(moved, source);
    }

    async function paste(parent: string) {
      if (!clipboard || !canPaste(parent)) return;
      setBusy(true);
      try {
        if (clipboard.cut) {
          await move(clipboard.path, childOf(parent, clipboard.name));
        } else {
          const { items } = await listFiles(
            projectId,
            parent,
            false,
            false,
            undefined,
            directoryId,
          );
          const destination = childOf(parent, copyName(clipboard, items));
          const copied = await copyFile(projectId, clipboard.path, destination, directoryId);
          callbacks.current.changed(copied);
        }
      } catch (error) {
        toast.error((error as Error).message);
      } finally {
        setBusy(false);
      }
    }

    async function copyPath(path: string, relative: boolean) {
      try {
        const text = relative
          ? path
          : await resolveProjectFilePath(projectId, directoryId, path, root);
        await navigator.clipboard.writeText(text);
        setClipboard(null);
      } catch (error) {
        toast.error((error as Error).message);
      }
    }

    return {
      busy,
      clipboard,
      canPaste,
      paste,
      move,
      copyPath,
      forget,
      remember: ({ name, path, type }: Entry, cut: boolean) =>
        setClipboard({ name, path, type, cut, projectId, serverId }),
      rename: (item: Entry) => callbacks.current.rename(item),
    };
  }, [projectId, directoryId, root, busy, clipboard, setClipboard, serverId]);
}

export type ExplorerOperations = ReturnType<typeof useExplorerOperations>;

export function ExplorerEntryMenu({ item }: { item?: FileItem }) {
  const { operations, onCreate } = useProjectFileScope();
  if (!operations || !onCreate) return null;
  const directory = !item || item.type === "directory";
  const parent = !item ? "" : directory ? item.path : parentOf(item.path);
  const missing = item?.gitStatus === "deleted";
  return (
    <>
      {directory && (
        <>
          <ContextMenuItem onSelect={() => onCreate(parent, "file")}>
            <FilePlus2 /> New file
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => onCreate(parent, "directory")}>
            <FolderPlus /> New folder
          </ContextMenuItem>
          <ContextMenuSeparator />
        </>
      )}
      {item && (
        <>
          <ContextMenuItem
            disabled={missing || operations.busy}
            onSelect={() => operations.rename(item)}
          >
            <FilePenLine /> Rename
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem disabled={missing} onSelect={() => operations.remember(item, false)}>
            <Copy /> Copy
          </ContextMenuItem>
          <ContextMenuItem disabled={missing} onSelect={() => operations.remember(item, true)}>
            <Scissors /> Cut
          </ContextMenuItem>
        </>
      )}
      <ContextMenuItem
        disabled={!operations.canPaste(parent)}
        onSelect={() => void operations.paste(parent)}
      >
        <ClipboardPaste /> Paste
      </ContextMenuItem>
      {item && (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => void operations.copyPath(item.path, false)}>
            <Link2 /> Copy Path
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => void operations.copyPath(item.path, true)}>
            <TextSelect /> Copy Relative Path
          </ContextMenuItem>
          <ContextMenuSeparator />
        </>
      )}
    </>
  );
}

export function ExplorerRootMenu({ children }: { children: ReactElement }) {
  const { operations } = useProjectFileScope();
  if (!operations) return children;
  return (
    <ContextMenu modal={false}>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="animate-none! [&_[role=menuitem]]:cursor-pointer">
        <ExplorerEntryMenu />
      </ContextMenuContent>
    </ContextMenu>
  );
}
