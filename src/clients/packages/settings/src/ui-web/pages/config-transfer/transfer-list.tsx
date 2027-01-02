"use client";

import * as React from "react";
import { AlertCircle, AlertTriangle, ChevronRight, Filter, Globe, Search, X } from "lucide-react";

import { Badge, Button, Checkbox, Input, Label, Separator, cn } from "@agw/components";

import {
  transferGroups,
  transferKey,
  type TransferItem,
  type TransferPreview,
} from "../../../lib/config-transfer";
import {
  formatTransferKindLabel,
  getTransferGroupIcon,
  getTransferKindIcon,
} from "./transfer-meta";

type TransferListProps = {
  items: TransferItem[];
  issues?: TransferPreview["issues"];
  checked: (item: TransferItem) => boolean;
  explicit: (item: TransferItem) => boolean;
  excluded: (item: TransferItem) => boolean;
  selectable: (item: TransferItem) => boolean;
  onToggle: (item: TransferItem) => void;
  onGroup: (items: TransferItem[], checked: boolean) => void;
  onClearAll: () => void;
  onKeep?: (item: TransferItem) => void;
  renderRowActions?: (item: TransferItem) => React.ReactNode;
  renderDetails?: (item: TransferItem) => React.ReactNode;
  disabled?: boolean;
};

type GroupDescriptor = {
  label: string;
  multiKind: boolean;
  items: TransferItem[];
};

