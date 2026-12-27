"use client";

import { useState } from "react";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  cn,
  formatLocalDateTimeExact,
  formatLocalTimeExact,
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
  Star,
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
  isSavingFavorite,
  actions,
  onSelectRange,
  onSelect,
  onToggleFavorite,
  onRename,
  onDelete,
  onContextTarget,
}: {
  item: DatedConversation;
  rowId: string;
  active: boolean;
  selected: boolean;
  status?: ConversationActivityStatus | "idle";
  isDeleting: boolean;
  isSavingFavorite: boolean;
  actions?: readonly ExtensionMenuItem<ConversationItemActionArgs>[];
  onSelectRange: () => void;
  onSelect: (pinned: boolean) => void;
  onToggleFavorite: () => void;
  onRename: () => void;
  onDelete: () => void;
  onContextTarget: () => void;
}) {
  const { title, conversationId, extensionId, updateTime, isFavorite } = conversation;
  const favoriteLabel = isFavorite ? "Remove from favorites" : "Add to favorites";
  const displayTitle = title || "Untitled";
  const CreatorIcon = extensionId === HOST_EXTENSION_ID ? MessageCircleText : Puzzle;
  const creatorLabel =
    extensionId === HOST_EXTENSION_ID ? "Created by Agw" : `Created by extension "${extensionId}"`;
  const statusDisplay = status && status !== "idle" ? STATUS_DISPLAY[status] : null;
  const { pointerHandlers, preventSelectionClick } = useTextSelectionGesture();
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const [actionsMounted, setActionsMounted] = useState(false);
  const [hoveredIcon, setHoveredIcon] = useState<"creator" | "status" | null>(null);
  const iconLabel =
    hoveredIcon === "creator" && extensionId !== null
      ? creatorLabel
      : hoveredIcon === "status"
        ? statusDisplay?.label
        : null;

  return (
    <div
      className={cn("agw-conversation-row group", active && "is-active", selected && "is-selected")}
      onPointerEnter={() => setActionsMounted(true)}
      onFocusCapture={() => setActionsMounted(true)}
      onContextMenu={onContextTarget}
      onPointerDown={(event) => {
        if (event.pointerType !== "mouse") onContextTarget();
      }}
    >
      <Tooltip open={tooltipOpen || keyboardFocus} onOpenChange={setTooltipOpen}>
        <TooltipTrigger asChild>
          <Button
            id={rowId}
            data-conversation-row
            data-time={formatLocalTimeExact(time).slice(0, 5)}
            type="button"
            variant="ghost"
            className="agw-conversation-button flex h-8 w-full cursor-pointer scroll-mt-7 select-none justify-start gap-1.5 px-3 text-left font-normal hover:bg-transparent focus-visible:ring-inset dark:hover:bg-transparent"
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
              } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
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
            <span
              className="agw-conversation-icon flex size-3 shrink-0 items-center justify-center"
              role={extensionId !== null ? "img" : undefined}
              aria-label={extensionId !== null ? creatorLabel : undefined}
              onPointerEnter={() => setHoveredIcon("creator")}
              onPointerLeave={() => setHoveredIcon(null)}
            >
              {extensionId !== null && (
                <CreatorIcon aria-hidden="true" className="size-3 text-muted-foreground" />
              )}
            </span>
            <span className="agw-conversation-title" data-selectable-text>
              {displayTitle}
            </span>
            {isFavorite && (
              <Star
                aria-hidden="true"
                className="size-3.5 shrink-0 fill-current text-muted-foreground group-hover:hidden group-focus-within:hidden"
              />
            )}
            {selected && <Check aria-hidden="true" className="size-3.5" />}
            <span
              className="agw-conversation-status flex size-4 shrink-0 items-center justify-center"
              role={statusDisplay ? "img" : undefined}
              aria-label={statusDisplay?.label}
              onPointerEnter={() => setHoveredIcon("status")}
              onPointerLeave={() => setHoveredIcon(null)}
            >
              {statusDisplay && (
                <statusDisplay.icon
                  aria-hidden="true"
                  className={cn("size-4", statusDisplay.className)}
                />
              )}
            </span>
          </Button>
        </TooltipTrigger>
        {actionsMounted && (
          <TooltipContent
            side="right"
            hideWhenDetached
            className="max-w-xs wrap-anywhere"
            onEscapeKeyDown={() => setKeyboardFocus(false)}
          >
            <div>{iconLabel ?? displayTitle}</div>
            {!iconLabel && (tooltipOpen || keyboardFocus) && (
              <div className="tabular-nums">
                {updateTime == null ? "Created" : "Updated"}{" "}
                {formatLocalDateTimeExact(time).slice(0, -3)}
              </div>
            )}
          </TooltipContent>
        )}
      </Tooltip>
      {actionsMounted && (
        <div className="agw-conversation-actions absolute inset-y-0 right-0 hidden items-center group-hover:flex group-focus-within:flex has-[[data-state=open]]:flex">
          <div
            aria-hidden="true"
            className="pointer-events-none h-full w-6 bg-linear-to-r from-transparent to-accent"
          />
          <div className="flex items-center rounded-md bg-accent">
            {isFavorite !== undefined && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-7 cursor-pointer text-muted-foreground"
                    aria-label={favoriteLabel}
                    disabled={isSavingFavorite}
                    onClick={onToggleFavorite}
                  >
                    <Star className={cn(isFavorite && "fill-current")} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{favoriteLabel}</TooltipContent>
              </Tooltip>
            )}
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
              onClick={onDelete}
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
      )}
    </div>
  );
}
