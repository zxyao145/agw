import type { ExtensionApi, WorkspaceMenuAnchor, WorkspaceMenuItem } from "@agw/extension-sdk";
import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { errorMessage } from "../view";
import { IconButton } from "./index";

export type WorkspaceMenuAction = Omit<Extract<WorkspaceMenuItem, { kind: "action" }>, "kind"> & {
  run(): void;
};

type Entry = WorkspaceMenuAction | null;

export function isContextMenuKey(event: KeyboardEvent): boolean {
  return event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
}

export function contextMenuAnchor(event: MouseEvent | KeyboardEvent): WorkspaceMenuAnchor {
  if ("clientX" in event && (event.clientX !== 0 || event.clientY !== 0)) {
    return { kind: "point", x: event.clientX, y: event.clientY };
  }
  const { left, bottom } = event.currentTarget.getBoundingClientRect();
  return { kind: "point", x: left, y: bottom };
}

export function useWorkspaceMenu(api: ExtensionApi) {
  const current = useRef<AbortController | null>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(
    () => () => {
      const menu = current.current;
      current.current = null;
      menu?.abort();
    },
    [],
  );

  function open(trigger: HTMLElement, anchor: WorkspaceMenuAnchor, entries: readonly Entry[]) {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    const items = entries.map((entry): WorkspaceMenuItem => {
      if (!entry) return { kind: "separator" };
      const { run: _run, ...item } = entry;
      return { kind: "action", ...item };
    });
    trigger.focus({ preventScroll: true });
    setExpanded(true);
    void api.ui
      .showWorkspaceMenu({ anchor, items }, { signal: controller.signal })
      .then((id) => {
        if (id !== null && !controller.signal.aborted && trigger.isConnected) {
          entries.find((entry) => entry?.id === id && !entry.disabled)?.run();
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          api.ui.notify({ type: "error", message: errorMessage(error) });
      })
      .finally(() => {
        if (current.current !== controller) return;
        current.current = null;
        setExpanded(false);
      });
  }

  return { open, expanded };
}

export function WorkspaceMenuButton({
  api,
  entries,
  ...props
}: ComponentProps<typeof IconButton> & { api: ExtensionApi; entries: readonly Entry[] }) {
  const { open, expanded } = useWorkspaceMenu(api);
  const show = (trigger: HTMLButtonElement) => {
    const { x, y, width, height } = trigger.getBoundingClientRect();
    open(trigger, { kind: "rect", x, y, width, height }, entries);
  };
  return (
    <IconButton
      {...props}
      aria-haspopup="menu"
      aria-expanded={expanded}
      onClick={(event) => show(event.currentTarget)}
      onKeyDown={(event) => {
        if (event.key !== "ArrowDown") return;
        event.preventDefault();
        show(event.currentTarget);
      }}
    />
  );
}
