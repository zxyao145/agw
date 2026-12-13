import { formatLocalDateTimeExact, parseApiDateTime } from "@agw/components/date-time";

import type { ExecutionTraceTreeNode, ExecutionTraceTargetType } from "./execution-trace-types";

export type TraceListFilters = {
  projectId: string;
  conversationId: string;
  targetType: "all" | ExecutionTraceTargetType;
  agentflowId: string;
  fromUtc: string;
  toUtc: string;
};

export type TraceListState = {
  filters: TraceListFilters;
  pageIndex: number;
};

export const EMPTY_TRACE_FILTERS: TraceListFilters = {
  projectId: "",
  conversationId: "",
  targetType: "all",
  agentflowId: "",
  fromUtc: "",
  toUtc: "",
};

export const DEFAULT_TRACE_PAGE_SIZE = 20;

export function parseTraceListState(search: string): TraceListState {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const targetType = params.get("targetType");
  const pageIndex = Number(params.get("pageIndex"));

  return {
    filters: {
      projectId: params.get("projectId") ?? "",
      conversationId: params.get("conversationId") ?? "",
      targetType: targetType === "agent" || targetType === "agentflow" ? targetType : "all",
      agentflowId: params.get("agentflowId") ?? "",
      fromUtc: normalizeUtcDateTime(params.get("fromUtc")),
      toUtc: normalizeUtcDateTime(params.get("toUtc")),
    },
    pageIndex: Number.isInteger(pageIndex) && pageIndex > 0 ? pageIndex : 1,
  };
}

export function buildExecutionTraceQuery(state: TraceListState) {
  const projectId = state.filters.projectId.trim();
  const conversationId = state.filters.conversationId.trim();
  const agentflowId = state.filters.agentflowId.trim();

  return {
    ...(projectId ? { projectId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(state.filters.targetType !== "all" ? { targetType: state.filters.targetType } : {}),
    ...(state.filters.targetType === "agentflow" && agentflowId ? { agentflowId } : {}),
    ...(state.filters.fromUtc ? { fromUtc: new Date(state.filters.fromUtc).toISOString() } : {}),
    ...(state.filters.toUtc ? { toUtc: new Date(state.filters.toUtc).toISOString() } : {}),
    pageIndex: state.pageIndex,
    pageSize: DEFAULT_TRACE_PAGE_SIZE,
  };
}

export function buildTraceListHref(path: "/traces" | "/dashboard", state: TraceListState): string {
  const query = buildExecutionTraceQuery(state);
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (key !== "pageSize") params.set(key, String(value));
  }

  return `${path}?${params.toString()}`;
}

export function buildTraceDetailHref(turnId: string, returnTo: string, nodeKey?: string): string {
  const params = new URLSearchParams({ turnId, returnTo });
  if (nodeKey) params.set("node", nodeKey);
  return `/traces/detail?${params.toString()}`;
}

export function getTraceReturnTo(value: string | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return "/traces";

  try {
    const url = new URL(value, "https://agw.invalid");
    if (url.origin !== "https://agw.invalid" || url.hash) return "/traces";
    const path = url.pathname.replace(/\/+$/u, "") || "/";
    if (path !== "/traces" && path !== "/dashboard") return "/traces";
    return `${path}${url.search}`;
  } catch {
    return "/traces";
  }
}

export function getTraceStatusLabel(status: string): string {
  switch (status) {
    case "accepted":
      return "Accepted";
    case "running":
      return "Running";
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "interrupted":
      return "Interrupted";
    default:
      return status;
  }
}

export function getTraceTargetLabel(
  targetType: ExecutionTraceTargetType,
  targetName: string | null | undefined,
  targetId: string,
): string {
  const label = targetName?.trim() || targetId;
  return `${targetType === "agentflow" ? "Agentflow" : "Agent"} · ${label}`;
}

export function getPaginationMeta(total: number, pageIndex: number, pageSize: number) {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const currentPageIndex = total === 0 ? 1 : Math.min(Math.max(pageIndex, 1), totalPages);

  return {
    pageIndex: currentPageIndex,
    start: total === 0 ? 0 : (currentPageIndex - 1) * pageSize + 1,
    end: total === 0 ? 0 : Math.min(currentPageIndex * pageSize, total),
    totalPages,
    canGoPrevious: currentPageIndex > 1,
    canGoNext: currentPageIndex < totalPages,
  };
}

export function formatTraceDateTime(value: string | null | undefined): string {
  const date = value ? parseApiDateTime(value) : null;
  return date ? formatLocalDateTimeExact(date) : "—";
}

export function formatTraceDuration(startedAtUtc: string, finishedAtUtc?: string | null): string {
  if (!finishedAtUtc) return "—";
  const elapsed = new Date(finishedAtUtc).getTime() - new Date(startedAtUtc).getTime();
  if (!Number.isFinite(elapsed) || elapsed < 0) return "—";
  if (elapsed < 1000) return `${Math.round(elapsed)} ms`;
  if (elapsed < 60_000) return `${(elapsed / 1000).toFixed(1)} s`;

  const seconds = Math.floor(elapsed / 1000);
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes < 60) return remainingSeconds ? `${minutes} m ${remainingSeconds} s` : `${minutes} m`;

  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes ? `${hours} h ${remainingMinutes} m` : `${hours} h`;
}

export function formatSpanDuration(durationMs: number | null | undefined): string {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) return "—";
  if (durationMs < 1000) return `${Math.max(0, Math.round(durationMs))} ms`;
  return `${(durationMs / 1000).toFixed(1)} s`;
}

