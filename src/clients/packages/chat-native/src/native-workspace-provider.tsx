import {
  getTurnPosition,
  type ExecutionStatusEvent,
  type InteractionResponse,
  type TurnPosition,
} from "@agw/execution-core";
import {
  buildChatTargetOptions,
  createUuidV7,
  getTargetValue,
  type AiMessage,
  type AgwApiClient,
  type ChatTargetOption,
  type components,
} from "@agw/api";
import {
  createUserMessage,
  getAgentflowCheckpointMessage,
  getAgentSuggestionQueryParams,
  getClaudeInitCommands,
  getPendingInteraction,
  prepareClaudeHistory,
  toCommandSource,
  toExecutionUserInput,
  type ChatImageAttachment,
  type CommandSource,
  type AgentflowCheckpointAvailability,
  type PendingInteraction,
} from "@agw/chat-core";
import { ChatHttpClient } from "@agw/chat-runtime/chat-http-client";
import {
  DEFAULT_AGENT_MODE,
  createStreamingMessageBatcher,
  getAgentMode,
  getLatestAgentMode,
  getMessageStreamingScopeId,
  getTurnFinishedStatus,
  isTurnStartMessage,
  isUserTurnMessage,
  markTurnMessage,
  mergeStreamingMessages,
  resetTurnForReplay,
  scopeMessagesByUserTurn,
  scopeStreamingMessage,
  type AgentMode,
  type PermissionMode,
  type StreamingMessageBatcher,
  type TurnFinishedStatus,
} from "@agw/execution-core";
import {
  createProjectConversationService,
  createProjectFilesService,
  type ConversationHistory,
  type ConversationPage,
  type ConversationSummary,
  type ProjectConversationService,
  type ProjectFilesService,
} from "@agw/projects-core";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from "@tanstack/react-query";
import React from "react";

import { getDefaultChatTargetValue } from "./chat-targets";
import { type ExecutionReconnectState, MobileExecutionSession } from "./native-execution-session";

export type Project = components["schemas"]["ProjectResponse"];
export type Agent = components["schemas"]["AgentListResponse"];
export type Agentflow = components["schemas"]["AgentflowDto"];
export type AgentSuggestion = components["schemas"]["AgentSuggestionResponse"];

const EMPTY_PROJECTS: Project[] = [];
const EMPTY_AGENTS: Agent[] = [];
const EMPTY_AGENTFLOWS: Agentflow[] = [];

export type NativeWorkspaceContextValue = {
  projects: Project[];
  agents: Agent[];
  targets: ChatTargetOption[];
  conversations: ConversationSummary[];
  messages: AiMessage[];
  selectedProjectId: string | null;
  selectedDirectoryId: string | null;
  selectDirectory(directoryId: string | null): void;
  selectedTargetValue: string | null;
  selectedConversationId: string | null;
  /**
   * 本地状态已就绪、可以执行的对话：已载入历史的选中对话，或本客户端创建的草稿对话。
   * The conversation whose local state is ready to execute: the selected conversation with loaded history, or a draft this client created.
   */
  readyConversationId: string | null;
  selectedProject: Project | null;
  selectedTarget: ChatTargetOption | null;
  permissionMode: PermissionMode;
  activePermissionMode: PermissionMode | null;
  permissionChangePending: boolean;
  supportedPermissionModes: readonly PermissionMode[];
  permissionReason: string | null;
  permissionUnavailable: string | null;
  agentMode: AgentMode;
  commandSource: CommandSource;
  agentSuggestions: AgentSuggestion[];
  supportsAgentMode: boolean;
  isSuggestionsLoading: boolean;
  suggestionsError: string | null;
  isDependenciesLoading: boolean;
  isHistoryLoading: boolean;
  isHistoryLoadingMore: boolean;
  isHistoryLoadMoreError: boolean;
  isHistoryRefreshError: boolean;
  historyError: string | null;
  hasMoreConversations: boolean;
  isChatLoading: boolean;
  isExecuting: boolean;
  reconnectState: ExecutionReconnectState | null;
  pendingInteraction: PendingInteraction | null;
  checkpointAvailability: AgentflowCheckpointAvailability[];
  error: string | null;
  conversationService: ProjectConversationService | null;
  filesService: ProjectFilesService | null;
  selectProject(projectId: string): void;
  selectTarget(value: string): void;
  setPermissionMode(mode: PermissionMode): void;
  setAgentMode(mode: AgentMode): void;
  selectConversation(conversationId: string): void;
  newChat(): void;
  sendMessage(text: string, attachments: readonly ChatImageAttachment[]): Promise<void>;
  stopExecution(): void;
  submitHumanResponse(response: InteractionResponse): Promise<void>;
  resumeCheckpoint(occurrenceId: string): Promise<void>;
  clearCurrentConversation(): Promise<void>;
  renameConversation(conversationId: string, title: string): Promise<void>;
  deleteConversation(conversationId: string): Promise<void>;
  refreshConversations(): Promise<void>;
  loadMoreConversations(): Promise<void>;
  refreshDependencies(): Promise<void>;
};

const WorkspaceContext = React.createContext<NativeWorkspaceContextValue | null>(null);

export type NativeVerifiedServer = {
  profile: { id: string; serverUrl: string };
  client: AgwApiClient;
  token: string;
};

let nextWorkspaceScope = 0;

type NativeWorkspaceProviderProps = {
  verifiedServer: NativeVerifiedServer | null;
  onTurnFinished?: (status: TurnFinishedStatus) => void;
  children: React.ReactNode;
};

export function NativeWorkspaceProvider(props: NativeWorkspaceProviderProps): React.JSX.Element {
  const queryClient = useQueryClient();
  const { verifiedServer } = props;
  // A profile can keep its ID while its endpoint or authenticated identity changes.
  // Use an opaque lifetime key; credentials must never enter query keys or caches.
  const workspaceScope = React.useMemo(
    () => `session-${++nextWorkspaceScope}`,
    [verifiedServer?.profile.id, verifiedServer?.profile.serverUrl, verifiedServer?.token],
  );
  React.useEffect(
    () => () => {
      const filter = { queryKey: ["mobile", workspaceScope] };
      void queryClient.cancelQueries(filter).then(() => queryClient.removeQueries(filter));
    },
    [queryClient, workspaceScope],
  );
  return <NativeWorkspaceSession key={workspaceScope} {...props} workspaceScope={workspaceScope} />;
}

