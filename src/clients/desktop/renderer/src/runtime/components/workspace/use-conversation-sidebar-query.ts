"use client";

import * as React from "react";
import { ApiError, getApiRuntime, type ApiRuntimeConfig } from "@agw/api";
import { executionSessionManager } from "@agw/chat-runtime";
import {
  CancelledError,
  useInfiniteQuery,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from "@agw/components/query";
import {
  getProjectConversationDetails,
  getProjectConversations,
  setProjectConversationFavorite,
  type ConversationPage,
  type ConversationSummary,
} from "@agw/projects";
import {
  conversationTime,
  insertActiveConversation,
  mergeConversationPages,
} from "./conversation-date-groups";

export function sameConversationRuntime(expected: ApiRuntimeConfig): boolean {
  const runtime = getApiRuntime();
  return (
    runtime.baseUrl === expected.baseUrl &&
    runtime.token === expected.token &&
    runtime.explicitAuth === expected.explicitAuth
  );
}

const QUERY_TIMES = {
  staleTime: 30_000,
  gcTime: 30 * 60_000,
  refetchOnMount: "always",
  refetchOnReconnect: "always",
} as const;

type FavoriteChange = {
  conversation: ConversationSummary;
  runtime: ApiRuntimeConfig;
};

function useConversationPages(
  projectId: string,
  queryKey: readonly string[],
  favoritesOnly: boolean,
) {
  const queryClient = useQueryClient();
  const runtime = getApiRuntime();
  return useInfiniteQuery({
    ...QUERY_TIMES,
    queryKey,
    enabled: Boolean(projectId),
    initialPageParam: 1,
    queryFn: async ({ pageParam, signal }) => {
      if (!sameConversationRuntime(runtime)) {
        void queryClient.cancelQueries({ queryKey, exact: true });
        throw new CancelledError();
      }
      const page = await getProjectConversations(projectId, {
        pageIndex: pageParam,
        pageSize: 20,
        favoritesOnly: favoritesOnly || undefined,
        signal,
      });
      if (signal.aborted || !sameConversationRuntime(runtime)) throw new CancelledError();
      for (const item of page.items) conversationTime(item);
      return page;
    },
    getNextPageParam: ({ pageIndex, pageSize, total }) =>
      pageIndex * pageSize < total ? pageIndex + 1 : undefined,
  });
}

export function useConversationSidebarQuery({
  projectId,
  currentConversationId,
  currentConversationTurnId,
  refreshSignal,
}: {
  projectId: string;
  currentConversationId: string | null;
  currentConversationTurnId: string | null;
  refreshSignal: number;
}) {
  const queryClient = useQueryClient();
  const runtime = getApiRuntime();
  const queryKey = React.useMemo(() => ["project-conversations", projectId] as const, [projectId]);
  const favoritesKey = React.useMemo(() => [...queryKey, "favorites"] as const, [queryKey]);
  const summaryKey = React.useMemo(
    () => ["project-conversation-summary", projectId] as const,
    [projectId],
  );
  const refreshState = React.useRef<{ promise: Promise<void>; again: boolean } | null>(null);
  const [isRefreshing, setIsRefreshing] = React.useState(false);
  const detailKey = [...summaryKey, currentConversationId, currentConversationTurnId] as const;

  const conversationsQuery = useConversationPages(projectId, queryKey, false);
  const favoritesQuery = useConversationPages(projectId, favoritesKey, true);
  const favoritePages = favoritesQuery.data?.pages;
  const favorites = React.useMemo(
    () => mergeConversationPages(favoritePages ?? []).filter((item) => item.isFavorite),
    [favoritePages],
  );
  const pages = conversationsQuery.data?.pages;
  const conversations = React.useMemo(() => mergeConversationPages(pages ?? []), [pages]);
  const currentInPages = conversations.find(
    ({ conversationId }) => conversationId === currentConversationId,
  );
  const needsCurrent = Boolean(pages && currentConversationId && !currentInPages);
  const currentConversationQuery = useQuery({
    ...QUERY_TIMES,
    queryKey: detailKey,
    enabled: needsCurrent,
    queryFn: async ({ signal }) => {
      if (!sameConversationRuntime(runtime)) {
        void queryClient.cancelQueries({ queryKey: detailKey, exact: true });
        throw new CancelledError();
      }
      try {
        const current = await getProjectConversationDetails(
          projectId,
          currentConversationId!,
          undefined,
          signal,
        );
        if (signal.aborted || !sameConversationRuntime(runtime)) throw new CancelledError();
        conversationTime(current);
        return current;
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    placeholderData: (previous) =>
      previous?.conversationId === currentConversationId ? previous : undefined,
    retry: false,
  });
  const supplemental = needsCurrent ? currentConversationQuery.data : null;
  const displayed = React.useMemo(
    () => insertActiveConversation(conversations, supplemental),
    [conversations, supplemental],
  );

  const refresh = React.useCallback(
    (expected = getApiRuntime()): Promise<void> => {
      if (!projectId) return Promise.resolve();
      const canRefetch = () =>
        sameConversationRuntime(expected) &&
        queryClient.getQueryCache().find({ queryKey, exact: true })?.isActive();
      const markStale = async () => {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey, refetchType: "none" }),
          queryClient.invalidateQueries({ queryKey: summaryKey, refetchType: "none" }),
        ]);
      };
      if (!canRefetch()) return markStale();

      if (refreshState.current) {
        refreshState.current.again = true;
        return refreshState.current.promise;
      }

      const state = { again: false, promise: Promise.resolve() };
      refreshState.current = state;
      setIsRefreshing(true);
      const refetch = async () => {
        try {
          do {
            state.again = false;
            await Promise.all([
              queryClient.cancelQueries({ queryKey }),
              queryClient.cancelQueries({ queryKey: summaryKey }),
            ]);
            if (!canRefetch()) return markStale();
            await queryClient.invalidateQueries({ queryKey: summaryKey, refetchType: "none" });
            if (!canRefetch()) return markStale();
            await queryClient.invalidateQueries({ queryKey, refetchType: "active" });
            if (!canRefetch()) return markStale();
            await queryClient.refetchQueries(
              { queryKey: summaryKey, type: "active" },
              { cancelRefetch: false },
            );
            if (!canRefetch()) return markStale();
          } while (state.again);
        } finally {
          refreshState.current = null;
          setIsRefreshing(false);
        }
      };
      state.promise = refetch();
      return state.promise;
    },
    [projectId, queryClient, queryKey, summaryKey],
  );

  const observedSignal = React.useRef(refreshSignal);
  React.useEffect(() => {
    if (observedSignal.current === refreshSignal) return;
    observedSignal.current = refreshSignal;
    void refresh();
  }, [refresh, refreshSignal]);

  React.useEffect(() => {
    const reload = () => void refresh();
    window.addEventListener("focus", reload);
    const unsubscribe = executionSessionManager.subscribeReconnected(reload);
    return () => {
      window.removeEventListener("focus", reload);
      unsubscribe();
    };
  }, [refresh]);

  const mutationKey = ["favorite-conversation", projectId];
  const pendingFavorites = useMutationState({
    filters: { mutationKey, status: "pending" },
    select: ({ state }) => (state.variables as FavoriteChange).conversation.conversationId,
  });
  const favoriteMutation = useMutation({
    mutationKey,
    retry: false,
    networkMode: "always",
    mutationFn: async ({ conversation, runtime }: FavoriteChange) => {
      const { conversationId } = conversation;
      const isFavorite = !conversation.isFavorite;
      const inScope = () =>
        sameConversationRuntime(runtime) &&
        queryClient.getQueryCache().find({ queryKey, exact: true })?.isActive();
      if (!inScope()) return;
      await setProjectConversationFavorite(projectId, conversationId, isFavorite);
      if (!inScope()) return;
      const currentKey = [...summaryKey, conversationId];
      await queryClient.cancelQueries({ queryKey: favoritesKey });
      if (!inScope()) return;
      queryClient.setQueryData<InfiniteData<ConversationPage>>(
        queryKey,
        (data) =>
          data && {
            ...data,
            pages: data.pages.map((page) => ({
              ...page,
              items: page.items.map((item) =>
                item.conversationId === conversationId ? { ...item, isFavorite } : item,
              ),
            })),
          },
      );
      queryClient.setQueriesData<ConversationSummary | null>(
        { queryKey: currentKey },
        (item) => item && { ...item, isFavorite },
      );
      queryClient.setQueryData<InfiniteData<ConversationPage>>(
        favoritesKey,
        (data) =>
          data && {
            ...data,
            pages: data.pages.map((page, index) => {
              const items = page.items.filter((item) => item.conversationId !== conversationId);
              if (index === 0 && isFavorite) items.unshift({ ...conversation, isFavorite });
              return { ...page, items, total: page.total + (isFavorite ? 1 : -1) };
            }),
          },
      );
      if (
        queryClient.isFetching({ queryKey, exact: true }) ||
        queryClient.isFetching({ queryKey: currentKey })
      )
        return refresh(runtime);
      await queryClient.invalidateQueries({ queryKey: favoritesKey });
    },
  });

  const { fetchNextPage, hasNextPage, isError, isFetching } = conversationsQuery;
  const loadNextPage = React.useCallback(() => {
    if (
      !hasNextPage ||
      refreshState.current ||
      queryClient.getQueryState(queryKey)?.fetchStatus !== "idle"
    )
      return;
    return fetchNextPage({ cancelRefetch: false });
  }, [fetchNextPage, hasNextPage, queryClient, queryKey]);

  return {
    conversationsQuery,
    favoritesQuery,
    favorites,
    pendingFavorites,
    favoriteMutation,
    currentConversationQuery,
    currentConversation: currentInPages ?? supplemental ?? null,
    currentFromDetails: Boolean(supplemental),
    currentError: needsCurrent && currentConversationQuery.isError,
    displayed,
    refresh,
    loadNextPage,
    isRefreshing,
    canAutoLoad: hasNextPage && !isError && !isFetching && !isRefreshing,
  };
}
