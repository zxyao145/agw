"use client";

import { type PointerEvent, useRef, useState } from "react";

import {
  cn,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@agw/components";

import type { WorkspaceEntry } from "../../extensions/workspace-registry";
import { WorkspaceIconView } from "./workspace-icon";

export type RibbonProps = {
  entries: readonly WorkspaceEntry[];
  sidebarVisible: boolean;
  activeSidebarViewId: string;
  activeMainViewId: string | null;
  unreadNotificationCount?: number;
  onSelect(entry: WorkspaceEntry): void;
  /** extension 侧栏视图项菜单中的 "Reload view"。"Reload view" in the menu of an extension sidebar view item. */
  onReloadSidebarView(viewId: string): void;
};

/**
 * 只有键盘焦点打开提示。宿主页面重新获得焦点时（例如从 extension 视图回到侧栏拖拽手柄），浏览器把 focus 事件发给上次点击的
 * Ribbon 项；Radix 会打开提示，提示盖住 extension 视图并使它换成截图。
 * Only keyboard focus opens the tooltip. When the host page gets focus back (for example from an extension view to
 * the sidebar resize handle), the browser sends focus to the Ribbon item clicked last; Radix would open the tooltip,
 * which covers the extension view and swaps it for a snapshot.
 */
function openTooltipOnKeyboardFocusOnly(event: React.FocusEvent<HTMLElement>) {
  if (!event.currentTarget.matches(":focus-visible")) event.preventDefault();
}

function RibbonButton({
  entry,
  active,
  unreadNotificationCount,
  onSelect,
  onReloadSidebarView,
}: {
  entry: WorkspaceEntry;
  active: boolean;
  unreadNotificationCount: number;
  onSelect(entry: WorkspaceEntry): void;
  onReloadSidebarView(viewId: string): void;
}) {
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);

  function closeTooltipOnPointerExit(event: PointerEvent<HTMLElement>) {
    if (!tooltipOpen || !triggerRef.current || !tooltipRef.current) return;
    const trigger = triggerRef.current.getBoundingClientRect();
    const tooltip = tooltipRef.current.getBoundingClientRect();
    // 指针一次移过两者时立即关闭提示。Close immediately when one pointer move skips past both elements.
    if (
      event.clientX < Math.min(trigger.left, tooltip.left) ||
      event.clientX > Math.max(trigger.right, tooltip.right) ||
      event.clientY < Math.min(trigger.top, tooltip.top) ||
      event.clientY > Math.max(trigger.bottom, tooltip.bottom)
    ) {
      setTooltipOpen(false);
    }
  }

  const label =
    entry.extensionName && entry.extensionName !== entry.title
      ? `${entry.title} (${entry.extensionName})`
      : entry.title;
  const button = (
    <button
      ref={triggerRef}
      type="button"
      className={cn("agw-ribbon-item relative", active && "is-active")}
      aria-label={label}
      aria-pressed={entry.action.type !== "command" ? active : undefined}
      data-entry-id={entry.id}
      onClick={() => onSelect(entry)}
    >
      <WorkspaceIconView icon={entry.icon} />
      {entry.id === "agw.ribbon.notifications" && unreadNotificationCount > 0 ? (
        <span className="pointer-events-none absolute -right-1 -top-1">
          <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-semibold leading-none text-primary-foreground">
            {unreadNotificationCount > 99 ? "99+" : unreadNotificationCount}
          </span>
        </span>
      ) : null}
    </button>
  );
  const { action } = entry;
  // extension 侧栏视图只在显示时可以重新加载。An extension sidebar view can be reloaded only while it shows.
  const sidebarView =
    entry.extensionId !== null && action.type === "toggleSidebarView" ? action.view : null;
  return (
    <Tooltip open={tooltipOpen} onOpenChange={setTooltipOpen}>
      {sidebarView === null ? (
        <TooltipTrigger
          asChild
          onFocus={openTooltipOnKeyboardFocusOnly}
          onPointerLeave={closeTooltipOnPointerExit}
        >
          {button}
        </TooltipTrigger>
      ) : (
        <ContextMenu>
          <TooltipTrigger
            asChild
            onFocus={openTooltipOnKeyboardFocusOnly}
            onPointerLeave={closeTooltipOnPointerExit}
          >
            <ContextMenuTrigger asChild>{button}</ContextMenuTrigger>
          </TooltipTrigger>
          <ContextMenuContent>
            <ContextMenuItem disabled={!active} onSelect={() => onReloadSidebarView(sidebarView)}>
              Reload view
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )}
      <TooltipContent ref={tooltipRef} side="right" onPointerLeave={closeTooltipOnPointerExit}>
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

/** 窗口左侧的竖向图标栏：内置项在前，extension 项在后。The vertical icon bar: built-in items first, then extensions. */
export function Ribbon({
  entries,
  sidebarVisible,
  activeSidebarViewId,
  activeMainViewId,
  unreadNotificationCount = 0,
  onSelect,
  onReloadSidebarView,
}: RibbonProps) {
  const builtIn = entries.filter((entry) => entry.extensionId === null);
  const extensions = entries.filter((entry) => entry.extensionId !== null);
  const isActive = (entry: WorkspaceEntry) =>
    entry.action.type === "openMainView"
      ? entry.action.view === activeMainViewId
      : entry.action.type === "toggleSidebarView" &&
        sidebarVisible &&
        entry.action.view === activeSidebarViewId;

  return (
    <nav className="agw-ribbon" aria-label="Ribbon">
      {builtIn.map((entry) => (
        <RibbonButton
          key={entry.id}
          entry={entry}
          active={isActive(entry)}
          unreadNotificationCount={unreadNotificationCount}
          onSelect={onSelect}
          onReloadSidebarView={onReloadSidebarView}
        />
      ))}
      {extensions.length > 0 ? <div role="separator" className="agw-ribbon-separator" /> : null}
      {extensions.map((entry) => (
        <RibbonButton
          key={entry.id}
          entry={entry}
          active={isActive(entry)}
          unreadNotificationCount={unreadNotificationCount}
          onSelect={onSelect}
          onReloadSidebarView={onReloadSidebarView}
        />
      ))}
    </nav>
  );
}
