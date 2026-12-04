"use client";

import { apiGet, getApiErrorMessage } from "@agw/api";
import { useQuery, useQueryClient } from "@agw/components/query";
import { Badge, Button } from "@agw/components";
import { ArrowLeft, ChevronDown, ChevronRight, Copy, RotateCw } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useState } from "react";

import type {
  ExecutionTraceContent,
  ExecutionTraceDetail,
  ExecutionTraceNodeDetail,
  ExecutionTraceTreeNode,
} from "../execution-trace-types";
import { getTraceContentView } from "../trace-content-utils";
import {
  buildTraceTree,
  findTraceNode,
  formatSpanDuration,
  formatTraceDuration,
  formatTraceDateTime,
  getDefaultTraceNode,
  getTraceNodeAncestors,
  getTraceNodeDetailKey,
  getTraceReturnTo,
  getTraceStatusLabel,
  getTraceTargetLabel,
  type TraceTreeItem,
} from "../trace-utils";

export default function ExecutionTraceDetailPage() {
  return (
    <Suspense
      fallback={
        <p className="rounded-lg border border-stone bg-card p-6 text-sm text-dust" role="status">
          Loading execution trace…
        </p>
      }
    >
      <ExecutionTraceDetailContent />
    </Suspense>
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
  const [copied, setCopied] = useState(false);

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

  useEffect(() => {
    const selectedKey = requestedNodeKey;
    if (!selectedKey || !nodeDetailQuery.data) return;
    const input = nodeDetailQuery.data.modelResponses.find(
      (response) => response.inputKey === selectedKey,
    );
    const contentKey = input?.inputKey ?? selectedKey;
    window.requestAnimationFrame(() => {
      document.getElementById(`trace-content-${contentKey}`)?.scrollIntoView({ block: "nearest" });
    });
  }, [nodeDetailQuery.data, requestedNodeKey]);

  useEffect(
    () => () => {
      queryClient.removeQueries({ queryKey: ["execution-trace-node", turnId] });
    },
    [queryClient, turnId],
  );

  const selectNode = (node: ExecutionTraceTreeNode) => {
    setUnavailableNodeKey(null);
    setMobilePanel("details");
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
        <p className="rounded-lg border border-stone bg-card p-4 text-sm text-dust">
          This execution trace needs a Turn ID.
        </p>
      </div>
    );
  }

  if (detailQuery.isPending) {
    return (
      <div className="space-y-4">
        <TraceBackLink href={returnTo} />
        <p className="rounded-lg border border-stone bg-card p-6 text-sm text-dust" role="status">
          Loading execution trace…
        </p>
      </div>
    );
  }

  if (detailQuery.isError && !detail) {
    return (
      <div className="space-y-4">
        <TraceBackLink href={returnTo} />
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-5 text-sm text-rose-300">
          <p>Failed to load this execution trace: {getApiErrorMessage(detailQuery.error)}</p>
          <Button type="button" variant="outline" size="sm" className="mt-3" onClick={refreshTrace}>
            Retry
          </Button>
        </div>
      </div>
    );
  }

  if (!detail) {
    return (
      <p className="rounded-lg border border-stone bg-card p-6 text-sm text-dust" role="status">
        Loading execution trace…
      </p>
    );
  }

  const { summary } = detail;
  const statusVariant = summary.status === "failed" ? "destructive" : "secondary";
  const traceDataStateMessage = getTraceDataStateMessage(detail.traceDataState, detail.reason);

  return (
    <main className="w-full space-y-4">
      <header className="space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <TraceBackLink href={returnTo} compact />
            <h1 className="text-xl font-semibold text-light">Execution trace</h1>
            <p className="mt-1 font-mono text-xs text-dust break-all">
              Trace ID: {summary.traceId}
            </p>
            <p className="mt-1 font-mono text-xs text-dust break-all">Turn ID: {summary.turnId}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void copyTraceId(summary.traceId)}
            >
              <Copy />
              {copied ? "Copied" : "Copy trace ID"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={refreshTrace}
              disabled={detailQuery.isFetching || nodeDetailQuery.isFetching}
            >
              <RotateCw />
              Refresh
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
          <Badge variant={statusVariant}>{getTraceStatusLabel(summary.status)}</Badge>
          <span className="text-light">
            {getTraceTargetLabel(summary.targetType, summary.targetName, summary.targetId)}
          </span>
          <span className="text-dust">Start {formatTraceDateTime(summary.startedAtUtc)}</span>
          <span className="text-dust">End {formatTraceDateTime(summary.finishedAtUtc)}</span>
          <span className="text-dust">
            {formatTraceDuration(summary.startedAtUtc, summary.finishedAtUtc)}
          </span>
        </div>
      </header>

      {traceDataStateMessage ? (
        <div
          className={`rounded-lg border p-3 text-sm ${detail.traceDataState === "partial" ? "border-amber-400/40 bg-amber-400/10 text-amber-900 dark:text-amber-100" : "border-stone bg-card text-dust"}`}
          role="status"
        >
          <span className="font-medium">{traceDataStateMessage.title}</span>
          {traceDataStateMessage.reason ? <span> {traceDataStateMessage.reason}</span> : null}
        </div>
      ) : null}

      {detailQuery.isError ? (
        <div
          className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-sm text-rose-300"
          role="status"
        >
          The refresh failed. The last loaded trace summary remains available.
        </div>
      ) : null}

      {unavailableNodeKey ? (
        <div
          className="rounded-lg border border-amber-400/40 bg-amber-400/10 p-3 text-sm text-amber-100"
          role="status"
        >
          The selected node “{unavailableNodeKey}” is unavailable.
        </div>
      ) : null}

      {!selectedNode ? (
        <div className="rounded-xl border border-stone bg-card p-8 text-center text-sm text-dust">
          No execution steps or groups are available for this Turn.
        </div>
      ) : (
        <section className="overflow-hidden rounded-xl border border-stone bg-card">
          <div
            className="flex border-b border-stone p-2 lg:hidden"
            role="tablist"
            aria-label="Trace detail panels"
          >
            <button
              type="button"
              id="execution-trace-steps-tab"
              role="tab"
              aria-controls="execution-trace-steps-panel"
              aria-selected={mobilePanel === "steps"}
              className={`min-h-10 flex-1 cursor-pointer rounded-md px-3 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${mobilePanel === "steps" ? "bg-stone text-light" : "text-dust"}`}
              onClick={() => setMobilePanel("steps")}
            >
              Steps
            </button>
            <button
              type="button"
              id="execution-trace-details-tab"
              role="tab"
              aria-controls="execution-trace-details-panel"
              aria-selected={mobilePanel === "details"}
              className={`min-h-10 flex-1 cursor-pointer rounded-md px-3 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${mobilePanel === "details" ? "bg-stone text-light" : "text-dust"}`}
              onClick={() => setMobilePanel("details")}
            >
              Details
            </button>
          </div>

          <div className="grid min-h-[32rem] grid-cols-1 lg:grid-cols-[18rem_minmax(0,1fr)]">
            <aside
              className={`border-b border-stone lg:max-h-[calc(100vh-14rem)] lg:overflow-y-auto lg:border-r lg:border-b-0 ${mobilePanel === "steps" ? "block" : "hidden lg:block"}`}
              aria-label="Execution steps"
              id="execution-trace-steps-panel"
              role="tabpanel"
              aria-labelledby="execution-trace-steps-tab"
            >
              <div className="border-b border-stone px-4 py-3">
                <h2 className="text-sm font-semibold text-light">Steps</h2>
              </div>
              <ul className="list-none space-y-1 p-2" aria-label="Execution trace tree">
                {tree.map((item) => (
                  <TraceTreeNodeRow
                    key={item.node.key}
                    item={item}
                    expandedKeys={expandedKeys}
                    selectedKey={selectedNode?.key ?? null}
                    onToggle={toggleExpanded}
                    onSelect={selectNode}
                  />
                ))}
              </ul>
            </aside>

            <div
              className={mobilePanel === "details" ? "block" : "hidden lg:block"}
              id="execution-trace-details-panel"
              role="tabpanel"
              aria-labelledby="execution-trace-details-tab"
            >
              <div className="max-h-[calc(100vh-13rem)] min-h-[20rem] overflow-y-auto p-4 sm:p-5 lg:max-h-[calc(100vh-14rem)]">
                <TraceNodeDetails
                  node={selectedNode}
                  nodeDetail={nodeDetailQuery.data}
                  selectedNodeKey={selectedNode.key}
                  isLoading={Boolean(selectedDetailKey && nodeDetailQuery.isPending)}
                  isError={nodeDetailQuery.isError}
                  errorMessage={
                    nodeDetailQuery.error ? getApiErrorMessage(nodeDetailQuery.error) : ""
                  }
                  onRetry={refreshTrace}
                  onBackToSteps={() => setMobilePanel("steps")}
                />
              </div>
            </div>
          </div>
        </section>
      )}
    </main>
  );
}

