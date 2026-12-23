"use client";

import * as React from "react";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  cn,
} from "@agw/components";
import type { TabToolbarItem } from "@agw/extension-sdk";
import { icons, LoaderCircle, MoreHorizontal } from "lucide-react";

function ToolbarIcon({ item }: { item: TabToolbarItem }) {
  const Icon = item.loading ? LoaderCircle : icons[item.icon as keyof typeof icons];
  return <Icon aria-hidden="true" className={cn("size-4", item.loading && "animate-spin")} />;
}

type TabToolbarProps = {
  items: readonly TabToolbarItem[];
  onSelect(item: TabToolbarItem): void;
  children?: React.ReactNode;
  onCloseAutoFocus?(event: Event): void;
};

function ToolbarButton({
  item,
  onSelect,
}: Pick<TabToolbarProps, "onSelect"> & { item: TabToolbarItem }) {
  const view = item.placement === "view";
  const disabled = item.disabled || item.loading;
  const button = (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className={cn(
        view ? "h-6 w-8 rounded-md" : "size-7",
        item.selected
          ? "bg-background text-foreground shadow-xs inset-ring-1 inset-ring-foreground/5 hover:bg-background dark:bg-foreground/12 dark:hover:bg-foreground/12"
          : "text-muted-foreground hover:text-foreground",
      )}
      aria-label={item.tooltip}
      aria-pressed={view ? !!item.selected : undefined}
      aria-busy={item.loading}
      disabled={disabled}
      onClick={() => onSelect(item)}
    >
      <ToolbarIcon item={item} />
    </Button>
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {disabled ? <span className="inline-flex">{button}</span> : button}
      </TooltipTrigger>
      <TooltipContent
        side="bottom"
        sideOffset={6}
        className="max-w-(--radix-tooltip-content-available-width) [overflow-wrap:anywhere]"
      >
        {item.tooltip}
      </TooltipContent>
    </Tooltip>
  );
}

export function TabToolbar({ items, onSelect, children, onCloseAutoFocus }: TabToolbarProps) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [slots, setSlots] = React.useState(0);
  React.useLayoutEffect(() => {
    const toolbar = ref.current!;
    const row = toolbar.closest<HTMLElement>(".agw-workspace-toolbar")!;
    const actions = toolbar.closest<HTMLElement>(".agw-workspace-file-actions")!;
    // 标签预留一半宽度。视图按钮和间距占 32 + 2px，操作按钮和间距占 28 + 6px。
    // Reserve half the row for tabs. Each view uses 32 + 2px and each action uses 28 + 6px.
    const measure = () => {
      const otherWidth = actions.offsetWidth - toolbar.offsetWidth;
      setSlots(Math.max(0, Math.floor((row.clientWidth / 2 - otherWidth - 2) / 34)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    observer.observe(actions);
    return () => observer.disconnect();
  }, []);

  const sorted = [...items].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const views = sorted.filter((item) => item.placement === "view");
  const actions = sorted.filter((item) => item.placement === "toolbar");
  const menu = sorted.filter((item) => item.placement === "menu");
  const more = !!children || menu.length > 0 || views.length + actions.length > slots;
  const visible = Math.max(0, slots - Number(more));
  const visibleActions = Math.max(0, visible - views.length);
  const hiddenViews = views.slice(visible);
  const menuActions = [...actions.slice(visibleActions), ...menu];
  const renderButton = (item: TabToolbarItem) => (
    <ToolbarButton key={item.id} item={item} onSelect={onSelect} />
  );
  return (
    <div
      ref={ref}
      className="agw-tab-toolbar agw-toolbar shrink-0"
      role="group"
      aria-label="Tab Toolbar"
    >
      {views.length > 0 && visible > 0 ? (
        <div
          role="group"
          aria-label="Views"
          className="flex gap-0.5 rounded-lg bg-foreground/[0.055] p-0.5 dark:bg-background/75"
        >
          {views.slice(0, visible).map(renderButton)}
        </div>
      ) : null}
      {actions.slice(0, visibleActions).map(renderButton)}
      {more ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="agw-file-menu size-7"
              aria-label="More"
              title="More"
            >
              <MoreHorizontal aria-hidden="true" className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            onCloseAutoFocus={onCloseAutoFocus}
            className="max-w-(--radix-dropdown-menu-content-available-width) [overflow-wrap:anywhere]"
          >
            {hiddenViews.length > 0 ? (
              <DropdownMenuRadioGroup value={views.find((item) => item.selected)?.id}>
                {hiddenViews.map((item) => (
                  <DropdownMenuRadioItem
                    key={item.id}
                    value={item.id}
                    disabled={item.disabled || item.loading}
                    aria-busy={item.loading}
                    onSelect={() => onSelect(item)}
                  >
                    <ToolbarIcon item={item} />
                    {item.tooltip}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            ) : null}
            {hiddenViews.length > 0 && menuActions.length > 0 && <DropdownMenuSeparator />}
            {menuActions.map((item) => (
              <DropdownMenuItem
                key={item.id}
                disabled={item.disabled || item.loading}
                aria-busy={item.loading}
                onSelect={() => onSelect(item)}
              >
                <ToolbarIcon item={item} />
                {item.tooltip}
              </DropdownMenuItem>
            ))}
            {children && (hiddenViews.length > 0 || menuActions.length > 0) ? (
              <DropdownMenuSeparator />
            ) : null}
            {children}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );
}
