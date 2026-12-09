"use client";

import * as React from "react";
import {
  Broom,
  Check,
  CircleAlert,
  CircleSlash,
  LoaderCircle,
  MessageCircleText,
  MoreHorizontal,
  Pencil,
  Plus,
  Puzzle,
  RotateCw,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import {
  useInfiniteQuery,
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
  CancelledError,
} from "@agw/components/query";
import { ApiError, getApiRuntime, type ApiRuntimeConfig } from "@agw/api";

import {
  deleteAllProjectConversations,
  deleteProjectConversation,
  getProjectConversationDetails,
  getProjectConversations,
  HOST_EXTENSION_ID,
  updateProjectConversationTitle,
  type ConversationActivityStatus,
  type ConversationSummary,
} from "../../../services/task-client";
import type { ConversationItemActionArgs, ExtensionMenuItem } from "../../../lib/extension-menu";
import { Button, useTextSelectionGesture } from "@agw/components";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@agw/components";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@agw/components";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@agw/components";
import { Input } from "@agw/components";
import { Tooltip, TooltipContent, TooltipTrigger } from "@agw/components";
import { cn } from "@agw/components";
import {
  retainDisplayedSelection,
  selectConversationRange,
  type ConversationRangeSelection,
} from "./conversation-range-selection";

interface ConversationListProps {
  serverId: string;
  projectId: string;
  currentConversationId: string | null;
  rangeSelection?: readonly [
    ConversationRangeSelection,
    React.Dispatch<React.SetStateAction<ConversationRangeSelection>>,
  ];
  refreshSignal?: number;
  /** 会话 ID 到执行状态的映射，没有的会话为 idle。Conversation execution statuses; missing conversations are idle. */
  conversationStatuses?: ReadonlyMap<string, ConversationActivityStatus | "idle">;
  /**
   * 当前会话状态记录的 turnId；当前会话不在已加载的分页中时，Turn 开始后据此查询一次会话记录。
   * The turnId of the current conversation's status record; when the conversation is outside the loaded pages, a turn start fetches its record once.
   */
  currentConversationTurnId?: string | null;
  onConversationSelect: (conversation: ConversationSummary, options: { pinned: boolean }) => void;
  onConversationsLoaded?: (items: readonly ConversationSummary[]) => void;
  onNewConversation: () => void;
  onAllConversationsDeleted: () => void;
  onConversationDeleted?: (conversationId: string) => void;
  onProjectConversationsCleared?: () => void;
  headerActions?: (currentConversation: ConversationSummary | null) => React.ReactNode;
  /** 对话列表项的扩展菜单项，非空时在 Rename、Delete 旁显示。Extension items shown beside Rename and Delete when non-empty. */
  itemActions?: readonly ExtensionMenuItem<ConversationItemActionArgs>[];
}

type DeleteTarget = Pick<ConversationSummary, "conversationId" | "title">;
type DeleteConfirmation = {
  serverId: string;
  projectId: string;
  runtime: ApiRuntimeConfig;
  targets: readonly DeleteTarget[];
};

function sameRuntime(expected: ApiRuntimeConfig, current = getApiRuntime()): boolean {
  return (
    current.baseUrl === expected.baseUrl &&
    current.token === expected.token &&
    current.explicitAuth === expected.explicitAuth
  );
}

function deleteLabel(count: number): string {
  return count === 1 ? "Delete conversation" : `Delete ${count} conversations`;
}

const CONVERSATION_PAGE_SIZE = 20;
const CONVERSATION_STALE_TIME_MS = 30_000;
const CONVERSATION_GC_TIME_MS = 30 * 60_000;
const EMPTY_CONVERSATION_STATUSES: ReadonlyMap<string, ConversationActivityStatus | "idle"> =
  new Map();

const CONVERSATION_STATUS_DISPLAY: Record<
  ConversationActivityStatus,
  { icon: LucideIcon; label: string; className: string }
> = {
  running: {
    icon: LoaderCircle,
    label: "Running",
    className: "animate-spin text-(--agw-status-running)",
  },
  failed: { icon: CircleAlert, label: "Last turn failed", className: "text-destructive" },
  interrupted: {
    icon: CircleSlash,
    label: "Last turn interrupted",
    className: "text-muted-foreground",
  },
};

/**
 * 标题前的创建方图标；旧版 Server 不返回创建方时没有图标。
 * The creator icon before the title; there is none when an older Server does not return the creator.
 */
function getCreatorDisplay(extensionId: string | null): { icon: LucideIcon; label: string } | null {
  if (extensionId === null) return null;
  return extensionId === HOST_EXTENSION_ID
    ? { icon: MessageCircleText, label: "Created by Agw" }
    : { icon: Puzzle, label: `Created by extension "${extensionId}"` };
}

export function ConversationList(props: ConversationListProps) {
  return (
    <ScopedConversationList key={JSON.stringify([props.serverId, props.projectId])} {...props} />
  );
}

function ScopedConversationList({
  serverId,
  projectId,
  currentConversationId,
  rangeSelection,
  refreshSignal,
  conversationStatuses = EMPTY_CONVERSATION_STATUSES,
  currentConversationTurnId = null,
  onConversationSelect,
  onConversationsLoaded,
  onNewConversation,
  onAllConversationsDeleted,
  onConversationDeleted,
  onProjectConversationsCleared,
  headerActions,
  itemActions,
}: ConversationListProps) {
  const queryClient = useQueryClient();
  const [clearAllRuntime, setClearAllRuntime] = React.useState<ApiRuntimeConfig | null>(null);
  const [deleteConfirmation, setDeleteConfirmation] = React.useState<DeleteConfirmation | null>(
    null,
  );
  const localSelection = React.useState<ConversationRangeSelection>(() => ({
    anchorId: null,
    selectedIds: new Set(),
  }));
  const [selection, setSelection] = rangeSelection ?? localSelection;
  const [conversationToRename, setConversationToRename] =
    React.useState<ConversationSummary | null>(null);
  const [renameTitle, setRenameTitle] = React.useState("");
  const observedRefreshSignalRef = React.useRef(refreshSignal);
  const { pointerHandlers, preventSelectionClick } = useTextSelectionGesture();
  const refreshStateRef = React.useRef<{
    runtime: ApiRuntimeConfig;
    promise: Promise<void>;
    refreshAgain: boolean;
  } | null>(null);
  const listScrollRef = React.useRef<HTMLDivElement | null>(null);
  const loadMoreRef = React.useRef<HTMLDivElement | null>(null);
  const newConversationRef = React.useRef<HTMLButtonElement>(null);
  const cancelDeleteRef = React.useRef<HTMLButtonElement>(null);
  const deleteTriggerRef = React.useRef<HTMLElement | null>(null);
  const selectedDescriptionId = React.useId();
  const queryKey = React.useMemo(() => ["project-conversations", projectId] as const, [projectId]);

  const conversationsQuery = useInfiniteQuery({
    queryKey,
    enabled: Boolean(projectId),
    initialPageParam: 1,
    queryFn: ({ pageParam, signal }) => {
      const refreshing = refreshStateRef.current;
      if (refreshing && !sameRuntime(refreshing.runtime)) {
        void queryClient.cancelQueries({ queryKey, exact: true });
        throw new CancelledError();
      }
      return getProjectConversations(projectId, {
        pageIndex: pageParam,
        pageSize: CONVERSATION_PAGE_SIZE,
        signal,
      });
    },
    getNextPageParam: (lastPage) =>
      lastPage.pageIndex * lastPage.pageSize < lastPage.total ? lastPage.pageIndex + 1 : undefined,
    staleTime: CONVERSATION_STALE_TIME_MS,
    gcTime: CONVERSATION_GC_TIME_MS,
  });

  const conversations = React.useMemo(() => {
    const conversationsById = new Map<string, ConversationSummary>();
    for (const page of conversationsQuery.data?.pages ?? []) {
      for (const conversation of page.items) {
        if (!conversationsById.has(conversation.conversationId)) {
          conversationsById.set(conversation.conversationId, conversation);
        }
      }
    }
    return [...conversationsById.values()];
  }, [conversationsQuery.data]);

  const reportConversationsLoaded = React.useEffectEvent(() => {
    onConversationsLoaded?.(conversations);
  });
  React.useEffect(() => {
    if (conversationsQuery.isSuccess && !conversationsQuery.isFetching) {
      reportConversationsLoaded();
    }
  }, [
    conversationsQuery.dataUpdatedAt,
    conversationsQuery.isSuccess,
    conversationsQuery.isFetching,
  ]);

  const matchesCurrentSession = React.useCallback(
    (conversation: ConversationSummary) => conversation.conversationId === currentConversationId,
    [currentConversationId],
  );

  const refreshConversations = React.useCallback(
    (runtime = getApiRuntime()): Promise<void> => {
      if (!projectId) return Promise.resolve();
      const summaryQueryKey = ["project-conversation-summary", projectId] as const;
      const invalidateWithoutRefetch = async () => {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey, exact: true, refetchType: "none" }),
          queryClient.invalidateQueries({ queryKey: summaryQueryKey, refetchType: "none" }),
        ]);
      };
      const canRefetch = () =>
        sameRuntime(runtime) &&
        queryClient.getQueryCache().find({ queryKey, exact: true })?.isActive();
      if (!canRefetch()) return invalidateWithoutRefetch();

      const activeRefresh = refreshStateRef.current;
      if (activeRefresh && sameRuntime(runtime, activeRefresh.runtime)) {
        activeRefresh.refreshAgain = true;
        return activeRefresh.promise;
      }

      const refreshState = {
        runtime,
        promise: Promise.resolve(),
        refreshAgain: false,
      };
      const refresh = async () => {
        do {
          if (!canRefetch()) return invalidateWithoutRefetch();
          refreshState.refreshAgain = false;
          await Promise.all([
            queryClient.cancelQueries({ queryKey, exact: true }),
            queryClient.cancelQueries({ queryKey: summaryQueryKey }),
          ]);
          if (!canRefetch()) return invalidateWithoutRefetch();
          await Promise.all([
            queryClient.refetchQueries({ queryKey, exact: true, type: "active" }),
            queryClient.invalidateQueries({ queryKey: summaryQueryKey, refetchType: "active" }),
          ]);
          if (!canRefetch()) return invalidateWithoutRefetch();
        } while (refreshState.refreshAgain);
      };
      refreshState.promise = refresh().finally(() => {
        if (refreshStateRef.current === refreshState) refreshStateRef.current = null;
      });
      refreshStateRef.current = refreshState;
      return refreshState.promise;
    },
    [projectId, queryClient, queryKey],
  );

  React.useEffect(() => {
    if (observedRefreshSignalRef.current === refreshSignal) return;
    observedRefreshSignalRef.current = refreshSignal;
    void refreshConversations();
  }, [refreshConversations, refreshSignal]);

  const shouldResolveCurrentConversation = Boolean(
    projectId &&
    currentConversationId &&
    conversationsQuery.isSuccess &&
    !conversations.some(matchesCurrentSession),
  );
  const currentConversationQuery = useQuery({
    // 新会话的记录在受理时写入，Turn 开始后 turnId 改变 query key，查询一次即可取得记录。
    // A new conversation's row is written on acceptance; a turn start changes the turnId in the key, so one fetch finds it.
    queryKey: [
      "project-conversation-summary",
      projectId,
      currentConversationId,
      currentConversationTurnId,
    ],
    enabled: shouldResolveCurrentConversation,
    queryFn: async ({ signal }) => {
      try {
        return await getProjectConversationDetails(
          projectId,
          currentConversationId!,
          undefined,
          signal,
        );
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    retry: false,
    staleTime: CONVERSATION_STALE_TIME_MS,
    gcTime: CONVERSATION_GC_TIME_MS,
  });
  const displayedConversations = React.useMemo(() => {
    const current = currentConversationQuery.data;
    return current && !conversations.some((item) => item.conversationId === current.conversationId)
      ? [current, ...conversations]
      : conversations;
  }, [conversations, currentConversationQuery.data]);

  const displayedIds = React.useMemo(
    () => displayedConversations.map(({ conversationId }) => conversationId),
    [displayedConversations],
  );
  const { selectedIds } = retainDisplayedSelection(selection, displayedIds);
  const canReconcileSelection =
    conversationsQuery.data !== undefined &&
    (!shouldResolveCurrentConversation || !currentConversationQuery.isPending);
  React.useEffect(() => {
    if (canReconcileSelection) {
      setSelection((current) => retainDisplayedSelection(current, displayedIds));
    }
  }, [canReconcileSelection, displayedIds, setSelection]);

  const currentConversation = React.useMemo(
    () => displayedConversations.find(matchesCurrentSession) ?? null,
    [displayedConversations, matchesCurrentSession],
  );

  React.useEffect(() => {
    const root = listScrollRef.current;
    const target = loadMoreRef.current;
    // 刷新期间不观察哨兵：fetchNextPage 默认会中断进行中的刷新请求。
    // Skip while a fetch runs: fetchNextPage cancels the in-flight refresh by default.
    if (!root || !target || !conversationsQuery.hasNextPage || conversationsQuery.isFetching)
      return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void conversationsQuery.fetchNextPage();
        }
      },
      { root, rootMargin: "160px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [
    conversationsQuery.fetchNextPage,
    conversationsQuery.hasNextPage,
    conversationsQuery.isFetching,
  ]);

  const isRefreshing = conversationsQuery.isFetching && !conversationsQuery.isFetchingNextPage;

  const handleClearAll = async (runtime: ApiRuntimeConfig) => {
    if (!sameRuntime(runtime)) {
      await refreshConversations(runtime);
      return;
    }
    try {
      await deleteAllProjectConversations(projectId);
      toast.success("All chats cleared");
      onProjectConversationsCleared?.();
      onAllConversationsDeleted();
      await refreshConversations(runtime);
    } catch (error) {
      console.error("Clear all error:", error);
      toast.error("Error clearing chats");
    }
  };

  const handleDeleteConversations = async ({ targets, runtime }: DeleteConfirmation) => {
    let deleted = 0;
    let missing = 0;
    let failed = 0;
    for (const { conversationId } of targets) {
      if (!sameRuntime(runtime)) break;
      let removed: boolean;
      try {
        removed = await deleteProjectConversation(projectId, conversationId);
      } catch (error) {
        console.error("Delete conversation error:", error);
        failed++;
        break;
      }

      if (removed) {
        deleted++;
        onConversationDeleted?.(conversationId);
      } else {
        missing++;
      }
    }

    const unattempted = targets.length - deleted - missing - failed;
    const summary = `Deleted ${deleted}. Already missing ${missing}. Failed ${failed}. Not attempted ${unattempted}.`;
    if (failed || unattempted) toast.error(summary);
    else if (missing) toast.info(summary);
    else toast.success(summary);

    await refreshConversations(runtime);
  };

  const mutationKey = ["delete-conversations", serverId, projectId] as const;
  const mutationFilter = { mutationKey, exact: true };
  const isDeleting = useIsMutating(mutationFilter) > 0;
  const { mutateAsync: deleteConversations } = useMutation({
    mutationKey,
    networkMode: "always",
    retry: false,
    mutationFn: (operation: DeleteConfirmation | ApiRuntimeConfig) =>
      "targets" in operation ? handleDeleteConversations(operation) : handleClearAll(operation),
  });

  const focusConversationControl = (trigger: HTMLElement | null) => {
    if (trigger?.isConnected) {
      trigger.focus();
      return;
    }
    const remainingRow =
      listScrollRef.current?.querySelector<HTMLButtonElement>("[data-conversation-row]");
    (remainingRow ?? newConversationRef.current)?.focus();
  };

  const openDeleteConfirmation = (
    targets: readonly DeleteTarget[],
    trigger: HTMLElement | null,
  ) => {
    if (queryClient.isMutating(mutationFilter) || targets.length === 0) return;
    deleteTriggerRef.current = trigger;
    setDeleteConfirmation({
      serverId,
      projectId,
      runtime: getApiRuntime(),
      targets: targets.map(({ conversationId, title }) => ({ conversationId, title })),
    });
  };

  const confirmDelete = async (operation: DeleteConfirmation | ApiRuntimeConfig) => {
    if (queryClient.isMutating(mutationFilter)) return;
    const isSelection = "targets" in operation;
    const runtime = isSelection ? operation.runtime : operation;
    try {
      if (
        !sameRuntime(runtime) ||
        (isSelection && (operation.serverId !== serverId || operation.projectId !== projectId))
      ) {
        return;
      }
      await deleteConversations(operation);
    } finally {
      if (isSelection) setDeleteConfirmation(null);
      else setClearAllRuntime(null);
    }
  };

  const handleRenameConversation = async () => {
    if (!conversationToRename) {
      return;
    }

    try {
      const updated = await updateProjectConversationTitle(
        projectId,
        conversationToRename.conversationId,
        renameTitle,
      );
      if (!updated) {
        toast.error(renameTitle.trim() ? "Conversation not found" : "Title is required");
        await refreshConversations();
        return;
      }

      toast.success("Conversation renamed");
      setConversationToRename(null);
      setRenameTitle("");
      await refreshConversations();
    } catch (error) {
      console.error("Rename conversation error:", error);
      toast.error("Error renaming conversation");
    }
  };

  return (
    <div className="flex flex-col bg-muted/30 w-full h-full min-h-0">
      <div className="p-3 pl-3 flex items-center justify-between">
        <h2 className="font-semibold text-sm">Conversations</h2>
        <span id={selectedDescriptionId} className="sr-only">
          Selected
        </span>
        <span role="status" className="sr-only">
          {selectedIds.size === 1
            ? "1 conversation selected"
            : `${selectedIds.size} conversations selected`}
        </span>
        <div className="tools">
          {displayedConversations.length > 0 && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  className="cursor-pointer hover:text-destructive"
                  size="sm"
                  variant="ghost"
                  aria-label="Delete All History"
                  disabled={isDeleting}
                  onClick={() => setClearAllRuntime(getApiRuntime())}
                >
                  <Broom className="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Delete All History</TooltipContent>
            </Tooltip>
          )}
          <Button
            className="cursor-pointer"
            size="sm"
            variant="ghost"
            onClick={() => void refreshConversations()}
            disabled={isRefreshing}
            aria-label="Refresh conversations"
          >
            <RotateCw
              className={cn("h-4 w-4", isRefreshing && "animate-spin text-muted-foreground")}
            />
          </Button>
          <Button
            ref={newConversationRef}
            className="cursor-pointer"
            size="sm"
            variant="ghost"
            aria-label="New conversation"
            onClick={async () => {
              await Promise.resolve(onNewConversation());
            }}
          >
            <Plus className="h-4 w-4" />
          </Button>
          {headerActions?.(currentConversation)}
        </div>
      </div>

      <div ref={listScrollRef} className="flex-1 overflow-y-auto agw-scrollbar space-y-px">
        {conversationsQuery.isPending ? (
          <div className="space-y-2 p-1" aria-label="Loading conversations">
            {Array.from({ length: 5 }, (_, index) => (
              <div key={index} className="h-14 animate-pulse rounded-md bg-muted" />
            ))}
          </div>
        ) : conversationsQuery.isError && displayedConversations.length === 0 ? (
          <div className="space-y-3 py-8 text-center text-sm text-muted-foreground">
            <div>Failed to load conversations</div>
            <Button size="sm" variant="outline" onClick={() => void refreshConversations()}>
              Retry
            </Button>
          </div>
        ) : displayedConversations.length === 0 ? (
          <div className="text-center py-8 text-muted-foreground text-sm">No chat history yet</div>
        ) : (
          displayedConversations.map((conversation) => {
            const { conversationId, title } = conversation;
            const isActive = conversationId === currentConversationId;
            const isSelected = selectedIds.has(conversationId);
            const rowButtonId = `${selectedDescriptionId}-${conversationId}`;
            const status = conversationStatuses.get(conversationId) ?? "idle";
            const statusDisplay = status === "idle" ? null : CONVERSATION_STATUS_DISPLAY[status];
            const creatorDisplay = getCreatorDisplay(conversation.extensionId);
            const selectRange = () =>
              setSelection((current) =>
                selectConversationRange(displayedIds, current.anchorId, conversationId),
              );

            return (
              <ContextMenu
                key={conversationId}
                onOpenChange={(open) => {
                  if (open && !isSelected && selectedIds.size > 0) {
                    setSelection((current) => ({ ...current, selectedIds: new Set() }));
                  }
                }}
              >
                <ContextMenuTrigger asChild>
                  <div
                    className={cn(
                      "group relative rounded-md transition-colors",
                      isActive || isSelected
                        ? "bg-accent text-accent-foreground"
                        : "hover:bg-accent/80 hover:text-accent-foreground",
                    )}
                  >
                    <button
                      id={rowButtonId}
                      data-conversation-row
                      type="button"
                      className="flex w-full cursor-pointer select-none items-center rounded-md px-3 py-2.5 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                      aria-label={title || "Untitled"}
                      aria-current={isActive || undefined}
                      aria-describedby={isSelected ? selectedDescriptionId : undefined}
                      {...pointerHandlers}
                      onPointerDown={(event) => {
                        if (!event.shiftKey) pointerHandlers.onPointerDown(event);
                      }}
                      onMouseDown={(event) => {
                        if (event.shiftKey && event.button === 0) {
                          event.preventDefault();
                          event.currentTarget.focus();
                        }
                      }}
                      onClick={(event) => {
                        if (preventSelectionClick(event)) return;
                        if (event.shiftKey) {
                          selectRange();
                          return;
                        }
                        setSelection({ anchorId: conversationId, selectedIds: new Set() });
                        onConversationSelect(conversation, { pinned: false });
                      }}
                      onDoubleClick={(event) => {
                        if (preventSelectionClick(event)) return;
                        if (!event.shiftKey) onConversationSelect(conversation, { pinned: true });
                      }}
                      onKeyDown={(event) => {
                        if (event.shiftKey && event.key === "Enter") {
                          event.preventDefault();
                          selectRange();
                        } else if (
                          event.key === "ContextMenu" ||
                          (event.shiftKey && event.key === "F10")
                        ) {
                          event.preventDefault();
                          const bounds = event.currentTarget.getBoundingClientRect();
                          event.currentTarget.dispatchEvent(
                            new MouseEvent("contextmenu", {
                              bubbles: true,
                              cancelable: true,
                              clientX: bounds.left,
                              clientY: bounds.bottom,
                            }),
                          );
                        }
                      }}
                    >
                      {/* 没有图标时保留位置，标题从同一位置开始。The slot stays without an icon so titles start at the same place. */}
                      <span className="mr-1 flex h-3 w-3 shrink-0 items-center justify-center">
                        {creatorDisplay ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span
                                role="img"
                                aria-label={creatorDisplay.label}
                                className="flex h-3 w-3 items-center justify-center"
                              >
                                <creatorDisplay.icon
                                  aria-hidden="true"
                                  className="h-3 w-3 text-muted-foreground"
                                />
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>{creatorDisplay.label}</TooltipContent>
                          </Tooltip>
                        ) : null}
                      </span>
                      {isSelected && (
                        <Check aria-hidden="true" className="mr-1 size-3.5 shrink-0 text-primary" />
                      )}
                      <span
                        className={cn(
                          "min-w-0 flex-1 select-text truncate text-sm",
                          isActive && "font-semibold",
                        )}
                        data-selectable-text
                      >
                        {title || "Untitled"}
                      </span>
                      <span className="ml-2 flex h-4 w-4 shrink-0 items-center justify-center">
                        {statusDisplay ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span
                                role="img"
                                aria-label={statusDisplay.label}
                                className="flex h-4 w-4 items-center justify-center"
                              >
                                <statusDisplay.icon
                                  aria-hidden="true"
                                  className={cn("h-4 w-4", statusDisplay.className)}
                                />
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>{statusDisplay.label}</TooltipContent>
                          </Tooltip>
                        ) : null}
                      </span>
                    </button>
                    {/* Actions sit left of the status slot 操作按钮位于状态位置左侧 */}
                    {/* An open menu keeps its trigger visible 菜单打开时保持触发按钮可见 */}
                    <div
                      className="absolute inset-y-1 right-0
                        hidden group-hover:flex group-focus-within:flex has-[[data-state=open]]:flex
                        items-center"
                    >
                      {/* Fade the title out before it reaches the actions
                        让标题在进入操作按钮之前淡出 */}
                      <div
                        aria-hidden="true"
                        className="pointer-events-none h-full w-8 bg-linear-to-r from-transparent to-accent"
                      />
                      <div className="flex h-full items-center rounded-md bg-accent px-1">
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-7 w-7 text-muted-foreground"
                          aria-label="Rename conversation"
                          onClick={() => {
                            setConversationToRename(conversation);
                            setRenameTitle(conversation.title || "");
                          }}
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-7 w-7 text-muted-foreground hover:text-destructive"
                          aria-label="Delete conversation"
                          disabled={isDeleting}
                          onClick={() =>
                            openDeleteConfirmation(
                              [conversation],
                              document.getElementById(rowButtonId),
                            )
                          }
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                        {itemActions && itemActions.length > 0 ? (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                size="icon"
                                variant="ghost"
                                className="h-7 w-7 text-muted-foreground"
                                aria-label="More conversation actions"
                              >
                                <MoreHorizontal className="h-4 w-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              {itemActions.map((action) => (
                                <DropdownMenuItem
                                  key={action.id}
                                  className="cursor-pointer"
                                  onSelect={() =>
                                    action.onSelect({
                                      conversationId: conversation.conversationId,
                                      title: conversation.title,
                                    })
                                  }
                                >
                                  {action.icon}
                                  {action.title}
                                </DropdownMenuItem>
                              ))}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent
                  onCloseAutoFocus={(event) => {
                    event.preventDefault();
                    if (!deleteTriggerRef.current)
                      focusConversationControl(document.getElementById(rowButtonId));
                  }}
                >
                  <ContextMenuItem
                    variant="destructive"
                    disabled={isDeleting}
                    onSelect={() =>
                      openDeleteConfirmation(
                        isSelected
                          ? displayedConversations.filter((item) =>
                              selectedIds.has(item.conversationId),
                            )
                          : [conversation],
                        document.getElementById(rowButtonId),
                      )
                    }
                  >
                    <Trash2 />
                    {deleteLabel(isSelected ? selectedIds.size : 1)}
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            );
          })
        )}
        <div ref={loadMoreRef} className="h-1" aria-hidden="true" />
        {conversationsQuery.isFetchingNextPage ? (
          <div className="py-3 text-center text-xs text-muted-foreground">
            Loading more conversations...
          </div>
        ) : conversationsQuery.isFetchNextPageError ? (
          <div className="py-3 text-center">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void conversationsQuery.fetchNextPage()}
            >
              Retry loading more
            </Button>
          </div>
        ) : null}
        {conversationsQuery.isError &&
        displayedConversations.length > 0 &&
        !conversationsQuery.isFetchNextPageError ? (
          <div className="space-y-2 py-3 text-center text-xs text-destructive">
            <div>Failed to refresh conversations</div>
            <Button size="sm" variant="ghost" onClick={() => void refreshConversations()}>
              Retry refresh
            </Button>
          </div>
        ) : null}
      </div>

      <Dialog
        open={Boolean(conversationToRename)}
        onOpenChange={(open) => {
          if (!open) {
            setConversationToRename(null);
            setRenameTitle("");
          }
        }}
      >
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>Rename conversation</DialogTitle>
            <DialogDescription>Update the title shown for this conversation.</DialogDescription>
          </DialogHeader>
          <div className="py-2">
            <Input
              value={renameTitle}
              onChange={(event) => setRenameTitle(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  void handleRenameConversation();
                }
              }}
              placeholder="Conversation title"
              autoFocus
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setConversationToRename(null);
                setRenameTitle("");
              }}
            >
              Cancel
            </Button>
            <Button onClick={() => void handleRenameConversation()} disabled={!renameTitle.trim()}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(deleteConfirmation)}
        onOpenChange={(open) => {
          if (!open && !queryClient.isMutating(mutationFilter)) setDeleteConfirmation(null);
        }}
      >
        <DialogContent
          size="sm"
          showCloseButton={!isDeleting}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancelDeleteRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const trigger = deleteTriggerRef.current;
            deleteTriggerRef.current = null;
            focusConversationControl(trigger);
          }}
        >
          <DialogHeader>
            <DialogTitle>{deleteLabel(deleteConfirmation?.targets.length ?? 1)}</DialogTitle>
            <DialogDescription className="whitespace-normal wrap-break-word break-all">
              {deleteConfirmation?.targets.length === 1
                ? `This will permanently delete "${deleteConfirmation.targets[0]?.title || "Untitled"}" and all executions in this conversation.`
                : "This will permanently delete the selected conversations and all their executions."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              ref={cancelDeleteRef}
              variant="outline"
              disabled={isDeleting}
              onClick={() => {
                if (!queryClient.isMutating(mutationFilter)) setDeleteConfirmation(null);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={isDeleting}
              onClick={() => {
                if (deleteConfirmation) void confirmDelete(deleteConfirmation);
              }}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(clearAllRuntime)}
        onOpenChange={(open) => {
          if (!open && !queryClient.isMutating(mutationFilter)) setClearAllRuntime(null);
        }}
      >
        <DialogContent size="sm" showCloseButton={!isDeleting}>
          <DialogHeader>
            <DialogTitle>Clear all chat history</DialogTitle>
            <DialogDescription>
              This will permanently delete all conversations and executions for this project.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={isDeleting}
              onClick={() => {
                if (!queryClient.isMutating(mutationFilter)) setClearAllRuntime(null);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={isDeleting}
              onClick={() => {
                if (clearAllRuntime) void confirmDelete(clearAllRuntime);
              }}
            >
              Clear all
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
