"use client";

import { useState } from "react";
import {
  Button,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  cn,
  formatLocalDateTimeExact,
  useTextSelectionGesture,
} from "@agw/components";
import {
  HOST_EXTENSION_ID,
  type ConversationActivityStatus,
  type ConversationItemActionArgs,
  type ExtensionMenuItem,
} from "@agw/projects";
import {
  Check,
  CircleAlert,
  CircleSlash,
  LoaderCircle,
  MessageCircleText,
  MoreHorizontal,
  Pencil,
  Puzzle,
  Trash2,
} from "lucide-react";
import type { DatedConversation } from "./conversation-date-groups";

const STATUS_DISPLAY = {
  running: {
    icon: LoaderCircle,
    label: "Running",
    className: "animate-spin text-(--agw-status-running)",
  },
  failed: { icon: CircleAlert, label: "Last turn failed", className: "text-destructive" },
  interrupted: {
    icon: CircleSlash,
    label: "Last turn interrupted",
    className: "text-muted-foreground",
  },
};

export function deleteConversationLabel(count: number): string {
  return count === 1 ? "Delete conversation" : `Delete ${count} conversations`;
}

export function DesktopConversationRow({
  item: { conversation, time },
  rowId,
  active,
  selected,
  status,
  isDeleting,
  deleteCount,
  actions,
  onSelectRange,
  onSelect,
  onRename,
  onDelete,
  onContextOpen,
  onContextClose,
}: {
  item: DatedConversation;
  rowId: string;
  active: boolean;
  selected: boolean;
  status?: ConversationActivityStatus | "idle";
  isDeleting: boolean;
  deleteCount: number;
  actions?: readonly ExtensionMenuItem<ConversationItemActionArgs>[];
  onSelectRange: () => void;
  onSelect: (pinned: boolean) => void;
  onRename: () => void;
  onDelete: (useSelection: boolean) => void;
  onContextOpen: () => void;
  onContextClose: () => void;
}) {
  const { title, conversationId, extensionId, updateTime } = conversation;
  const displayTitle = title || "Untitled";
  const creatorIcon = extensionId === HOST_EXTENSION_ID ? MessageCircleText : Puzzle;
  const creatorLabel =
    extensionId === HOST_EXTENSION_ID ? "Created by Agw" : `Created by extension "${extensionId}"`;
  const statusDisplay = status && status !== "idle" ? STATUS_DISPLAY[status] : null;
  const { pointerHandlers, preventSelectionClick } = useTextSelectionGesture();
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const [keyboardFocus, setKeyboardFocus] = useState(false);

  return (
    <ContextMenu onOpenChange={(open) => open && onContextOpen()}>
      <ContextMenuTrigger asChild>
        <div
          className={cn(
            "group relative rounded-md transition-colors",
            active || selected ? "bg-accent text-accent-foreground" : "hover:bg-accent",
          )}
        >
          <Tooltip open={tooltipOpen || keyboardFocus} onOpenChange={setTooltipOpen}>
            <TooltipTrigger asChild>
              <Button
                id={rowId}
                data-conversation-row
                type="button"
                variant="ghost"
                className="flex h-8 w-full cursor-pointer scroll-mt-7 select-none justify-start gap-1 px-3 text-left font-normal hover:bg-transparent focus-visible:ring-inset"
                aria-label={displayTitle}
                aria-current={active || undefined}
                aria-description={selected ? "Selected" : undefined}
                onFocus={(event) => setKeyboardFocus(event.currentTarget.matches(":focus-visible"))}
                onBlur={() => setKeyboardFocus(false)}
                {...pointerHandlers}
                onPointerDown={(event) => {
                  if (!event.shiftKey) pointerHandlers.onPointerDown(event);
                }}
                onMouseDown={(event) => {
                  if (event.shiftKey && event.button === 0) {
                    event.preventDefault();
                    event.currentTarget.focus();
                  }
                }}
                onClick={(event) => {
                  if (preventSelectionClick(event)) return;
                  if (event.shiftKey) onSelectRange();
                  else onSelect(false);
                }}
                onDoubleClick={(event) => {
                  if (!preventSelectionClick(event) && !event.shiftKey) onSelect(true);
                }}
                onKeyDown={(event) => {
                  if (event.shiftKey && event.key === "Enter") {
                    event.preventDefault();
                    onSelectRange();
                  } else if (
                    event.key === "ContextMenu" ||
                    (event.shiftKey && event.key === "F10")
                  ) {
                    event.preventDefault();
                    const bounds = event.currentTarget.getBoundingClientRect();
                    event.currentTarget.dispatchEvent(
                      new MouseEvent("contextmenu", {
                        bubbles: true,
                        cancelable: true,
                        clientX: bounds.left,
                        clientY: bounds.bottom,
                      }),
                    );
                  }
                }}
              >
                <span className="flex size-3 shrink-0 items-center justify-center">
                  {extensionId !== null && (
                    <RowIcon
                      icon={creatorIcon}
                      label={creatorLabel}
                      className="size-3 text-muted-foreground"
                    />
                  )}
                </span>
                <span
                  className={cn("min-w-0 flex-1 select-text truncate", active && "font-semibold")}
                  data-selectable-text
                >
                  {displayTitle}
                </span>
                {selected && <Check aria-hidden="true" className="size-3.5 text-primary" />}
                <span className="ml-1 flex size-4 shrink-0 items-center justify-center">
                  {statusDisplay && (
                    <RowIcon
                      icon={statusDisplay.icon}
                      label={statusDisplay.label}
                      className={cn("size-4", statusDisplay.className)}
                    />
                  )}
                </span>
              </Button>
            </TooltipTrigger>
            <TooltipContent
              side="right"
              hideWhenDetached
              className="max-w-xs wrap-anywhere"
              onEscapeKeyDown={() => setKeyboardFocus(false)}
            >
              <div>{displayTitle}</div>
              <div className="tabular-nums">
                {updateTime == null ? "Created" : "Updated"}{" "}
                {formatLocalDateTimeExact(time).slice(0, -3)}
              </div>
            </TooltipContent>
          </Tooltip>
          <div className="absolute inset-y-0 right-0 hidden items-center group-hover:flex group-focus-within:flex has-[[data-state=open]]:flex">
            <div
              aria-hidden="true"
              className="pointer-events-none h-full w-6 bg-linear-to-r from-transparent to-accent"
            />
            <div className="flex items-center rounded-md bg-accent">
              <Button
                size="icon"
                variant="ghost"
                className="size-7 cursor-pointer text-muted-foreground"
                aria-label="Rename conversation"
                onClick={onRename}
              >
                <Pencil />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                className="size-7 cursor-pointer text-muted-foreground hover:text-destructive"
                aria-label="Delete conversation"
                disabled={isDeleting}
                onClick={() => onDelete(false)}
              >
                <Trash2 />
              </Button>
              {actions && actions.length > 0 && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-7 cursor-pointer text-muted-foreground"
                      aria-label="More conversation actions"
                    >
                      <MoreHorizontal />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {actions.map((action) => (
                      <DropdownMenuItem
                        key={action.id}
                        className="cursor-pointer"
                        onSelect={() => action.onSelect({ conversationId, title })}
                      >
                        {action.icon}
                        {action.title}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
          </div>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onContextClose();
        }}
      >
        <ContextMenuItem
          variant="destructive"
          className="cursor-pointer"
          disabled={isDeleting}
          onSelect={() => onDelete(selected)}
        >
          <Trash2 />
          {deleteConversationLabel(deleteCount)}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function RowIcon({
  icon: Icon,
  label,
  className,
}: {
  icon: typeof Check;
  label: string;
  className: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span role="img" aria-label={label}>
          <Icon aria-hidden="true" className={className} />
        </span>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
