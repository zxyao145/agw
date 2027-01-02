"use client";

import * as React from "react";
import { Activity, ArrowLeft, CircleAlert, Clock3, Plus, RotateCcw, Trash2 } from "lucide-react";
import { toast } from "sonner";

import {
  ApiError,
  apiGet,
  apiPost,
  getApiErrorMessage,
  type EventResponse,
  type EventSourceResponse,
  type EventSourceCreateRequest,
  type EventSourceUpdateRequest,
  type EventSubscriptionRequest,
  type EventSubscriptionResponse,
  type UnpublishedEventRecord,
} from "@agw/api";
import {
  Badge,
  Button,
  Input,
  Label,
  TablePagination,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  cn,
  formatLocalDateTime,
} from "@agw/components";
import { useMutation, useQuery, useQueryClient } from "@agw/components/query";
import { getManagedLabel, isUserManaged } from "../managed-record";
import {
  EVENT_PAGE_SIZE_OPTIONS,
  useEventListPage,
  type EventListPage,
} from "./use-event-list-page";
import { SourceDialog } from "../sources/source-dialog";
import { EVENT_SOURCE_KIND } from "../sources/source-name";
import {
  createSourceForm,
  InvalidSourceConfigurationError,
  sourceFormToCreateRequest,
  sourceFormToRequest,
  sourceToForm,
  type CreatedWebhook,
  type SourceFormOptions,
  type SourceFormState,
} from "../sources/source-form";
import { SubscriptionDialog } from "../subscriptions/subscription-dialog";
import {
  createSubscriptionForm,
  subscriptionFormToRequest,
  subscriptionToggleRequest,
  subscriptionToForm,
  type SubscriptionFormState,
} from "../subscriptions/subscription-form";

type EventFilterState = { type?: string; subject?: string; chainId?: string };

const listRowClass =
  "agw-event-row flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm";
const panelHeaderClass =
  "agw-event-panel-header flex shrink-0 flex-wrap items-center gap-2 border-b bg-muted/30 px-3 py-2";

const SUBSCRIPTION_CONFLICT_CODE = 4090033;

function eventStateLabel(value: number): string {
  return ["Pending", "Dispatched", "No match", "Hop limit exceeded"][value] ?? `State ${value}`;
}

function deliveryStateLabel(value: number): string {
  return (
    [
      "Pending",
      "Running",
      "Waiting for execution",
      "Succeeded",
      "Retry scheduled",
      "Held",
      "Parked",
      "Cancelled",
    ][value] ?? `State ${value}`
  );
}

function sourceKindLabel(value: number): string {
  return (
    ["Timer", "Webhook", "HTTP poll", "Extension provider", "Publisher"][value] ?? `Kind ${value}`
  );
}

function ManagedBadge({
  managedBy,
  managedKey,
}: {
  managedBy: string;
  managedKey?: string | null;
}) {
  const label = getManagedLabel(managedBy, managedKey);
  return label ? (
    <Badge variant="outline" className="max-w-full whitespace-normal wrap-anywhere">
      {label}
    </Badge>
  ) : null;
}

function getApiResultCode(error: unknown): number | undefined {
  if (!(error instanceof ApiError) || typeof error.body !== "object" || error.body === null)
    return undefined;
  const code = (error.body as Record<string, unknown>).code;
  return typeof code === "number" ? code : undefined;
}

