import {
  Badge,
  Button,
  cn,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@agw/components";
import { ChevronRight } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import type {
  ExecutionTraceModelResponse,
  ExecutionTraceNodeDetail,
  ExecutionTraceToolCall,
  ExecutionTraceTreeNode,
} from "../execution-trace-types";
import type { TraceContentFormat } from "../trace-content-utils";
import { formatSpanDuration, formatTraceCallLabel, formatTraceDateTime } from "../trace-utils";
import { TraceContentValue } from "./trace-content-value";

export function TraceNodeDetails({
  node,
  detailNode,
  nodeDetail,
  nodeOrder,
  callNumbers,
  selectionRequest,
  mobilePanel,
  isLoading,
  errorMessage,
  onRetry,
}: {
  node: ExecutionTraceTreeNode;
  detailNode?: ExecutionTraceTreeNode;
  nodeDetail?: ExecutionTraceNodeDetail;
  nodeOrder: ReadonlyMap<string, number>;
  callNumbers: ReadonlyMap<string, number>;
  selectionRequest: number;
  mobilePanel: "steps" | "details";
  isLoading: boolean;
  errorMessage?: string;
  onRetry: () => void;
}) {
  const [format, setFormat] = useState<TraceContentFormat>("text");
  const viewportRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollPaddingRef = useRef<HTMLDivElement>(null);
  const displayNode = nodeDetail?.node ?? detailNode ?? node;
  const modelCall = nodeDetail?.modelResponses.find(
    (response) => response.key === node.key || response.inputKey === node.key,
  );
  const callNumber = callNumbers.get(node.key);
  const tool = nodeDetail?.toolCalls.find((call) => call.key === node.key);
  const duration =
    tool?.durationMs ?? (node.kind === "tool" ? node.durationMs : displayNode.durationMs);
  const modelPart = node.kind === "model-input" ? "Input" : "Response";
  const selectionLabel = node.key === displayNode.key ? null : node.label;
  const hasContent =
    nodeDetail && (nodeDetail.modelResponses.length || nodeDetail.toolCalls.length);
  const durationLabel = displayNode.kind === "step" ? "Step duration " : "Duration ";

  useLayoutEffect(() => {
    let observer: ResizeObserver | undefined;
    const frame = window.requestAnimationFrame(() => {
      const viewport = viewportRef.current;
      const body = bodyRef.current;
      const padding = scrollPaddingRef.current;
      if (!viewport || !body || !padding || !viewport.clientHeight) return;

      padding.style.height = "";
      const target = document.getElementById(`trace-content-${node.key}`);
      if (!target || !body.contains(target)) {
        viewport.scrollTop = 0;
        return;
      }

      const updatePadding = () => {
        const offset = Math.round(
          target.getBoundingClientRect().top - body.getBoundingClientRect().top,
        );
        // 为靠近末尾的内容留出空间，使它也能与标题栏对齐。
        // Give content near the end enough space to align with the header.
        padding.style.height = `${Math.max(0, offset + viewport.clientHeight - body.offsetHeight)}px`;
        return offset;
      };
      viewport.scrollTop = updatePadding();
      observer = new ResizeObserver(updatePadding);
      observer.observe(body);
      observer.observe(viewport);
    });
    return () => {
      window.cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [format, mobilePanel, node.key, nodeDetail, selectionRequest]);

  return (
    <>
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border bg-card px-4 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-sm">
          <h2 className="font-semibold wrap-anywhere">{displayNode.label}</h2>
          {callNumber !== undefined ? (
            <>
              <ChevronRight
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <span className="tabular-nums">{formatTraceCallLabel(callNumber)}</span>
            </>
          ) : null}
          {selectionLabel ? (
            <>
              <ChevronRight
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <span
                className={cn("min-w-0 wrap-anywhere", node.kind === "tool" && "font-mono text-xs")}
              >
                {callNumber !== undefined ? modelPart : selectionLabel}
              </span>
            </>
          ) : null}
        </div>
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
          {modelCall?.model ? (
            <span className="font-mono wrap-anywhere">{modelCall.model}</span>
          ) : null}
          {duration != null ? (
            <span
              className="whitespace-nowrap"
              title={`${node.kind === "tool" ? node.label : displayNode.label} duration`}
            >
              {callNumber !== undefined ? durationLabel : null}
              {formatSpanDuration(duration)}
            </span>
          ) : null}
          {hasContent ? (
            <div
              role="group"
              aria-label="Content format"
              className="flex rounded-md bg-muted/65 p-0.5"
            >
              {(["text", "json"] as const).map((value) => (
                <Button
                  key={value}
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-pressed={format === value}
                  onClick={() => setFormat(value)}
                  className="h-6 rounded-sm px-2 text-xs aria-pressed:bg-background aria-pressed:text-foreground"
                >
                  {value === "text" ? "Text" : "JSON"}
                </Button>
              ))}
            </div>
          ) : null}
        </div>
      </header>

      <div
        ref={viewportRef}
        className="agw-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        role="region"
        aria-label="Trace content"
        tabIndex={0}
      >
        <div ref={bodyRef} className="min-w-0 px-4 pb-4">
          {displayNode.startedAtUtc || displayNode.status ? (
            <div className="flex flex-wrap gap-x-3 gap-y-1 border-b border-border py-2 text-xs text-muted-foreground tabular-nums">
              {displayNode.startedAtUtc ? (
                <span>{formatTraceDateTime(displayNode.startedAtUtc)}</span>
              ) : null}
              {displayNode.status ? <span>{displayNode.status}</span> : null}
            </div>
          ) : null}
          {isLoading ? (
            <p className="py-3 text-sm text-muted-foreground" role="status">
              Loading step details…
            </p>
          ) : null}
          {errorMessage !== undefined ? (
            <div className="mt-3 space-y-2 rounded-md bg-destructive/10 p-3 text-sm text-destructive">
              <p>Selected node details are unavailable: {errorMessage}</p>
              <Button type="button" variant="outline" size="sm" onClick={onRetry}>
                Refresh trace and retry
              </Button>
            </div>
          ) : null}
          {nodeDetail ? (
            <NodeContent
              nodeDetail={nodeDetail}
              nodeOrder={nodeOrder}
              callNumbers={callNumbers}
              format={format}
            />
          ) : null}
          {!isLoading && errorMessage === undefined && !nodeDetail ? (
            <p className="py-3 text-sm text-muted-foreground">
              No content details are available for this group.
            </p>
          ) : null}
        </div>
        <div ref={scrollPaddingRef} aria-hidden="true" />
      </div>
    </>
  );
}

function NodeContent({
  nodeDetail,
  nodeOrder,
  callNumbers,
  format,
}: {
  nodeDetail: ExecutionTraceNodeDetail;
  nodeOrder: ReadonlyMap<string, number>;
  callNumbers: ReadonlyMap<string, number>;
  format: TraceContentFormat;
}) {
  let lastCall = nodeDetail.modelResponses.reduce(
    (last, { inputKey, key }) =>
      Math.max(last, callNumbers.get(inputKey) ?? callNumbers.get(key) ?? 0),
    0,
  );
  const entries = [
    ...nodeDetail.modelResponses.map((response) => ({
      response,
      label: formatTraceCallLabel(
        callNumbers.get(response.inputKey) ?? callNumbers.get(response.key) ?? ++lastCall,
      ),
      order: nodeOrder.get(response.inputKey) ?? nodeOrder.get(response.key) ?? nodeOrder.size,
    })),
    ...nodeDetail.toolCalls.map((tool) => ({
      tool,
      order: nodeOrder.get(tool.key) ?? nodeOrder.size,
    })),
  ].sort((left, right) => left.order - right.order);

  return (
    <>
      {nodeDetail.truncated ? (
        <p className="mt-3 rounded-md bg-amber-400/10 p-2.5 text-xs text-amber-900 dark:text-amber-100">
          Some trace content was truncated to fit the response limit.
        </p>
      ) : null}
      <div className="divide-y divide-border [&>:not(:first-child)]:pt-[24px] [&>:not(:last-child)]:pb-[24px]">
        {entries.map((entry) =>
          "response" in entry ? (
            <ModelCallContent
              key={entry.response.key}
              call={entry.response}
              label={entry.label}
              format={format}
            />
          ) : (
            <ToolCallContent key={entry.tool.key} call={entry.tool} format={format} />
          ),
        )}
      </div>
      {entries.length === 0 ? (
        <p className="py-3 text-sm text-muted-foreground">
          No model or tool content was recorded for this step.
        </p>
      ) : null}
    </>
  );
}

function ModelCallContent({
  call,
  label,
  format,
}: {
  call: ExecutionTraceModelResponse;
  label: string;
  format: TraceContentFormat;
}) {
  const missingLabel =
    call.input.source === "unparsed" ? "Recorded messages could not be read" : undefined;

  return (
    <section className="min-w-0 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
        <h3 className="text-sm font-semibold tabular-nums">{label}</h3>
        {call.model ? (
          <span className="font-mono text-xs text-muted-foreground wrap-anywhere">
            {call.model}
          </span>
        ) : null}
      </div>

      <section id={`trace-content-${call.inputKey}`} className="space-y-2 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <h4 className="text-xs font-semibold text-muted-foreground">Model input</h4>
          {call.input.source === "forwarded" ? (
            <span className="text-xs text-muted-foreground">Input forwarded to provider</span>
          ) : null}
        </div>
        <Collapsible className="rounded-md bg-muted/40">
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="group w-full justify-start text-xs has-[>svg]:px-2.5"
            >
              <ChevronRight
                className="size-3.5 group-data-[state=open]:rotate-90"
                aria-hidden="true"
              />
              System prompt
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="space-y-3 px-3 pb-3">
            <div className="space-y-1">
              <h5 className="text-xs font-medium text-muted-foreground">Instructions</h5>
              <TraceContentValue
                content={call.input.systemInstructions}
                emptyLabel="No messages"
                format={format}
                modelContent="instructions"
              />
            </div>
            <div className="space-y-1">
              <h5 className="text-xs font-medium text-muted-foreground">System messages</h5>
              <TraceContentValue
                content={call.input.systemMessages}
                emptyLabel="No messages"
                missingLabel={missingLabel}
                format={format}
                modelContent="messages"
              />
            </div>
          </CollapsibleContent>
        </Collapsible>
        <div className="space-y-1">
          <h5 className="text-xs font-medium text-muted-foreground">User prompt</h5>
          <TraceContentValue
            content={call.input.userMessages}
            emptyLabel="No messages"
            missingLabel={missingLabel}
            format={format}
            modelContent="messages"
          />
        </div>
      </section>
      <section id={`trace-content-${call.key}`} className="space-y-1 pt-3">
        <h4 className="text-xs font-semibold text-muted-foreground">Model response</h4>
        <TraceContentValue
          content={call.response}
          emptyLabel="No text response"
          format={format}
          modelContent="messages"
        />
      </section>
    </section>
  );
}

function ToolCallContent({
  call,
  format,
}: {
  call: ExecutionTraceToolCall;
  format: TraceContentFormat;
}) {
  const failed = call.status.toLowerCase() === "failed";
  const noResult = call.outcome === "no_result";
  const noResponseMessage = noResult
    ? "No response reported"
    : failed
      ? "No response recorded"
      : "Not recorded";

  return (
    <section id={`trace-content-${call.key}`} className="min-w-0 space-y-2 py-3">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        <h3 className="min-w-0 font-mono text-sm font-semibold wrap-anywhere">{call.name}</h3>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
          {call.durationMs != null ? <span>{formatSpanDuration(call.durationMs)}</span> : null}
          <Badge variant={failed ? "destructive" : "secondary"}>
            {call.status === "no_result" ? "No result" : call.status}
          </Badge>
        </div>
      </div>
      {call.callId || call.errorCode ? (
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground wrap-anywhere">
          {call.callId ? <span className="font-mono">Call ID: {call.callId}</span> : null}
          {call.errorCode ? (
            <span className="text-destructive">Error code: {call.errorCode}</span>
          ) : null}
        </div>
      ) : null}
      {call.errorDescription ? (
        <p className="text-sm whitespace-pre-wrap text-destructive wrap-anywhere">
          {call.errorDescription}
        </p>
      ) : null}
      <div className="grid gap-3 xl:grid-cols-2">
        <div className="min-w-0 space-y-1">
          <h4 className="text-xs font-medium text-muted-foreground">Arguments</h4>
          <TraceContentValue
            content={call.arguments}
            emptyLabel="Content not recorded"
            format={format}
            nullAsValue
          />
        </div>
        <div className="min-w-0 space-y-1">
          <h4 className="text-xs font-medium text-muted-foreground">Response</h4>
          <TraceContentValue
            content={noResult ? { ...call.response, recorded: false } : call.response}
            emptyLabel={noResponseMessage}
            missingLabel={noResponseMessage}
            format={format}
            nullAsValue
          />
        </div>
      </div>
    </section>
  );
}
