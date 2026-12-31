"use client";

import { useState } from "react";
import { apiGet, apiPost, getApiErrorMessage } from "@agw/api";
import { useChatProject } from "@agw/chat";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Dialog,
  DialogContent,
  DialogTitle,
} from "@agw/components";
import type { WorkspaceMenuItem } from "@agw/extension-sdk";
import { deleteFile, FileEntryForm, parentOf, useExplorerOperations } from "@agw/projects";
import { toast } from "sonner";
import type { HostWorkspaceMenu } from "../../extensions/extension-bridge-broker";
import type { ExtensionHost, ExtensionHostSnapshot } from "../../extensions/extension-host";
import type { TabGroup } from "../../extensions/workspace-tab";
import { WorkspaceActionMenu } from "./workspace-action-menu";

type Change = NonNullable<HostWorkspaceMenu["change"]>;

function projectPath(change: Change) {
  return change.checkout ? change.checkout + "/" + change.path : change.path;
}

export function changeMenuItems(change: Change, canPaste: boolean): WorkspaceMenuItem[] {
  const paths: WorkspaceMenuItem[] = [
    { kind: "action", id: "path", label: "Copy Path", icon: "Link2" },
    { kind: "action", id: "relative", label: "Copy Relative Path", icon: "TextSelect" },
  ];
  if (change.directory) return paths;
  const disabled = !change.exists;
  const items: WorkspaceMenuItem[] = [
    { kind: "action", id: "rename", label: "Rename", icon: "FilePenLine", disabled },
    { kind: "separator" },
    { kind: "action", id: "copy", label: "Copy", icon: "Copy", disabled },
    { kind: "action", id: "cut", label: "Cut", icon: "Scissors", disabled },
    { kind: "action", id: "paste", label: "Paste", icon: "ClipboardPaste", disabled: !canPaste },
    { kind: "separator" },
    ...paths,
    { kind: "separator" },
    { kind: "action", id: "delete", label: "Delete", icon: "Trash2", destructive: true, disabled },
  ];
  if (change.canReset)
    items.push(
      { kind: "separator" },
      { kind: "action", id: "reset", label: "Reset to HEAD", icon: "RotateCcw" },
    );
  return items;
}

export function RepositoryChangeMenu({
  host,
  projectId,
  menu,
  boundary,
  getGroup,
}: {
  host: ExtensionHost;
  projectId: string;
  menu: ExtensionHostSnapshot["workspaceMenu"];
  boundary: HTMLElement;
  getGroup(): TabGroup | null;
}) {
  const { notifyFileWritten } = useChatProject();
  const [dialog, setDialog] = useState<{ kind: "rename" | "delete"; change: Change } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const operations = useExplorerOperations({
    projectId,
    root: "",
    rename: () => {
      if (menu?.change) setDialog({ kind: "rename", change: menu.change });
    },
    beforeMove: (source, destination) => host.checkExplorerMove(null, source, destination),
    changed: (item, source) => {
      if (!getGroup()) return;
      if (source) host.tabs.moveFiles(null, source, item.path);
      notifyFileWritten(null, item.path);
      setDialog(null);
    },
  });

  async function verify(change: Change) {
    const { repository, branch, path, directory } = change;
    const current = await apiGet("/api/files/repositories/change-target", {
      params: { query: { projectId, repository, branch, path, directory } },
    });
    if (!getGroup() || current?.checkout !== change.checkout || current.exists !== change.exists)
      throw new Error("The file or checkout changed. Refresh Changes and try again.");
  }

  async function select(action: string, change: Change) {
    const path = projectPath(change);
    const file = { path, name: path.slice(path.lastIndexOf("/") + 1), type: "file" } as const;
    switch (action) {
      case "path":
      case "relative":
        return operations.copyPath(path, action === "relative");
      case "copy":
      case "cut":
        return operations.remember(file, action === "cut");
      case "rename":
        return operations.rename(file);
      case "delete":
        return setDialog({ kind: "delete", change });
      case "paste":
        await verify(change);
        return operations.paste(parentOf(path));
      case "reset":
        await apiPost("/api/files/repositories/reset-change", {
          body: {
            projectId,
            repository: change.repository,
            branch: change.branch,
            path: change.path,
          },
        });
        if (getGroup()) notifyFileWritten(null, path, { kind: "reset" });
    }
  }

  async function remove(change: Change) {
    setDeleting(true);
    try {
      await verify(change);
      const path = projectPath(change);
      const result = await deleteFile(projectId, path);
      if (!result.success) throw new Error(result.message);
      operations.forget(path);
      if (getGroup()) {
        host.tabs.removeFiles(null, path);
        notifyFileWritten(null, path, { kind: "directory" });
      }
      setDialog(null);
    } catch (error) {
      toast.error(getApiErrorMessage(error));
    } finally {
      setDeleting(false);
    }
  }

  if (dialog) {
    const path = projectPath(dialog.change);
    const name = path.slice(path.lastIndexOf("/") + 1);
    const close = () => setDialog(null);
    if (dialog.kind === "rename")
      return (
        <Dialog open onOpenChange={close}>
          <DialogContent>
            <DialogTitle>Rename file</DialogTitle>
            <FileEntryForm
              projectId={projectId}
              entry={{ type: "file", parent: parentOf(path), originalName: name }}
              onRename={async (source, destination) => {
                await verify(dialog.change);
                await operations.move(source, destination);
              }}
              onCreated={close}
              onCancel={close}
            />
          </DialogContent>
        </Dialog>
      );
    return (
      <AlertDialog open onOpenChange={close}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete file</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete "{name}"? This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleting}
              onClick={(event) => {
                event.preventDefault();
                void remove(dialog.change);
              }}
            >
              {deleting ? "Deleting..." : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    );
  }
  const change = menu?.change;
  if (!menu || !change || change.projectId !== projectId) return null;
  const canPaste =
    operations.clipboard?.type === "file" && operations.canPaste(parentOf(projectPath(change)));
  return (
    <WorkspaceActionMenu
      key={menu.id}
      anchor={menu.anchor}
      boundary={boundary}
      items={changeMenuItems(change, canPaste)}
      onClose={(action, focus) => {
        host.closeWorkspaceMenu(menu.id, null, focus && action !== "rename" && action !== "delete");
        if (action)
          void select(action, change).catch((error) => toast.error(getApiErrorMessage(error)));
      }}
    />
  );
}
