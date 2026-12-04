"use client";

import { useQuery } from "@agw/components/query";
import { apiGet, getApiErrorMessage } from "@agw/api";
import { Badge, Button, DateTimePicker, Input, Label, SearchableSelect } from "@agw/components";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@agw/components";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@agw/components";
import { Tooltip, TooltipContent, TooltipTrigger } from "@agw/components";
import { ChevronLeft, ChevronRight, ExternalLink, RotateCcw, Search } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
} from "react";

import type { ExecutionTraceSummary, PagedExecutionTraceResult } from "../execution-trace-types";
import type { TraceListFilters } from "../trace-utils";
import {
  buildExecutionTraceQuery,
  buildTraceDetailHref,
  buildTraceListHref,
  DEFAULT_TRACE_PAGE_SIZE,
  EMPTY_TRACE_FILTERS,
  formatTraceDuration,
  formatTraceDateTime,
  getPaginationMeta,
  getTraceReturnTo,
  getTraceStatusLabel,
  getTraceTargetLabel,
  parseTraceListState,
  shortenTraceId,
} from "../trace-utils";

const RETURN_CONTEXT_KEY = "agw.execution-traces.return-context";

type ReturnContext = {
  returnTo: string;
  scrollTop: number;
  scrollTarget: "window" | "desktop";
  focusId: string;
};

type ExecutionTraceListProps = {
  variant?: "page" | "dashboard";
};

export function ExecutionTraceList({ variant = "page" }: ExecutionTraceListProps) {
  return (
    <Suspense
      fallback={
        <div className="rounded-xl border border-stone bg-card p-6 text-sm text-dust" role="status">
          Loading execution traces…
        </div>
      }
    >
      <ExecutionTraceListContent variant={variant} />
    </Suspense>
  );
}