function NativeWorkspaceSession({
  verifiedServer,
  onTurnFinished,
  children,
  workspaceScope,
}: NativeWorkspaceProviderProps & { workspaceScope: string }): React.JSX.Element {
  const queryClient = useQueryClient();
  const client = verifiedServer?.client ?? null;
  const conversationService = React.useMemo(
    () => (client ? createProjectConversationService(client) : null),
    [client],
  );
  const filesService = React.useMemo(
    () => (client ? createProjectFilesService(client) : null),
    [client],
  );
  const chatClient = React.useMemo(
    () =>
      verifiedServer
        ? new ChatHttpClient({
            api: verifiedServer.client,
            identity: () => ({
              baseUrl: verifiedServer.profile.serverUrl,
              token: verifiedServer.token,
            }),
            execution: () => ({
              baseUrl: verifiedServer.profile.serverUrl,
              token: verifiedServer.token,
              withCredentials: false,
              webSocket: globalThis.WebSocket,
            }),
          })
        : null,
    [verifiedServer],
  );
  const serverId = verifiedServer?.profile.id ?? null;
  const [selectedProjectId, setSelectedProjectId] = React.useState<string | null>(null);
  const [selectedDirectoryId, setSelectedDirectoryId] = React.useState<string | null>(null);
  const [selectedTargetValue, setSelectedTargetValue] = React.useState<string | null>(null);
  const [selectedConversationId, setSelectedConversationId] = React.useState<string | null>(null);
  // 本地状态已就绪、可以执行的对话：已载入历史的选中对话，或本客户端创建的草稿对话。
  // The conversation whose local state is ready to execute: the selected conversation with loaded history, or a draft this client created.
  const [readyConversationId, setReadyConversationId] = React.useState<string | null>(null);
  const [permissionMode, setPermissionModeState] = React.useState<PermissionMode>("fullAccess");
  const [activePermissionMode, setActivePermissionMode] = React.useState<PermissionMode | null>(
    null,
  );
  const [permissionChangePending, setPermissionChangePending] = React.useState(false);
  const [agentMode, setAgentModeState] = React.useState<AgentMode>(DEFAULT_AGENT_MODE);
  const [claudeCommands, setClaudeCommands] = React.useState<string[]>([]);
  const [messages, setMessages] = React.useState<AiMessage[]>([]);
  const [isExecuting, setIsExecuting] = React.useState(false);
  const [reconnectState, setReconnectState] = React.useState<ExecutionReconnectState | null>(null);
  const pendingInteractionsRef = React.useRef(new Map<string, PendingInteraction>());
  const pendingInteractionPositionsRef = React.useRef(new Map<string, TurnPosition | null>());
  const [pendingInteraction, setVisibleInteraction] = React.useState<PendingInteraction | null>(
    null,
  );
  const setPendingInteraction = React.useCallback((interaction: PendingInteraction | null) => {
    if (interaction) pendingInteractionsRef.current.set(interaction.interactionId, interaction);
    else {
      pendingInteractionsRef.current.clear();
      pendingInteractionPositionsRef.current.clear();
    }
    setVisibleInteraction(interaction);
  }, []);
  const [checkpointAvailability, setCheckpointAvailability] = React.useState<
    AgentflowCheckpointAvailability[]
  >([]);
  const [operationError, setOperationError] = React.useState<string | null>(null);
  const conversationRefreshStateRef = React.useRef<{
    projectId: string;
    promise: Promise<void>;
    refreshAgain: boolean;
  } | null>(null);
  const executionSessionRef = React.useRef<MobileExecutionSession | null>(null);
  const executionSessionKeyRef = React.useRef<string | null>(null);
  const configuredSessionKeyRef = React.useRef<string | null>(null);
  const sessionConfigurationRef = React.useRef<{
    key: string;
    permissionMode: PermissionMode;
    promise: Promise<void>;
  } | null>(null);
  const executionGenerationRef = React.useRef(0);
  const modeChangeGenerationRef = React.useRef(0);
  const stopTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const hydratedConversationRef = React.useRef<string | null>(null);
  const selectedConversationIdRef = React.useRef<string | null>(null);
  const readyConversationIdRef = React.useRef<string | null>(null);
  // 首次配置或发送前分配的草稿对话 ID；服务端受理首轮后才成为选中的对话。
  // The draft conversation ID allocated before the first configuration or send; it becomes the selected conversation once the server accepts the first turn.
  const draftConversationIdRef = React.useRef<string | null>(null);
  const activeStreamingScopeRef = React.useRef<string | null>(null);
  const confirmedAgentModeRef = React.useRef<AgentMode>(DEFAULT_AGENT_MODE);
  const batcherRef = React.useRef<StreamingMessageBatcher<AiMessage> | null>(null);
  const resumeBufferRef = React.useRef<AiMessage[] | null>(null);
  const onTurnFinishedRef = React.useRef(onTurnFinished);
  React.useEffect(() => {
    onTurnFinishedRef.current = onTurnFinished;
  }, [onTurnFinished]);

  if (!batcherRef.current) {
    batcherRef.current = createStreamingMessageBatcher((incoming, generation) => {
      if (generation !== executionGenerationRef.current) return;
      if (resumeBufferRef.current) {
        resumeBufferRef.current = mergeStreamingMessages(resumeBufferRef.current, incoming);
      } else {
        setMessages((current) => mergeStreamingMessages(current, incoming));
      }
    });
  }

  const projectsQuery = useQuery({
    queryKey: ["mobile", workspaceScope, "projects"],
    enabled: Boolean(client),
    queryFn: async () => (await client!.apiGet("/api/projects")) as unknown as Project[],
  });
  const agentsQuery = useQuery({
    queryKey: ["mobile", workspaceScope, "agents"],
    enabled: Boolean(client),
    queryFn: async () => (await client!.apiGet("/api/agents")) as unknown as Agent[],
  });
  const agentflowsQuery = useQuery({
    queryKey: ["mobile", workspaceScope, "agentflows"],
    enabled: Boolean(client),
    queryFn: () => client!.apiGet("/api/agentflows"),
  });
  const conversationsQueryKey = React.useMemo(
    () => ["mobile", workspaceScope, "conversations", selectedProjectId] as const,
    [workspaceScope, selectedProjectId],
  );
  const isConversationListEnabled = Boolean(conversationService && selectedProjectId);
  const conversationsQuery = useInfiniteQuery({
    queryKey: conversationsQueryKey,
    enabled: isConversationListEnabled,
    initialPageParam: 1,
    queryFn: ({ pageParam, signal }) =>
      conversationService!.getProjectConversations(selectedProjectId!, {
        pageIndex: pageParam,
        pageSize: 20,
        signal,
      }),
    getNextPageParam: (lastPage) =>
      lastPage.pageIndex * lastPage.pageSize < lastPage.total ? lastPage.pageIndex + 1 : undefined,
    staleTime: 30_000,
    gcTime: 30 * 60_000,
  });
  const conversationDetailsQuery = useQuery({
    queryKey: ["mobile", workspaceScope, "conversation", selectedProjectId, selectedConversationId],
    enabled: Boolean(chatClient && selectedProjectId && selectedConversationId && !isExecuting),
    queryFn: ({ signal }) =>
      chatClient!.getConversationHistory(
        {
          serverId: serverId!,
          projectId: selectedProjectId!,
          conversationId: selectedConversationId!,
        },
        signal,
      ),
  });

  const projects = projectsQuery.data ?? EMPTY_PROJECTS;
  const agents = agentsQuery.data ?? EMPTY_AGENTS;
  const agentflows = agentflowsQuery.data ?? EMPTY_AGENTFLOWS;
  const conversations = React.useMemo(() => {
    const conversationsById = new Map<string, ConversationSummary>();
    for (const page of conversationsQuery.data?.pages ?? []) {
      for (const conversation of page.items) {
        if (!conversationsById.has(conversation.conversationId)) {
          conversationsById.set(conversation.conversationId, conversation);
        }
      }
    }
    const loaded = [...conversationsById.values()];
    const selectedConversation = conversationDetailsQuery.data;
    return selectedConversation && !conversationsById.has(selectedConversation.conversationId)
      ? [selectedConversation, ...loaded]
      : loaded;
  }, [conversationDetailsQuery.data, conversationsQuery.data]);
  const refreshConversations = React.useCallback((): Promise<void> => {
    if (!selectedProjectId) return Promise.resolve();
    const activeRefresh = conversationRefreshStateRef.current;
    if (activeRefresh?.projectId === selectedProjectId) {
      activeRefresh.refreshAgain = true;
      return activeRefresh.promise;
    }

    const refreshState = {
      projectId: selectedProjectId,
      promise: Promise.resolve(),
      refreshAgain: false,
    };
    const refresh = async () => {
      do {
        refreshState.refreshAgain = false;
        await queryClient.cancelQueries({ queryKey: conversationsQueryKey, exact: true });
        if (
          !queryClient
            .getQueryCache()
            .find({ queryKey: conversationsQueryKey, exact: true })
            ?.isActive()
        ) {
          await queryClient.invalidateQueries({
            queryKey: conversationsQueryKey,
            exact: true,
            refetchType: "none",
          });
          return;
        }
        queryClient.setQueryData<InfiniteData<ConversationPage>>(
          conversationsQueryKey,
          (current) =>
            current
              ? {
                  pages: current.pages.slice(0, 1),
                  pageParams: current.pageParams.slice(0, 1),
                }
              : current,
        );
        await queryClient.refetchQueries({
          queryKey: conversationsQueryKey,
          exact: true,
          type: "active",
        });
        if (
          !queryClient
            .getQueryCache()
            .find({ queryKey: conversationsQueryKey, exact: true })
            ?.isActive()
        ) {
          await queryClient.invalidateQueries({
            queryKey: conversationsQueryKey,
            exact: true,
            refetchType: "none",
          });
          return;
        }
      } while (refreshState.refreshAgain);
    };
    refreshState.promise = refresh().finally(() => {
      if (conversationRefreshStateRef.current === refreshState) {
        conversationRefreshStateRef.current = null;
      }
    });
    conversationRefreshStateRef.current = refreshState;
    return refreshState.promise;
  }, [conversationsQueryKey, queryClient, selectedProjectId]);
  const targets = React.useMemo(
    () => buildChatTargetOptions({ projectId: selectedProjectId, agents, agentflows }),
    [agentflows, agents, selectedProjectId],
  );
  const selectedProject = projects.find((project) => project.id === selectedProjectId) ?? null;
  React.useEffect(() => {
    setSelectedDirectoryId(null);
  }, [selectedProjectId]);
  React.useEffect(() => {
    if (
      selectedDirectoryId &&
      !selectedProject?.additionalDirectories?.some(
        (directory) => directory.id === selectedDirectoryId,
      )
    ) {
      setSelectedDirectoryId(null);
    }
  }, [selectedDirectoryId, selectedProject]);
  const selectedTarget =
    targets.find((target) => getTargetValue(target) === selectedTargetValue) ?? null;
  const permissionCapabilities = useQuery({
    queryKey: [
      "mobile",
      workspaceScope,
      "execution-permissions",
      selectedTarget?.type,
      selectedTarget?.id,
    ],
    enabled: Boolean(chatClient && selectedTarget),
    queryFn: () =>
      chatClient!.getPermissionCapabilities(
        { serverId: serverId!, projectId: selectedProjectId, conversationId: readyConversationId },
        selectedTarget!,
      ),
  });
  const supportedPermissionModes = permissionCapabilities.data?.supportedPermissionModes ?? [];
  const permissionReason = permissionCapabilities.data?.reason ?? null;
  const permissionUnavailable = !supportedPermissionModes.includes(permissionMode)
    ? permissionCapabilities.isPending
      ? "Loading permissions…"
      : permissionCapabilities.error
        ? "Unable to load supported permissions. Retry before sending."
        : "Select a supported permission mode before sending."
    : null;
  const suggestionQueryParams = React.useMemo(
    () => getAgentSuggestionQueryParams(selectedProjectId, selectedTarget),
    [selectedProjectId, selectedTarget],
  );
  const suggestionsQuery = useQuery({
    queryKey: [
      "mobile",
      workspaceScope,
      "agent-suggestions",
      suggestionQueryParams?.projectId,
      suggestionQueryParams?.agentId,
    ],
    enabled: Boolean(chatClient && suggestionQueryParams),
    queryFn: async () => {
      if (!suggestionQueryParams) {
        throw new Error("Agent suggestion query requires an agent.");
      }

      return await chatClient!.getAgentSuggestions(
        { serverId: serverId!, projectId: selectedProjectId, conversationId: readyConversationId },
        suggestionQueryParams,
      );
    },
  });
  const commandSource = React.useMemo(
    () => toCommandSource(suggestionsQuery.data, claudeCommands),
    [claudeCommands, suggestionsQuery.data],
  );
  const agentSuggestions = commandSource.mode === "system" ? commandSource.suggestions : [];
  const supportsAgentMode = agentSuggestions.some((suggestion) => suggestion.text === "/mode_set");

  const applyExecutionStatus = React.useCallback((status: ExecutionStatusEvent) => {
    if (status.type === "permission-status") {
      setActivePermissionMode(status.activePermissionMode);
      if (status.nextPermissionMode) setPermissionModeState(status.nextPermissionMode);
      setPermissionChangePending(status.permissionChangePending);
    } else if (status.type === "mode-change-failed") {
      batcherRef.current?.flush(executionGenerationRef.current);
      modeChangeGenerationRef.current += 1;
      setAgentModeState(confirmedAgentModeRef.current);
      setOperationError(status.message ?? "Failed to change agent mode.");
    } else if (status.type === "mode-status") {
      batcherRef.current?.flush(executionGenerationRef.current);
      confirmedAgentModeRef.current = status.mode;
      setAgentModeState(status.mode);
    }
  }, []);

  const applyExecutionMessage = React.useCallback(
    (incoming: AiMessage) => {
      const generation = executionGenerationRef.current;
      const nextAgentMode = getAgentMode(incoming);
      if (nextAgentMode) {
        batcherRef.current?.flush(generation);
        confirmedAgentModeRef.current = nextAgentMode;
        setAgentModeState(nextAgentMode);
      }

      const initCommands = getClaudeInitCommands(incoming);
      if (initCommands !== null) {
        batcherRef.current?.flush(generation);
        setClaudeCommands(initCommands);
        return;
      }

      const checkpoint = getAgentflowCheckpointMessage(incoming);
      if (checkpoint) {
        batcherRef.current?.flush(generation);
        batcherRef.current?.enqueue(
          scopeStreamingMessage(
            incoming,
            getMessageStreamingScopeId(incoming) ??
              activeStreamingScopeRef.current ??
              incoming.messageId,
          ),
          generation,
        );
        const session = executionSessionRef.current;
        if (session && selectedTarget?.type === "agentflow") {
          void session
            .listAgentflowCheckpoints(selectedTarget.id)
            .then(setCheckpointAvailability)
            .catch(() => undefined);
        }
        return;
      }

      const interaction = getPendingInteraction(incoming);
      if (interaction) {
        batcherRef.current?.flush(generation);
        pendingInteractionPositionsRef.current.set(
          interaction.interactionId,
          getTurnPosition(incoming),
        );
        setPendingInteraction({
          ...interaction,
          streamingScopeId:
            interaction.streamingScopeId ?? activeStreamingScopeRef.current ?? undefined,
        });
        return;
      }

      if (isTurnStartMessage(incoming)) {
        batcherRef.current?.flush(generation);
        const turnId =
          getMessageStreamingScopeId(incoming) ??
          (typeof incoming.additionalProperties?.turnId === "string"
            ? incoming.additionalProperties.turnId
            : null) ??
          activeStreamingScopeRef.current ??
          incoming.messageId;
        activeStreamingScopeRef.current = turnId;
        setMessages((current) => resetTurnForReplay(current, turnId));
        setIsExecuting(true);
        // 首轮被受理后草稿对话才保存到服务端，此时成为选中的对话。
        // A draft conversation is saved on the server once its first turn is accepted, and becomes the selected conversation then.
        const draftConversationId = draftConversationIdRef.current;
        if (
          draftConversationId &&
          selectedConversationIdRef.current === null &&
          selectedProjectId
        ) {
          draftConversationIdRef.current = null;
          selectedConversationIdRef.current = draftConversationId;
          hydratedConversationRef.current = `${selectedProjectId}:${draftConversationId}`;
          setSelectedConversationId(draftConversationId);
        }
        return;
      }

      const finishedStatus = getTurnFinishedStatus(incoming);
      if (finishedStatus) {
        const hadActiveTurn = activeStreamingScopeRef.current !== null;
        batcherRef.current?.flush(generation);
        activeStreamingScopeRef.current = null;
        setPendingInteraction(null);
        setIsExecuting(false);
        if (hadActiveTurn) {
          void refreshConversations();
          onTurnFinishedRef.current?.(finishedStatus);
        }
        return;
      }
      if (isUserTurnMessage(incoming)) return;

      batcherRef.current?.enqueue(
        scopeStreamingMessage(
          incoming,
          getMessageStreamingScopeId(incoming) ??
            activeStreamingScopeRef.current ??
            incoming.messageId,
        ),
        generation,
      );
    },
    [refreshConversations, selectedProjectId, selectedTarget],
  );

  const disposeExecutionSession = React.useCallback((resetReconnectState = true) => {
    const session = executionSessionRef.current;
    executionSessionRef.current = null;
    executionSessionKeyRef.current = null;
    configuredSessionKeyRef.current = null;
    sessionConfigurationRef.current = null;
    activeStreamingScopeRef.current = null;
    if (resetReconnectState) setReconnectState(null);
    if (session) void session.dispose().catch(() => undefined);
  }, []);

  /** 选中的对话还没有载入历史。The selected conversation has not loaded its history yet. */
  const isConversationLoading = React.useCallback(
    () =>
      selectedConversationIdRef.current !== null &&
      readyConversationIdRef.current !== selectedConversationIdRef.current,
    [],
  );

  /**
   * 首次配置或发送前分配对话 ID；新对话使用草稿 ID，它不代表对话已经保存到服务端。
   * Allocates the conversation ID before the first configuration or send; a new conversation uses a draft ID that does not mean it is saved.
   */
  const ensureConversationId = React.useCallback(() => {
    const existingConversationId =
      selectedConversationIdRef.current ?? draftConversationIdRef.current;
    if (existingConversationId) return existingConversationId;
    const draftConversationId = createUuidV7();
    draftConversationIdRef.current = draftConversationId;
    readyConversationIdRef.current = draftConversationId;
    setReadyConversationId(draftConversationId);
    return draftConversationId;
  }, []);

  const ensureConfiguredSession = React.useCallback(
    async (
      conversationId: string,
      nextPermissionMode: PermissionMode,
    ): Promise<{
      session: MobileExecutionSession;
      configuredWithRequestedPermission: boolean;
    } | null> => {
      if (!chatClient || !serverId || !selectedProjectId) {
        throw new Error("Please select a project.");
      }

      const sessionKey = JSON.stringify([workspaceScope, selectedProjectId, conversationId]);
      let session = executionSessionRef.current;
      if (!session || executionSessionKeyRef.current !== sessionKey) {
        disposeExecutionSession();
        let nextSession!: MobileExecutionSession;
        nextSession = new MobileExecutionSession({
          client: chatClient,
          scope: { serverId, projectId: selectedProjectId, conversationId },
          onMessage: (incoming) => {
            if (executionSessionRef.current === nextSession) applyExecutionMessage(incoming);
          },
          onStatus: (status) => {
            if (executionSessionRef.current === nextSession) applyExecutionStatus(status);
          },
          onInteractionsSynced: (result) => {
            if (executionSessionRef.current !== nextSession) return;
            const pendingIds = new Set(result.pendingInteractionIds);
            const running = nextSession.hasRunningTurn();
            for (const interactionId of pendingInteractionsRef.current.keys()) {
              const position = pendingInteractionPositionsRef.current.get(interactionId) ?? null;
              const reconciled =
                (result.activeTurnId === null && !running) ||
                (position?.turnId === result.activeTurnId &&
                  position.turnSequence <= result.throughSequence);
              if (!pendingIds.has(interactionId) && reconciled) {
                pendingInteractionsRef.current.delete(interactionId);
                pendingInteractionPositionsRef.current.delete(interactionId);
              }
            }
            setVisibleInteraction(
              Array.from(pendingInteractionsRef.current.values()).at(-1) ?? null,
            );
            if (!running) activeStreamingScopeRef.current = null;
            else if (activeStreamingScopeRef.current === null)
              activeStreamingScopeRef.current = result.activeTurnId;
            setIsExecuting(running);
          },
          onClose: () => {
            if (executionSessionRef.current === nextSession) disposeExecutionSession();
          },
          onReconnecting: (state) => {
            if (executionSessionRef.current === nextSession) setReconnectState(state);
          },
        });
        session = nextSession;
        executionSessionRef.current = session;
        executionSessionKeyRef.current = sessionKey;
      }

      if (configuredSessionKeyRef.current !== sessionKey) {
        let configuration = sessionConfigurationRef.current;
        if (!configuration || configuration.key !== sessionKey) {
          configuration = {
            key: sessionKey,
            permissionMode: nextPermissionMode,
            promise: session.configure({
              projectId: selectedProjectId,
              conversationId,
              permissionMode: nextPermissionMode,
            }),
          };
          sessionConfigurationRef.current = configuration;
        }

        try {
          await configuration.promise;
        } catch (error) {
          if (executionSessionRef.current !== session) return null;
          disposeExecutionSession();
          throw error;
        } finally {
          if (sessionConfigurationRef.current === configuration) {
            sessionConfigurationRef.current = null;
          }
        }

        if (executionSessionRef.current !== session) return null;
        configuredSessionKeyRef.current = sessionKey;
        return {
          session,
          configuredWithRequestedPermission: configuration.permissionMode === nextPermissionMode,
        };
      }

      return executionSessionRef.current === session
        ? { session, configuredWithRequestedPermission: false }
        : null;
    },
    [
      applyExecutionMessage,
      applyExecutionStatus,
      chatClient,
      disposeExecutionSession,
      workspaceScope,
      selectedProjectId,
      serverId,
    ],
  );

  React.useEffect(() => {
    if (projects.length === 0) {
      if (selectedProjectId !== null) setSelectedProjectId(null);
      return;
    }
    if (!projects.some((project) => project.id === selectedProjectId)) {
      setSelectedProjectId(projects[0].id);
    }
  }, [projects, selectedProjectId]);

  React.useEffect(() => {
    if (targets.length === 0) {
      if (selectedTargetValue !== null) setSelectedTargetValue(null);
      return;
    }
    if (!targets.some((target) => getTargetValue(target) === selectedTargetValue)) {
      setSelectedTargetValue(getDefaultChatTargetValue(targets));
    }
  }, [selectedTargetValue, targets]);

  React.useEffect(() => {
    modeChangeGenerationRef.current += 1;
    confirmedAgentModeRef.current = DEFAULT_AGENT_MODE;
    setAgentModeState(DEFAULT_AGENT_MODE);
    setClaudeCommands([]);
  }, [workspaceScope, selectedTargetValue]);

  React.useEffect(() => {
    const key =
      selectedProjectId && selectedConversationId
        ? `${selectedProjectId}:${selectedConversationId}`
        : null;
    if (!key) {
      hydratedConversationRef.current = null;
      readyConversationIdRef.current = draftConversationIdRef.current;
      setReadyConversationId(draftConversationIdRef.current);
      setMessages([]);
      setClaudeCommands([]);
      setPendingInteraction(null);
      setCheckpointAvailability([]);
      return;
    }
    if (conversationDetailsQuery.data && hydratedConversationRef.current !== key) {
      hydratedConversationRef.current = key;
      readyConversationIdRef.current = conversationDetailsQuery.data.conversationId;
      setReadyConversationId(conversationDetailsQuery.data.conversationId);
      const nextAgentMode = getLatestAgentMode(conversationDetailsQuery.data.messages);
      const claudeHistory = prepareClaudeHistory(conversationDetailsQuery.data.messages);
      confirmedAgentModeRef.current = nextAgentMode;
      setAgentModeState(nextAgentMode);
      setMessages(scopeMessagesByUserTurn(claudeHistory.messages));
      setClaudeCommands(claudeHistory.commands);
      setPendingInteraction(null);
    }
  }, [conversationDetailsQuery.data, selectedConversationId, selectedProjectId]);

  React.useEffect(() => {
    if (
      !readyConversationId ||
      selectedTarget?.type !== "agentflow" ||
      !messages.some((message) => getAgentflowCheckpointMessage(message))
    ) {
      setCheckpointAvailability((current) => (current.length === 0 ? current : []));
      return;
    }

    let active = true;
    void ensureConfiguredSession(readyConversationId, permissionMode)
      .then((configured) => configured?.session.listAgentflowCheckpoints(selectedTarget.id))
      .then((checkpoints) => {
        if (active && checkpoints) setCheckpointAvailability(checkpoints);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [ensureConfiguredSession, messages, permissionMode, readyConversationId, selectedTarget]);

  React.useEffect(() => {
    executionGenerationRef.current += 1;
    modeChangeGenerationRef.current += 1;
    batcherRef.current?.discard();
    disposeExecutionSession();
    selectedConversationIdRef.current = null;
    draftConversationIdRef.current = null;
    readyConversationIdRef.current = null;
    setSelectedProjectId(null);
    setSelectedTargetValue(null);
    setSelectedConversationId(null);
    setReadyConversationId(null);
    setMessages([]);
    setClaudeCommands([]);
    setIsExecuting(false);
    setReconnectState(null);
    setPendingInteraction(null);
    setCheckpointAvailability([]);
    setOperationError(null);
    return () => {
      disposeExecutionSession(false);
      batcherRef.current?.discard();
    };
  }, [disposeExecutionSession, workspaceScope]);

  const ensureIdle = React.useCallback(() => {
    if (isExecuting) throw new Error("Stop the current execution before switching context.");
  }, [isExecuting]);

  const newChat = React.useCallback(() => {
    ensureIdle();
    executionGenerationRef.current += 1;
    modeChangeGenerationRef.current += 1;
    batcherRef.current?.discard();
    disposeExecutionSession();
    hydratedConversationRef.current = null;
    selectedConversationIdRef.current = null;
    draftConversationIdRef.current = null;
    readyConversationIdRef.current = null;
    confirmedAgentModeRef.current = DEFAULT_AGENT_MODE;
    setSelectedConversationId(null);
    setReadyConversationId(null);
    setMessages([]);
    setClaudeCommands([]);
    setAgentModeState(DEFAULT_AGENT_MODE);
    setPendingInteraction(null);
    setCheckpointAvailability([]);
    setOperationError(null);
  }, [disposeExecutionSession, ensureIdle]);

  const selectProject = React.useCallback(
    (projectId: string) => {
      ensureIdle();
      executionGenerationRef.current += 1;
      modeChangeGenerationRef.current += 1;
      batcherRef.current?.discard();
      disposeExecutionSession();
      selectedConversationIdRef.current = null;
      draftConversationIdRef.current = null;
      readyConversationIdRef.current = null;
      confirmedAgentModeRef.current = DEFAULT_AGENT_MODE;
      setSelectedProjectId(projectId);
      setSelectedConversationId(null);
      setReadyConversationId(null);
      setMessages([]);
      setClaudeCommands([]);
      setAgentModeState(DEFAULT_AGENT_MODE);
      setPendingInteraction(null);
      setCheckpointAvailability([]);
      hydratedConversationRef.current = null;
      setOperationError(null);
    },
    [disposeExecutionSession, ensureIdle],
  );
  const selectConversation = React.useCallback(
    (conversationId: string) => {
      if (selectedConversationIdRef.current === conversationId) return;
      ensureIdle();
      executionGenerationRef.current += 1;
      modeChangeGenerationRef.current += 1;
      batcherRef.current?.discard();
      disposeExecutionSession();
      hydratedConversationRef.current = null;
      selectedConversationIdRef.current = conversationId;
      draftConversationIdRef.current = null;
      readyConversationIdRef.current = null;
      confirmedAgentModeRef.current = DEFAULT_AGENT_MODE;
      setSelectedConversationId(conversationId);
      setReadyConversationId(null);
      setMessages([]);
      setClaudeCommands([]);
      setAgentModeState(DEFAULT_AGENT_MODE);
      setPendingInteraction(null);
      setCheckpointAvailability([]);
      setOperationError(null);
    },
    [disposeExecutionSession, ensureIdle],
  );

  const setPermissionMode = React.useCallback(
    (nextPermissionMode: PermissionMode) => {
      if (!supportedPermissionModes.includes(nextPermissionMode)) return;
      const previousPermissionMode = permissionMode;
      setPermissionModeState(nextPermissionMode);
      setOperationError(null);
      if (!selectedProjectId || isConversationLoading()) return;

      const conversationId = ensureConversationId();
      const generation = executionGenerationRef.current;
      void ensureConfiguredSession(conversationId, nextPermissionMode)
        .then((configured) => {
          if (
            !configured ||
            generation !== executionGenerationRef.current ||
            configured.configuredWithRequestedPermission
          ) {
            return;
          }
          return configured.session.setPermissionMode(nextPermissionMode);
        })
        .catch((error) => {
          if (generation !== executionGenerationRef.current) return;
          setPermissionModeState(previousPermissionMode);
          setOperationError(getErrorMessage(error));
        });
    },
    [
      ensureConfiguredSession,
      ensureConversationId,
      isConversationLoading,
      permissionMode,
      selectedProjectId,
      supportedPermissionModes,
    ],
  );

  const setAgentMode = React.useCallback(
    (nextAgentMode: AgentMode) => {
      if (isConversationLoading()) return;
      if (!selectedProjectId || !selectedTarget || selectedTarget.type !== "agent") {
        setOperationError("Please select a mode-capable agent.");
        return;
      }

      const previousAgentMode = agentMode;
      const changeGeneration = modeChangeGenerationRef.current + 1;
      modeChangeGenerationRef.current = changeGeneration;
      setAgentModeState(nextAgentMode);
      setOperationError(null);
      const conversationId = ensureConversationId();
      const executionGeneration = executionGenerationRef.current;
      void ensureConfiguredSession(conversationId, permissionMode)
        .then((configured) => {
          if (
            !configured ||
            executionGeneration !== executionGenerationRef.current ||
            changeGeneration !== modeChangeGenerationRef.current
          ) {
            return;
          }
          return configured.session.setMode(selectedTarget.id, nextAgentMode);
        })
        .catch((error) => {
          if (
            executionGeneration !== executionGenerationRef.current ||
            changeGeneration !== modeChangeGenerationRef.current
          ) {
            return;
          }
          setAgentModeState(previousAgentMode);
          setOperationError(getErrorMessage(error));
        });
    },
    [
      agentMode,
      ensureConfiguredSession,
      ensureConversationId,
      isConversationLoading,
      permissionMode,
      selectedProjectId,
      selectedTarget,
    ],
  );

  const sendMessage = React.useCallback(
    async (text: string, attachments: readonly ChatImageAttachment[]) => {
      if (permissionUnavailable) {
        setOperationError(permissionUnavailable);
        return;
      }
      if (
        !verifiedServer ||
        !selectedProjectId ||
        !selectedTarget ||
        isExecuting ||
        isConversationLoading() ||
        (!text.trim() && attachments.length === 0)
      ) {
        return;
      }
      const conversationId = ensureConversationId();
      // turnId 就是服务端的 turnId，也是本轮所有消息与历史记录共用的 scope。
      // The turnId is the server's turnId and the scope shared by this turn's messages and history.
      const turnId = createUuidV7();
      const userMessage = markTurnMessage(createUserMessage(text, attachments), turnId);
      const scopedUserMessage = scopeStreamingMessage(userMessage, turnId);
      const generation = executionGenerationRef.current + 1;
      let accepted = false;
      executionGenerationRef.current = generation;
      hydratedConversationRef.current = null;
      activeStreamingScopeRef.current = turnId;
      setMessages((current) => [...current, scopedUserMessage]);
      setIsExecuting(true);
      setOperationError(null);

      try {
        const configured = await ensureConfiguredSession(conversationId, permissionMode);
        if (!configured || generation !== executionGenerationRef.current) return;
        await configured.session.execute({
          conversationId,
          agentId: selectedTarget.id,
          agentType: selectedTarget.type === "agentflow" ? 1 : 0,
          turnId,
          input: toExecutionUserInput(userMessage),
        });
        if (generation !== executionGenerationRef.current) return;
        accepted = true;
        hydratedConversationRef.current = `${selectedProjectId}:${conversationId}`;
        batcherRef.current?.flush(generation);
      } catch (caught) {
        if (generation !== executionGenerationRef.current) return;
        batcherRef.current?.flush(generation);
        setOperationError(getErrorMessage(caught));
      } finally {
        if (generation === executionGenerationRef.current) {
          if (accepted) void refreshConversations();
          if (stopTimerRef.current) clearTimeout(stopTimerRef.current);
          stopTimerRef.current = null;
          activeStreamingScopeRef.current = null;
          setIsExecuting(false);
          setReconnectState(null);
        }
      }
    },
    [
      ensureConfiguredSession,
      ensureConversationId,
      isConversationLoading,
      isExecuting,
      permissionMode,
      permissionUnavailable,
      refreshConversations,
      selectedProjectId,
      selectedTarget,
      verifiedServer,
    ],
  );

  const stopExecution = React.useCallback(() => {
    const session = executionSessionRef.current;
    if (!session) return;
    if (stopTimerRef.current) clearTimeout(stopTimerRef.current);
    stopTimerRef.current = setTimeout(() => {
      batcherRef.current?.flush(executionGenerationRef.current);
      executionGenerationRef.current += 1;
      activeStreamingScopeRef.current = null;
      if (executionSessionRef.current === session) disposeExecutionSession();
      setIsExecuting(false);
      setOperationError("Disconnected from the server; the execution may still be running.");
    }, 3_000);
    void session.interrupt("Stop requested by user.").catch(() => {
      if (stopTimerRef.current) clearTimeout(stopTimerRef.current);
      stopTimerRef.current = null;
      executionGenerationRef.current += 1;
      activeStreamingScopeRef.current = null;
      if (executionSessionRef.current === session) disposeExecutionSession();
      setIsExecuting(false);
      setOperationError("Failed to stop the current execution.");
    });
  }, [disposeExecutionSession]);

  const submitHumanResponse = React.useCallback(async (response: InteractionResponse) => {
    const request = pendingInteractionsRef.current.get(response.interactionId);
    const session = executionSessionRef.current;
    if (
      !request ||
      !session ||
      request.interactionId !== response.interactionId ||
      request.kind !== response.kind
    )
      return;
    const generation = executionGenerationRef.current;
    try {
      await session.submitHumanResponse({ turnId: request.turnId, response });
      if (generation !== executionGenerationRef.current || session !== executionSessionRef.current)
        return;
      pendingInteractionsRef.current.delete(response.interactionId);
      pendingInteractionPositionsRef.current.delete(response.interactionId);
      setVisibleInteraction(Array.from(pendingInteractionsRef.current.values()).at(-1) ?? null);
    } catch (caught) {
      if (generation === executionGenerationRef.current && session === executionSessionRef.current)
        setOperationError(getErrorMessage(caught));
    }
  }, []);

  const resumeCheckpoint = React.useCallback(
    async (occurrenceId: string) => {
      if (!selectedProjectId || !readyConversationId || selectedTarget?.type !== "agentflow") {
        return;
      }
      ensureIdle();
      const boundaryIndex = messages.findLastIndex(
        (message) => getAgentflowCheckpointMessage(message)?.occurrenceId === occurrenceId,
      );
      if (boundaryIndex < 0) return;

      const generation = executionGenerationRef.current + 1;
      executionGenerationRef.current = generation;
      const resumeTurnId = createUuidV7();
      resumeBufferRef.current = [];
      activeStreamingScopeRef.current = null;
      setPendingInteraction(null);
      setIsExecuting(true);
      setOperationError(null);

      try {
        const configured = await ensureConfiguredSession(readyConversationId, permissionMode);
        if (!configured || generation !== executionGenerationRef.current) return;
        await configured.session.resumeCheckpoint({
          checkpointOccurrenceId: occurrenceId,
          agentflowId: selectedTarget.id,
          resumeTurnId,
        });
        if (generation !== executionGenerationRef.current) return;
        batcherRef.current?.flush(generation);
        const buffered = resumeBufferRef.current ?? [];
        resumeBufferRef.current = null;
        setMessages((current) =>
          mergeStreamingMessages(current.slice(0, boundaryIndex + 1), buffered),
        );
        setCheckpointAvailability((current) =>
          current.filter(
            (checkpoint) =>
              checkpoint.boundarySequence <=
              (current.find((item) => item.occurrenceId === occurrenceId)?.boundarySequence ??
                Number.MAX_SAFE_INTEGER),
          ),
        );
      } catch (caught) {
        resumeBufferRef.current = null;
        setIsExecuting(false);
        setOperationError(getErrorMessage(caught));
      }
    },
    [
      ensureConfiguredSession,
      ensureIdle,
      messages,
      permissionMode,
      readyConversationId,
      selectedProjectId,
      selectedTarget,
    ],
  );

  const clearCurrentConversation = React.useCallback(async () => {
    if (
      !chatClient ||
      !serverId ||
      !selectedProjectId ||
      !selectedConversationId ||
      readyConversationId !== selectedConversationId
    )
      return;
    ensureIdle();
    const conversationToClear = selectedConversationId;
    // Clearing records keeps the conversation identity; only New Chat replaces it.
    const cleared = await chatClient.clearConversationRecords({
      serverId,
      projectId: selectedProjectId,
      conversationId: conversationToClear,
    });
    if (!cleared) throw new Error("Conversation not found.");
    const detailsQueryKey = [
      "mobile",
      workspaceScope,
      "conversation",
      selectedProjectId,
      conversationToClear,
    ] as const;
    await queryClient.cancelQueries({ queryKey: detailsQueryKey, exact: true });
    queryClient.removeQueries({ queryKey: detailsQueryKey, exact: true });
    if (selectedConversationIdRef.current !== conversationToClear) {
      await refreshConversations();
      return;
    }
    executionGenerationRef.current += 1;
    modeChangeGenerationRef.current += 1;
    batcherRef.current?.discard();
    disposeExecutionSession();
    hydratedConversationRef.current = `${selectedProjectId}:${conversationToClear}`;
    readyConversationIdRef.current = conversationToClear;
    setSelectedConversationId(conversationToClear);
    setReadyConversationId(conversationToClear);
    confirmedAgentModeRef.current = DEFAULT_AGENT_MODE;
    setMessages([]);
    setClaudeCommands([]);
    setAgentModeState(DEFAULT_AGENT_MODE);
    setPendingInteraction(null);
    setCheckpointAvailability([]);
    await refreshConversations();
  }, [
    chatClient,
    disposeExecutionSession,
    ensureIdle,
    workspaceScope,
    queryClient,
    readyConversationId,
    refreshConversations,
    selectedConversationId,
    selectedProjectId,
    serverId,
  ]);

  const renameConversation = React.useCallback(
    async (conversationId: string, title: string) => {
      if (!conversationService || !selectedProjectId) return;
      ensureIdle();
      const normalizedTitle = title.trim();
      const updated = await conversationService.updateProjectConversationTitle(
        selectedProjectId,
        conversationId,
        normalizedTitle,
      );
      if (!updated)
        throw new Error(normalizedTitle ? "Conversation not found." : "Title is required.");
      queryClient.setQueryData<ConversationHistory>(
        ["mobile", workspaceScope, "conversation", selectedProjectId, conversationId],
        (current) => (current ? { ...current, title: normalizedTitle } : current),
      );
      await refreshConversations();
    },
    [
      conversationService,
      ensureIdle,
      workspaceScope,
      queryClient,
      refreshConversations,
      selectedProjectId,
    ],
  );
  const deleteConversation = React.useCallback(
    async (conversationId: string) => {
      if (!conversationService || !selectedProjectId) return;
      ensureIdle();
      const deleted = await conversationService.deleteProjectConversation(
        selectedProjectId,
        conversationId,
      );
      if (!deleted) throw new Error("Conversation not found.");
      if (selectedConversationId === conversationId) newChat();
      await refreshConversations();
    },
    [
      conversationService,
      ensureIdle,
      newChat,
      refreshConversations,
      selectedConversationId,
      selectedProjectId,
    ],
  );

  const dependencyError = projectsQuery.error ?? agentsQuery.error ?? agentflowsQuery.error;
  const value = React.useMemo<NativeWorkspaceContextValue>(
    () => ({
      projects,
      agents,
      targets,
      conversations,
      messages,
      selectedProjectId,
      selectedDirectoryId,
      selectDirectory: setSelectedDirectoryId,
      selectedTargetValue,
      selectedConversationId,
      readyConversationId,
      selectedProject,
      selectedTarget,
      permissionMode,
      activePermissionMode,
      permissionChangePending,
      supportedPermissionModes,
      permissionReason,
      permissionUnavailable,
      agentMode,
      commandSource,
      agentSuggestions,
      supportsAgentMode,
      isSuggestionsLoading: suggestionsQuery.isLoading,
      suggestionsError: suggestionsQuery.error ? getErrorMessage(suggestionsQuery.error) : null,
      isDependenciesLoading:
        projectsQuery.isLoading || agentsQuery.isLoading || agentflowsQuery.isLoading,
      isHistoryLoading:
        isConversationListEnabled &&
        (conversationsQuery.isPending ||
          (conversationsQuery.isFetching && !conversationsQuery.isFetchingNextPage)),
      isHistoryLoadingMore: conversationsQuery.isFetchingNextPage,
      isHistoryLoadMoreError: conversationsQuery.isFetchNextPageError,
      isHistoryRefreshError:
        conversationsQuery.isError &&
        Boolean(conversationsQuery.data) &&
        !conversationsQuery.isFetchNextPageError,
      historyError: conversationsQuery.error ? getErrorMessage(conversationsQuery.error) : null,
      hasMoreConversations: Boolean(conversationsQuery.hasNextPage),
      isChatLoading: conversationDetailsQuery.isLoading,
      isExecuting,
      reconnectState,
      pendingInteraction,
      checkpointAvailability,
      error:
        operationError ??
        (conversationDetailsQuery.error
          ? getErrorMessage(conversationDetailsQuery.error)
          : dependencyError
            ? getErrorMessage(dependencyError)
            : null),
      conversationService,
      filesService,
      selectProject,
      selectTarget: setSelectedTargetValue,
      setPermissionMode,
      setAgentMode,
      selectConversation,
      newChat,
      sendMessage,
      stopExecution,
      submitHumanResponse,
      resumeCheckpoint,
      clearCurrentConversation,
      renameConversation,
      deleteConversation,
      refreshConversations,
      loadMoreConversations: async () => {
        if (conversationsQuery.hasNextPage) await conversationsQuery.fetchNextPage();
      },
      refreshDependencies: async () => {
        await Promise.all([
          projectsQuery.refetch(),
          agentsQuery.refetch(),
          agentflowsQuery.refetch(),
        ]);
      },
    }),
    [
      projects,
      agents,
      targets,
      conversations,
      messages,
      selectedProjectId,
      selectedDirectoryId,
      selectedTargetValue,
      selectedConversationId,
      readyConversationId,
      selectedProject,
      selectedTarget,
      permissionMode,
      activePermissionMode,
      permissionChangePending,
      supportedPermissionModes,
      permissionReason,
      permissionUnavailable,
      agentMode,
      commandSource,
      agentSuggestions,
      supportsAgentMode,
      suggestionsQuery.isLoading,
      suggestionsQuery.error,
      projectsQuery,
      agentsQuery,
      agentflowsQuery,
      conversationsQuery,
      conversationDetailsQuery.isLoading,
      conversationDetailsQuery.error,
      isConversationListEnabled,
      isExecuting,
      reconnectState,
      pendingInteraction,
      checkpointAvailability,
      operationError,
      dependencyError,
      conversationService,
      filesService,
      selectProject,
      selectConversation,
      setPermissionMode,
      setAgentMode,
      newChat,
      sendMessage,
      stopExecution,
      submitHumanResponse,
      resumeCheckpoint,
      clearCurrentConversation,
      renameConversation,
      deleteConversation,
      refreshConversations,
    ],
  );

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useNativeWorkspace(): NativeWorkspaceContextValue {
  const value = React.useContext(WorkspaceContext);
  if (!value) throw new Error("useNativeWorkspace must be used inside NativeWorkspaceProvider.");
  return value;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
