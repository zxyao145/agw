"use client";

import * as React from "react";
import { ApiError, getApiRuntime, type ApiRuntimeConfig } from "@agw/api";
import { CancelledError, useInfiniteQuery, useQuery, useQueryClient } from "@agw/components/query";
import { getProjectConversationDetails, getProjectConversations } from "@agw/projects";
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

const QUERY_TIMES = { staleTime: 30_000, gcTime: 30 * 60_000 };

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
  const summaryKey = React.useMemo(
    () => ["project-conversation-summary", projectId] as const,
    [projectId],
  );
  const refreshState = React.useRef<{ promise: Promise<void>; again: boolean } | null>(null);
  const [isRefreshing, setIsRefreshing] = React.useState(false);
  const detailKey = [...summaryKey, currentConversationId, currentConversationTurnId] as const;

  const conversationsQuery = useInfiniteQuery({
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
        signal,
      });
      for (const item of page.items) conversationTime(item);
      return page;
    },
    getNextPageParam: ({ pageIndex, pageSize, total }) =>
      pageIndex * pageSize < total ? pageIndex + 1 : undefined,
  });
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
          queryClient.invalidateQueries({ queryKey, exact: true, refetchType: "none" }),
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
              queryClient.cancelQueries({ queryKey, exact: true }),
              queryClient.cancelQueries({ queryKey: summaryKey }),
            ]);
            if (!canRefetch()) return markStale();
            await queryClient.invalidateQueries({ queryKey: summaryKey, refetchType: "none" });
            if (!canRefetch()) return markStale();
            await queryClient.invalidateQueries({ queryKey, exact: true, refetchType: "active" });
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
