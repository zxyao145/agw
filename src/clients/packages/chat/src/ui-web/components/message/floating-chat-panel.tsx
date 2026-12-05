"use client";

import * as React from "react";
import { X } from "lucide-react";

import { Button } from "@agw/components";
import { cn } from "@agw/components";

export type FloatingChatPanelMode = "page" | "floating" | "hidden";

export interface FloatingChatPanelProps {
  mode: FloatingChatPanelMode;
  onClose: () => void;
  onNewConversation?: () => void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  children: React.ReactNode;
}

const MIN_PANEL_SIZE = 320;

const RESIZE_HANDLES = [
  { edge: "top", x: 0, y: -1, className: "inset-x-3 top-0 h-1.5 cursor-ns-resize" },
  { edge: "right", x: 1, y: 0, className: "inset-y-3 right-0 w-1.5 cursor-ew-resize" },
  { edge: "bottom", x: 0, y: 1, className: "inset-x-3 bottom-0 h-1.5 cursor-ns-resize" },
  { edge: "left", x: -1, y: 0, className: "inset-y-3 left-0 w-1.5 cursor-ew-resize" },
  { edge: "top-left", x: -1, y: -1, className: "top-0 left-0 size-3 cursor-nwse-resize" },
  { edge: "top-right", x: 1, y: -1, className: "top-0 right-0 size-3 cursor-nesw-resize" },
  { edge: "bottom-right", x: 1, y: 1, className: "right-0 bottom-0 size-3 cursor-nwse-resize" },
  { edge: "bottom-left", x: -1, y: 1, className: "bottom-0 left-0 size-3 cursor-nesw-resize" },
] as const;

const ARROW_MOVEMENTS = {
  ArrowLeft: [-16, 0],
  ArrowRight: [16, 0],
  ArrowUp: [0, -16],
  ArrowDown: [0, 16],
} as const;

type PanelBounds = { left: number; top: number; width: number; height: number };
type ResizeDirection = { x: -1 | 0 | 1; y: -1 | 0 | 1 };
type PanelGeometry = { bounds: PanelBounds; workspaceWidth: number; workspaceHeight: number };
type PointerGesture = PanelGeometry & {
  pointerId: number;
  clientX: number;
  clientY: number;
  resize: ResizeDirection | null;
};

