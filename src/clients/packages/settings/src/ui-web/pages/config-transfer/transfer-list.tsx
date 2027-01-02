"use client";

import * as React from "react";
import { Badge, Button, Checkbox, Input, Label } from "@agw/components";

import {
  transferGroups,
  transferKey,
  type TransferItem,
  type TransferPreview,
} from "../../../lib/config-transfer";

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
  renderDetails?: (item: TransferItem) => React.ReactNode;
  disabled?: boolean;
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
  renderDetails,
  disabled,
}: TransferListProps) {
  const [search, setSearch] = React.useState("");
  const query = search.trim().toLowerCase();
  const knownKinds = new Set<string>(transferGroups.flatMap((group) => group.kinds));
  const other = items.filter((item) => !knownKinds.has(item.kind));
  const groups = [
    ...transferGroups.map((group) => ({
      label: group.label,
      items: items.filter((item) => group.kinds.some((kind) => kind === item.kind)),
    })),
    ...(other.length ? [{ label: "Other dependencies", items: other }] : []),
  ];
  const available = items.filter(selectable);
  const names = new Map(items.map((item) => [transferKey(item), `${item.kind} · ${item.name}`]));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          aria-label="Search configurations"
          placeholder="Search configurations"
          className="min-w-40 flex-1"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <Button
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={() => onGroup(available, true)}
        >
          Select all
        </Button>
        <Button size="sm" variant="outline" disabled={disabled} onClick={onClearAll}>
          Clear all
        </Button>
      </div>
      {issues ? (
        <PreviewIssues
          preview={{ items, issues }}
          onNavigate={(item) => {
            setSearch("");
            window.requestAnimationFrame(() =>
              document.getElementById(`transfer-row-${transferKey(item)}`)?.focus(),
            );
          }}
        />
      ) : null}
      {groups.map((group) => {
        const visible = group.items.filter((item) =>
          `${item.name} ${item.kind} ${item.key}`.toLowerCase().includes(query),
        );
        const selectableItems = group.items.filter(selectable);
        return (
          <section key={group.label} className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
              <h2 className="text-sm font-semibold">
                {group.label}{" "}
                <span className="tabular-nums text-muted-foreground">
                  ({group.items.filter(checked).length}/{group.items.length})
                </span>
              </h2>
              {selectableItems.length ? (
                <div className="flex gap-1">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={disabled}
                    onClick={() => onGroup(selectableItems, true)}
                  >
                    Select {group.label}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={disabled}
                    onClick={() => onGroup(selectableItems, false)}
                  >
                    Clear {group.label}
                  </Button>
                </div>
              ) : null}
            </div>
            {visible.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {group.items.length
                  ? "No matching configurations."
                  : "No configurations available."}
              </p>
            ) : (
              visible.map((item) => (
                <div
                  key={transferKey(item)}
                  id={`transfer-row-${transferKey(item)}`}
                  tabIndex={-1}
                  className="space-y-2 border-b border-border/50 py-2"
                >
                  <div className="flex items-start gap-2">
                    <Checkbox
                      id={`transfer-${transferKey(item)}`}
                      checked={checked(item)}
                      disabled={disabled || !selectable(item)}
                      onCheckedChange={() => onToggle(item)}
                    />
                    <div className="min-w-0 flex-1 space-y-1">
                      <Label
                        htmlFor={`transfer-${transferKey(item)}`}
                        className="cursor-pointer text-sm font-medium"
                      >
                        {item.name}
                      </Label>
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        <Badge variant="outline">{item.kind}</Badge>
                        {item.external ? (
                          <Badge variant="secondary">External reference</Badge>
                        ) : null}
                        {excluded(item) ? <Badge variant="secondary">Excluded</Badge> : null}
                        {checked(item) && !explicit(item) ? (
                          <Badge variant="secondary">Dependency</Badge>
                        ) : null}
                        {item.requiredBy.length ? (
                          <span>
                            Used by {item.requiredBy.map((key) => names.get(key) ?? key).join(", ")}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    {onKeep && checked(item) && !explicit(item) && selectable(item) ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={disabled}
                        onClick={() => onKeep(item)}
                      >
                        Keep independently
                      </Button>
                    ) : null}
                  </div>
                  {renderDetails?.(item)}
                </div>
              ))
            )}
          </section>
        );
      })}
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
  return preview.issues.length ? (
    <div className="space-y-2 rounded-md border border-border bg-muted/40 p-3" role="status">
      <h3 className="text-sm font-semibold">Preview issues</h3>
      <ul className="space-y-1 text-sm">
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
                  className="underline"
                  href={`#${encodeURIComponent(`transfer-row-${transferKey(item)}`)}`}
                  onClick={(event) => {
                    event.preventDefault();
                    onNavigate(item);
                  }}
                >
                  {item.name}
                </a>
              ) : item ? (
                item.name
              ) : issue.kind ? (
                `${issue.kind}/${issue.key}`
              ) : null}
              {item || issue.kind ? " · " : ""}
              {issue.message}
            </li>
          );
        })}
      </ul>
    </div>
  ) : null;
}
