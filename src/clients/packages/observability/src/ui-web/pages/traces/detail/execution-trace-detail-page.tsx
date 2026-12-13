"use client";

import { apiGet, getApiErrorMessage } from "@agw/api";
import { Badge, Button, cn, Tabs, TabsContent, TabsList, TabsTrigger } from "@agw/components";
import { useQuery, useQueryClient } from "@agw/components/query";
import { ArrowLeft, Copy, RotateCw } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";

import type {
  ExecutionTraceDetail,
  ExecutionTraceNodeDetail,
  ExecutionTraceTreeNode,
} from "../execution-trace-types";
import {
  buildTraceTree,
  findTraceNode,
  formatTraceDuration,
  formatTraceDateTime,
  getDefaultTraceNode,
  getTraceCallNumbers,
  getTraceNodeAncestors,
  getTraceNodeDetailKey,
  getTraceReturnTo,
  getTraceStatusLabel,
  getTraceTargetLabel,
} from "../trace-utils";
import { TraceNodeDetails } from "./trace-node-details";
import { TraceSteps } from "./trace-steps";

export default function ExecutionTraceDetailPage() {
  return (
    <Suspense fallback={<TraceLoading />}>
      <ExecutionTraceDetailContent />
    </Suspense>
  );
}

function TraceLoading() {
  return (
    <p
      className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground"
      role="status"
    >
      Loading execution trace…
    </p>
  );
}

