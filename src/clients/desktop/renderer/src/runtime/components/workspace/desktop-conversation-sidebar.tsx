"use client";

import * as React from "react";
import { getApiRuntime, type ApiRuntimeConfig } from "@agw/api";
import { useChatProject, useExecutionPlatform, type ChatConversationSidebarProps } from "@agw/chat";
import { executionSessionManager } from "@agw/chat-runtime";
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Skeleton,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  cn,
} from "@agw/components";
import { useIsMutating, useMutation, useQueryClient } from "@agw/components/query";
import {
  deleteAllProjectConversations,
  deleteProjectConversation,
  updateProjectConversationTitle,
  type ConversationRangeSelection,
  type ConversationSummary,
} from "@agw/projects";
import { Broom, ChevronRight, Plus, RotateCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  conversationTime,
  groupConversationsByDate,
  nextLocalMidnight,
} from "./conversation-date-groups";
import {
  conversationRowKey,
  retainVisibleSelection,
  selectConversationRange,
} from "./conversation-range-selection";
import { DesktopConversationRow, deleteConversationLabel } from "./desktop-conversation-row";
import { DesktopConversationSettings } from "./desktop-conversation-settings";
import {
  sameConversationRuntime,
  useConversationSidebarQuery,
} from "./use-conversation-sidebar-query";

type DeleteTarget = Pick<ConversationSummary, "conversationId" | "title">;
type DeleteConfirmation = {
  serverId: string;
  projectId: string;
  runtime: ApiRuntimeConfig;
  targets: readonly DeleteTarget[] | "all";
};

const LOAD_MORE_MARGIN = 160;

export function DesktopConversationSidebar(props: ChatConversationSidebarProps) {
  const { selectedProjectId } = useChatProject();
  const { serverId } = useExecutionPlatform();
  return (
    <ScopedConversationSidebar
      key={JSON.stringify([serverId, selectedProjectId])}
      serverId={serverId}
      projectId={selectedProjectId ?? ""}
      {...props}
    />
  );
}

