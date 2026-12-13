import { Button, cn } from "@agw/components";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { ExecutionTraceContent } from "../execution-trace-types";
import { getTraceContentView, type TraceContentFormat } from "../trace-content-utils";

const previewLines = 4;

export function TraceContentValue({
  content,
  emptyLabel,
  format,
  modelContent,
  nullAsValue,
  missingLabel,
}: {
  content: ExecutionTraceContent;
  emptyLabel: string;
  format: TraceContentFormat;
  modelContent?: "instructions" | "messages";
  nullAsValue?: boolean;
  missingLabel?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [canExpand, setCanExpand] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const contentId = useId();
  const view = useMemo(
    () =>
      getTraceContentView(content, emptyLabel, { format, modelContent, nullAsValue, missingLabel }),
    [content, emptyLabel, format, modelContent, nullAsValue, missingLabel],
  );

  useLayoutEffect(() => {
    const element = contentRef.current;
    if (!element) return;

    const measure = () => {
      const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
      setCanExpand(element.scrollHeight > Math.ceil(previewLines * lineHeight));
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [view]);

  return (
    <div className="min-w-0 space-y-1.5">
      {view.truncated ? (
        <p className="text-xs text-amber-900 dark:text-amber-100">Content truncated</p>
      ) : null}
      {view.kind === "placeholder" ? (
        <p className="text-sm text-muted-foreground">{view.values[0]}</p>
      ) : (
        <div className={cn(view.kind === "json" && "rounded-md bg-muted/50 px-2.5 py-2")}>
          <div
            ref={contentRef}
            id={contentId}
            className={cn(
              "space-y-2 leading-5 whitespace-pre-wrap wrap-anywhere",
              view.kind === "json" ? "font-mono text-xs" : "font-sans text-sm",
            )}
            style={expanded ? undefined : { maxHeight: `${previewLines}lh`, overflow: "clip" }}
          >
            {view.values.map((value, index) => (
              <div key={index}>
                {view.values.length > 1 ? (
                  <div className="text-xs font-medium text-muted-foreground tabular-nums">
                    Message {index + 1}
                  </div>
                ) : null}
                {value}
              </div>
            ))}
          </div>
        </div>
      )}
      {view.kind !== "placeholder" && canExpand ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="-ml-1 h-7 px-1.5 text-xs text-muted-foreground has-[>svg]:px-1.5"
          aria-controls={contentId}
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
          {expanded ? "Hide full content" : "Expand full content"}
        </Button>
      ) : null}
    </div>
  );
}