function ExecutionTraceDetailContent() {
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const search = searchParams.toString();
  const turnId = searchParams.get("turnId") ?? "";
  const requestedNodeKey = searchParams.get("node");
  const returnTo = getTraceReturnTo(searchParams.get("returnTo"));
  const [unavailableNodeKey, setUnavailableNodeKey] = useState<string | null>(null);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [mobilePanel, setMobilePanel] = useState<"steps" | "details">(
    requestedNodeKey ? "details" : "steps",
  );
  const [selectionRequest, setSelectionRequest] = useState(0);
  const [copied, setCopied] = useState(false);
  const detailsTabRef = useRef<HTMLButtonElement>(null);

  const detailQuery = useQuery({
    queryKey: ["execution-trace-detail", turnId],
    enabled: Boolean(turnId),
    gcTime: 0,
    staleTime: 0,
    retry: false,
    queryFn: async ({ signal }) =>
      (await apiGet("/api/execution-traces/detail", {
        params: { query: { turnId } },
        signal,
      })) as ExecutionTraceDetail,
  });

  const detail = detailQuery.data;
  const nodes = detail?.nodes ?? [];
  const selectedNode = useMemo(
    () => findTraceNode(nodes, requestedNodeKey) ?? getDefaultTraceNode(nodes),
    [nodes, requestedNodeKey],
  );
  const selectedDetailKey = selectedNode ? getTraceNodeDetailKey(selectedNode, nodes) : undefined;

  const nodeDetailQuery = useQuery({
    queryKey: ["execution-trace-node", turnId, selectedDetailKey],
    enabled: Boolean(turnId && selectedDetailKey),
    gcTime: 0,
    staleTime: 0,
    retry: false,
    queryFn: async ({ signal }) =>
      (await apiGet("/api/execution-traces/node", {
        params: { query: { turnId, detailKey: selectedDetailKey ?? "" } },
        signal,
      })) as ExecutionTraceNodeDetail,
  });

  const tree = useMemo(() => buildTraceTree(nodes), [nodes]);
  const nodeOrder = useMemo(() => new Map(nodes.map((node, index) => [node.key, index])), [nodes]);
  const callNumbers = useMemo(() => getTraceCallNumbers(nodes), [nodes]);

  useEffect(() => {
    if (
      !turnId ||
      !detail ||
      (detail.traceDataState !== "available" && detail.traceDataState !== "partial") ||
      !requestedNodeKey
    ) {
      return;
    }
    if (findTraceNode(nodes, requestedNodeKey)) return;

    setUnavailableNodeKey(requestedNodeKey);
    const fallback = getDefaultTraceNode(nodes);
    replaceNodeInUrl(pathname, search, fallback?.key ?? null, router);
  }, [detail, nodes, pathname, requestedNodeKey, router, search, turnId]);

  useEffect(() => {
    if (!detail || requestedNodeKey || !selectedNode) return;
    replaceNodeInUrl(pathname, search, selectedNode.key, router);
  }, [detail, pathname, requestedNodeKey, router, search, selectedNode]);

  useEffect(() => {
    if (!selectedNode) return;
    const openKeys = [...getTraceNodeAncestors(nodes, selectedNode.key)];
    if (nodes.some((node) => node.parentKey === selectedNode.key)) openKeys.push(selectedNode.key);
    setExpandedKeys((current) => new Set([...current, ...openKeys]));
  }, [nodes, selectedNode]);

  useEffect(
    () => () => {
      queryClient.removeQueries({ queryKey: ["execution-trace-node", turnId] });
    },
    [queryClient, turnId],
  );

  const selectNode = (node: ExecutionTraceTreeNode) => {
    setUnavailableNodeKey(null);
    setMobilePanel("details");
    if (detailsTabRef.current?.getClientRects().length) {
      detailsTabRef.current.focus({ preventScroll: true });
    }
    if (node.key === selectedNode?.key) setSelectionRequest((request) => request + 1);
    replaceNodeInUrl(pathname, search, node.key, router);
  };

  const toggleExpanded = (key: string) => {
    setExpandedKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const refreshTrace = () => {
    void detailQuery.refetch();
    if (selectedDetailKey) void nodeDetailQuery.refetch();
  };

  const copyTraceId = async (traceId: string) => {
    await navigator.clipboard.writeText(traceId);
    setCopied(true);
  };

  if (!turnId) {
    return (
      <div className="space-y-4">
        <TraceBackLink href={returnTo} />
        <p className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
          This execution trace needs a Turn ID.
        </p>
      </div>
    );
  }

  if (detailQuery.isPending) {
    return (
      <div className="space-y-4">
        <TraceBackLink href={returnTo} />
        <TraceLoading />
      </div>
    );
  }

  if (detailQuery.isError && !detail) {
    return (
      <div className="space-y-4">
        <TraceBackLink href={returnTo} />
        <div className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
          <p>Failed to load this execution trace: {getApiErrorMessage(detailQuery.error)}</p>
          <Button type="button" variant="outline" size="sm" onClick={refreshTrace}>
            Retry
          </Button>
        </div>
      </div>
    );
  }

  if (!detail) return <TraceLoading />;

  const { summary } = detail;
  const statusVariant = summary.status === "failed" ? "destructive" : "secondary";
  const traceDataStateMessage = getTraceDataStateMessage(detail.traceDataState, detail.reason);

  return (
    <div className="flex h-[calc(100dvh-3.25rem)] min-h-[26rem] w-full min-w-0 flex-col gap-3 [.agw-settings-main_&]:h-full">
      <header className="shrink-0 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <TraceBackLink href={returnTo} compact />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="text-xs"
              onClick={() => void copyTraceId(summary.traceId)}
            >
              <Copy />
              {copied ? "Copied" : "Copy trace ID"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="text-xs"
              onClick={refreshTrace}
              disabled={detailQuery.isFetching || nodeDetailQuery.isFetching}
            >
              <RotateCw />
              Refresh
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h1 className="text-lg font-semibold">Execution trace</h1>
          <Badge variant={statusVariant}>{getTraceStatusLabel(summary.status)}</Badge>
          <span className="text-sm">
            {getTraceTargetLabel(summary.targetType, summary.targetName, summary.targetId)}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
          <span>Start {formatTraceDateTime(summary.startedAtUtc)}</span>
          <span>End {formatTraceDateTime(summary.finishedAtUtc)}</span>
          <span>{formatTraceDuration(summary.startedAtUtc, summary.finishedAtUtc)}</span>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs text-muted-foreground wrap-anywhere">
          <p>Trace ID: {summary.traceId}</p>
          <p>Turn ID: {summary.turnId}</p>
        </div>
      </header>

      {traceDataStateMessage ? (
        <div
          className={cn(
            "shrink-0 rounded-lg border p-3 text-sm",
            detail.traceDataState === "partial"
              ? "border-amber-400/40 bg-amber-400/10 text-amber-900 dark:text-amber-100"
              : "border-border bg-card text-muted-foreground",
          )}
          role="status"
        >
          <span className="font-medium">{traceDataStateMessage.title}</span>
          {traceDataStateMessage.reason ? <span> {traceDataStateMessage.reason}</span> : null}
        </div>
      ) : null}

      {detailQuery.isError ? (
        <div
          className="shrink-0 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
          role="status"
        >
          The refresh failed. The last loaded trace summary remains available.
        </div>
      ) : null}

      {unavailableNodeKey ? (
        <div
          className="shrink-0 rounded-lg border border-amber-400/40 bg-amber-400/10 p-3 text-sm text-amber-900 wrap-anywhere dark:text-amber-100"
          role="status"
        >
          The selected node “{unavailableNodeKey}” is unavailable.
        </div>
      ) : null}

      {!selectedNode ? (
        <div className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
          No execution steps or groups are available for this Turn.
        </div>
      ) : (
        <Tabs
          value={mobilePanel}
          onValueChange={(panel) => setMobilePanel(panel === "details" ? "details" : "steps")}
          className="flex min-h-48 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card"
        >
          <TabsList
            className="h-9 w-full shrink-0 rounded-none border-b border-border bg-muted/40 lg:hidden"
            aria-label="Trace detail panels"
          >
            <TabsTrigger
              value="steps"
              className="h-7 flex-1 text-xs data-[state=active]:shadow-none"
            >
              Steps
            </TabsTrigger>
            <TabsTrigger
              ref={detailsTabRef}
              value="details"
              className="h-7 flex-1 text-xs data-[state=active]:shadow-none"
            >
              Details
            </TabsTrigger>
          </TabsList>
          <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)] lg:grid-cols-[17.5rem_minmax(0,1fr)]">
            <TabsContent
              forceMount
              value="steps"
              className="mt-0 flex min-w-0 flex-col bg-muted/40 data-[state=inactive]:hidden lg:border-r lg:border-border lg:data-[state=inactive]:flex"
            >
              <TraceSteps
                tree={tree}
                callNumbers={callNumbers}
                expandedKeys={expandedKeys}
                selectedKey={selectedNode.key}
                onToggle={toggleExpanded}
                onSelect={selectNode}
              />
            </TabsContent>
            <TabsContent
              forceMount
              value="details"
              className="mt-0 flex min-w-0 flex-col data-[state=inactive]:hidden lg:data-[state=inactive]:flex"
            >
              <TraceNodeDetails
                node={selectedNode}
                detailNode={nodes.find((node) => node.key === selectedDetailKey)}
                nodeDetail={nodeDetailQuery.data}
                nodeOrder={nodeOrder}
                callNumbers={callNumbers}
                selectionRequest={selectionRequest}
                mobilePanel={mobilePanel}
                isLoading={Boolean(selectedDetailKey && nodeDetailQuery.isPending)}
                errorMessage={
                  nodeDetailQuery.isError ? getApiErrorMessage(nodeDetailQuery.error) : undefined
                }
                onRetry={refreshTrace}
              />
            </TabsContent>
          </div>
        </Tabs>
      )}
    </div>
  );
}