export function EventsPage() {
  const queryClient = useQueryClient();
  const [tab, setTab] = React.useState("events");
  const [filters, setFilters] = React.useState<EventFilterState>({});
  const [draftFilters, setDraftFilters] = React.useState<EventFilterState>({});
  const [selectedEventId, setSelectedEventId] = React.useState<string | null>(null);
  const [showDetailsOnNarrowScreen, setShowDetailsOnNarrowScreen] = React.useState(false);
  const [sourceDialogOpen, setSourceDialogOpen] = React.useState(false);
  const [editingSource, setEditingSource] = React.useState<EventSourceResponse | null>(null);
  const [sourceForm, setSourceForm] = React.useState<SourceFormState>(() => createSourceForm());
  const [createdSource, setCreatedSource] = React.useState<CreatedWebhook | null>(null);
  const [subscriptionDialogOpen, setSubscriptionDialogOpen] = React.useState(false);
  const [editingSubscription, setEditingSubscription] =
    React.useState<EventSubscriptionResponse | null>(null);
  const [subscriptionForm, setSubscriptionForm] = React.useState<SubscriptionFormState>(() =>
    createSubscriptionForm(),
  );

  const eventsPage = useEventListPage({
    queryKey: ["events", "list", filters],
    enabled: tab === "events",
    fetchPage: ({ pageIndex, pageSize }) =>
      apiGet("/api/events/list", {
        params: {
          query: {
            Type: filters.type,
            Subject: filters.subject,
            ChainId: filters.chainId,
            PageIndex: pageIndex,
            PageSize: pageSize,
          },
        },
      }),
  });
  const eventQuery = useQuery({
    queryKey: ["events", "detail", selectedEventId],
    queryFn: () => apiGet("/api/events/get", { params: { query: { id: selectedEventId! } } }),
    placeholderData: () => eventsPage.items.find((event) => event.id === selectedEventId),
    enabled: Boolean(selectedEventId) && tab === "events",
  });
  const sourcesPage = useEventListPage({
    queryKey: ["events", "sources"],
    enabled: tab === "sources",
    fetchPage: (query) => apiGet("/api/events/sources/list", { params: { query } }),
  });
  const subscriptionsPage = useEventListPage({
    queryKey: ["events", "subscriptions"],
    enabled: tab === "subscriptions",
    fetchPage: (query) => apiGet("/api/events/subscriptions/list", { params: { query } }),
  });
  const deliveriesPage = useEventListPage({
    queryKey: ["events", "deliveries", selectedEventId],
    enabled: tab === "deliveries",
    fetchPage: (query) =>
      apiGet("/api/events/deliveries/list", {
        params: { query: { ...query, eventId: selectedEventId ?? undefined } },
      }),
  });
  const deliveryActionMutation = useMutation({
    mutationFn: ({ action, id }: { action: "retry" | "cancel"; id: string }) =>
      action === "retry"
        ? apiPost("/api/events/deliveries/retry", { body: { id } })
        : apiPost("/api/events/deliveries/cancel", { body: { id } }),
    onSuccess: async (result, variables) => {
      if (result?.accepted) {
        toast.success(
          variables.action === "retry" ? "Delivery retry queued" : "Delivery cancelled",
        );
      } else {
        toast.info("No delivery state changed");
      }
      await queryClient.invalidateQueries({ queryKey: ["events", "deliveries"] });
    },
    onError: (error) => toast.error(`Delivery action failed: ${getApiErrorMessage(error)}`),
  });
  const schedulesPage = useEventListPage({
    queryKey: ["events", "schedules"],
    enabled: tab === "schedules",
    fetchPage: (query) => apiGet("/api/events/schedules/list", { params: { query } }),
  });
  const unpublishedPage = useEventListPage({
    queryKey: ["events", "unpublished"],
    enabled: tab === "unpublished",
    fetchPage: (query) => apiGet("/api/events/unpublished/list", { params: { query } }),
  });

  const invalidateEvents = async () => {
    await queryClient.invalidateQueries({ queryKey: ["events"] });
  };

  const createSourceMutation = useMutation({
    mutationFn: (body: EventSourceCreateRequest) => apiPost("/api/events/sources/create", { body }),
    onSuccess: async (result) => {
      toast.success("Source created");
      if (result?.secret) setCreatedSource({ id: result.id, secret: result.secret });
      else setSourceDialogOpen(false);
      await invalidateEvents();
    },
    onError: (error) => toast.error(`Unable to create source: ${getApiErrorMessage(error)}`),
  });
  const updateSourceMutation = useMutation({
    mutationFn: (body: EventSourceUpdateRequest) => apiPost("/api/events/sources/update", { body }),
    onSuccess: async (result) => {
      toast.success(
        result?.secret ? `Source updated. Save this secret: ${result.secret}` : "Source updated",
      );
      setSourceDialogOpen(false);
      setEditingSource(null);
      await invalidateEvents();
    },
    onError: (error) => toast.error(`Unable to update source: ${getApiErrorMessage(error)}`),
  });
  const sourceActionMutation = useMutation({
    mutationFn: async ({
      action,
      source,
    }: {
      action: "delete" | "enable" | "rotate" | "test";
      source: EventSourceResponse;
    }) => {
      if (action === "delete")
        return apiPost("/api/events/sources/delete", {
          body: { id: source.id, version: source.version },
        });
      if (action === "enable")
        return apiPost("/api/events/sources/enable", {
          body: { id: source.id, version: source.version, enabled: !source.enabled },
        });
      if (action === "rotate")
        return apiPost("/api/events/sources/rotate-secret", {
          body: { id: source.id, version: source.version },
        });
      return apiPost("/api/events/sources/test", { body: { id: source.id } });
    },
    onSuccess: async (result, variables) => {
      if (
        variables.action === "test" &&
        typeof result === "object" &&
        result !== null &&
        "itemCount" in result
      )
        toast.success(`Source check returned ${result.itemCount} item(s)`);
      else if (
        variables.action === "rotate" &&
        typeof result === "object" &&
        result !== null &&
        "secret" in result
      )
        toast.success(`New source secret: ${result.secret ?? ""}`);
      else toast.success(variables.action === "delete" ? "Source deleted" : "Source updated");
      await invalidateEvents();
    },
    onError: (error) => toast.error(`Source action failed: ${getApiErrorMessage(error)}`),
  });
  const saveSubscriptionMutation = useMutation({
    mutationFn: (request: EventSubscriptionRequest) =>
      editingSubscription
        ? apiPost("/api/events/subscriptions/update", { body: request })
        : apiPost("/api/events/subscriptions/create", { body: request }),
    onSuccess: async () => {
      toast.success(editingSubscription ? "Subscription updated" : "Subscription created");
      setSubscriptionDialogOpen(false);
      setEditingSubscription(null);
      await invalidateEvents();
    },
    onError: (error) => toast.error(`Unable to save subscription: ${getApiErrorMessage(error)}`),
  });
  const subscriptionDeleteMutation = useMutation({
    mutationFn: (subscription: EventSubscriptionResponse) =>
      apiPost("/api/events/subscriptions/delete", {
        body: { id: subscription.id, version: subscription.version },
      }),
    onSuccess: async () => {
      toast.success("Subscription deleted");
      await invalidateEvents();
    },
    onError: (error) => toast.error(`Unable to delete subscription: ${getApiErrorMessage(error)}`),
  });
  const subscriptionToggleMutation = useMutation({
    mutationFn: (subscription: EventSubscriptionResponse) =>
      apiPost("/api/events/subscriptions/update", {
        body: subscriptionToggleRequest(subscription),
      }),
    onSuccess: async (_result, subscription) => {
      toast.success(subscription.enabled ? "Subscription disabled" : "Subscription enabled");
      await invalidateEvents();
    },
    onError: async (error) => {
      toast.error(`Unable to update subscription: ${getApiErrorMessage(error)}`);
      if (getApiResultCode(error) === SUBSCRIPTION_CONFLICT_CODE)
        await queryClient.invalidateQueries({ queryKey: ["events", "subscriptions"] });
    },
  });
  const republishMutation = useMutation({
    mutationFn: (record: UnpublishedEventRecord) =>
      apiPost("/api/events/unpublished/republish", {
        body: { topic: record.topic, entityId: record.entityId },
      }),
    onSuccess: async () => {
      toast.success("Republish requested");
      await queryClient.invalidateQueries({ queryKey: ["events", "unpublished"] });
    },
    onError: (error) => toast.error(`Unable to republish record: ${getApiErrorMessage(error)}`),
  });

  const detailEvent = selectedEventId ? eventQuery.data : eventsPage.items[0];

  const beginCreateSource = () => {
    setEditingSource(null);
    setCreatedSource(null);
    setSourceForm(createSourceForm());
    setSourceDialogOpen(true);
  };

  const beginEditSource = (source: EventSourceResponse) => {
    try {
      const form = sourceToForm(source);
      setEditingSource(source);
      setCreatedSource(null);
      setSourceForm(form);
      setSourceDialogOpen(true);
    } catch (error) {
      if (!(error instanceof InvalidSourceConfigurationError)) throw error;
      console.error("Invalid saved event source configuration", error);
      toast.error(`Source configuration is invalid: ${getApiErrorMessage(error)}`);
    }
  };

  const saveSource = (options: SourceFormOptions) => {
    try {
      if (editingSource) {
        updateSourceMutation.mutate({
          id: editingSource.id,
          version: editingSource.version,
          ...sourceFormToRequest(sourceForm, options),
        });
      } else {
        createSourceMutation.mutate(sourceFormToCreateRequest(sourceForm, options));
      }
    } catch (error) {
      toast.error(`Source configuration is invalid: ${getApiErrorMessage(error)}`);
    }
  };

  const beginCreateSubscription = () => {
    setEditingSubscription(null);
    setSubscriptionForm(createSubscriptionForm());
    setSubscriptionDialogOpen(true);
  };

  const openSubscription = (subscription: EventSubscriptionResponse) => {
    setEditingSubscription(subscription);
    setSubscriptionForm(subscriptionToForm(subscription));
    setSubscriptionDialogOpen(true);
  };

  const saveSubscription = () => {
    try {
      const request = subscriptionFormToRequest(subscriptionForm, editingSubscription);
      saveSubscriptionMutation.mutate(request);
    } catch (error) {
      toast.error(`Subscription configuration is invalid: ${getApiErrorMessage(error)}`);
    }
  };

  return (
    <section className="agw-events-page @container h-full w-full min-w-0 overflow-y-auto p-4 tabular-nums">
      <Tabs value={tab} onValueChange={setTab} className="flex h-full flex-col gap-3">
        <header className="agw-events-header flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2">
          <h1 className="flex items-center gap-2 text-base font-semibold">
            <Activity className="size-4" aria-hidden="true" />
            Events
          </h1>
          <TabsList className="order-last h-auto w-full flex-wrap justify-start @4xl:order-none @4xl:w-auto @max-2xl:[&>button]:flex-auto @max-2xl:[&>button]:px-2 @max-2xl:[&>button]:text-xs">
            <TabsTrigger value="events">Events</TabsTrigger>
            <TabsTrigger value="sources">Sources</TabsTrigger>
            <TabsTrigger value="subscriptions">Subscriptions</TabsTrigger>
            <TabsTrigger value="deliveries">Deliveries</TabsTrigger>
            <TabsTrigger value="schedules">Schedules</TabsTrigger>
            <TabsTrigger value="unpublished">Waiting records</TabsTrigger>
          </TabsList>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="ml-auto"
            onClick={() => void invalidateEvents()}
          >
            <RotateCcw className="size-4" aria-hidden="true" />
            Refresh
          </Button>
        </header>

        <TabsContent value="events" className="mt-0 flex min-h-0 flex-1 flex-col gap-3">
          <form
            className={cn(
              "grid shrink-0 grid-cols-2 items-end gap-2 @2xl:grid-cols-[repeat(3,minmax(0,1fr))_auto]",
              showDetailsOnNarrowScreen && "hidden @4xl:grid",
            )}
            onSubmit={(event) => {
              event.preventDefault();
              setFilters({ ...draftFilters });
              eventsPage.onPageIndexChange(1);
            }}
          >
            <div className="space-y-1">
              <Label className="text-xs" htmlFor="event-filter-type">
                Event type
              </Label>
              <Input
                id="event-filter-type"
                className="h-8 px-2.5"
                value={draftFilters.type ?? ""}
                onChange={(event) =>
                  setDraftFilters((current) => ({
                    ...current,
                    type: event.target.value || undefined,
                  }))
                }
                placeholder="agw.execution.completed"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs" htmlFor="event-filter-subject">
                Subject
              </Label>
              <Input
                id="event-filter-subject"
                className="h-8 px-2.5"
                value={draftFilters.subject ?? ""}
                onChange={(event) =>
                  setDraftFilters((current) => ({
                    ...current,
                    subject: event.target.value || undefined,
                  }))
                }
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs" htmlFor="event-filter-chain">
                Chain ID
              </Label>
              <Input
                id="event-filter-chain"
                className="h-8 px-2.5"
                value={draftFilters.chainId ?? ""}
                onChange={(event) =>
                  setDraftFilters((current) => ({
                    ...current,
                    chainId: event.target.value || undefined,
                  }))
                }
              />
            </div>
            <Button type="submit" size="sm">
              Apply filters
            </Button>
          </form>
          <div
            className={cn(
              "grid min-h-64 flex-1 grid-cols-1 grid-rows-1 items-start gap-3",
              (selectedEventId || detailEvent) &&
                "@4xl:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]",
            )}
          >
            <EventListPanel
              title="Event stream"
              description={eventsPage.total === 1 ? "1 event" : `${eventsPage.total} events`}
              page={eventsPage}
              loading="Loading events…"
              empty="No events match these filters."
              className={showDetailsOnNarrowScreen ? "hidden @4xl:flex" : undefined}
            >
              {eventsPage.items.map((event) => (
                <li className="agw-event-row" key={event.id}>
                  <Button
                    type="button"
                    variant="ghost"
                    aria-current={event.id === (selectedEventId ?? detailEvent?.id)}
                    className="flex h-auto w-full flex-col items-stretch gap-0.5 rounded-none px-3 py-2 text-left font-normal whitespace-normal wrap-anywhere hover:bg-muted/50 focus-visible:ring-inset @4xl:aria-[current=true]:bg-muted"
                    onClick={() => {
                      setSelectedEventId(event.id);
                      setShowDetailsOnNarrowScreen(true);
                    }}
                  >
                    <span className="flex items-center justify-between gap-2">
                      <span className="font-medium">{event.cloudEvent.type}</span>
                      <Badge
                        variant={
                          event.dispatchState === 1
                            ? "secondary"
                            : event.dispatchState === 3
                              ? "destructive"
                              : "outline"
                        }
                      >
                        {eventStateLabel(event.dispatchState)}
                      </Badge>
                    </span>
                    <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                      <span>{event.cloudEvent.subject ?? "No subject"}</span>
                      <span>{formatLocalDateTime(event.receivedAt)}</span>
                      <span>
                        {event.matchedCount === 1 ? "1 match" : `${event.matchedCount} matches`}
                      </span>
                    </span>
                    <span className="font-mono text-11 leading-3.5 text-muted-foreground">
                      Chain {event.chainId} · hop {event.hops}
                    </span>
                  </Button>
                </li>
              ))}
            </EventListPanel>
            {selectedEventId || detailEvent ? (
              <section
                aria-label="Event details"
                className={cn(
                  "agw-event-details max-h-full min-w-0 flex-col overflow-hidden rounded-lg border bg-card",
                  showDetailsOnNarrowScreen ? "flex" : "hidden @4xl:flex",
                )}
              >
                <header className={panelHeaderClass}>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="@4xl:hidden"
                    onClick={() => setShowDetailsOnNarrowScreen(false)}
                  >
                    <ArrowLeft aria-hidden="true" />
                    Back
                  </Button>
                  <h2 className="text-sm font-semibold">Event details</h2>
                  <span className="font-mono text-xs text-muted-foreground wrap-anywhere">
                    {selectedEventId ?? detailEvent?.id}
                  </span>
                </header>
                <div key={detailEvent?.id} className="min-h-0 overflow-y-auto p-3">
                  {selectedEventId && eventQuery.isPending ? (
                    <p className="text-sm text-muted-foreground" role="status">
                      Loading event…
                    </p>
                  ) : eventQuery.isError ? (
                    <p className="text-sm text-destructive" role="alert">
                      {getApiErrorMessage(eventQuery.error)}
                    </p>
                  ) : detailEvent ? (
                    <EventDetails
                      event={detailEvent}
                      onOpenChain={(chainId) => {
                        setDraftFilters((current) => ({ ...current, chainId }));
                        setFilters((current) => ({ ...current, chainId }));
                        eventsPage.onPageIndexChange(1);
                        setShowDetailsOnNarrowScreen(false);
                      }}
                    />
                  ) : (
                    <p className="text-sm text-muted-foreground">Event not found.</p>
                  )}
                </div>
              </section>
            ) : null}
          </div>
        </TabsContent>

        <TabsContent value="sources" className="mt-0 flex min-h-56 flex-col">
          <EventListPanel
            title="Sources"
            description="Bring external events into Agw."
            page={sourcesPage}
            loading="Loading sources…"
            empty="No event sources configured."
            actions={
              <Button size="sm" onClick={beginCreateSource}>
                <Plus className="size-4" />
                Add source
              </Button>
            }
          >
            {sourcesPage.items.map((source) => (
              <li key={source.id} className={listRowClass}>
                <div className="min-w-0 flex-1 basis-80 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{source.name}</span>
                    <Badge variant={source.enabled ? "secondary" : "outline"}>
                      {source.enabled ? "Enabled" : "Disabled"}
                    </Badge>
                    <Badge variant="outline">{sourceKindLabel(source.kind)}</Badge>
                    <ManagedBadge managedBy={source.managedBy} managedKey={source.managedKey} />
                  </div>
                  <div className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                    <span className="font-mono">{source.ceSource}</span>
                    <span>Event types: {source.eventTypes.join(", ")}</span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {source.lastRunAt
                      ? `Last run ${formatLocalDateTime(source.lastRunAt)}`
                      : "No runs yet"}
                    {source.nextRunAt ? ` · Next ${formatLocalDateTime(source.nextRunAt)}` : ""}
                  </p>
                  {source.lastDiscardedType ? (
                    <p className="text-xs text-muted-foreground">
                      Last discarded: {source.lastDiscardedType}
                      {source.lastDiscardedAt
                        ? ` · ${formatLocalDateTime(source.lastDiscardedAt)}`
                        : ""}
                    </p>
                  ) : null}
                  {source.lastError ? (
                    <p className="break-words text-xs text-destructive">{source.lastError}</p>
                  ) : null}
                </div>
                {source.kind === EVENT_SOURCE_KIND.publisher ||
                getManagedLabel(source.managedBy, source.managedKey) ? (
                  <Badge variant="outline">Read only</Badge>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {source.kind === EVENT_SOURCE_KIND.httpPoll ||
                    source.kind === EVENT_SOURCE_KIND.provider ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => sourceActionMutation.mutate({ action: "test", source })}
                      >
                        Test
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => sourceActionMutation.mutate({ action: "enable", source })}
                    >
                      {source.enabled ? "Disable" : "Enable"}
                    </Button>
                    {source.kind !== EVENT_SOURCE_KIND.timer ? (
                      <Button size="sm" variant="outline" onClick={() => beginEditSource(source)}>
                        Edit
                      </Button>
                    ) : null}
                    {source.kind === EVENT_SOURCE_KIND.webhook ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => sourceActionMutation.mutate({ action: "rotate", source })}
                      >
                        Rotate secret
                      </Button>
                    ) : null}
                    <Button
                      size="icon-sm"
                      variant="destructive"
                      aria-label={`Delete ${source.name}`}
                      onClick={() => {
                        if (window.confirm(`Delete source “${source.name}”?`))
                          sourceActionMutation.mutate({ action: "delete", source });
                      }}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </EventListPanel>
        </TabsContent>

        <TabsContent value="subscriptions" className="mt-0 flex min-h-56 flex-col">
          <EventListPanel
            title="Subscriptions"
            description="Match incoming events to agents, agentflows, or extension handlers."
            page={subscriptionsPage}
            loading="Loading subscriptions…"
            empty="No event subscriptions configured."
            actions={
              <Button size="sm" onClick={beginCreateSubscription}>
                <Plus className="size-4" />
                Add subscription
              </Button>
            }
          >
            {subscriptionsPage.items.map((subscription) => (
              <li key={subscription.id} className={listRowClass}>
                <div className="min-w-0 flex-1 basis-80 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{subscription.name}</span>
                    <Badge variant={subscription.enabled ? "secondary" : "outline"}>
                      {subscription.enabled ? "Enabled" : "Disabled"}
                    </Badge>
                    <ManagedBadge
                      managedBy={subscription.managedBy}
                      managedKey={subscription.managedKey}
                    />
                  </div>
                  <div className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                    <span>{subscription.eventTypes.join(", ")}</span>
                    <span>
                      Target {subscription.targetKind} · v{subscription.version}
                    </span>
                  </div>
                </div>
                {isUserManaged(subscription.managedBy) ? (
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => subscriptionToggleMutation.mutate(subscription)}
                      disabled={subscriptionToggleMutation.isPending}
                    >
                      {subscription.enabled ? "Disable" : "Enable"}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => openSubscription(subscription)}
                    >
                      Edit
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      onClick={() => {
                        if (window.confirm(`Delete subscription “${subscription.name}”?`))
                          subscriptionDeleteMutation.mutate(subscription);
                      }}
                    >
                      Delete
                    </Button>
                  </div>
                ) : (
                  <div className="flex items-center gap-2">
                    <Badge variant="outline">Read only</Badge>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => openSubscription(subscription)}
                    >
                      View
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </EventListPanel>
        </TabsContent>

        <TabsContent value="deliveries" className="mt-0 flex min-h-56 flex-col">
          <EventListPanel
            title="Delivery progress"
            description="Recent delivery attempts"
            page={deliveriesPage}
            loading="Loading deliveries…"
            empty="No delivery records found."
            actions={
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Label htmlFor="delivery-event-id" className="text-xs">
                  Filter by event ID
                </Label>
                <Input
                  id="delivery-event-id"
                  className="h-8 max-w-full px-2.5 @2xl:w-80"
                  value={selectedEventId ?? ""}
                  onChange={(event) => {
                    setSelectedEventId(event.target.value.trim() || null);
                    setShowDetailsOnNarrowScreen(false);
                    deliveriesPage.onPageIndexChange(1);
                  }}
                  placeholder="Event ID"
                />
              </div>
            }
          >
            {deliveriesPage.items.map((delivery) => (
              <li key={delivery.id} className={listRowClass}>
                <div className="min-w-0 flex-1 basis-80 space-y-0.5">
                  <p className="break-all font-mono text-xs">{delivery.id}</p>
                  <p className="text-xs text-muted-foreground">
                    Event {delivery.eventId} · Subscription {delivery.subscriptionId}
                  </p>
                  {delivery.lastError ? (
                    <p className="break-words text-xs text-destructive">{delivery.lastError}</p>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge
                    variant={
                      delivery.state === 3
                        ? "secondary"
                        : delivery.state === 6
                          ? "destructive"
                          : "outline"
                    }
                  >
                    {deliveryStateLabel(delivery.state)}
                  </Badge>
                  <span className="text-xs text-muted-foreground">Attempt {delivery.attempt}</span>
                  {delivery.state === 6 ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        deliveryActionMutation.mutate({ action: "retry", id: delivery.id })
                      }
                      disabled={deliveryActionMutation.isPending}
                    >
                      Retry
                    </Button>
                  ) : null}
                  {![3, 6, 7].includes(delivery.state) ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        deliveryActionMutation.mutate({ action: "cancel", id: delivery.id })
                      }
                      disabled={deliveryActionMutation.isPending}
                    >
                      Cancel
                    </Button>
                  ) : null}
                </div>
              </li>
            ))}
          </EventListPanel>
        </TabsContent>

        <TabsContent value="schedules" className="mt-0 flex min-h-56 flex-col">
          <EventListPanel
            title="Schedules"
            description="Upcoming event timers and recurring schedules."
            page={schedulesPage}
            loading="Loading schedules…"
            empty="No scheduled events."
          >
            {schedulesPage.items.map((schedule) => (
              <li key={schedule.id} className={listRowClass}>
                <div className="min-w-0 flex-1 basis-80 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Clock3 className="size-4 text-muted-foreground" />
                    <span className="font-medium">
                      {schedule.summary ??
                        schedule.eventType ??
                        schedule.subject ??
                        "Scheduled event"}
                    </span>
                    <Badge variant="outline">
                      {schedule.state === 0
                        ? "Active"
                        : schedule.state === 1
                          ? "Completed"
                          : "Cancelled"}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                    {schedule.cron || schedule.interval ? (
                      <span>
                        {schedule.cron ?? schedule.interval}
                        {schedule.timeZone ? ` · ${schedule.timeZone}` : ""}
                      </span>
                    ) : null}
                    <span>
                      Event {schedule.eventType ?? "unknown"} · occurrence {schedule.occurrence}
                    </span>
                  </div>
                </div>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {schedule.dueAt
                    ? formatLocalDateTime(schedule.dueAt)
                    : schedule.cron || schedule.interval
                      ? "Recurring"
                      : "No due time"}
                </span>
              </li>
            ))}
          </EventListPanel>
        </TabsContent>

        <TabsContent value="unpublished" className="mt-0 flex min-h-56 flex-col">
          <EventListPanel
            title="Waiting records"
            description="Records waiting past their recovery time can be republished here."
            page={unpublishedPage}
            loading="Loading records…"
            empty="No overdue event or delivery records."
          >
            {unpublishedPage.items.map((record) => (
              <li key={`${record.topic}:${record.entityId}`} className={listRowClass}>
                <div className="min-w-0 flex-1 basis-80 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <CircleAlert className="size-4 text-amber-600" />
                    <span className="font-medium">{record.topic}</span>
                    <Badge variant="outline">{record.state}</Badge>
                  </div>
                  <div className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                    <span className="font-mono">{record.entityId}</span>
                    <span>Recover after {formatLocalDateTime(record.recoverAfter)}</span>
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => republishMutation.mutate(record)}
                  disabled={republishMutation.isPending}
                >
                  <RotateCcw className="size-4" />
                  Republish
                </Button>
              </li>
            ))}
          </EventListPanel>
        </TabsContent>
      </Tabs>

      <SourceDialog
        open={sourceDialogOpen}
        editingSource={editingSource}
        form={sourceForm}
        createdSource={createdSource}
        pending={createSourceMutation.isPending || updateSourceMutation.isPending}
        onFormChange={setSourceForm}
        onOpenChange={setSourceDialogOpen}
        onSubmit={saveSource}
      />
      <SubscriptionDialog
        open={subscriptionDialogOpen}
        editingSubscription={editingSubscription}
        form={subscriptionForm}
        pending={saveSubscriptionMutation.isPending}
        onFormChange={setSubscriptionForm}
        onOpenChange={setSubscriptionDialogOpen}
        onSubmit={saveSubscription}
      />
    </section>
  );
}

function EventListPanel({
  title,
  description,
  actions,
  page,
  loading,
  empty,
  className,
  children,
}: {
  title: string;
  description: string;
  actions?: React.ReactNode;
  page: EventListPage<unknown>;
  loading: string;
  empty: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className={cn(
        "agw-event-panel flex max-h-full min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border bg-card",
        className,
      )}
    >
      <header className={panelHeaderClass}>
        <h2 className="text-sm font-semibold">{title}</h2>
        <span className="text-xs text-muted-foreground @max-3xl:order-last">{description}</span>
        {actions ? <div className="ml-auto max-w-full">{actions}</div> : null}
      </header>
      <div
        key={page.pageIndex}
        className="agw-event-list min-h-0 overflow-y-auto overscroll-contain text-sm wrap-anywhere"
      >
        {page.query.isPending ? (
          <p className="p-3 text-muted-foreground" role="status">
            {loading}
          </p>
        ) : page.query.isError ? (
          <p className="p-3 text-destructive" role="alert">
            {getApiErrorMessage(page.query.error)}
          </p>
        ) : page.items.length === 0 ? (
          <p className="p-3 text-muted-foreground">{empty}</p>
        ) : (
          <ul className="divide-y">{children}</ul>
        )}
      </div>
      <TablePagination
        pageIndex={page.pageIndex}
        pageSize={page.pageSize}
        total={page.total}
        isFetching={page.query.isFetching}
        pageSizeOptions={EVENT_PAGE_SIZE_OPTIONS}
        onPageIndexChange={page.onPageIndexChange}
        onPageSizeChange={page.onPageSizeChange}
      />
    </section>
  );
}

function EventDetails({
  event,
  onOpenChain,
}: {
  event: EventResponse;
  onOpenChain(chainId: string): void;
}) {
  return (
    <div className="space-y-3">
      <dl className="grid grid-cols-2 gap-x-3 gap-y-2">
        <DetailValue label="Source" value={event.sourceId} />
        <DetailValue label="Received" value={formatLocalDateTime(event.receivedAt)} />
        <DetailValue label="Dispatch" value={eventStateLabel(event.dispatchState)} />
        <DetailValue label="Matched" value={String(event.matchedCount)} />
        {event.summary ? <DetailValue label="Summary" value={event.summary} /> : null}
        {event.link ? <DetailValue label="Link" value={event.link} /> : null}
      </dl>
      <div className="space-y-1 border-t pt-2">
        <div className="flex items-center justify-between gap-2">
          <Label>Processing chain</Label>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => onOpenChain(event.chainId)}
          >
            Show chain
          </Button>
        </div>
        <p className="break-all font-mono text-xs text-muted-foreground">
          {event.chainId} · hop {event.hops}
        </p>
      </div>
      <div className="space-y-2">
        <Label>CloudEvent</Label>
        <pre className="overflow-x-auto rounded-md bg-muted/40 p-3 text-xs leading-5">
          {JSON.stringify(event.cloudEvent, null, 2)}
        </pre>
      </div>
    </div>
  );
}

function DetailValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 space-y-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm wrap-anywhere">{value}</dd>
    </div>
  );
}