function useLocalCalendar(): Date {
  const [now, setNow] = React.useState(() => new Date());
  React.useEffect(() => {
    let timer: number;
    const check = () => {
      window.clearTimeout(timer);
      const current = new Date();
      setNow(current);
      timer = window.setTimeout(check, nextLocalMidnight(current).getTime() - current.getTime());
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") check();
    };
    check();
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);
  return now;
}

function ScopedConversationSidebar({
  serverId,
  projectId,
  currentConversationId,
  rangeSelection,
  keepDraftOnClear,
  itemActions,
  onConversationSelect,
  onConversationsLoaded,
  onNewConversation,
  onAllConversationsDeleted,
  onConversationDeleted,
}: ChatConversationSidebarProps & { serverId: string; projectId: string }) {
  const workspace = useChatProject();
  const queryClient = useQueryClient();
  const runtime = getApiRuntime();
  const currentConversationTurnId =
    projectId && currentConversationId
      ? (executionSessionManager.conversationStatuses.get(
          { serverId, projectId },
          currentConversationId,
        )?.turnId ?? null)
      : null;
  const {
    conversationsQuery,
    favoritesQuery,
    favorites,
    pendingFavorites,
    favoriteMutation,
    currentConversationQuery,
    currentConversation,
    currentFromDetails,
    currentError,
    displayed,
    refresh,
    loadNextPage,
    canAutoLoad,
    isRefreshing,
  } = useConversationSidebarQuery({
    projectId,
    currentConversationId,
    currentConversationTurnId,
    refreshSignal: workspace.conversationListRefreshSignal,
  });

  const now = useLocalCalendar();
  const groups = React.useMemo(() => {
    const dates = groupConversationsByDate(displayed, now);
    if (favorites.length) {
      dates.unshift({
        dateKey: "favorites",
        label: "Favorites",
        items: favorites.map((conversation) => ({
          conversation,
          time: conversationTime(conversation),
        })),
      });
    }
    return dates;
  }, [displayed, favorites, now]);
  const loaded = React.useMemo(() => {
    const byId = new Map(displayed.map((item) => [item.conversationId, item]));
    for (const item of favorites) {
      if (!byId.has(item.conversationId)) byId.set(item.conversationId, item);
    }
    return [...byId.values()];
  }, [displayed, favorites]);
  const [collapsed, setCollapsed] = React.useState<ReadonlySet<string>>(() => new Set());
  const localSelection = React.useState<ConversationRangeSelection>(() => ({
    anchorId: null,
    selectedIds: new Set(),
  }));
  const [selection, setSelection] = rangeSelection ?? localSelection;
  const visibleIds = React.useMemo(
    () =>
      groups.flatMap(({ dateKey, items }) =>
        collapsed.has(dateKey)
          ? []
          : items.map(({ conversation }) =>
              conversationRowKey(dateKey, conversation.conversationId),
            ),
      ),
    [groups, collapsed],
  );
  const { selectedIds } = retainVisibleSelection(selection, visibleIds);
  const listId = React.useId();
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const sentinelRef = React.useRef<HTMLDivElement>(null);
  const newConversationRef = React.useRef<HTMLButtonElement>(null);
  const cancelDeleteRef = React.useRef<HTMLButtonElement>(null);
  const deleteTrigger = React.useRef<HTMLElement | null>(null);
  const removedFavoriteFocus = React.useRef<string | null>(null);
  // 每组共用一个菜单，在右键或长按事件冒泡到组之前记下目标。
  // Each group shares a menu. Capture the row before right-click or long press reaches the group.
  const menuTarget = React.useRef<{ rowKey: string; conversationId: string } | null>(null);
  const [menuId, setMenuId] = React.useState<string | null>(null);
  const autoLoadPause = React.useRef<"history-reveal" | "collapsed" | null>(null);
  const previousScrollTop = React.useRef(0);
  const reveal = React.useRef<{
    id: string | null;
    pending: boolean;
    follow: { pageCount: number; minScrollTop: number; maxScrollTop: number } | null;
  }>({
    id: null,
    pending: false,
    follow: null,
  });
  const pageCount = conversationsQuery.data?.pages.length ?? 0;
  const hasNextPage = conversationsQuery.hasNextPage;
  const activeGroup = currentConversationId
    ? groups.find(
        ({ dateKey, items }) =>
          (dateKey !== "favorites" || !collapsed.has(dateKey)) &&
          items.some(({ conversation }) => conversation.conversationId === currentConversationId),
      )
    : undefined;

  const reportLoaded = React.useEffectEvent(() => onConversationsLoaded?.(loaded));
  React.useEffect(() => {
    if (conversationsQuery.data || favoritesQuery.data) reportLoaded();
  }, [conversationsQuery.data, favoritesQuery.data, loaded]);

  React.useEffect(() => {
    if (conversationsQuery.data)
      setSelection((current) => retainVisibleSelection(current, visibleIds));
  }, [conversationsQuery.data, setSelection, visibleIds]);

  React.useLayoutEffect(() => {
    if (reveal.current.id !== currentConversationId)
      reveal.current = {
        id: currentConversationId,
        pending: currentConversationId !== null,
        follow: null,
      };
    const root = scrollRef.current;
    if (!root || !activeGroup || !currentConversationId || favoritesQuery.isLoading) return;
    const { pending, follow } = reveal.current;
    const pageAdded = follow !== null && pageCount > follow.pageCount;
    if (pageAdded) {
      reveal.current.follow = null;
      if (autoLoadPause.current === "history-reveal") previousScrollTop.current = root.scrollTop;
    }
    // 新页可能排在活动行之前。用户仍在查看该行时，继续保持它可见。
    // New pages may precede the active row. Keep it visible while it is still in view.
    const wasInView =
      pageAdded && root.scrollTop >= follow.minScrollTop && root.scrollTop <= follow.maxScrollTop;
    if (!pending && !wasInView) return;
    if (collapsed.has(activeGroup.dateKey)) {
      if (!pending) return;
      setCollapsed((current) => {
        const next = new Set(current);
        next.delete(activeGroup.dateKey);
        return next;
      });
      return;
    }
    const row = document.getElementById(
      `${listId}-${conversationRowKey(activeGroup.dateKey, currentConversationId)}`,
    );
    if (row) {
      reveal.current.pending = false;
      // 历史行的自动定位可以把哨兵带入视野，等待用户继续滚动。
      // Revealing a historical row can bring the sentinel into view. Wait for the user to scroll.
      const isHistory = activeGroup.dateKey !== "favorites";
      if (isHistory && (currentFromDetails || pageAdded)) autoLoadPause.current = "history-reveal";
      row.scrollIntoView({ behavior: "instant", block: "nearest" });
      previousScrollTop.current = root.scrollTop;
      if (isHistory && currentFromDetails && hasNextPage) {
        const viewport = root.getBoundingClientRect();
        const bounds = row.getBoundingClientRect();
        reveal.current.follow = {
          pageCount,
          minScrollTop: root.scrollTop + bounds.bottom - viewport.bottom,
          maxScrollTop: root.scrollTop + bounds.top - viewport.top,
        };
      } else {
        reveal.current.follow = null;
      }
    }
  }, [
    activeGroup,
    collapsed,
    currentConversationId,
    currentFromDetails,
    favoritesQuery.isLoading,
    hasNextPage,
    listId,
    pageCount,
  ]);

  React.useLayoutEffect(() => {
    const id = removedFavoriteFocus.current;
    if (!id || favorites.some((item) => item.conversationId === id)) return;
    removedFavoriteFocus.current = null;
    const history = document.getElementById(`${listId}-history:${id}`);
    if (
      document.activeElement !== document.body &&
      !history?.parentElement?.contains(document.activeElement)
    )
      return;
    const adjacent = scrollRef.current?.querySelector<HTMLButtonElement>("[data-conversation-row]");
    (history ?? adjacent ?? newConversationRef.current)?.focus();
  }, [favorites, listId]);

  const loadingPage = React.useRef<{ pageCount: number; listHeight: number } | null>(null);
  const readListHeight = React.useCallback(() => {
    // 哨兵的位置也能反映短列表的高度。The sentinel measures the content even when the list is shorter than the viewport.
    const root = scrollRef.current;
    const sentinel = sentinelRef.current;
    return root && sentinel
      ? sentinel.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop
      : 0;
  }, []);
  const tryLoadNextPage = React.useCallback(() => {
    if (loadingPage.current) return;
    const listHeight = readListHeight();
    const fetch = loadNextPage();
    if (fetch) loadingPage.current = { pageCount, listHeight };
  }, [loadNextPage, pageCount, readListHeight]);

  React.useLayoutEffect(() => {
    const loading = loadingPage.current;
    if (!loading || conversationsQuery.isFetchingNextPage) return;
    if (
      autoLoadPause.current === null &&
      pageCount > loading.pageCount &&
      readListHeight() <= loading.listHeight
    )
      autoLoadPause.current = "collapsed";
    loadingPage.current = null;
  }, [
    conversationsQuery.isFetchingNextPage,
    pageCount,
    conversationsQuery.dataUpdatedAt,
    readListHeight,
  ]);

  React.useEffect(() => {
    const root = scrollRef.current;
    const target = sentinelRef.current;
    if (!root || !target || !canAutoLoad) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (autoLoadPause.current === null && entries.some((entry) => entry.isIntersecting))
          tryLoadNextPage();
      },
      { root, rootMargin: `${LOAD_MORE_MARGIN}px` },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [canAutoLoad, tryLoadNextPage]);

  const resumeAutoLoad = () => {
    if (autoLoadPause.current === null) return;
    autoLoadPause.current = null;
    const root = scrollRef.current;
    if (
      canAutoLoad &&
      root &&
      readListHeight() - root.scrollTop <= root.clientHeight + LOAD_MORE_MARGIN
    )
      tryLoadNextPage();
  };

  const [deleteConfirmation, setDeleteConfirmation] = React.useState<DeleteConfirmation | null>(
    null,
  );
  const [rename, setRename] = React.useState<{
    id: string;
    title: string;
    runtime: ApiRuntimeConfig;
  } | null>(null);
  const deleteFilter = { mutationKey: ["delete-conversations", serverId, projectId], exact: true };
  const isDeleting = useIsMutating(deleteFilter) > 0;
  const deleteMutation = useMutation({
    mutationKey: deleteFilter.mutationKey,
    networkMode: "always",
    retry: false,
    mutationFn: async ({ runtime, targets }: DeleteConfirmation) => {
      if (!sameConversationRuntime(runtime)) return;
      if (targets === "all") {
        const cleared = await deleteAllProjectConversations(projectId);
        if (!sameConversationRuntime(runtime) || !scrollRef.current) return;
        if (cleared) {
          workspace.handleProjectConversationsCleared(keepDraftOnClear);
          onAllConversationsDeleted();
          toast.success("All chats cleared");
        } else {
          toast.error("Project not found");
        }
        await refresh(runtime);
        return;
      }

      let deleted = 0;
      let missing = 0;
      let failed = 0;
      for (const { conversationId } of targets) {
        if (!sameConversationRuntime(runtime)) break;
        try {
          const removed = await deleteProjectConversation(projectId, conversationId);
          if (!sameConversationRuntime(runtime) || !scrollRef.current) return;
          if (removed) {
            deleted++;
            workspace.handleConversationDeleted(conversationId);
            onConversationDeleted?.(conversationId);
          } else missing++;
        } catch (error) {
          failed++;
          console.error("Delete conversation error", error);
          break;
        }
      }
      const unattempted = targets.length - deleted - missing - failed;
      const summary = `Deleted ${deleted}. Already missing ${missing}. Failed ${failed}. Not attempted ${unattempted}.`;
      if (failed || unattempted) toast.error(summary);
      else if (missing) toast.info(summary);
      else toast.success(summary);
      await refresh(runtime);
    },
    onSettled: () => setDeleteConfirmation(null),
  });
  const renameMutation = useMutation({
    retry: false,
    networkMode: "always",
    mutationFn: async ({ id, title, runtime }: NonNullable<typeof rename>) => {
      if (!sameConversationRuntime(runtime)) return;
      const renamed = await updateProjectConversationTitle(projectId, id, title);
      if (!sameConversationRuntime(runtime) || !scrollRef.current) return;
      if (renamed) {
        toast.success("Conversation renamed");
        setRename(null);
      } else toast.error("Conversation not found");
      await refresh(runtime);
    },
  });

  const openDelete = (targets: readonly DeleteTarget[] | "all", trigger: HTMLElement | null) => {
    if (queryClient.isMutating(deleteFilter) || (targets !== "all" && targets.length === 0)) return;
    deleteTrigger.current = trigger;
    setDeleteConfirmation({ targets, runtime, serverId, projectId });
  };
  const focusRow = (trigger: HTMLElement | null) => {
    const fallback = scrollRef.current?.querySelector<HTMLButtonElement>("[data-conversation-row]");
    (trigger?.isConnected ? trigger : (fallback ?? newConversationRef.current))?.focus();
  };
  const targets = deleteConfirmation?.targets;
  const clearAll = targets === "all";
  const singleTarget = targets !== "all" && targets?.length === 1 ? targets[0] : undefined;

  return (
    <div className="agw-conversation-sidebar">
      <div className="agw-conversation-header agw-sidebar-header">
        <h2 className="agw-sidebar-title">Conversations</h2>
        <span role="status" className="sr-only">
          {selectedIds.size === 1
            ? "1 conversation selected"
            : `${selectedIds.size} conversations selected`}
        </span>
        <div className="agw-conversation-tools agw-toolbar tools">
          {loaded.length > 0 && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  className="cursor-pointer hover:text-destructive"
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Delete All History"
                  disabled={isDeleting}
                  onClick={(event) => openDelete("all", event.currentTarget)}
                >
                  <Broom />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Delete All History</TooltipContent>
            </Tooltip>
          )}
          <Button
            className="cursor-pointer"
            size="icon-sm"
            variant="ghost"
            onClick={() => void refresh()}
            disabled={
              !projectId ||
              isRefreshing ||
              (conversationsQuery.isFetching && !conversationsQuery.isFetchingNextPage)
            }
            aria-label="Refresh conversations"
          >
            <RotateCw
              className={cn(
                (isRefreshing || conversationsQuery.isRefetching) &&
                  "animate-spin text-muted-foreground",
              )}
            />
          </Button>
          <Button
            ref={newConversationRef}
            className="cursor-pointer"
            size="icon-sm"
            variant="ghost"
            aria-label="New conversation"
            onClick={onNewConversation}
          >
            <Plus />
          </Button>
          <DesktopConversationSettings
            serverId={serverId}
            projectId={projectId}
            conversationId={currentConversationId}
            currentConversation={currentConversation}
            running={Boolean(
              currentConversationId &&
              workspace.conversationStatuses.get(currentConversationId) === "running",
            )}
            getDraft={workspace.getSettingsDraft}
            onSave={workspace.saveSettings}
          />
        </div>
      </div>
      <div
        ref={scrollRef}
        className="agw-conversation-scroll agw-scrollbar flex-1 overflow-y-auto"
        onScroll={(event) => {
          const scrollTop = event.currentTarget.scrollTop;
          if (scrollTop > previousScrollTop.current) resumeAutoLoad();
          previousScrollTop.current = scrollTop;
        }}
        onWheel={(event) => {
          if (event.deltaY > 0) resumeAutoLoad();
        }}
      >
        {favoritesQuery.isError && !favoritesQuery.isFetchNextPageError && (
          <QueryNotice
            message="Failed to load favorites"
            retryLabel="Retry favorites"
            retry={() => void favoritesQuery.refetch()}
          />
        )}
        {projectId && conversationsQuery.isPending ? (
          <div className="space-y-2 p-3" aria-label="Loading conversations">
            {Array.from({ length: 5 }, (_, index) => (
              <Skeleton key={index} className="h-8" />
            ))}
          </div>
        ) : conversationsQuery.isError && !conversationsQuery.data ? (
          <QueryNotice
            message="Failed to load conversations"
            retryLabel="Retry"
            retry={() => void refresh()}
          />
        ) : groups.length === 0 && !currentConversationQuery.isLoading && !currentError ? (
          <p className="px-3 py-2 text-sm text-muted-foreground">No chat history yet</p>
        ) : null}
        {groups.map(({ dateKey, label, items }) => {
          const contentId = `${listId}-date-${dateKey}`;
          const menuItem = menuId
            ? items.find(
                ({ conversation }) =>
                  conversationRowKey(dateKey, conversation.conversationId) === menuId,
              )?.conversation
            : null;
          const menuUsesSelection = menuItem && selectedIds.has(menuItem.conversationId);
          return (
            <Collapsible
              key={dateKey}
              className="agw-conversation-group mb-2 last:mb-0"
              open={!collapsed.has(dateKey)}
              onOpenChange={(open) => {
                setCollapsed((current) => {
                  const next = new Set(current);
                  if (open) next.delete(dateKey);
                  else next.add(dateKey);
                  return next;
                });
                if (open)
                  requestAnimationFrame(() => {
                    if (autoLoadPause.current === "collapsed") resumeAutoLoad();
                  });
              }}
            >
              <CollapsibleTrigger asChild aria-controls={contentId}>
                <Button
                  variant="ghost"
                  className="agw-conversation-date group sticky top-0 z-10 h-7 w-full cursor-pointer justify-start gap-1.5 rounded-none bg-sidebar px-3 text-xs font-semibold text-muted-foreground tabular-nums hover:bg-accent focus-visible:ring-inset dark:hover:bg-accent"
                >
                  <ChevronRight
                    className="size-3 group-data-[state=open]:rotate-90"
                    aria-hidden="true"
                  />
                  {label}
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent id={contentId} className="agw-conversation-items mt-1">
                <ContextMenu
                  onOpenChange={(open) => {
                    const target = menuTarget.current;
                    menuTarget.current = null;
                    if (!open || !target) return;
                    setMenuId(target.rowKey);
                    if (!selectedIds.has(target.conversationId) && selectedIds.size > 0)
                      setSelection((current) => ({ ...current, selectedIds: new Set() }));
                  }}
                >
                  <ContextMenuTrigger asChild>
                    <div>
                      {items.map((item) => {
                        const { conversationId, title } = item.conversation;
                        const rowKey = conversationRowKey(dateKey, conversationId);
                        const rowId = `${listId}-${rowKey}`;
                        const isSelected = selectedIds.has(conversationId);
                        return (
                          <DesktopConversationRow
                            key={rowKey}
                            item={item}
                            rowId={rowId}
                            active={conversationId === currentConversationId}
                            selected={isSelected}
                            status={workspace.conversationStatuses.get(conversationId)}
                            actions={itemActions}
                            isDeleting={isDeleting}
                            isSavingFavorite={pendingFavorites.includes(conversationId)}
                            onToggleFavorite={() => {
                              if (
                                item.conversation.isFavorite &&
                                (dateKey === "favorites" || favorites.length === 1)
                              )
                                removedFavoriteFocus.current = conversationId;
                              favoriteMutation.mutate(
                                { conversation: item.conversation, runtime },
                                {
                                  onError: () => {
                                    removedFavoriteFocus.current = null;
                                  },
                                },
                              );
                            }}
                            onSelectRange={() =>
                              setSelection((current) =>
                                selectConversationRange(visibleIds, current.anchorId, rowKey),
                              )
                            }
                            onSelect={(pinned) => {
                              reveal.current = { id: conversationId, pending: false, follow: null };
                              document
                                .getElementById(rowId)
                                ?.scrollIntoView({ block: "nearest", behavior: "instant" });
                              setSelection({ anchorId: rowKey, selectedIds: new Set() });
                              onConversationSelect(item.conversation, { pinned });
                            }}
                            onRename={() => setRename({ id: conversationId, title, runtime })}
                            onDelete={() =>
                              openDelete(
                                [{ conversationId, title }],
                                document.getElementById(rowId),
                              )
                            }
                            onContextTarget={() => {
                              menuTarget.current = { rowKey, conversationId };
                            }}
                          />
                        );
                      })}
                    </div>
                  </ContextMenuTrigger>
                  {menuItem && (
                    <ContextMenuContent
                      onCloseAutoFocus={(event) => {
                        event.preventDefault();
                        if (!deleteTrigger.current)
                          focusRow(document.getElementById(`${listId}-${menuId}`));
                        setMenuId((current) => (current === menuId ? null : current));
                      }}
                    >
                      <ContextMenuItem
                        variant="destructive"
                        className="cursor-pointer"
                        disabled={isDeleting}
                        onSelect={() => {
                          const targets = menuUsesSelection
                            ? loaded.filter((row) => selectedIds.has(row.conversationId))
                            : [menuItem];
                          openDelete(
                            targets.map(({ conversationId, title }) => ({ conversationId, title })),
                            document.getElementById(`${listId}-${menuId}`),
                          );
                        }}
                      >
                        <Trash2 />
                        {deleteConversationLabel(menuUsesSelection ? selectedIds.size : 1)}
                      </ContextMenuItem>
                    </ContextMenuContent>
                  )}
                </ContextMenu>
                {dateKey === "favorites" && favoritesQuery.hasNextPage && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="w-full cursor-pointer justify-start px-3 text-xs text-muted-foreground"
                    disabled={favoritesQuery.isFetching}
                    onClick={() => void favoritesQuery.fetchNextPage({ cancelRefetch: false })}
                  >
                    {favoritesQuery.isFetchNextPageError
                      ? "Retry loading more favorites"
                      : "Load more"}
                  </Button>
                )}
              </CollapsibleContent>
            </Collapsible>
          );
        })}
        <div ref={sentinelRef} className="h-1" aria-hidden="true" />
        {conversationsQuery.isFetchingNextPage && (
          <p role="status" className="px-3 py-2 text-xs text-muted-foreground">
            Loading more conversations…
          </p>
        )}
        {conversationsQuery.isFetchNextPageError && (
          <QueryNotice
            message="Failed to load more conversations"
            retryLabel="Retry loading more"
            retry={tryLoadNextPage}
          />
        )}
        {conversationsQuery.isRefetchError && !conversationsQuery.isFetchNextPageError && (
          <QueryNotice
            message="Failed to refresh conversations"
            retryLabel="Retry refresh"
            retry={() => void refresh()}
          />
        )}
        {currentError && (
          <QueryNotice
            message="Failed to load the active conversation"
            retryLabel="Retry active conversation"
            retry={() => void currentConversationQuery.refetch()}
          />
        )}
      </div>

      <Dialog
        open={rename !== null}
        onOpenChange={(open) => {
          if (!open && !renameMutation.isPending) setRename(null);
        }}
      >
        <DialogContent
          size="sm"
          showCloseButton={!renameMutation.isPending}
          className="p-4 [&>[data-slot=dialog-close]]:cursor-pointer"
        >
          <form
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (rename?.title.trim() && !renameMutation.isPending) renameMutation.mutate(rename);
            }}
          >
            <DialogHeader>
              <DialogTitle>Rename conversation</DialogTitle>
              <DialogDescription>Update the title shown for this conversation.</DialogDescription>
            </DialogHeader>
            <Input
              value={rename?.title ?? ""}
              onChange={(event) =>
                setRename((current) => current && { ...current, title: event.target.value })
              }
              aria-label="Conversation title"
              placeholder="Conversation title"
              disabled={renameMutation.isPending}
            />
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className="cursor-pointer"
                disabled={renameMutation.isPending}
                onClick={() => setRename(null)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                className="cursor-pointer"
                disabled={!rename?.title.trim() || renameMutation.isPending}
              >
                Save
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog
        open={deleteConfirmation !== null}
        onOpenChange={(open) => {
          if (!open && !queryClient.isMutating(deleteFilter)) setDeleteConfirmation(null);
        }}
      >
        <DialogContent
          size="sm"
          showCloseButton={!isDeleting}
          className="gap-3 p-4 [&>[data-slot=dialog-close]]:cursor-pointer"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancelDeleteRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            focusRow(deleteTrigger.current);
            deleteTrigger.current = null;
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {clearAll
                ? "Clear all chat history"
                : deleteConversationLabel(deleteConfirmation?.targets.length ?? 1)}
            </DialogTitle>
            <DialogDescription className="wrap-anywhere">
              {clearAll
                ? "This will permanently delete all conversations and executions for this project."
                : singleTarget
                  ? `This will permanently delete "${singleTarget.title || "Untitled"}" and all executions in this conversation.`
                  : "This will permanently delete the selected conversations and all their executions."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              ref={cancelDeleteRef}
              variant="outline"
              className="cursor-pointer"
              disabled={isDeleting}
              onClick={() => {
                if (!queryClient.isMutating(deleteFilter)) setDeleteConfirmation(null);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              className="cursor-pointer"
              disabled={isDeleting}
              onClick={() => {
                if (!deleteConfirmation || queryClient.isMutating(deleteFilter)) return;
                const {
                  serverId: expectedServer,
                  projectId: expectedProject,
                  runtime,
                } = deleteConfirmation;
                if (
                  expectedServer !== serverId ||
                  expectedProject !== projectId ||
                  !sameConversationRuntime(runtime)
                ) {
                  setDeleteConfirmation(null);
                  return;
                }
                deleteMutation.mutate(deleteConfirmation);
              }}
            >
              {clearAll ? "Clear all" : "Delete"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function QueryNotice({
  message,
  retryLabel,
  retry,
}: {
  message: string;
  retryLabel: string;
  retry: () => void;
}) {
  return (
    <div className="space-y-1 px-3 py-2 text-xs text-destructive">
      <p role="status">{message}</p>
      <Button size="sm" variant="outline" className="cursor-pointer" onClick={retry}>
        {retryLabel}
      </Button>
    </div>
  );
}