function replaceNodeInUrl(
  pathname: string,
  search: string,
  nodeKey: string | null,
  router: ReturnType<typeof useRouter>,
) {
  const params = new URLSearchParams(search);
  if (nodeKey) params.set("node", nodeKey);
  else params.delete("node");
  const query = params.toString();
  router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
}

function TraceBackLink({ href, compact }: { href: string; compact?: boolean }) {
  return (
    <Button
      variant={compact ? "ghost" : "outline"}
      size={compact ? "sm" : "default"}
      asChild
      className={compact ? "-ml-2" : undefined}
    >
      <Link href={href}>
        <ArrowLeft />
        Back to traces
      </Link>
    </Button>
  );
}

function getTraceDataStateMessage(
  state: ExecutionTraceDetail["traceDataState"],
  reason: string | null | undefined,
): { title: string; reason?: string } | null {
  const reasonText = reason ? TRACE_REASON_MESSAGES[reason] : undefined;

  switch (state) {
    case "available":
      return null;
    case "partial":
      return { title: "Trace data is partial.", ...(reasonText ? { reason: reasonText } : {}) };
    case "notFound":
      return {
        title: "Trace data is not available yet or may have expired.",
        ...(reasonText ? { reason: reasonText } : {}),
      };
    case "notConfigured":
      return {
        title: "Trace query is not configured for this Server.",
        ...(reasonText ? { reason: reasonText } : {}),
      };
    case "unavailable":
      return {
        title: "Trace data could not be queried.",
        ...(reasonText ? { reason: reasonText } : {}),
      };
  }
  return null;
}

const TRACE_REASON_MESSAGES: Record<string, string> = {
  treeLimit: "The trace tree reached its size limit.",
  incompleteSpans: "Some spans are missing or disconnected.",
  identityMismatch: "Trace data did not match this Turn.",
  responseTooLarge: "Trace content exceeded the response limit.",
  requestTimeout: "The trace query took too long.",
  upstreamError: "The trace backend returned an error.",
  invalidResponse: "The trace backend returned invalid data.",
  invalidTraceId: "The trace ID is invalid.",
};