function TraceTreeNodeRow({
  item,
  expandedKeys,
  selectedKey,
  onToggle,
  onSelect,
}: {
  item: TraceTreeItem;
  expandedKeys: Set<string>;
  selectedKey: string | null;
  onToggle: (key: string) => void;
  onSelect: (node: ExecutionTraceTreeNode) => void;
}) {
  const { node, children } = item;
  const hasChildren = children.length > 0;
  const isExpanded = expandedKeys.has(node.key);
  const selected = selectedKey === node.key;

  return (
    <li className="min-w-0">
      <div className="flex min-w-0 items-center gap-1">
        {hasChildren ? (
          <button
            type="button"
            aria-label={`${isExpanded ? "Collapse" : "Expand"} ${node.label}`}
            aria-expanded={isExpanded}
            className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-dust hover:bg-stone/70 hover:text-light focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => onToggle(node.key)}
          >
            {isExpanded ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
          </button>
        ) : (
          <span className="size-8 shrink-0" aria-hidden="true" />
        )}
        <button
          type="button"
          aria-current={selected ? "true" : undefined}
          aria-label={`Select ${node.label}`}
          className={`min-h-9 min-w-0 flex-1 cursor-pointer rounded-md px-2 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${selected ? "bg-stone text-light ring-1 ring-border" : "text-dust hover:bg-stone/50 hover:text-light"}`}
          onClick={() => onSelect(node)}
        >
          <span className="block truncate">{node.label}</span>
          {node.status ? (
            <span className="block truncate text-xs opacity-80">{node.status}</span>
          ) : null}
        </button>
      </div>
      {hasChildren && isExpanded ? (
        <ul className="ml-4 list-none space-y-1 border-l border-stone pl-2" role="group">
          {children.map((child) => (
            <TraceTreeNodeRow
              key={child.node.key}
              item={child}
              expandedKeys={expandedKeys}
              selectedKey={selectedKey}
              onToggle={onToggle}
              onSelect={onSelect}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function TraceNodeDetails({
  node,
  nodeDetail,
  selectedNodeKey,
  isLoading,
  isError,
  errorMessage,
  onRetry,
  onBackToSteps,
}: {
  node: ExecutionTraceTreeNode;
  nodeDetail?: ExecutionTraceNodeDetail;
  selectedNodeKey: string;
  isLoading: boolean;
  isError: boolean;
  errorMessage: string;
  onRetry: () => void;
  onBackToSteps: () => void;
}) {
  const displayNode = nodeDetail?.node ?? node;

  return (
    <article className="space-y-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="break-words text-base font-semibold text-light">{displayNode.label}</h2>
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-dust">
            {displayNode.startedAtUtc ? (
              <span>{formatTraceDateTime(displayNode.startedAtUtc)}</span>
            ) : null}
            {displayNode.durationMs !== null && displayNode.durationMs !== undefined ? (
              <span>{formatSpanDuration(displayNode.durationMs)}</span>
            ) : null}
            {displayNode.status ? <span>{displayNode.status}</span> : null}
          </div>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0 lg:hidden"
          onClick={onBackToSteps}
        >
          <ArrowLeft />
          Steps
        </Button>
      </div>

      {isLoading ? (
        <p className="text-sm text-dust" role="status">
          Loading step details…
        </p>
      ) : null}
      {isError ? (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-sm text-rose-300">
          <p>Selected node details are unavailable: {errorMessage}</p>
          <Button type="button" variant="outline" size="sm" className="mt-2" onClick={onRetry}>
            Refresh trace and retry
          </Button>
        </div>
      ) : null}
      {nodeDetail ? (
        <NodeContent nodeDetail={nodeDetail} selectedNodeKey={selectedNodeKey} />
      ) : null}
      {!isLoading && !isError && !nodeDetail ? (
        <p className="rounded-lg border border-stone bg-background p-4 text-sm text-dust">
          No content details are available for this group.
        </p>
      ) : null}
    </article>
  );
}

function NodeContent({
  nodeDetail,
  selectedNodeKey,
}: {
  nodeDetail: ExecutionTraceNodeDetail;
  selectedNodeKey: string;
}) {
  const hasContent = nodeDetail.modelResponses.length > 0 || nodeDetail.toolCalls.length > 0;

  return (
    <div className="space-y-5">
      {nodeDetail.truncated ? (
        <p className="rounded-md border border-amber-400/40 bg-amber-400/10 p-3 text-xs text-amber-100">
          Some trace content was truncated to fit the response limit.
        </p>
      ) : null}

      {nodeDetail.modelResponses.map((response, index) => (
        <section key={response.key} className="space-y-3 rounded-lg border border-stone p-3 sm:p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold text-light">Model call {index + 1}</h3>
            {response.model ? (
              <span className="font-mono text-xs text-dust">{response.model}</span>
            ) : null}
          </div>
          {response.input.source === "forwarded" ? (
            <p className="text-xs text-dust">Input forwarded to provider</p>
          ) : null}
          <div id={`trace-content-${response.inputKey}`} className="space-y-3">
            <section className="space-y-2">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-light">
                Model input
              </h4>
              <div className="space-y-3 rounded-md bg-background p-3">
                <div>
                  <h5 className="mb-1 text-xs font-medium text-dust">
                    System prompt · instructions
                  </h5>
                  <TraceContentValue
                    content={response.input.systemInstructions}
                    emptyLabel="No messages"
                    forceOpen={selectedNodeKey === response.inputKey}
                  />
                </div>
                <div>
                  <h5 className="mb-1 text-xs font-medium text-dust">
                    System prompt · system messages
                  </h5>
                  <TraceContentValue
                    content={response.input.systemMessages}
                    emptyLabel="No messages"
                    missingLabel={
                      response.input.source === "unparsed"
                        ? "Recorded messages could not be read"
                        : undefined
                    }
                    messageArray
                    forceOpen={selectedNodeKey === response.inputKey}
                  />
                </div>
                <div>
                  <h5 className="mb-1 text-xs font-medium text-dust">User prompt</h5>
                  <TraceContentValue
                    content={response.input.userMessages}
                    emptyLabel="No messages"
                    missingLabel={
                      response.input.source === "unparsed"
                        ? "Recorded messages could not be read"
                        : undefined
                    }
                    messageArray
                    forceOpen={selectedNodeKey === response.inputKey}
                  />
                </div>
              </div>
            </section>
          </div>
          <section id={`trace-content-${response.key}`} className="space-y-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-light">
              Model response
            </h4>
            <div className="rounded-md bg-background p-3">
              <TraceContentValue
                content={response.response}
                emptyLabel="No text response"
                messageArray
                forceOpen={selectedNodeKey === response.key}
              />
            </div>
          </section>
        </section>
      ))}

      {nodeDetail.toolCalls.length > 0 ? (
        <section className="space-y-3">
          <h3 className="text-sm font-semibold text-light">
            Tool calls ({nodeDetail.toolCalls.length})
          </h3>
          {nodeDetail.toolCalls.map((toolCall) => {
            const noResponseMessage =
              toolCall.outcome === "no_result"
                ? "No response reported"
                : toolCall.status.toLowerCase() === "failed"
                  ? "No response recorded"
                  : "Not recorded";

            return (
              <section
                key={toolCall.key}
                id={`trace-content-${toolCall.key}`}
                className="space-y-3 rounded-lg border border-stone p-3 sm:p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h4 className="break-all text-sm font-semibold text-light">{toolCall.name}</h4>
                    {toolCall.callId ? (
                      <p className="mt-1 break-all font-mono text-xs text-dust">
                        Call ID: {toolCall.callId}
                      </p>
                    ) : null}
                  </div>
                  <Badge
                    variant={
                      toolCall.status.toLowerCase() === "failed" ? "destructive" : "secondary"
                    }
                  >
                    {toolCall.status}
                  </Badge>
                </div>
                <div className="flex flex-wrap gap-x-3 text-xs text-dust">
                  {toolCall.durationMs !== null && toolCall.durationMs !== undefined ? (
                    <span>{formatSpanDuration(toolCall.durationMs)}</span>
                  ) : null}
                  {toolCall.errorCode ? <span>Error code: {toolCall.errorCode}</span> : null}
                </div>
                {toolCall.errorDescription ? (
                  <p className="whitespace-pre-wrap break-words text-sm text-rose-300">
                    {toolCall.errorDescription}
                  </p>
                ) : null}
                <div className="grid gap-3 xl:grid-cols-2">
                  <div>
                    <h5 className="mb-1 text-xs font-medium text-dust">Arguments</h5>
                    <div className="rounded-md bg-background p-3">
                      <TraceContentValue
                        content={toolCall.arguments}
                        emptyLabel="Content not recorded"
                        nullAsValue
                        forceOpen={selectedNodeKey === toolCall.key}
                      />
                    </div>
                  </div>
                  <div>
                    <h5 className="mb-1 text-xs font-medium text-dust">Response</h5>
                    <div className="rounded-md bg-background p-3">
                      <TraceContentValue
                        content={
                          toolCall.outcome === "no_result"
                            ? { ...toolCall.response, recorded: false }
                            : toolCall.response
                        }
                        emptyLabel={noResponseMessage}
                        missingLabel={noResponseMessage}
                        nullAsValue
                        forceOpen={selectedNodeKey === toolCall.key}
                      />
                    </div>
                  </div>
                </div>
              </section>
            );
          })}
        </section>
      ) : null}

      {!hasContent ? (
        <p className="rounded-lg border border-stone bg-background p-4 text-sm text-dust">
          No model or tool content was recorded for this step.
        </p>
      ) : null}
    </div>
  );
}

function TraceContentValue({
  content,
  emptyLabel,
  nullAsValue = false,
  messageArray = false,
  missingLabel,
  forceOpen = false,
}: {
  content: ExecutionTraceContent;
  emptyLabel: string;
  nullAsValue?: boolean;
  messageArray?: boolean;
  missingLabel?: string;
  forceOpen?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const view = getTraceContentView(content, emptyLabel, nullAsValue, messageArray, missingLabel);
  const long = view.values.some((value) => value.length > 800);
  const previewIndex = view.values.findIndex((value) => value.length > 800);
  const previewValue = view.values[previewIndex] ?? "";

  useEffect(() => {
    if (forceOpen && long) setExpanded(true);
  }, [forceOpen, long]);
  const values = (
    <div className="space-y-2">
      {view.values.map((value, index) => (
        <div key={`${index}-${value.slice(0, 24)}`}>
          {view.values.length > 1 ? (
            <div className="mb-1 text-[11px] font-medium text-dust">Message {index + 1}</div>
          ) : null}
          <pre className="agw-scrollbar max-h-[32rem] overflow-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-light">
            {value}
          </pre>
        </div>
      ))}
    </div>
  );

  return (
    <div className="space-y-2">
      {view.truncated ? <p className="text-xs text-amber-200">Content truncated</p> : null}
      {long ? (
        <>
          <pre className="line-clamp-6 whitespace-pre-wrap break-words text-xs leading-relaxed text-light">
            {view.values.length > 1 ? `Message ${previewIndex + 1}\n` : null}
            {previewValue.slice(0, 480)}…
          </pre>
          <details open={expanded} onToggle={(event) => setExpanded(event.currentTarget.open)}>
            <summary className="min-h-8 cursor-pointer text-xs text-dust underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              {expanded ? "Hide full content" : "Expand full content"}
            </summary>
            <div className="pt-2">{values}</div>
          </details>
        </>
      ) : (
        values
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
      className={compact ? "-ml-2 mb-1" : undefined}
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