function readPanelGeometry(panel: HTMLDivElement): PanelGeometry {
  const workspace = panel.offsetParent as HTMLElement;
  return {
    bounds: {
      left: panel.offsetLeft,
      top: panel.offsetTop,
      width: panel.offsetWidth,
      height: panel.offsetHeight,
    },
    workspaceWidth: workspace.clientWidth,
    workspaceHeight: workspace.clientHeight,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

function changeAxis(start: number, size: number, limit: number, delta: number, edge?: number) {
  if (edge === undefined) return [clamp(start + delta, 0, limit - size), size];
  if (edge === 0) return [start, size];
  const minimum = Math.min(MIN_PANEL_SIZE, limit);
  if (edge < 0) {
    const end = start + size;
    const nextStart = clamp(start + delta, 0, end - minimum);
    return [nextStart, end - nextStart];
  }
  return [start, clamp(size + delta, minimum, limit - start)];
}

function changePanelBounds(
  { bounds, workspaceWidth, workspaceHeight }: PanelGeometry,
  deltaX: number,
  deltaY: number,
  resize: ResizeDirection | null,
): PanelBounds {
  const [left, width] = changeAxis(bounds.left, bounds.width, workspaceWidth, deltaX, resize?.x);
  const [top, height] = changeAxis(bounds.top, bounds.height, workspaceHeight, deltaY, resize?.y);
  return { left, top, width, height };
}

function isVisibleFocusTarget(element: HTMLElement): boolean {
  if (!element.isConnected) return false;
  for (let current: HTMLElement | null = element; current; current = current.parentElement) {
    const style = getComputedStyle(current);
    if (
      current.hidden ||
      current.inert ||
      current.getAttribute("aria-hidden") === "true" ||
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.opacity === "0"
    ) {
      return false;
    }
  }
  return true;
}

export function FloatingChatPanel({
  mode,
  onClose,
  onNewConversation,
  returnFocusRef,
  children,
}: FloatingChatPanelProps) {
  const panelRef = React.useRef<HTMLDivElement>(null);
  const wasFloatingRef = React.useRef(mode === "floating");
  const gestureRef = React.useRef<PointerGesture | null>(null);
  const [bounds, setBounds] = React.useState<PanelBounds | null>(null);

  React.useEffect(() => {
    if (mode === "floating") {
      panelRef.current?.querySelector<HTMLElement>("textarea[role='combobox']")?.focus();
    } else {
      gestureRef.current = null;
    }
  }, [mode]);

  React.useEffect(() => {
    if (wasFloatingRef.current && mode !== "floating") {
      const element = returnFocusRef?.current;
      if (element && isVisibleFocusTarget(element)) element.focus();
    }
    wasFloatingRef.current = mode === "floating";
  }, [mode, returnFocusRef]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (mode === "floating" && event.key === "Escape") {
      event.preventDefault();
      onClose();
    }
  };

  const startGesture = (
    event: React.PointerEvent<HTMLDivElement>,
    resize: ResizeDirection | null,
  ) => {
    if (event.button !== 0 || gestureRef.current !== null) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    gestureRef.current = {
      ...readPanelGeometry(panelRef.current!),
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      resize,
    };
  };

  const moveGesture = (event: React.PointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    if (gesture?.pointerId !== event.pointerId) return;
    const deltaX = event.clientX - gesture.clientX;
    const deltaY = event.clientY - gesture.clientY;
    setBounds(changePanelBounds(gesture, deltaX, deltaY, gesture.resize));
  };

  const endGesture = (event: React.PointerEvent<HTMLDivElement>) => {
    if (gestureRef.current?.pointerId === event.pointerId) gestureRef.current = null;
  };

  const handleTitleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!Object.hasOwn(ARROW_MOVEMENTS, event.key) || gestureRef.current !== null) return;
    event.preventDefault();
    const [deltaX, deltaY] = ARROW_MOVEMENTS[event.key as keyof typeof ARROW_MOVEMENTS];
    const geometry = readPanelGeometry(panelRef.current!);
    setBounds(changePanelBounds(geometry, deltaX, deltaY, event.shiftKey ? { x: 1, y: 1 } : null));
  };

  return (
    <div
      ref={panelRef}
      data-slot={mode === "floating" ? "floating-chat-panel" : undefined}
      aria-hidden={mode === "hidden"}
      inert={mode === "hidden"}
      onKeyDown={handleKeyDown}
      onPointerMove={moveGesture}
      onPointerCancel={endGesture}
      onLostPointerCapture={endGesture}
      style={
        mode === "floating" && bounds
          ? {
              left: `clamp(0px, ${bounds.left}px, 100% - ${bounds.width}px)`,
              top: `clamp(0px, ${bounds.top}px, 100% - ${bounds.height}px)`,
              right: "auto",
              width: `min(${bounds.width}px, 100%)`,
              height: `min(${bounds.height}px, 100%)`,
            }
          : undefined
      }
      className={cn(
        "min-h-0",
        mode === "page" && "relative flex min-h-0 flex-1 flex-col",
        mode === "floating" &&
          "absolute top-0 right-0 z-30 flex h-[clamp(min(320px,100%),85%,100%)] w-[min(30rem,100%)] flex-col overflow-hidden rounded-lg border bg-background shadow-xl",
        mode === "hidden" && "invisible pointer-events-none absolute inset-0",
      )}
    >
      {mode === "floating" ? (
        <div className="flex h-11 shrink-0 items-center border-b">
          <div
            role="group"
            aria-label="Move or resize chat window"
            tabIndex={0}
            title="Drag to move. Use arrow keys to move or Shift+arrow keys to resize."
            className="flex h-full flex-1 cursor-move touch-none items-center px-3 text-sm font-semibold select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            onKeyDown={handleTitleKeyDown}
            onPointerDown={(event) => startGesture(event, null)}
          >
            Chat
          </div>
          <div className="flex items-center gap-1 pr-3">
            {onNewConversation ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="New conversation"
                onClick={onNewConversation}
              >
                new
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Close chat"
              onClick={onClose}
            >
              <X className="size-4" />
            </Button>
          </div>
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col">{children}</div>
      {mode === "floating"
        ? RESIZE_HANDLES.map(({ edge, x, y, className }) => (
            <div
              key={edge}
              aria-hidden="true"
              data-resize-edge={edge}
              className={cn(
                "absolute z-20 touch-none hover:bg-muted-foreground/25",
                className,
                edge === "bottom-left" &&
                  "after:absolute after:bottom-0.5 after:left-0.5 after:size-1.5 after:rounded-bl-sm after:border-b after:border-l after:border-muted-foreground/60",
              )}
              onPointerDown={(event) => startGesture(event, { x, y })}
            />
          ))
        : null}
    </div>
  );
}
