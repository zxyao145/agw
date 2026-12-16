"use client";

import * as React from "react";
import Link from "next/link";
import {
  ArrowLeft,
  Bell,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  ExternalLink,
  Inbox,
  ListFilter,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { toast } from "sonner";

import {
  apiGet,
  apiPost,
  getApiErrorMessage,
  type NotificationAnswerRequest,
  type NotificationDetail,
  type NotificationListItem,
} from "@agw/api";
import {
  Badge,
  Button,
  Input,
  Label,
  RadioGroup,
  RadioGroupItem,
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  Textarea,
  cn,
  formatLocalDateTime,
  parseApiDateTime,
  useResizablePanelLayout,
} from "@agw/components";
import { useMutation, useQuery, useQueryClient } from "@agw/components/query";

import { mergeNotificationItem, parseNotificationStreamItem } from "./notification-state";

type DesktopNotificationFrame = {
  serverId: string;
  notification: {
    id: string;
    createdAt: string;
    kind: number | string;
    state: number | string;
    title: string;
    text: string;
    link: string | null;
    readAt: string | null;
    changedAt: string;
    version: number;
  };
};

export type NotificationBridge = {
  onNotification(listener: (frame: DesktopNotificationFrame) => void): () => void;
};

const allNotificationsKey = ["notifications", false] as const;
const unreadNotificationsKey = ["notifications", true] as const;
const previewDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

function stateLabel(state: number): string {
  return ["Open", "Answered", "Resolved", "Closed"][state] ?? `State ${state}`;
}

function dispatchLabel(state: number): string {
  return (
    ["Pending", "Sending", "Sent", "Update pending", "Failed", "Parked", "Unsupported"][state] ??
    `State ${state}`
  );
}

function isQuestion(item: NotificationListItem | NotificationDetail): boolean {
  return item.kind === 1;
}

function internalLink(link: string | null): string | null {
  return link?.startsWith("/") && !link.startsWith("//") ? link : null;
}

function useNotificationsLiveUpdates(
  enabled: boolean,
  bridge: NotificationBridge | null | undefined,
  serverId: string | undefined,
) {
  const queryClient = useQueryClient();
  React.useEffect(() => {
    if (!enabled) return;
    const applyFrame = (incoming: NotificationListItem) => {
      for (const key of [allNotificationsKey, unreadNotificationsKey]) {
        const current = queryClient.getQueryData<NotificationListItem[]>(key);
        if (!current) continue;
        const merged = mergeNotificationItem(current, incoming);
        queryClient.setQueryData(
          key,
          key[1] ? merged.filter((item) => item.readAt === null) : merged,
        );
      }
      void queryClient.invalidateQueries({ queryKey: ["notification"] });
    };

    if (bridge) {
      return bridge.onNotification((frame) => {
        if (serverId && frame.serverId !== serverId) return;
        applyFrame(parseNotificationStreamItem(frame.notification));
      });
    }

    if (typeof window === "undefined") return;
    const stream = new EventSource("/api/notifications/stream");
    const onNotification = (event: Event) => {
      const message = event as MessageEvent<string>;
      applyFrame(parseNotificationStreamItem(JSON.parse(message.data) as unknown));
    };
    stream.addEventListener("notification", onNotification);
    return () => {
      stream.removeEventListener("notification", onNotification);
      stream.close();
    };
  }, [bridge, enabled, queryClient, serverId]);
}

export function NotificationsLiveSync({
  desktopBridge,
  serverId,
}: {
  desktopBridge?: NotificationBridge | null;
  serverId?: string;
} = {}) {
  useNotificationsLiveUpdates(true, desktopBridge, serverId);
  return null;
}

export function useNotificationsUnreadCount(): number {
  const unreadQuery = useQuery({
    queryKey: unreadNotificationsKey,
    queryFn: () => apiGet("/api/notifications/list", { params: { query: { unreadOnly: true } } }),
  });
  return unreadQuery.data?.length ?? 0;
}

export function NotificationsUnreadCount() {
  const count = useNotificationsUnreadCount();
  if (count === 0) return null;
  return (
    <span
      className="inline-flex min-w-5 items-center justify-center rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-semibold leading-none text-primary-foreground"
      aria-label={`${count} unread notifications`}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

const notificationPanelStorage = {
  getItem: (key: string) =>
    typeof window === "undefined" ? null : window.localStorage.getItem(key),
  setItem: (key: string, value: string) => window.localStorage.setItem(key, value),
};

function NotificationPanels({ children }: { children: [React.ReactNode, React.ReactNode] }) {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const { defaultLayout, onLayoutChanged } = useResizablePanelLayout({
    id: "agw-notifications",
    onlySaveAfterUserInteractions: true,
    storage: notificationPanelStorage,
  });
  const [canResize, setCanResize] = React.useState(false);
  const [list, details] = children;

  React.useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const updateLayout = () => {
      const layout = getComputedStyle(container).getPropertyValue("--notification-panels");
      setCanResize(layout.trim() === "resizable");
    };
    updateLayout();
    const observer = new ResizeObserver(updateLayout);
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={containerRef} className="min-h-0 flex-1 @2xl:[--notification-panels:resizable]">
      {canResize ? (
        <ResizablePanelGroup
          orientation="horizontal"
          defaultLayout={defaultLayout}
          onLayoutChanged={onLayoutChanged}
          resizeTargetMinimumSize={{ fine: 5, coarse: 20 }}
        >
          <ResizablePanel
            id="notification-list"
            defaultSize="37.5%"
            minSize="16rem"
            className="flex"
            style={{ overflow: "hidden" }}
          >
            {list}
          </ResizablePanel>
          <ResizableHandle
            aria-label="Resize notification panels"
            className="mx-[2px] cursor-col-resize bg-transparent before:absolute before:-inset-x-[2px] before:inset-y-0 data-[separator=active]:bg-primary"
          />
          <ResizablePanel
            id="notification-details"
            minSize="20rem"
            className="flex"
            style={{ overflow: "hidden" }}
          >
            {details}
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : (
        <div className="grid h-full min-h-0 grid-cols-1 grid-rows-[minmax(0,1fr)] gap-2 @2xl:grid-cols-[minmax(16rem,3fr)_minmax(0,5fr)]">
          {children}
        </div>
      )}
    </div>
  );
}

export function NotificationsPage({
  desktopBridge,
  serverId,
  initialNotificationId,
  liveUpdatesEnabled = true,
}: {
  desktopBridge?: NotificationBridge | null;
  serverId?: string;
  initialNotificationId?: string | null;
  liveUpdatesEnabled?: boolean;
}) {
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = React.useState(initialNotificationId ?? null);
  const [unreadOnly, setUnreadOnly] = React.useState(false);
  const [searchText, setSearchText] = React.useState("");
  const [readingOrder, setReadingOrder] = React.useState<ReadonlyMap<string, number>>();
  const [selectedOption, setSelectedOption] = React.useState<string>("");
  const [answerText, setAnswerText] = React.useState("");
  const searchRef = React.useRef<HTMLInputElement>(null);
  const backButtonRef = React.useRef<HTMLButtonElement>(null);
  const selectedRowRef = React.useRef<HTMLButtonElement>(null);
  const hasSelection = selectedId !== null;
  const notificationsQuery = useQuery({
    queryKey: allNotificationsKey,
    queryFn: () => apiGet("/api/notifications/list", { params: { query: { unreadOnly: false } } }),
  });
  const unreadCount = useNotificationsUnreadCount();
  const detailQuery = useQuery({
    queryKey: ["notification", selectedId],
    enabled: Boolean(selectedId),
    queryFn: () => apiGet("/api/notifications/get", { params: { query: { id: selectedId! } } }),
  });
  const notification = detailQuery.data;
  const question = notification?.question;
  const relatedLink = internalLink(notification?.link ?? null);
  useNotificationsLiveUpdates(liveUpdatesEnabled, desktopBridge, serverId);

  React.useEffect(() => {
    setSelectedId(initialNotificationId ?? null);
    setReadingOrder(undefined);
  }, [initialNotificationId]);

  React.useEffect(() => {
    if (hasSelection && searchRef.current?.getClientRects().length === 0) {
      backButtonRef.current?.focus();
    }
  }, [hasSelection]);

  React.useEffect(() => {
    selectedRowRef.current?.scrollIntoView({ block: "nearest" });
  }, [selectedId]);

  React.useEffect(() => {
    setSelectedOption(
      question?.recommend === null || question?.recommend === undefined
        ? ""
        : String(question.recommend),
    );
    setAnswerText("");
  }, [notification?.id, notification?.version, question?.recommend]);

  const readMutation = useMutation({
    mutationFn: (notificationId: string) =>
      apiPost("/api/notifications/read", { body: { notificationId } }),
    onSuccess: async (_, notificationId) => {
      await queryClient.invalidateQueries({ queryKey: ["notifications"] });
      await queryClient.invalidateQueries({ queryKey: ["notification", notificationId] });
    },
    onError: (error) =>
      toast.error(`Unable to mark notification as read: ${getApiErrorMessage(error)}`),
  });
  const answerMutation = useMutation({
    mutationFn: (request: NotificationAnswerRequest) =>
      apiPost("/api/notifications/answer", { body: request }),
    onSuccess: async (_, { notificationId }) => {
      toast.success("Answer submitted");
      await queryClient.invalidateQueries({ queryKey: ["notifications"] });
      await queryClient.invalidateQueries({ queryKey: ["notification", notificationId] });
    },
    onError: async (error, { notificationId }) => {
      toast.error(`Unable to submit answer: ${getApiErrorMessage(error)}`);
      await queryClient.invalidateQueries({ queryKey: ["notification", notificationId] });
    },
  });
  const retryMutation = useMutation({
    mutationFn: ({ dispatchId }: { notificationId: string; dispatchId: string }) =>
      apiPost("/api/notifications/dispatches/retry", { body: { dispatchId } }),
    onSuccess: async (_, { notificationId }) => {
      toast.success("Notification delivery queued");
      await queryClient.invalidateQueries({ queryKey: ["notification", notificationId] });
    },
    onError: (error) =>
      toast.error(`Unable to retry notification delivery: ${getApiErrorMessage(error)}`),
  });

  const search = searchText.trim().toLowerCase();
  const notifications = notificationsQuery.data ?? [];
  const items = notifications.filter(
    (item) =>
      (!unreadOnly || item.readAt === null || item.id === selectedId) &&
      (item.title.toLowerCase().includes(search) || item.text.toLowerCase().includes(search)),
  );
  if (hasSelection && readingOrder) {
    items.sort(
      (left, right) => (readingOrder.get(left.id) ?? -1) - (readingOrder.get(right.id) ?? -1),
    );
  }
  const selectedIndex = items.findIndex((item) => item.id === selectedId);
  const previousItem = items[selectedIndex - 1];
  const nextItem = selectedIndex >= 0 ? items[selectedIndex + 1] : undefined;

  const selectNotification = (item: NotificationListItem) => {
    if (!hasSelection || !readingOrder) {
      setReadingOrder(new Map(notifications.map((entry, index) => [entry.id, index])));
    }
    setSelectedId(item.id);
    if (item.readAt === null) readMutation.mutate(item.id);
  };

  const selectInbox = (onlyUnread: boolean) => {
    if (onlyUnread === unreadOnly) return;
    setUnreadOnly(onlyUnread);
    setSelectedId(null);
  };

  const closeNotification = () => {
    setSelectedId(null);
    window.requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }));
  };

  const submitAnswer = () => {
    if (!notification || !question) return;
    const option = selectedOption === "" ? null : Number(selectedOption);
    const text = answerText.trim() || null;
    if (option === null && !text) return;
    answerMutation.mutate({ notificationId: notification.id, option, text });
  };

  return (
    <section
      aria-label="Notifications"
      className="@container flex min-h-0 min-w-0 flex-1 flex-col p-4"
    >
      <NotificationPanels>
        <section
          aria-label="Notification list"
          className={cn(
            "min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border bg-card text-card-foreground",
            hasSelection ? "hidden @2xl:flex" : "flex",
          )}
        >
          <header className="shrink-0 space-y-2 border-b p-3">
            <h1 className="flex items-center gap-2 text-base font-semibold">
              <Bell className="size-4 shrink-0 text-primary" aria-hidden="true" />
              Notifications
            </h1>
            <div className="flex items-center gap-2">
              <div className="relative min-w-0 flex-1">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  ref={searchRef}
                  type="search"
                  className="h-8 pl-8"
                  aria-label="Search notifications"
                  placeholder="Search notifications"
                  value={searchText}
                  onChange={(event) => setSearchText(event.target.value)}
                />
              </div>
              <Select
                value={unreadOnly ? "unread" : "inbox"}
                onValueChange={(value) => selectInbox(value === "unread")}
              >
                <SelectTrigger
                  size="sm"
                  className="size-8 shrink-0 justify-center bg-background p-0 hover:bg-accent data-[filtered=true]:bg-muted/70 data-[state=open]:bg-muted/70 [&>svg:last-child]:hidden"
                  data-filtered={unreadOnly}
                  aria-label={`Filter notifications (${unreadOnly ? "Unread" : "Inbox"})`}
                  title="Filter notifications"
                >
                  <ListFilter aria-hidden="true" />
                </SelectTrigger>
                <SelectContent position="popper" align="end" className="min-w-36">
                  <SelectItem value="inbox">
                    <Inbox aria-hidden="true" />
                    Inbox
                  </SelectItem>
                  <SelectItem value="unread">
                    <Bell aria-hidden="true" />
                    Unread
                    <Badge variant="secondary" className="tabular-nums">
                      {unreadCount}
                    </Badge>
                  </SelectItem>
                </SelectContent>
              </Select>
              <Button
                type="button"
                size="icon-sm"
                variant="outline"
                aria-label="Refresh notifications"
                title="Refresh notifications"
                disabled={notificationsQuery.isFetching}
                onClick={() => void queryClient.invalidateQueries({ queryKey: ["notifications"] })}
              >
                <RotateCcw aria-hidden="true" />
              </Button>
            </div>
          </header>

          <div className="agw-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
            {notificationsQuery.isPending ? (
              <p className="p-2 text-sm text-muted-foreground" role="status">
                Loading notifications…
              </p>
            ) : notificationsQuery.isError ? (
              <p className="p-2 text-sm text-destructive" role="alert">
                {getApiErrorMessage(notificationsQuery.error)}
              </p>
            ) : items.length === 0 ? (
              <p className="p-2 text-sm text-muted-foreground" role="status">
                {search ? "No matching notifications." : "You’re all caught up."}
              </p>
            ) : (
              <ul className="space-y-1">
                {items.map((item) => {
                  const selected = item.id === selectedId;
                  const unread = item.readAt === null;
                  const questionItem = isQuestion(item);
                  const Icon = questionItem ? CircleHelp : Bell;
                  const date = parseApiDateTime(item.changedAt);
                  return (
                    <li key={item.id}>
                      <Button
                        ref={selected ? selectedRowRef : undefined}
                        type="button"
                        variant="ghost"
                        className="h-auto w-full items-start justify-start whitespace-normal px-2 py-2 text-left font-normal hover:bg-muted/60 aria-[current=true]:bg-muted/70"
                        aria-current={selected ? "true" : undefined}
                        aria-label={unread ? `${item.title}, unread` : item.title}
                        onClick={() => selectNotification(item)}
                      >
                        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground">
                          <Icon aria-hidden="true" />
                        </span>
                        <span className="grid min-w-0 flex-1 gap-1">
                          <span className="flex min-w-0 items-center gap-2">
                            <span
                              className={cn(
                                "flex-1 truncate",
                                unread ? "font-semibold" : "font-medium",
                              )}
                            >
                              {item.title}
                            </span>
                            <time
                              className="max-w-20 shrink-0 truncate text-xs text-muted-foreground tabular-nums"
                              dateTime={item.changedAt}
                              title={formatLocalDateTime(item.changedAt)}
                            >
                              {date ? previewDate.format(date) : item.changedAt}
                            </time>
                            {unread ? (
                              <span
                                className="size-2 shrink-0 rounded-full bg-primary"
                                aria-hidden="true"
                              />
                            ) : null}
                          </span>
                          <span className="truncate text-xs text-muted-foreground">
                            {item.text}
                          </span>
                          <span className="flex items-center gap-2">
                            <Badge variant={questionItem ? "default" : "secondary"}>
                              {questionItem ? "Question" : "Notice"}
                            </Badge>
                            <span className="text-xs text-muted-foreground">
                              {stateLabel(item.state)}
                            </span>
                          </span>
                        </span>
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>

        <section
          aria-label="Notification details"
          className={cn(
            "min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border bg-card text-card-foreground",
            hasSelection ? "flex" : "hidden @2xl:flex",
          )}
        >
          {hasSelection ? (
            <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2">
              <Button
                ref={backButtonRef}
                type="button"
                size="sm"
                variant="ghost"
                className="text-xs @2xl:size-8 @2xl:p-0"
                aria-label="Back to notifications"
                title="Back to notifications"
                onClick={closeNotification}
              >
                <ArrowLeft className="@2xl:hidden" aria-hidden="true" />
                <X className="hidden @2xl:block" aria-hidden="true" />
                <span className="@2xl:hidden">Back</span>
              </Button>
              <div className="flex items-center gap-1">
                {selectedIndex >= 0 ? (
                  <span
                    className="mr-1 whitespace-nowrap text-xs text-muted-foreground tabular-nums"
                    aria-live="polite"
                  >
                    {selectedIndex + 1} of {items.length}
                  </span>
                ) : null}
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Previous notification"
                  title="Previous notification"
                  disabled={!previousItem}
                  onClick={() => previousItem && selectNotification(previousItem)}
                >
                  <ChevronLeft aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Next notification"
                  title="Next notification"
                  disabled={!nextItem}
                  onClick={() => nextItem && selectNotification(nextItem)}
                >
                  <ChevronRight aria-hidden="true" />
                </Button>
              </div>
            </div>
          ) : null}

          <div
            key={selectedId}
            className="agw-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain"
          >
            {!hasSelection ? (
              <div className="flex h-full items-center justify-center gap-3 p-4 text-muted-foreground">
                <Bell className="size-5" aria-hidden="true" />
                <p className="text-sm">Select a notification</p>
              </div>
            ) : detailQuery.isPending ? (
              <p className="p-4 text-sm text-muted-foreground" role="status">
                Loading details…
              </p>
            ) : detailQuery.isError ? (
              <p className="p-4 text-sm text-destructive" role="alert">
                {getApiErrorMessage(detailQuery.error)}
              </p>
            ) : notification ? (
              <article className="mx-auto max-w-3xl space-y-4 p-4">
                <header className="space-y-2 border-b pb-4">
                  <h2 className="text-lg font-semibold wrap-anywhere">{notification.title}</h2>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={isQuestion(notification) ? "default" : "secondary"}>
                      {isQuestion(notification) ? "Question" : "Notice"}
                    </Badge>
                    <Badge variant="outline">{stateLabel(notification.state)}</Badge>
                    {notification.readAt ? (
                      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                        <Check className="size-3" aria-hidden="true" /> Read
                      </span>
                    ) : null}
                    <time
                      className="text-xs text-muted-foreground tabular-nums"
                      dateTime={notification.changedAt}
                    >
                      Updated {formatLocalDateTime(notification.changedAt)}
                    </time>
                  </div>
                </header>

                <p className="text-sm leading-6 wrap-anywhere whitespace-pre-wrap">
                  {notification.text}
                </p>
                {relatedLink ? (
                  <Button asChild variant="outline" size="sm">
                    <Link href={relatedLink}>
                      <ExternalLink className="size-4" aria-hidden="true" />
                      Open related item
                    </Link>
                  </Button>
                ) : null}

                {isQuestion(notification) && question ? (
                  <section
                    className="space-y-3 border-t bg-muted/20 p-3"
                    aria-labelledby="notification-answer-title"
                  >
                    <div>
                      <h2 id="notification-answer-title" className="text-sm font-semibold">
                        Answer
                      </h2>
                      <p className="text-xs text-muted-foreground">
                        Your answer is shared with the sender.
                      </p>
                    </div>
                    {question.answeredAt ? (
                      <div className="space-y-2 text-sm">
                        {question.answerOption !== null ? (
                          <p>
                            <span className="font-medium">Choice:</span>{" "}
                            {question.options[question.answerOption]?.label ??
                              `Option ${question.answerOption + 1}`}
                          </p>
                        ) : null}
                        {question.answerText ? (
                          <p className="whitespace-pre-wrap">
                            <span className="font-medium">Details:</span> {question.answerText}
                          </p>
                        ) : null}
                        <p className="text-xs text-muted-foreground tabular-nums">
                          Answered {formatLocalDateTime(question.answeredAt)}
                          {question.answeredVia ? ` via ${question.answeredVia}` : ""}
                        </p>
                      </div>
                    ) : notification.state === 0 ? (
                      <div className="space-y-4">
                        {question.options.length > 0 ? (
                          <div className="space-y-2">
                            <p id="notification-answer-options" className="text-sm font-medium">
                              Choose an option
                            </p>
                            <RadioGroup
                              className="gap-2"
                              aria-labelledby="notification-answer-options"
                              name="notification-answer-option"
                              value={selectedOption}
                              onValueChange={setSelectedOption}
                            >
                              {question.options.map((option, index) => (
                                <Label
                                  key={`${index}:${option.value}`}
                                  htmlFor={`notification-answer-option-${index}`}
                                  className="cursor-pointer rounded-md border bg-background px-3 py-2 font-normal"
                                >
                                  <RadioGroupItem
                                    id={`notification-answer-option-${index}`}
                                    value={String(index)}
                                  />
                                  <span className="leading-5 wrap-anywhere">{option.label}</span>
                                </Label>
                              ))}
                            </RadioGroup>
                          </div>
                        ) : null}
                        {question.allowText ? (
                          <div className="space-y-2">
                            <Label htmlFor="notification-answer-text">Additional details</Label>
                            <Textarea
                              id="notification-answer-text"
                              value={answerText}
                              rows={3}
                              onChange={(event) => setAnswerText(event.target.value)}
                            />
                          </div>
                        ) : null}
                        <Button
                          type="button"
                          onClick={submitAnswer}
                          disabled={
                            answerMutation.isPending ||
                            (selectedOption === "" && !answerText.trim())
                          }
                        >
                          {answerMutation.isPending ? "Submitting…" : "Submit answer"}
                        </Button>
                      </div>
                    ) : (
                      <p className="text-sm text-muted-foreground">
                        This question is no longer open.
                      </p>
                    )}
                  </section>
                ) : null}

                <section
                  className="space-y-3 border-t pt-4"
                  aria-labelledby="notification-delivery-title"
                >
                  <div>
                    <h2 id="notification-delivery-title" className="text-sm font-semibold">
                      Delivery
                    </h2>
                    <p className="text-xs text-muted-foreground">
                      Channel status for the current notification version.
                    </p>
                  </div>
                  {notification.dispatches.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No channel delivery records.</p>
                  ) : (
                    <ul className="divide-y border-y">
                      {notification.dispatches.map((dispatch) => (
                        <li key={dispatch.id} className="py-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="truncate text-sm font-medium">
                                {dispatch.channelKey}
                              </span>
                              <Badge
                                variant={
                                  dispatch.state === 2
                                    ? "secondary"
                                    : dispatch.state === 5
                                      ? "destructive"
                                      : "outline"
                                }
                              >
                                {dispatchLabel(dispatch.state)}
                              </Badge>
                            </div>
                            {dispatch.state === 5 ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={() =>
                                  retryMutation.mutate({
                                    dispatchId: dispatch.id,
                                    notificationId: notification.id,
                                  })
                                }
                                disabled={retryMutation.isPending}
                              >
                                <RotateCcw className="size-3.5" />
                                Retry
                              </Button>
                            ) : null}
                          </div>
                          <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                            Version {dispatch.sentVersion} sent · {dispatch.attempt} attempts
                          </p>
                          {dispatch.lastError ? (
                            <p className="mt-2 break-words text-xs text-destructive">
                              {dispatch.lastError}
                            </p>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </article>
            ) : null}
          </div>
        </section>
      </NotificationPanels>
    </section>
  );
}