export function TransferList({
  items,
  issues,
  checked,
  explicit,
  excluded,
  selectable,
  onToggle,
  onGroup,
  onClearAll,
  onKeep,
  renderRowActions,
  renderDetails,
  disabled,
}: TransferListProps) {
  const [search, setSearch] = React.useState("");
  const [activeCategory, setActiveCategory] = React.useState<string>("all");
  const [selectedOnly, setSelectedOnly] = React.useState(false);
  const [collapsedGroups, setCollapsedGroups] = React.useState<Record<string, boolean>>({});

  const query = search.trim().toLowerCase();
  const knownKinds = new Set<string>(transferGroups.flatMap((group) => group.kinds));
  const other = items.filter((item) => !knownKinds.has(item.kind));
  const groups: GroupDescriptor[] = [
    ...transferGroups.map((group) => ({
      label: group.label,
      multiKind: group.kinds.length > 1,
      items: items.filter((item) => group.kinds.some((kind) => kind === item.kind)),
    })),
    ...(other.length ? [{ label: "Other dependencies", multiKind: true, items: other }] : []),
  ];

  const available = items.filter(selectable);
  const totalChecked = items.filter(checked).length;
  const names = new Map(items.map((item) => [transferKey(item), `${item.kind} · ${item.name}`]));

  const toggleGroupCollapse = (label: string) => {
    setCollapsedGroups((current) => ({ ...current, [label]: !current[label] }));
  };

  const findGroupForItem = (target: TransferItem): string | undefined =>
    groups.find((group) => group.items.some((entry) => transferKey(entry) === transferKey(target)))
      ?.label;

  const populatedGroups = groups.filter((group) => group.items.length > 0);
  const scopedGroups = populatedGroups
    .filter((group) => activeCategory === "all" || group.label === activeCategory)
    .map((group) => ({
      ...group,
      visible: group.items.filter((item) => {
        if (selectedOnly && !checked(item)) return false;
        if (!query) return true;
        return `${item.name} ${item.kind} ${item.key}`.toLowerCase().includes(query);
      }),
    }));

  const hasFilter = Boolean(query) || selectedOnly || activeCategory !== "all";
  const visibleGroups =
    Boolean(query) || selectedOnly
      ? scopedGroups.filter((group) => group.visible.length > 0)
      : scopedGroups;
  const totalVisibleCount = visibleGroups.reduce((sum, group) => sum + group.visible.length, 0);

  return (
    <div className="space-y-3">
      {issues && issues.length > 0 ? (
        <PreviewIssues
          preview={{ items, issues }}
          onNavigate={(item) => {
            const targetGroup = findGroupForItem(item);
            setSearch("");
            setSelectedOnly(false);
            setActiveCategory("all");
            if (targetGroup) {
              setCollapsedGroups((current) => ({ ...current, [targetGroup]: false }));
            }
            window.requestAnimationFrame(() =>
              document.getElementById(`transfer-row-${transferKey(item)}`)?.focus(),
            );
          }}
        />
      ) : null}

      <div className="overflow-hidden rounded-lg border border-border bg-card">
        {/* 顶部搜索与全局选择工具栏。Top search and global selection toolbar. */}
        <div className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/25 px-3 py-2">
          <div className="relative min-w-44 flex-1">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              type="search"
              aria-label="Search configurations"
              placeholder="Search by name, kind, or key…"
              className="h-8 bg-background pl-8 pr-7 text-xs [&::-webkit-search-cancel-button]:hidden"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            {search ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Clear search"
                className="absolute top-1/2 right-1 size-6 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                onClick={() => setSearch("")}
              >
                <X className="size-3.5" />
              </Button>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant={selectedOnly ? "secondary" : "ghost"}
              aria-pressed={selectedOnly}
              className="h-8 px-2.5 text-xs tabular-nums"
              onClick={() => setSelectedOnly((current) => !current)}
            >
              <Filter className="size-3.5" aria-hidden="true" />
              Selected ({totalChecked})
            </Button>
            <Separator orientation="vertical" className="mx-0.5 h-4" />
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 px-2.5 text-xs"
              disabled={disabled || available.length === 0}
              onClick={() => onGroup(available, true)}
            >
              Select all
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 px-2.5 text-xs"
              disabled={disabled}
              onClick={onClearAll}
            >
              Clear all
            </Button>
          </div>
        </div>

        {/* 分类筛选导航条：固定单行横向排列且保持胶囊宽度恒定，勾选配置项时不会触发换行或位移。
            Category filter bar: locked to a single row with constant-width pills so toggling items causes zero layout shift. */}
        {items.length > 0 ? (
          <div
            className="flex items-center gap-1 overflow-x-auto border-b border-border bg-muted/10 px-3 py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            role="toolbar"
            aria-label="Filter by configuration category"
          >
            <Button
              type="button"
              size="sm"
              variant={activeCategory === "all" ? "secondary" : "ghost"}
              aria-pressed={activeCategory === "all"}
              className="h-6 shrink-0 gap-1 rounded-md px-2 text-xs font-medium tabular-nums"
              onClick={() => setActiveCategory("all")}
            >
              <span>All</span>
              <span className="text-11 font-medium tabular-nums text-muted-foreground">
                {items.length}
              </span>
            </Button>
            {groups.map((group) => {
              const groupChecked = group.items.filter(checked).length;
              const hasSelection = groupChecked > 0;
              const isEmpty = group.items.length === 0;
              const isActive = activeCategory === group.label;
              const GroupIcon = getTransferGroupIcon(group.label);
              return (
                <Button
                  key={group.label}
                  type="button"
                  size="sm"
                  variant={isActive ? "secondary" : "ghost"}
                  aria-pressed={isActive}
                  disabled={isEmpty}
                  title={
                    hasSelection
                      ? `${group.label} (${groupChecked}/${group.items.length} selected)`
                      : `${group.label} (${group.items.length})`
                  }
                  className={cn(
                    "h-6 shrink-0 gap-1 rounded-md px-2 text-xs font-medium tabular-nums",
                    !isActive &&
                      (hasSelection
                        ? "bg-muted/60 text-foreground hover:bg-muted"
                        : "text-muted-foreground hover:text-foreground"),
                    isEmpty && "opacity-45",
                  )}
                  onClick={() =>
                    setActiveCategory((current) => (current === group.label ? "all" : group.label))
                  }
                >
                  <GroupIcon
                    className={cn(
                      "size-3",
                      hasSelection || isActive ? "text-foreground" : "text-muted-foreground",
                    )}
                    aria-hidden="true"
                  />
                  <span>{group.label}</span>
                  <span
                    className={cn(
                      "text-11 font-medium tabular-nums",
                      hasSelection || isActive ? "text-foreground" : "text-muted-foreground",
                    )}
                  >
                    {group.items.length}
                  </span>
                </Button>
              );
            })}
          </div>
        ) : null}

        {/* 分组列表主体。Grouped configuration rows. */}
        {items.length === 0 ? (
          <div className="px-4 py-4 text-sm text-muted-foreground">
            No configurations available.
          </div>
        ) : totalVisibleCount === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-4 text-sm text-muted-foreground">
            <span>No matching configurations.</span>
            {hasFilter ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-sm"
                onClick={() => {
                  setSearch("");
                  setSelectedOnly(false);
                  setActiveCategory("all");
                }}
              >
                Reset filters
              </Button>
            ) : null}
          </div>
        ) : (
          <div className="divide-y divide-border">
            {visibleGroups.map((group) => {
              const selectableItems = group.items.filter(selectable);
              const groupCheckedCount = group.items.filter(checked).length;
              const isCollapsed = Boolean(collapsedGroups[group.label]);
              const GroupIcon = getTransferGroupIcon(group.label);

              return (
                <section key={group.label}>
                  <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/40 px-2.5 py-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-expanded={!isCollapsed}
                      className="h-7 gap-1.5 px-1.5 text-sm font-semibold text-foreground hover:bg-muted"
                      onClick={() => toggleGroupCollapse(group.label)}
                    >
                      <ChevronRight
                        className={cn(
                          "size-4 text-muted-foreground transition-transform",
                          !isCollapsed && "rotate-90",
                        )}
                        aria-hidden="true"
                      />
                      <GroupIcon className="size-4 text-muted-foreground" aria-hidden="true" />
                      <span>{group.label}</span>
                      <span
                        className={cn(
                          "font-normal tabular-nums",
                          groupCheckedCount > 0 ? "text-foreground" : "text-muted-foreground",
                        )}
                      >
                        ({groupCheckedCount}/{group.items.length})
                      </span>
                    </Button>

                    {selectableItems.length > 0 ? (
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-sm text-muted-foreground hover:text-foreground"
                          disabled={disabled}
                          onClick={() => onGroup(selectableItems, true)}
                        >
                          Select {group.label}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-sm text-muted-foreground hover:text-foreground"
                          disabled={disabled}
                          onClick={() => onGroup(selectableItems, false)}
                        >
                          Clear {group.label}
                        </Button>
                      </div>
                    ) : null}
                  </div>

                  {!isCollapsed ? (
                    <div className="divide-y divide-border/60 border-t border-border">
                      {group.visible.map((item) => {
                        const key = transferKey(item);
                        const isItemChecked = checked(item);
                        const isExplicit = explicit(item);
                        const isExcluded = excluded(item);
                        const isItemSelectable = selectable(item);
                        const ItemIcon = getTransferKindIcon(item.kind);
                        const usedByText = item.requiredBy.length
                          ? `Used by ${item.requiredBy.map((parent) => names.get(parent) ?? parent).join(", ")}`
                          : "";
                        const rowActions = renderRowActions?.(item);
                        const details = renderDetails?.(item);
                        const showKeepButton =
                          Boolean(onKeep) && isItemChecked && !isExplicit && isItemSelectable;

                        return (
                          <div
                            key={key}
                            id={`transfer-row-${key}`}
                            tabIndex={-1}
                            className={cn(
                              "px-3 py-1.5 transition-colors hover:bg-muted/30 focus:bg-muted/50 focus:outline-none",
                              isItemChecked && "bg-muted/15",
                            )}
                          >
                            <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                              <div className="flex min-w-0 flex-1 items-center gap-2">
                                <Checkbox
                                  id={`transfer-${key}`}
                                  checked={isItemChecked}
                                  disabled={disabled || !isItemSelectable}
                                  onCheckedChange={() => onToggle(item)}
                                />
                                <ItemIcon
                                  className={cn(
                                    "size-4 shrink-0",
                                    isItemChecked ? "text-foreground" : "text-muted-foreground",
                                  )}
                                  aria-hidden="true"
                                />
                                <Label
                                  htmlFor={`transfer-${key}`}
                                  className={cn(
                                    "cursor-pointer truncate text-sm font-medium",
                                    !isItemChecked &&
                                      isExcluded &&
                                      "text-muted-foreground line-through decoration-muted-foreground/50",
                                  )}
                                >
                                  {item.name}
                                </Label>

                                <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
                                  {group.multiKind ? (
                                    <Badge
                                      variant="outline"
                                      className="rounded px-1.5 py-0 text-sm font-normal text-muted-foreground"
                                    >
                                      {formatTransferKindLabel(item.kind)}
                                    </Badge>
                                  ) : null}
                                  {item.external ? (
                                    <Badge
                                      variant="secondary"
                                      className="rounded px-1.5 py-0 text-sm font-normal"
                                    >
                                      External reference
                                    </Badge>
                                  ) : null}
                                  {isExcluded ? (
                                    <Badge
                                      variant="outline"
                                      className="rounded px-1.5 py-0 text-sm font-normal text-muted-foreground"
                                    >
                                      Excluded
                                    </Badge>
                                  ) : null}
                                  {isItemChecked && !isExplicit ? (
                                    <Badge
                                      variant="secondary"
                                      className="rounded px-1.5 py-0 text-sm font-normal text-muted-foreground"
                                    >
                                      Dependency
                                    </Badge>
                                  ) : null}
                                  {item.remoteUrl ? (
                                    <Badge
                                      variant="outline"
                                      className="gap-1 rounded px-1.5 py-0 text-sm font-normal text-muted-foreground"
                                    >
                                      <Globe className="size-3" aria-hidden="true" />
                                      Remote
                                    </Badge>
                                  ) : null}
                                  {usedByText ? (
                                    <span className="truncate text-sm" title={usedByText}>
                                      {usedByText}
                                    </span>
                                  ) : null}
                                </div>
                              </div>

                              {rowActions || showKeepButton ? (
                                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                                  {rowActions}
                                  {showKeepButton ? (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="ghost"
                                      className="h-7 px-2 text-sm text-muted-foreground hover:text-foreground"
                                      disabled={disabled}
                                      onClick={() => onKeep?.(item)}
                                    >
                                      Keep independently
                                    </Button>
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                            {details}
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                </section>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export function PreviewIssues({
  preview,
  onNavigate,
}: {
  preview: {
    items: TransferItem[];
    issues: { kind: string; key: string; message: string; blocking: boolean }[];
  };
  onNavigate?: (item: TransferItem) => void;
}) {
  if (!preview.issues.length) return null;
  const hasBlocking = preview.issues.some((issue) => issue.blocking);
  const StatusIcon = hasBlocking ? AlertCircle : AlertTriangle;

  return (
    <div
      role="status"
      className={cn(
        "space-y-1.5 rounded-lg border p-3",
        hasBlocking ? "border-destructive/35 bg-destructive/5" : "border-border bg-muted/40",
      )}
    >
      <div className="flex items-center gap-1.5">
        <StatusIcon
          className={cn(
            "size-3.5 shrink-0",
            hasBlocking ? "text-destructive" : "text-muted-foreground",
          )}
          aria-hidden="true"
        />
        <h3 className="text-xs font-semibold">
          Preview issues{" "}
          <span className="font-normal tabular-nums text-muted-foreground">
            ({preview.issues.length})
          </span>
        </h3>
      </div>
      <ul className="space-y-1 pl-5 text-xs">
        {preview.issues.map((issue, index) => {
          const item = preview.items.find(
            (entry) => entry.kind === issue.kind && entry.key === issue.key,
          );
          return (
            <li
              key={`${issue.kind}/${issue.key}/${index}`}
              className={issue.blocking ? "text-destructive" : "text-muted-foreground"}
            >
              {item && onNavigate ? (
                <a
                  className="font-medium underline underline-offset-2"
                  href={`#${encodeURIComponent(`transfer-row-${transferKey(item)}`)}`}
                  onClick={(event) => {
                    event.preventDefault();
                    onNavigate(item);
                  }}
                >
                  {item.name}
                </a>
              ) : item ? (
                <span className="font-medium">{item.name}</span>
              ) : issue.kind ? (
                <span className="font-mono">{`${issue.kind}/${issue.key}`}</span>
              ) : null}
              {item || issue.kind ? " · " : ""}
              {issue.message}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