export function shortenTraceId(traceId: string): string {
  return traceId.length <= 12 ? traceId : `${traceId.slice(0, 4)}…${traceId.slice(-4)}`;
}

export function isStepNode(node: ExecutionTraceTreeNode): boolean {
  return node.kind === "step";
}

export function findTraceNode(
  nodes: ExecutionTraceTreeNode[],
  key: string | null,
): ExecutionTraceTreeNode | undefined {
  if (!key) return undefined;
  return nodes.find((node) => node.key === key || node.aliases?.includes(key));
}

export function getDefaultTraceNode(
  nodes: ExecutionTraceTreeNode[],
): ExecutionTraceTreeNode | undefined {
  return (
    nodes.find(isStepNode) ??
    nodes.find((node) => node.kind !== "segment" && node.detailKey === node.key)
  );
}

export type TraceTreeItem = {
  node: ExecutionTraceTreeNode;
  children: TraceTreeItem[];
};

type TraceModelCallRow = {
  kind: "model-call";
  key: string;
  input?: ExecutionTraceTreeNode;
  response?: ExecutionTraceTreeNode;
};

export function formatTraceCallLabel(number: number): string {
  return `Call ${String(number).padStart(2, "0")}`;
}

function getModelSpanId({ key, kind }: ExecutionTraceTreeNode): string | undefined {
  if ((kind === "model-input" || kind === "model-response") && key.startsWith(`${kind}:`)) {
    return key.slice(kind.length + 1);
  }
  return undefined;
}

export function getTraceCallNumbers(nodes: ExecutionTraceTreeNode[]): Map<string, number> {
  const counts = new Map<string | null | undefined, number>();
  const bySpan = new Map<string, number>();
  const byKey = new Map<string, number>();

  for (const node of nodes) {
    const spanId = getModelSpanId(node);
    if (!spanId) continue;

    let number = bySpan.get(spanId);
    if (number === undefined) {
      const owner = node.detailKey ?? node.parentKey;
      number = (counts.get(owner) ?? 0) + 1;
      counts.set(owner, number);
      bySpan.set(spanId, number);
    }
    byKey.set(node.key, number);
  }

  return byKey;
}

export function groupTraceTreeRows(items: TraceTreeItem[]) {
  const rows: (TraceModelCallRow | { kind: "node"; item: TraceTreeItem })[] = [];
  const calls = new Map<string, TraceModelCallRow>();

  for (const item of items) {
    const { node } = item;
    const key = getModelSpanId(node);
    if (!key) {
      rows.push({ kind: "node", item });
      continue;
    }

    let call = calls.get(key);
    if (!call) {
      call = { kind: "model-call", key };
      calls.set(key, call);
      rows.push(call);
    }

    if (node.kind === "model-input") call.input = node;
    else call.response = node;
  }

  return rows;
}

export function buildTraceTree(nodes: ExecutionTraceTreeNode[]): TraceTreeItem[] {
  const items = new Map(nodes.map((node) => [node.key, { node, children: [] as TraceTreeItem[] }]));
  const roots: TraceTreeItem[] = [];

  for (const item of items.values()) {
    const parent = item.node.parentKey ? items.get(item.node.parentKey) : undefined;
    if (!parent || wouldCreateTreeCycle(items, parent.node.key, item.node.key)) roots.push(item);
    else parent.children.push(item);
  }

  const segments = roots.filter((item) => item.node.kind === "segment");
  if (segments.length === 1) {
    const [segment] = segments;
    return roots.flatMap((item) => (item === segment ? segment.children : [item]));
  }

  return roots;
}

export function getTraceNodeDetailKey(
  node: ExecutionTraceTreeNode,
  nodes: ExecutionTraceTreeNode[],
): string | undefined {
  const visited = new Set<string>();
  const findDetailKey = (current: ExecutionTraceTreeNode): string | undefined => {
    if (visited.has(current.key)) return undefined;
    visited.add(current.key);
    if (current.detailKey) return current.detailKey;
    if (!isStepNode(current)) return undefined;

    const children = nodes.filter((candidate) => candidate.parentKey === current.key);
    for (const child of children) {
      const detailKey = findDetailKey(child);
      if (detailKey) return detailKey;
    }
    return undefined;
  };

  return findDetailKey(node);
}

export function getTraceNodeAncestors(nodes: ExecutionTraceTreeNode[], nodeKey: string): string[] {
  const ancestors: string[] = [];
  const byKey = new Map(nodes.map((node) => [node.key, node]));
  const visited = new Set<string>([nodeKey]);
  let parentKey = byKey.get(nodeKey)?.parentKey;

  while (parentKey && !visited.has(parentKey)) {
    visited.add(parentKey);
    ancestors.push(parentKey);
    parentKey = byKey.get(parentKey)?.parentKey;
  }

  return ancestors;
}

function normalizeUtcDateTime(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function wouldCreateTreeCycle(
  items: Map<string, TraceTreeItem>,
  parentKey: string,
  childKey: string,
) {
  const visited = new Set<string>();
  let current: TraceTreeItem | undefined = items.get(parentKey);

  while (current && !visited.has(current.node.key)) {
    if (current.node.key === childKey) return true;
    visited.add(current.node.key);
    current = current.node.parentKey ? items.get(current.node.parentKey) : undefined;
  }

  return false;
}