function ExecutionTraceListContent({ variant = "page" }: ExecutionTraceListProps) {
  const isDashboard = variant === "dashboard";
  const router = useRouter();
  const searchParams = useSearchParams();
  const search = searchParams.toString();
  const route = isDashboard ? "/dashboard" : "/traces";
  const listState = useMemo(() => parseTraceListState(search), [search]);
  const [draftFilters, setDraftFilters] = useState(listState.filters);
  const focusRestoreAttempted = useRef(false);
  const query = useMemo(() => buildExecutionTraceQuery(listState), [listState]);

  const projectsQuery = useQuery({
    queryKey: ["projects"],
    queryFn: ({ signal }) => apiGet("/api/projects", { signal }),
    enabled: !isDashboard,
  });
  const projectSelection = draftFilters.projectId || "all";
  const projectOptions = useMemo(() => {
    const options = [
      { value: "all", title: "All projects" },
      ...(projectsQuery.data ?? []).map((project) => ({ value: project.id, title: project.name })),
    ];
    if (!options.some((option) => option.value === projectSelection)) {
      options.push({ value: projectSelection, title: projectSelection });
    }
    return options;
  }, [projectSelection, projectsQuery.data]);

  const tracesQuery = useQuery({
    queryKey: ["execution-traces", query],
    queryFn: async ({ signal }) =>
      (await apiGet("/api/execution-traces", {
        params: { query },
        signal,
      })) as PagedExecutionTraceResult,
  });

  const traces = tracesQuery.data?.items ?? [];
  const total = Number(tracesQuery.data?.total ?? 0);
  const pagination = getPaginationMeta(total, listState.pageIndex, DEFAULT_TRACE_PAGE_SIZE);

  useEffect(() => {
    setDraftFilters(listState.filters);
  }, [listState.filters]);

  useEffect(() => {
    if (!tracesQuery.data || listState.pageIndex <= pagination.totalPages) return;
    updateState({ ...listState, pageIndex: pagination.totalPages });
  }, [listState, pagination.totalPages, tracesQuery.data]);

  useEffect(() => {
    if (focusRestoreAttempted.current || !tracesQuery.data || typeof window === "undefined") return;

    const value = window.sessionStorage.getItem(RETURN_CONTEXT_KEY);
    if (!value) return;

    let context: ReturnContext;
    try {
      context = JSON.parse(value) as ReturnContext;
    } catch {
      window.sessionStorage.removeItem(RETURN_CONTEXT_KEY);
      return;
    }

    const currentLocation = getTraceReturnTo(
      `${window.location.pathname}${window.location.search}`,
    );
    if (context.returnTo !== currentLocation) {
      window.sessionStorage.removeItem(RETURN_CONTEXT_KEY);
      return;
    }

    focusRestoreAttempted.current = true;
    window.sessionStorage.removeItem(RETURN_CONTEXT_KEY);
    restoreListScroll(context);
    window.requestAnimationFrame(() => {
      document.getElementById(context.focusId)?.focus({ preventScroll: true });
    });
  }, [tracesQuery.data]);

  const updateState = (nextState: typeof listState) => {
    router.replace(buildTraceListHref(route, nextState), { scroll: false });
  };

  const submitFilters = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    updateState({
      filters: { ...draftFilters },
      pageIndex: 1,
    });
  };

  const resetFilters = () => {
    setDraftFilters({ ...EMPTY_TRACE_FILTERS });
    updateState({
      filters: { ...EMPTY_TRACE_FILTERS },
      pageIndex: 1,
    });
  };

  const rememberReturnContext = (trace: ExecutionTraceSummary) => (event: MouseEvent) => {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      typeof window === "undefined"
    ) {
      return;
    }

    const returnTo = buildTraceListHref(route, listState);
    window.sessionStorage.setItem(
      RETURN_CONTEXT_KEY,
      JSON.stringify({
        returnTo,
        ...captureListScroll(),
        focusId: `execution-trace-link-${trace.turnId}`,
      } satisfies ReturnContext),
    );
  };

  return (
    <section className="overflow-hidden rounded-xl border border-stone bg-card">
      <div className="flex flex-col gap-3 border-b border-stone p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5">
        {isDashboard ? (
          <h2 className="text-base font-semibold text-light">Execution traces</h2>
        ) : (
          <h1 className="text-xl font-semibold text-light">Execution traces</h1>
        )}
        {isDashboard ? (
          <Button variant="outline" size="sm" asChild>
            <Link href="/traces">
              View all
              <ExternalLink />
            </Link>
          </Button>
        ) : null}
      </div>

      {!isDashboard ? (
        <form className="space-y-4 border-b border-stone p-4 sm:p-5" onSubmit={submitFilters}>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <SearchableSelect
              id="execution-trace-project-id"
              label="Project"
              value={projectSelection}
              options={projectOptions}
              placeholder="All projects"
              searchPlaceholder="Search projects"
              clearable={false}
              isLoading={projectsQuery.isPending}
              errorMessage={projectsQuery.isError ? "Failed to load projects" : null}
              onValueChange={(projectId) =>
                setDraftFilters((current) => ({
                  ...current,
                  projectId: projectId === "all" ? "" : projectId,
                }))
              }
            />
            <div className="space-y-1.5">
              <Label htmlFor="execution-trace-conversation-id">Conversation ID</Label>
              <Input
                id="execution-trace-conversation-id"
                value={draftFilters.conversationId}
                onChange={(event) =>
                  setDraftFilters((current) => ({ ...current, conversationId: event.target.value }))
                }
                placeholder="Conversation UUID"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="execution-trace-target-type">Target type</Label>
              <Select
                value={draftFilters.targetType}
                onValueChange={(targetType: TraceListFilters["targetType"]) =>
                  setDraftFilters((current) => ({ ...current, targetType }))
                }
              >
                <SelectTrigger id="execution-trace-target-type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All target types</SelectItem>
                  <SelectItem value="agent">Agent</SelectItem>
                  <SelectItem value="agentflow">Agentflow</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {draftFilters.targetType === "agentflow" ? (
              <div className="space-y-1.5">
                <Label htmlFor="execution-trace-agentflow-id">Agentflow ID</Label>
                <Input
                  id="execution-trace-agentflow-id"
                  value={draftFilters.agentflowId}
                  onChange={(event) =>
                    setDraftFilters((current) => ({ ...current, agentflowId: event.target.value }))
                  }
                  placeholder="Agentflow UUID"
                />
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="execution-trace-from-date">From</Label>
              <DateTimePicker
                id="execution-trace-from"
                clearable
                placeholder="Choose start time"
                value={draftFilters.fromUtc}
                onChange={(fromUtc) => setDraftFilters((current) => ({ ...current, fromUtc }))}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="execution-trace-to-date">To</Label>
              <DateTimePicker
                id="execution-trace-to"
                clearable
                placeholder="Choose end time"
                value={draftFilters.toUtc}
                onChange={(toUtc) => setDraftFilters((current) => ({ ...current, toUtc }))}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm">
              <Search />
              Search
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={resetFilters}>
              <RotateCcw />
              Reset
            </Button>
            {tracesQuery.isFetching && !tracesQuery.isPending ? (
              <span className="text-xs text-dust" role="status">
                Refreshing results…
              </span>
            ) : null}
            <span className="text-xs text-dust">Date filters use your local time.</span>
          </div>
        </form>
      ) : null}

      <div className="overflow-x-auto">
        <Table>
          <TableHeader className="bg-stone/40">
            <TableRow>
              <TableHead className="min-w-40">Trace ID</TableHead>
              <TableHead className="min-w-48">Target</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="min-w-48">Start time (local)</TableHead>
              <TableHead className="min-w-48">End time (local)</TableHead>
              <TableHead className="min-w-24 text-right">Duration</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tracesQuery.isPending ? (
              <TableRow>
                <TableCell colSpan={6} className="h-28 text-center text-dust">
                  Loading execution traces…
                </TableCell>
              </TableRow>
            ) : tracesQuery.isError ? (
              <TableRow>
                <TableCell colSpan={6} className="h-28 text-center text-rose-300">
                  <div className="space-y-2">
                    <p>Failed to load execution traces: {getApiErrorMessage(tracesQuery.error)}</p>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => tracesQuery.refetch()}
                    >
                      Retry
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ) : traces.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="h-28 text-center text-dust">
                  <div className="space-y-2">
                    <p>No execution traces match these filters.</p>
                    {!isDashboard ? (
                      <Button type="button" variant="outline" size="sm" onClick={resetFilters}>
                        Clear filters
                      </Button>
                    ) : null}
                  </div>
                </TableCell>
              </TableRow>
            ) : (
              traces.map((trace) => {
                const statusVariant =
                  trace.status === "failed"
                    ? "destructive"
                    : trace.status === "completed"
                      ? "default"
                      : "secondary";
                const returnTo = buildTraceListHref(route, listState);
                const href = buildTraceDetailHref(trace.turnId, returnTo);

                return (
                  <TableRow key={trace.turnId} className="align-top">
                    <TableCell>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Link
                            id={`execution-trace-link-${trace.turnId}`}
                            href={href}
                            aria-label={`Open execution trace ${trace.traceId}`}
                            className="inline-flex items-center gap-1 font-mono text-xs text-light underline decoration-border underline-offset-4 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                            onClick={rememberReturnContext(trace)}
                          >
                            {shortenTraceId(trace.traceId)}
                            <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
                          </Link>
                        </TooltipTrigger>
                        <TooltipContent side="top" className="font-mono text-xs">
                          {trace.traceId}
                        </TooltipContent>
                      </Tooltip>
                    </TableCell>
                    <TableCell>
                      <div className="font-medium text-light">
                        {getTraceTargetLabel(trace.targetType, trace.targetName, trace.targetId)}
                      </div>
                      {trace.targetName ? (
                        <div className="mt-0.5 font-mono text-xs text-dust">{trace.targetId}</div>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <Badge variant={statusVariant}>{getTraceStatusLabel(trace.status)}</Badge>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs text-dust">
                      {formatTraceDateTime(trace.startedAtUtc)}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs text-dust">
                      {formatTraceDateTime(trace.finishedAtUtc)}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-right font-mono text-xs">
                      {formatTraceDuration(trace.startedAtUtc, trace.finishedAtUtc)}
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>

      {!isDashboard ? (
        <div className="flex flex-col gap-3 border-t border-stone px-4 py-3 text-sm text-dust sm:flex-row sm:items-center sm:justify-between">
          <span>
            Showing {pagination.start}–{pagination.end} of {total.toLocaleString()}
          </span>
          <div className="flex flex-wrap items-center gap-3">
            <span>
              Page {pagination.pageIndex} of {pagination.totalPages}
            </span>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                aria-label="Previous page"
                disabled={!pagination.canGoPrevious || tracesQuery.isFetching}
                onClick={() =>
                  updateState({ ...listState, pageIndex: Math.max(1, pagination.pageIndex - 1) })
                }
              >
                <ChevronLeft />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                aria-label="Next page"
                disabled={!pagination.canGoNext || tracesQuery.isFetching}
                onClick={() => updateState({ ...listState, pageIndex: pagination.pageIndex + 1 })}
              >
                <ChevronRight />
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function captureListScroll(): Pick<ReturnContext, "scrollTop" | "scrollTarget"> {
  const desktopScrollContainer = document.querySelector<HTMLElement>(".agw-settings-main");
  return desktopScrollContainer
    ? { scrollTop: desktopScrollContainer.scrollTop, scrollTarget: "desktop" }
    : { scrollTop: window.scrollY, scrollTarget: "window" };
}

function restoreListScroll(context: ReturnContext): void {
  if (context.scrollTarget === "desktop") {
    const desktopScrollContainer = document.querySelector<HTMLElement>(".agw-settings-main");
    if (desktopScrollContainer) desktopScrollContainer.scrollTop = context.scrollTop;
    return;
  }

  window.scrollTo({ top: context.scrollTop, behavior: "auto" });
}
