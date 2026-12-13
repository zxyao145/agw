import { Button, cn } from "@agw/components";
import { Check, ChevronDown, ChevronRight, CircleX, Cpu, Wrench } from "lucide-react";
import { useId } from "react";

import type { ExecutionTraceTreeNode } from "../execution-trace-types";
import {
  formatSpanDuration,
  formatTraceCallLabel,
  getTraceStatusLabel,
  groupTraceTreeRows,
  type TraceTreeItem,
} from "../trace-utils";

type TraceSelection = {
  expandedKeys: Set<string>;
  selectedKey: string;
  callNumbers: ReadonlyMap<string, number>;
  onToggle: (key: string) => void;
  onSelect: (node: ExecutionTraceTreeNode) => void;
};

const rowClass = "flex h-8 min-w-0 items-center rounded-md";
const selectedRowClass = "bg-accent text-accent-foreground";

export function TraceSteps({ tree, ...selection }: TraceSelection & { tree: TraceTreeItem[] }) {
  return (
    <>
      <div className="border-b border-border px-3 py-2.5">
        <h2 className="text-sm font-semibold">Steps</h2>
      </div>
      <div className="agw-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
        <ul className="list-none" aria-label="Execution trace tree">
          <TraceTreeRows items={tree} {...selection} />
        </ul>
      </div>
    </>
  );
}

function TraceTreeRows({ items, ...selection }: TraceSelection & { items: TraceTreeItem[] }) {
  return groupTraceTreeRows(items).map((row) => {
    if (row.kind === "node") {
      return <TraceTreeNodeRow key={row.item.node.key} item={row.item} {...selection} />;
    }

    const { selectedKey, callNumbers, onSelect } = selection;
    const selected = selectedKey === row.input?.key || selectedKey === row.response?.key;
    const callKey = row.input?.key ?? row.response!.key;
    const label = formatTraceCallLabel(callNumbers.get(callKey)!);
    const parts = [
      { node: row.input, label: "Input" },
      { node: row.response, label: "Response" },
    ];

    return (
      <li
        key={`call:${row.key}`}
        className={cn(rowClass, "gap-1 px-2", selected && selectedRowClass)}
      >
        <Cpu className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-xs font-medium tabular-nums" title={label}>
          {label}
        </span>
        {parts.map(({ node, label: part }) => {
          if (!node) return null;
          const current = node.key === selectedKey;

          return (
            <Button
              key={node.key}
              type="button"
              variant="ghost"
              size="sm"
              aria-current={current ? "true" : undefined}
              aria-label={`${label} ${part}`}
              className={cn(
                "h-6 px-1.5 text-xs text-muted-foreground",
                current &&
                  "bg-background font-semibold text-foreground hover:bg-background dark:hover:bg-background",
              )}
              onClick={() => onSelect(node)}
            >
              {part}
            </Button>
          );
        })}
      </li>
    );
  });
}

function TraceTreeNodeRow({ item, ...selection }: TraceSelection & { item: TraceTreeItem }) {
  const { expandedKeys, selectedKey, onToggle, onSelect } = selection;
  const { node, children } = item;
  const expanded = expandedKeys.has(node.key);
  const selected = selectedKey === node.key;
  const isTool = node.kind === "tool";
  const metaId = useId();
  const hasMeta = Boolean(node.status || node.durationMs != null);

  return (
    <li className="min-w-0">
      <div className={cn(rowClass, selected && selectedRowClass)}>
        {children.length > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="h-8 w-6 text-muted-foreground"
            aria-label={`${expanded ? "Collapse" : "Expand"} ${node.label}`}
            aria-expanded={expanded}
            onClick={() => onToggle(node.key)}
          >
            {expanded ? (
              <ChevronDown className="size-3.5" />
            ) : (
              <ChevronRight className="size-3.5" />
            )}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn(
            "min-w-0 flex-1 justify-start gap-1.5 px-2 text-xs has-[>svg]:px-2",
            children.length > 0 && "pl-0.5 has-[>svg]:pl-0.5",
            isTool && "font-normal",
            selected && "font-semibold hover:bg-accent dark:hover:bg-accent",
          )}
          aria-current={selected ? "true" : undefined}
          aria-label={`Select ${node.label}`}
          aria-describedby={hasMeta ? metaId : undefined}
          onClick={() => onSelect(node)}
        >
          {isTool ? <Wrench className="size-3.5 text-muted-foreground" aria-hidden="true" /> : null}
          <span className={cn("truncate", isTool ? "font-mono" : "text-sm")} title={node.label}>
            {node.label}
          </span>
          {hasMeta ? (
            <span
              id={metaId}
              className="ml-auto flex shrink-0 items-center gap-1.5 text-muted-foreground tabular-nums"
            >
              <TraceStatus status={node.status} isTool={isTool} />
              {node.durationMs != null ? <span>{formatSpanDuration(node.durationMs)}</span> : null}
            </span>
          ) : null}
        </Button>
      </div>
      {children.length > 0 && expanded ? (
        <ul className="ml-2 list-none border-l border-border pl-1" role="group">
          <TraceTreeRows items={children} {...selection} />
        </ul>
      ) : null}
    </li>
  );
}

function TraceStatus({ status, isTool }: { status?: string | null; isTool: boolean }) {
  if (!status) return null;

  const label = getTraceStatusLabel(status);
  if (status === "failed") {
    return (
      <span className="flex items-center gap-1 text-destructive">
        <CircleX className="size-3.5" aria-hidden="true" />
        {label}
      </span>
    );
  }
  if (isTool && status === "succeeded") {
    return (
      <span title="Succeeded">
        <Check className="size-3.5" aria-hidden="true" />
        <span className="sr-only">Succeeded</span>
      </span>
    );
  }

  return status === "no_result" ? "No result" : label;
}
