import React from "react";
import pLimit from "p-limit";
import { AppState } from "react-native";
import {
  useInfiniteQuery,
  useQueries,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from "@tanstack/react-query";
import {
  buildChatTargetOptions,
  getTargetValue,
  type AgwApiClient,
  type AiMessage,
  type components,
} from "@agw/api";
import {
  getAgentflowCheckpointMessage,
  getAgentSuggestionQueryParams,
  isReplyRequest,
  toCommandSource,
  type AgentflowCheckpointAvailability,
} from "@agw/chat-core";
import {
  ChatHttpClient,
  ExecutionSessionManager,
  type ExecutionReconnectState,
} from "@agw/chat-runtime";
import { updateNodePermissionModes, type AsyncQuestionAnswerInput } from "@agw/execution-core";
import {
  createProjectConversationService,
  createProjectFilesService,
  getConversationActivity,
  type ConversationPage,
  type ProjectConversationService,
} from "@agw/projects-core";
import { getDefaultChatTargetValue } from "./chat-targets";
import { NativeConversation, errorText, readRecent, type TaskNotice } from "./native-conversation";
import type {
  NativeChatBindings,
  NativeAgentNodeCapability,
  NativeNodeMode,
  NativeAgentSuggestionGroup,
} from "./native-chat-provider";

export type Project = components["schemas"]["ProjectResponse"];
export type Agent = components["schemas"]["AgentListResponse"];
export type Agentflow = components["schemas"]["AgentflowDto"];
export type AgentSuggestion = components["schemas"]["AgentSuggestionResponse"];
export type NativeVerifiedServer = {
  profile: { id: string; serverUrl: string };
  client: AgwApiClient;
  token: string;
};
export type { TaskNotice } from "./native-conversation";
export type NativeWorkspaceContextValue = Omit<
  NativeChatBindings,
  "projects" | "selectedProject" | "submitAsyncQuestionAnswer"
> & {
  projects: Project[];
  agents: Agent[];
  messages: AiMessage[];
  selectedProject: Project | null;
  selectedDirectoryId: string | null;
  selectDirectory(id: string | null): void;
  isDependenciesLoading: boolean;
  isChatLoading: boolean;
  isAnyExecuting: boolean;
  reconnectState: ExecutionReconnectState | null;
  checkpointAvailability: AgentflowCheckpointAvailability[];
  conversationService: ProjectConversationService | null;
  error: string | null;
  newChat(): void;
  submitAsyncQuestionAnswer(input: AsyncQuestionAnswerInput): Promise<boolean>;
  resumeCheckpoint(id: string): Promise<void>;
  clearCurrentConversation(): Promise<void>;
  refreshDependencies(): Promise<void>;
  retry(): void;
};
const WorkspaceContext = React.createContext<NativeWorkspaceContextValue | null>(null);
export function useNativeWorkspace() {
  const value = React.useContext(WorkspaceContext);
  if (!value) throw new Error("useNativeWorkspace must be used inside NativeWorkspaceProvider.");
  return value;
}

type Props = React.PropsWithChildren<{
  verifiedServer: NativeVerifiedServer | null;
  onNotice?: (notice: TaskNotice) => void;
}>;
let nextWorkspaceScope = 0;

export function NativeWorkspaceProvider(props: Props) {
  const server = props.verifiedServer;
  const scope = React.useMemo(
    () => "session-" + ++nextWorkspaceScope,
    [server?.profile.id, server?.profile.serverUrl, server?.token],
  );
  const queryClient = useQueryClient();
  React.useEffect(
    () => () => {
      const filter = { queryKey: ["mobile", scope] };
      void queryClient.cancelQueries(filter).then(() => queryClient.removeQueries(filter));
    },
    [queryClient, scope],
  );
  return <NativeWorkspaceSession key={scope} {...props} scope={scope} />;
}

function NativeWorkspaceSession({
  verifiedServer: server,
  children,
  scope,
  onNotice,
}: Props & { scope: string }) {
  "use no memo";
  const api = server?.client;
  const serverId = server?.profile.id ?? "";
  const queryClient = useQueryClient();
  const [, change] = React.useReducer((version: number) => version + 1, 0);
  const notice = React.useRef(onNotice);
  notice.current = onNotice;
  const [chat] = React.useState(() =>
    server
      ? new ChatHttpClient({
          api: server.client,
          identity: () => ({ baseUrl: server.profile.serverUrl, token: server.token }),
          execution: () => ({
            baseUrl: server.profile.serverUrl,
            token: server.token,
            withCredentials: false,
            webSocket: globalThis.WebSocket,
          }),
        })
      : null,
  );
  const [manager] = React.useState(
    () =>
      new ExecutionSessionManager((handlers, key) => chat!.createExecutionSession(key, handlers)),
  );
  const [sessions] = React.useState(() => new Map<string, NativeConversation>());
  const [loadActivity] = React.useState(() => pLimit(4));
  const [last] = React.useState(() => new Map<string, string>());
  const [services] = React.useState(() =>
    api
      ? {
          files: createProjectFilesService(api),
          conversations: createProjectConversationService(api),
        }
      : null,
  );
  const [project, setProject] = React.useState<string | null>(null);
  const [directory, setDirectory] = React.useState<string | null>(null);
  const key = (...parts: unknown[]) => ["mobile", scope, ...parts];
  const projectsQuery = useQuery({
    queryKey: key("projects"),
    enabled: !!api,
    queryFn: async () => (await api!.apiGet("/api/projects")) as Project[],
  });
  const agentsQuery = useQuery({
    queryKey: key("agents"),
    enabled: !!api,
    queryFn: async () => (await api!.apiGet("/api/agents")) as Agent[],
  });
  const flowsQuery = useQuery({
    queryKey: key("agentflows"),
    enabled: !!api,
    queryFn: () => api!.apiGet("/api/agentflows"),
  });
  const projects = projectsQuery.data ?? [];
  const agents = agentsQuery.data ?? [];
  const flows = flowsQuery.data ?? [];
  const selectedProject = projects.find((p) => p.id === project) ?? projects[0] ?? null;
  const projectId = selectedProject?.id ?? null;
  const selectedDirectoryId = selectedProject?.additionalDirectories?.some(
    (d) => d.id === directory,
  )
    ? directory
    : null;
  const targets = React.useMemo(
    () => buildChatTargetOptions({ projectId, agents, agentflows: flows }),
    [projectId, agents, flows],
  );

  const refreshList = async (id: string) => {
    const queryKey = key("conversations", id);
    await queryClient.cancelQueries({ queryKey, exact: true });
    queryClient.setQueryData<InfiniteData<ConversationPage>>(queryKey, (old) =>
      old
        ? {
            pages: old.pages.slice(0, 1),
            pageParams: old.pageParams.slice(0, 1),
          }
        : old,
    );
    await queryClient.invalidateQueries({ queryKey, exact: true });
  };
  const refreshActivity = React.useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["mobile", scope, "activity"] });
  }, [queryClient, scope]);
  const refreshProject = (id: string) => {
    void refreshList(id);
    void queryClient.invalidateQueries({ queryKey: key("activity", id) });
  };
  const open = (id: string, conversationId: string | null) => {
    const current = conversationId ? sessions.get(JSON.stringify([id, conversationId])) : undefined;
    const session =
      current ??
      new NativeConversation(
        serverId,
        id,
        conversationId,
        manager,
        chat!,
        change,
        () => refreshProject(id),
        (event) => notice.current?.(event),
      );
    const storageKey = JSON.stringify([id, session.key.conversationId]);
    sessions.set(storageKey, session);
    last.set(id, session.key.conversationId);
    return session;
  };
  const selectedId = projectId ? last.get(projectId) : undefined;
  const active = sessions.get(JSON.stringify([projectId, selectedId]));
  React.useLayoutEffect(() => {
    if (projectId && !active) {
      open(projectId, selectedId ?? null);
      change();
    }
  }, [projectId, selectedId, active]);
  const savedId = active?.saved ? active.key.conversationId : null;
  const readyId = active?.hydrated ? active.key.conversationId : null;
  const targetValue = active?.target ?? getDefaultChatTargetValue(targets);
  const target = targets.find((item) => getTargetValue(item) === targetValue) ?? null;
  const flow = target?.type === "agentflow" ? flows.find((f) => f.id === target.id) : undefined;
  const revision = flow && flow.publishedRevision > 0 ? flow.publishedRevision : undefined;

  React.useEffect(() => {
    const subscriptions = [
      manager.subscribeQueue(change),
      manager.subscribeAgentflowNodeRuns(change),
      manager.subscribeTodoStateChanges(change),
      manager.conversationStatuses.subscribe(change),
      manager.subscribeReconnected(refreshActivity),
      manager.subscribeSupersededTurn(refreshActivity),
    ];
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        refreshActivity();
        void queryClient.invalidateQueries({ queryKey: ["mobile", scope, "conversations"] });
      }
    });
    return () => {
      listener.remove();
      subscriptions.forEach((unsubscribe) => unsubscribe());
      for (const item of sessions.values()) item.release();
    };
  }, [manager, sessions, scope, queryClient, refreshActivity]);

  const list = useInfiniteQuery({
    queryKey: key("conversations", projectId),
    enabled: !!services && !!projectId,
    initialPageParam: 1,
    queryFn: ({ pageParam, signal }) =>
      services!.conversations.getProjectConversations(projectId!, {
        pageIndex: pageParam,
        pageSize: 20,
        signal,
      }),
    getNextPageParam: (page) =>
      page.pageIndex * page.pageSize < page.total ? page.pageIndex + 1 : undefined,
    staleTime: 30_000,
    gcTime: 30 * 60_000,
  });
  const details = useQuery({
    queryKey: key("conversation", projectId, savedId),
    enabled: !!active && !!savedId && !active.hydrated,
    queryFn: ({ signal }) => readRecent(chat!, active!.key, signal),
    staleTime: 0,
  });
  const items = new Map(
    list.data?.pages.flatMap((page) =>
      page.items.map((item) => [item.conversationId, item] as const),
    ),
  );
  const conversations = [...items.values()];
  if (details.data && savedId && !items.has(savedId)) conversations.unshift(details.data.details);
  React.useEffect(() => {
    if (active && !active.hydrated && details.data && !details.isFetching && !details.isError)
      active.hydrate(details.data.details, details.data.page);
  }, [active, details.data, details.isFetching, details.isError]);

  const activities = useQueries({
    queries: projects.map((p) => ({
      queryKey: key("activity", p.id),
      retry: false,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const identity = { serverId, projectId: p.id };
        const version = manager.conversationStatuses.beginSnapshot(identity);
        const result = await loadActivity(() => getConversationActivity(p.id, signal, api!));
        if (!signal.aborted) manager.conversationStatuses.applySnapshot(identity, version, result);
        return result;
      },
    })),
  });
  const projectActivity: NonNullable<NativeChatBindings["projectActivity"]> = {};
  for (const [index, p] of projects.entries()) {
    const state = manager.conversationStatuses.getStatuses({ serverId, projectId: p.id });
    projectActivity[p.id] = {
      running: activities[index]?.isSuccess
        ? [...state.values()].filter((s) => s === "running").length
        : null,
      waiting: false,
    };
  }
  const drafts: NativeConversation[] = [];
  let isAnyExecuting = false;
  for (const item of sessions.values()) {
    if (item.configured && item.waiting && projectActivity[item.key.projectId])
      projectActivity[item.key.projectId].waiting = true;
    if (item.executing || item.queue.items.length || item.queue.steers.length)
      isAnyExecuting = true;
    if (
      !item.saved &&
      item.key.projectId === projectId &&
      (item.draft.text || item.draft.attachments.length || item.draft.comments.length || item.busy)
    )
      drafts.push(item);
  }
  React.useEffect(() => {
    if (!active) return;
    for (const [id, item] of sessions) {
      if (item === active || item.busy) continue;
      if (item.session) item.release();
      if (!item.draft.text && !item.draft.attachments.length && !item.draft.comments.length) {
        sessions.delete(id);
        if (!item.saved && last.get(item.key.projectId) === item.key.conversationId)
          last.delete(item.key.projectId);
      } else if (item.saved) item.hydrated = false;
    }
  });
  const scopeIds = { serverId, projectId, conversationId: readyId };
  const permissions = useQuery({
    queryKey: key("execution-permissions", target?.type, target?.id, revision, projectId),
    enabled: !!target && !!chat,
    queryFn: () =>
      chat!.getPermissionCapabilities(scopeIds, { ...target!, agentflowRevision: revision }),
  });
  const capabilities = useQuery({
    queryKey: key("input-capabilities", target?.type, target?.id, revision, projectId),
    enabled: !!chat && !!target && !!projectId,
    queryFn: ({ signal }) =>
      chat!.fetchInputCapabilities(
        scopeIds,
        { type: target!.type, id: target!.id, projectId: projectId!, agentflowRevision: revision },
        signal,
      ),
  });
  const permissionMode = active?.permission ?? "fullAccess";
  const supportedPermissionModes = permissions.data?.supportedPermissionModes ?? [];
  const permissionUnavailable = supportedPermissionModes.includes(permissionMode)
    ? null
    : permissions.isPending
      ? "Loading permissions…"
      : permissions.error
        ? "Unable to load supported permissions. Retry before sending."
        : "Select a supported permission mode before sending.";
  const agentNodes = React.useMemo<NativeAgentNodeCapability[]>(
    () =>
      (capabilities.data?.agentNodes ?? []).map((node) => ({
        ...node,
        ...permissions.data?.agentNodes?.find((p) => p.nodePath === node.nodePath),
      })),
    [capabilities.data, permissions.data],
  );
  const modes = useQuery({
    queryKey: key("agentflow-node-modes", projectId, readyId, flow?.id),
    enabled: !!savedId && !!readyId && !!flow,
    queryFn: ({ signal }) => chat!.getAgentflowNodeModes(active!.key, flow!.id, signal),
  });
  const nodeModes: NativeNodeMode[] = [];
  if (flow && active)
    for (const node of agentNodes) {
      const override = active.nodeModes.get(node.nodePath);
      const mode = modes.data?.find((m) => m.nodePath === node.nodePath)?.mode;
      if (override?.agentflowId === flow.id && override.agentId === node.agentId)
        nodeModes.push({ ...override, nodeName: node.nodeName });
      else if (mode)
        nodeModes.push({
          mode,
          nodeName: node.nodeName,
          agentId: node.agentId,
          agentflowId: flow.id,
          nodePath: node.nodePath,
          conversationId: active.key.conversationId,
          pending: true,
        });
    }
  const pendingInteractions = active ? [...active.pending.values()] : [];
  const replies = pendingInteractions.filter(isReplyRequest);
  const reply = replies.find((r) => r.interactionId === active?.replyId) ?? replies[0];
  const receiver =
    reply && flow
      ? agentNodes.find((n) => n.nodePath === reply.source.nodePath)?.agentId
      : target?.id;
  const params =
    target && projectId
      ? reply && receiver
        ? getAgentSuggestionQueryParams(
            { id: receiver, type: "agent", projectId },
            { kind: "reply" },
          )
        : getAgentSuggestionQueryParams(
            { ...target, projectId },
            flow ? { kind: "turn-input", agentNodes } : { kind: "agent" },
          )
      : [];
  const queries = useQueries({
    queries: params.map((p) => ({
      queryKey: key("agent-suggestions", p.projectId, p.agentId),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        chat!.getAgentSuggestions(scopeIds, p, signal),
    })),
  });
  const groups: NativeAgentSuggestionGroup[] = params.map((p, i) => {
    const commandSource = toCommandSource(queries[i]?.data, active?.commands ?? []);
    return {
      nodeName: p.nodeName,
      commandSource,
      suggestions:
        commandSource.mode === "system" ? (commandSource.suggestions as AgentSuggestion[]) : [],
    };
  });
  const suggestions = groups.flatMap((g) => g.suggestions);
  const suggestionError = queries.find((q) => q.error)?.error;
  const fail = (error: unknown) => {
    if (active) {
      active.error = errorText(error);
      change();
    }
  };
  React.useEffect(() => {
    if (active?.saved && active.hydrated && !active.session && !permissionUnavailable)
      void active.connect().catch(fail);
  }, [active, savedId, readyId, permissionUnavailable]);
  const hasCheckpoint = active?.messages.some((m) => getAgentflowCheckpointMessage(m));
  const executing = active?.executing ?? false;
  const configured = active?.configured ?? false;
  React.useEffect(() => {
    if (!active?.handle || !configured || !flow || !hasCheckpoint) return;
    let cancelled = false;
    void active.handle.listAgentflowCheckpoints(flow.id).then(
      (result) => {
        if (!cancelled) {
          active.checkpoints = result;
          change();
        }
      },
      (error) => {
        if (!cancelled) fail(error);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [active, configured, flow, hasCheckpoint, executing]);

  const remove = (id: string) => {
    const storageKey = JSON.stringify([projectId, id]);
    sessions.get(storageKey)?.release();
    sessions.delete(storageKey);
    manager.conversationStatuses.remove({ serverId, projectId: projectId! }, id);
    queryClient.removeQueries({ queryKey: key("conversation", projectId, id) });
    change();
  };
  const canSubmit =
    !!active?.hydrated && (!savedId || configured) && !active.reconnect && !active.queue.stopping;
  const newChat = () => {
    if (projectId) {
      open(projectId, null);
      change();
    }
  };
  const dependencyError = projectsQuery.error ?? agentsQuery.error ?? flowsQuery.error;
  const value: NativeWorkspaceContextValue = {
    api,
    conversation: active,
    projectActivity,
    drafts,
    refreshActivity,
    canSubmit,
    projects,
    agents,
    targets,
    conversations,
    selectedProject,
    selectedProjectId: projectId,
    selectedDirectoryId,
    selectDirectory: setDirectory,
    selectedTarget: target,
    selectedTargetValue: targetValue,
    selectedConversationId: savedId,
    readyConversationId: readyId,
    permissionMode,
    activePermissionMode: active?.activePermission ?? null,
    permissionChangePending: active?.permissionPending ?? false,
    supportedPermissionModes,
    permissionReason: permissions.data?.reason ?? null,
    permissionUnavailable,
    agentMode: active?.mode ?? "execute",
    agentNodes,
    nodeModes,
    nodePermissionModes: active?.nodePermissions ?? [],
    commandSource: groups[0]?.commandSource ?? { mode: "unsupported" },
    agentSuggestionGroups: groups,
    agentSuggestions: suggestions,
    isSuggestionsLoading: queries.some((q) => q.isPending),
    suggestionsError: suggestionError ? errorText(suggestionError) : null,
    supportsAgentMode: target?.type === "agent" && suggestions.some((s) => s.text === "/mode_set"),
    supportsSteer:
      !!active?.turn && target?.type === "agent" && capabilities.data?.supportsSteer === true,
    steerNodes:
      active?.turn && flow
        ? Object.values(manager.getAgentflowNodeRun(active.key).agentExecutionById).filter(
            (n) => n.steerable && (n.status === "running" || n.status === "waiting"),
          )
        : [],
    isDependenciesLoading: projectsQuery.isLoading || agentsQuery.isLoading || flowsQuery.isLoading,
    isHistoryLoading: list.isLoading || list.isRefetching,
    isHistoryLoadingMore: list.isFetchingNextPage,
    isHistoryLoadMoreError: list.isFetchNextPageError,
    isHistoryRefreshError: list.isRefetchError,
    historyError: list.error ? errorText(list.error) : null,
    hasMoreConversations: list.hasNextPage,
    isChatLoading: !!savedId && !active?.hydrated && details.isFetching,
    isExecuting: executing,
    isAnyExecuting,
    reconnectState: active?.reconnect ?? null,
    messages: active?.messages ?? [],
    pendingInteractions,
    activeReplyInteractionId: active?.replyId ?? null,
    secretQuestionsByCallId: active?.secrets ?? {},
    checkpointAvailability: active?.checkpoints ?? [],
    error:
      active?.error ??
      (details.error
        ? errorText(details.error)
        : dependencyError
          ? errorText(dependencyError)
          : permissions.error
            ? errorText(permissions.error)
            : active?.target && !target && !agentsQuery.isLoading && !flowsQuery.isLoading
              ? "Choose an available agent or workflow."
              : null),
    filesService: services?.files ?? null,
    conversationService: services?.conversations ?? null,
    conversationState: (id) => {
      const item = sessions.get(JSON.stringify([projectId, id]));
      if (item?.configured && item.waiting) return "Needs input";
      if (item?.queue.paused) return "Queue paused";
      if (item?.executing) return "Running";
      if (!projectId) return null;
      const status = manager.conversationStatuses.getStatuses({ serverId, projectId }).get(id);
      return status === "running"
        ? "Running"
        : status === "failed"
          ? "Failed"
          : status === "interrupted"
            ? "Interrupted"
            : null;
    },
    selectProject: (id) => {
      if (id !== projectId) {
        setDirectory(null);
        setProject(id);
      }
    },
    selectConversation: (id) => {
      if (projectId && id !== active?.key.conversationId) {
        open(projectId, id);
        change();
      }
    },
    newChat,
    selectTarget: (next) => {
      if (!active || active.executing || !active.hydrated || next === targetValue) return;
      active.target = next;
      active.mode = active.confirmedMode = "execute";
      active.commands = [];
      active.nodePermissions = [];
      active.nodeModes.clear();
      active.checkpoints = [];
      active.error = null;
      change();
    },
    setActiveReplyInteractionId: (id) => {
      if (active) {
        active.replyId = id;
        change();
      }
    },
    setPermissionMode: (mode) => {
      if (!active?.hydrated || !supportedPermissionModes.includes(mode)) return;
      const previous = active.permission;
      active.permission = mode;
      change();
      const existing = !!active.session;
      void active
        .connect()
        .then(() => (existing ? active.session?.setPermissionMode(mode) : undefined))
        .catch((error) => {
          if (active.permission === mode) active.permission = previous;
          fail(error);
        });
    },
    setAgentMode: (mode) => {
      if (!active?.hydrated || target?.type !== "agent") return;
      active.mode = mode;
      change();
      void active
        .connect()
        .then(() => (active.mode === mode ? active.handle?.setMode(target.id, mode) : undefined))
        .catch((error) => {
          if (active.mode === mode) active.mode = active.confirmedMode;
          fail(error);
        });
    },
    setNodeMode: (nodePath, agentId, mode) => {
      const node = agentNodes.find((n) => n.nodePath === nodePath && n.agentId === agentId);
      if (!node?.supportsMode || !flow || !active?.hydrated) return;
      const previous = active.nodeModes.get(nodePath);
      const next = {
        agentflowId: flow.id,
        agentId,
        nodePath,
        mode,
        nodeName: node.nodeName,
        conversationId: active.key.conversationId,
        pending: true,
      };
      active.nodeModes.set(nodePath, next);
      change();
      void active
        .connect()
        .then(() =>
          active.handle?.setNodeMode({
            agentflowId: flow.id,
            agentId,
            nodePath,
            mode,
            agentflowRevision: revision,
          }),
        )
        .catch((error) => {
          if (active.nodeModes.get(nodePath) === next) {
            if (previous) active.nodeModes.set(nodePath, previous);
            else active.nodeModes.delete(nodePath);
          }
          fail(error);
        });
    },
    setNodePermissionMode: (nodePath, agentId, mode) => {
      if (!flow || !active?.hydrated) return;
      const node = agentNodes.find((n) => n.nodePath === nodePath && n.agentId === agentId);
      if (!node || (mode !== null && !node.supportedPermissionModes?.includes(mode))) return;
      const previous = active.nodePermissions;
      const entry = { agentflowId: flow.id, nodePath, agentId };
      const next = updateNodePermissionModes(previous, entry, mode);
      active.nodePermissions = next;
      change();
      void active
        .connect()
        .then(() => active.handle?.setNodePermissionMode({ ...entry, permissionMode: mode }))
        .catch((error) => {
          if (active.nodePermissions === next) active.nodePermissions = previous;
          fail(error);
        });
    },
    sendMessage: async (text, attachments, mode = "queue", node) => {
      if (!active || !target || !canSubmit) return false;
      if (permissionUnavailable) {
        fail(permissionUnavailable);
        return false;
      }
      if (
        mode === "steer" &&
        !(flow
          ? node && value.steerNodes?.some((n) => n.executionId === node.executionId)
          : value.supportsSteer)
      )
        return false;
      try {
        await active.submit({
          conversationId: active.key.conversationId,
          target,
          revision,
          text,
          attachments,
          comments: active.draft.comments,
          mode,
          node,
        });
        return true;
      } catch (error) {
        fail(error);
        return false;
      }
    },
    stopExecution: () => {
      void active?.handle?.stop("Stop requested by user.").catch(fail);
    },
    submitHumanResponse: async (response) => (active ? active.respond(response) : false),
    submitAsyncQuestionAnswer: async (input) => {
      if (!active?.handle) return false;
      try {
        await active.handle.submitAsyncQuestionAnswer(input);
        return true;
      } catch (error) {
        fail(error);
        return false;
      }
    },
    resumeCheckpoint: async (id) => {
      if (active && flow) await active.resume(id, flow.id).catch(fail);
    },
    clearCurrentConversation: async () => {
      if (!active?.saved || !chat || active.busy) return;
      try {
        if (!(await chat.clearConversationRecords(active.key)))
          throw new Error("Conversation not found.");
        remove(active.key.conversationId);
        await refreshList(active.key.projectId);
      } catch (error) {
        fail(error);
      }
    },
    renameConversation: async (id, title) => {
      if (!services || !projectId) return;
      if (!(await services.conversations.updateProjectConversationTitle(projectId, id, title)))
        throw new Error("Conversation not found.");
      await refreshList(projectId);
    },
    deleteConversation: async (id) => {
      if (!services || !projectId) return;
      if (sessions.get(JSON.stringify([projectId, id]))?.busy)
        throw new Error("Stop this conversation first.");
      if (!(await services.conversations.deleteProjectConversation(projectId, id)))
        throw new Error("Conversation not found.");
      remove(id);
      if (last.get(projectId) === id) last.delete(projectId);
      await refreshList(projectId);
    },
    refreshConversations: async () => {
      refreshActivity();
      if (projectId) await refreshList(projectId);
    },
    loadMoreConversations: async () => {
      if (list.hasNextPage) await list.fetchNextPage();
    },
    refreshDependencies: async () => {
      await Promise.all([projectsQuery.refetch(), agentsQuery.refetch(), flowsQuery.refetch()]);
    },
    retry: () => {
      if (!active) return;
      active.error = null;
      change();
      if (!active.hydrated) void details.refetch();
      else if (dependencyError) void value.refreshDependencies();
      else if (permissions.error) void permissions.refetch();
      else if (active.reconnect) void manager.retryConnection(active.key).catch(fail);
      else void active.connect().catch(fail);
    },
  };
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}
