import {
  getTurnPosition,
  type AsyncQuestionAnswerInput,
  type ExecutionStatusEvent,
  type InteractionResponse,
  type AgentflowNodePermissionMode,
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
  getResolvedInteractionId,
  getSecretQuestionNames,
  isReplyRequest,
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
  updateNodePermissionModes,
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
  useQueries,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from "@tanstack/react-query";
import React from "react";

import { getDefaultChatTargetValue } from "./chat-targets";
import { type ExecutionReconnectState, MobileExecutionSession } from "./native-execution-session";
import type {
  NativeAgentSuggestion,
  NativeAgentNodeCapability,
  NativeAgentSuggestionGroup,
  NativeNodeMode,
} from "./native-chat-provider";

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
  agentSuggestionGroups: NativeAgentSuggestionGroup[];
  agentNodes: NativeAgentNodeCapability[];
  nodeModes: NativeNodeMode[];
  nodePermissionModes: AgentflowNodePermissionMode[];
  secretQuestionsByCallId: Readonly<Record<string, readonly string[]>>;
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
  pendingInteractions: PendingInteraction[];
  activeReplyInteractionId: string | null;
  checkpointAvailability: AgentflowCheckpointAvailability[];
  error: string | null;
  conversationService: ProjectConversationService | null;
  filesService: ProjectFilesService | null;
  selectProject(projectId: string): void;
  selectTarget(value: string): void;
  setPermissionMode(mode: PermissionMode): void;
  setAgentMode(mode: AgentMode): void;
  setNodeMode(nodePath: string, agentId: string, mode: AgentMode): void;
  setNodePermissionMode(
    nodePath: string,
    agentId: string,
    permissionMode: PermissionMode | null,
  ): void;
  selectConversation(conversationId: string): void;
  newChat(): void;
  sendMessage(text: string, attachments: readonly ChatImageAttachment[]): Promise<void>;
  stopExecution(): void;
  submitHumanResponse(response: InteractionResponse): Promise<boolean>;
  submitAsyncQuestionAnswer(input: AsyncQuestionAnswerInput): Promise<boolean>;
  setActiveReplyInteractionId(interactionId: string | null): void;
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
  const [nodePermissionModes, setNodePermissionModes] = React.useState<
    AgentflowNodePermissionMode[]
  >([]);
  const [nodeModeOverrides, setNodeModeOverrides] = React.useState<Record<string, NativeNodeMode>>(
    {},
  );
  const [secretQuestionsByCallId, setSecretQuestionsByCallId] = React.useState<
    Record<string, string[]>
  >({});
  const [claudeCommands, setClaudeCommands] = React.useState<string[]>([]);
  const [messages, setMessages] = React.useState<AiMessage[]>([]);
  const [isExecuting, setIsExecuting] = React.useState(false);
  const [reconnectState, setReconnectState] = React.useState<ExecutionReconnectState | null>(null);
  const pendingInteractionsRef = React.useRef(new Map<string, PendingInteraction>());
  const pendingInteractionPositionsRef = React.useRef(new Map<string, TurnPosition | null>());
  const [pendingInteractions, setPendingInteractions] = React.useState<PendingInteraction[]>([]);
  const [activeReplyInteractionId, setActiveReplyInteractionId] = React.useState<string | null>(
    null,
  );
  const syncPendingInteractions = React.useCallback(() => {
    setPendingInteractions(Array.from(pendingInteractionsRef.current.values()));
  }, []);
  const setPendingInteraction = React.useCallback((interaction: PendingInteraction | null) => {
    if (interaction) pendingInteractionsRef.current.set(interaction.interactionId, interaction);
    else {
      pendingInteractionsRef.current.clear();
      pendingInteractionPositionsRef.current.clear();
    }
    setPendingInteractions(Array.from(pendingInteractionsRef.current.values()));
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
  const selectedAgentflow =
    selectedTarget?.type === "agentflow"
      ? (agentflows.find((agentflow) => agentflow.id === selectedTarget.id) ?? null)
      : null;
  const agentflowRevision =
    selectedAgentflow && selectedAgentflow.publishedRevision > 0
      ? selectedAgentflow.publishedRevision
      : undefined;
  const permissionCapabilities = useQuery({
    queryKey: [
      "mobile",
      workspaceScope,
      "execution-permissions",
      selectedTarget?.type,
      selectedTarget?.id,
      agentflowRevision,
      selectedProjectId,
    ],
    enabled: Boolean(chatClient && selectedTarget),
    queryFn: () =>
      chatClient!.getPermissionCapabilities(
        { serverId: serverId!, projectId: selectedProjectId, conversationId: readyConversationId },
        {
          ...selectedTarget!,
          ...(agentflowRevision === undefined ? {} : { agentflowRevision }),
        },
      ),
  });
  const inputCapabilities = useQuery({
    queryKey: [
      "mobile",
      workspaceScope,
      "input-capabilities",
      selectedTarget?.type,
      selectedTarget?.id,
      agentflowRevision,
      selectedProjectId,
    ],
    enabled: Boolean(chatClient && selectedTarget && selectedProjectId),
    queryFn: ({ signal }) =>
      chatClient!.fetchInputCapabilities(
        { serverId: serverId!, projectId: selectedProjectId, conversationId: readyConversationId },
        {
          type: selectedTarget!.type,
          id: selectedTarget!.id,
          agentflowRevision,
          projectId: selectedProjectId!,
        },
        signal,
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
  const permissionAgentNodes = permissionCapabilities.data?.agentNodes ?? [];
  const agentNodes = React.useMemo<NativeAgentNodeCapability[]>(
    () =>
      (inputCapabilities.data?.agentNodes ?? []).map((node) => ({
        ...node,
        ...permissionAgentNodes.find((permissionNode) => permissionNode.nodePath === node.nodePath),
      })),
    [inputCapabilities.data?.agentNodes, permissionAgentNodes],
  );
  const agentflowNodeModesQuery = useQuery({
    queryKey: [
      "mobile",
      workspaceScope,
      "agentflow-node-modes",
      selectedProjectId,
      readyConversationId,
      selectedTarget?.type === "agentflow" ? selectedTarget.id : null,
    ],
    enabled: Boolean(
      chatClient &&
      selectedProjectId &&
      readyConversationId &&
      selectedTarget?.type === "agentflow",
    ),
    queryFn: ({ signal }) =>
      chatClient!.getAgentflowNodeModes(
        {
          serverId: serverId!,
          projectId: selectedProjectId!,
          conversationId: readyConversationId!,
        },
        selectedTarget!.id,
        signal,
      ),
  });
  const baseNodeModes = React.useMemo<NativeNodeMode[]>(() => {
    if (selectedTarget?.type !== "agentflow" || !readyConversationId) return [];
    return (agentflowNodeModesQuery.data ?? []).flatMap((selection) => {
      const node = agentNodes.find((candidate) => candidate.nodePath === selection.nodePath);
      return node
        ? [
            {
              agentflowId: selectedTarget.id,
              conversationId: readyConversationId,
              nodePath: selection.nodePath,
              nodeName: node.nodeName,
              agentId: node.agentId,
              mode: selection.mode,
              pending: true,
            },
          ]
        : [];
    });
  }, [agentNodes, agentflowNodeModesQuery.data, readyConversationId, selectedTarget]);
  const nodeModes = React.useMemo(() => {
    const byPath = new Map(baseNodeModes.map((nodeMode) => [nodeMode.nodePath, nodeMode]));
    if (selectedTarget?.type === "agentflow" && readyConversationId) {
      for (const nodeMode of Object.values(nodeModeOverrides)) {
        if (
          nodeMode.agentflowId === selectedTarget.id &&
          nodeMode.conversationId === readyConversationId &&
          agentNodes.some(
            (node) => node.nodePath === nodeMode.nodePath && node.agentId === nodeMode.agentId,
          )
        ) {
          byPath.set(nodeMode.nodePath, nodeMode);
        }
      }
    }
    return Array.from(byPath.values());
  }, [agentNodes, baseNodeModes, nodeModeOverrides, readyConversationId, selectedTarget]);
  const visibleNodePermissionModes = React.useMemo(
    () =>
      selectedTarget?.type === "agentflow"
        ? nodePermissionModes.filter(
            (entry) =>
              entry.agentflowId === selectedTarget.id &&
              agentNodes.some(
                (node) =>
                  node.nodePath === entry.nodePath &&
                  node.agentId === entry.agentId &&
                  node.supportedPermissionModes?.includes(entry.permissionMode),
              ),
          )
        : [],
    [agentNodes, nodePermissionModes, selectedTarget],
  );
  React.useEffect(() => {
    if (
      selectedTarget?.type !== "agentflow" ||
      !inputCapabilities.isSuccess ||
      !permissionCapabilities.isSuccess
    ) {
      return;
    }
    setNodePermissionModes((current) =>
      current.filter((entry) => {
        if (entry.agentflowId !== selectedTarget.id) return true;
        const node = agentNodes.find((candidate) => candidate.nodePath === entry.nodePath);
        return (
          node?.agentId === entry.agentId &&
          node.supportedPermissionModes?.includes(entry.permissionMode) === true
        );
      }),
    );
  }, [agentNodes, inputCapabilities.isSuccess, permissionCapabilities.isSuccess, selectedTarget]);
  const replyRequests = pendingInteractions.filter(isReplyRequest);
  const replyAgentId = React.useMemo(() => {
    const replyRequest =
      replyRequests.find((request) => request.interactionId === activeReplyInteractionId) ??
      replyRequests[0];
    if (!replyRequest) return null;
    if (selectedTarget?.type === "agent") return selectedTarget.id;
    return (
      agentNodes.find((node) => node.nodePath === replyRequest.source.nodePath)?.agentId ?? null
    );
  }, [activeReplyInteractionId, agentNodes, replyRequests, selectedTarget]);
  React.useEffect(() => {
    if (
      activeReplyInteractionId &&
      !replyRequests.some((request) => request.interactionId === activeReplyInteractionId)
    ) {
      setActiveReplyInteractionId(null);
    }
  }, [activeReplyInteractionId, replyRequests]);
  const suggestionQueryParams = React.useMemo(() => {
    if (!selectedTarget || !selectedProjectId) return [];
    if (isExecuting) {
      return replyAgentId
        ? getAgentSuggestionQueryParams(
            { id: replyAgentId, type: "agent", projectId: selectedProjectId },
            { kind: "reply" },
          )
        : [];
    }
    return getAgentSuggestionQueryParams(
      { id: selectedTarget.id, type: selectedTarget.type, projectId: selectedProjectId },
      selectedTarget.type === "agentflow" ? { kind: "turn-input", agentNodes } : { kind: "agent" },
    );
  }, [agentNodes, isExecuting, replyAgentId, selectedProjectId, selectedTarget]);
  const suggestionsQueries = useQueries({
    queries: suggestionQueryParams.map((params) => ({
      queryKey: ["mobile", workspaceScope, "agent-suggestions", params.projectId, params.agentId],
      enabled: Boolean(chatClient),
      queryFn: ({ signal }) =>
        chatClient!.getAgentSuggestions(
          {
            serverId: serverId!,
            projectId: selectedProjectId,
            conversationId: readyConversationId,
          },
          params,
          signal,
        ),
    })),
  });
  const agentSuggestionGroups = React.useMemo<NativeAgentSuggestionGroup[]>(
    () =>
      suggestionQueryParams.map((params, index) => {
        const commandSource = toCommandSource(suggestionsQueries[index]?.data, claudeCommands);
        return {
          nodeName: params.nodeName,
          commandSource,
          suggestions:
            commandSource.mode === "system"
              ? (commandSource.suggestions as NativeAgentSuggestion[])
              : [],
        };
      }),
    [claudeCommands, suggestionQueryParams, suggestionsQueries],
  );
  const commandSource = agentSuggestionGroups[0]?.commandSource ?? { mode: "unsupported" as const };
  const agentSuggestions = agentSuggestionGroups.flatMap((group) => group.suggestions);
  const supportsAgentMode =
    selectedTarget?.type === "agent" &&
    agentSuggestions.some((suggestion) => suggestion.text === "/mode_set");
  const isSuggestionsLoading = suggestionsQueries.some((query) => query.isPending);
  const suggestionError = suggestionsQueries.find((query) => query.error)?.error;
  const suggestionsError = suggestionError ? getErrorMessage(suggestionError) : null;

  const applyExecutionStatus = React.useCallback(
    (status: ExecutionStatusEvent) => {
      if (status.type === "permission-status") {
        setActivePermissionMode(status.activePermissionMode);
        if (status.nextPermissionMode) setPermissionModeState(status.nextPermissionMode);
        setPermissionChangePending(status.permissionChangePending);
        if (status.nextNodePermissionModes !== undefined) {
          setNodePermissionModes(status.nextNodePermissionModes);
        }
      } else if (status.type === "mode-change-failed") {
        batcherRef.current?.flush(executionGenerationRef.current);
        modeChangeGenerationRef.current += 1;
        setAgentModeState(confirmedAgentModeRef.current);
        setOperationError(status.message ?? "Failed to change agent mode.");
      } else if (status.type === "mode-status") {
        batcherRef.current?.flush(executionGenerationRef.current);
        if (status.nodePath && selectedTarget?.type === "agentflow" && readyConversationId) {
          const node = agentNodes.find(
            (candidate) =>
              candidate.nodePath === status.nodePath && candidate.agentId === status.agentId,
          );
          if (!node) return;
          const nodeMode: NativeNodeMode = {
            agentflowId: selectedTarget.id,
            conversationId: readyConversationId,
            nodePath: status.nodePath,
            nodeName: node.nodeName,
            agentId: node.agentId,
            mode: status.mode,
            pending: status.pending ?? false,
          };
          setNodeModeOverrides((current) => ({
            ...current,
            [getNodeModeKey(nodeMode)]: nodeMode,
          }));
        } else {
          confirmedAgentModeRef.current = status.mode;
          setAgentModeState(status.mode);
        }
      }
    },
    [agentNodes, readyConversationId, selectedTarget],
  );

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

      const resolved = getResolvedInteractionId(incoming);
      if (resolved) {
        pendingInteractionsRef.current.delete(resolved);
        pendingInteractionPositionsRef.current.delete(resolved);
        syncPendingInteractions();
        return;
      }
      const interaction = getPendingInteraction(incoming);
      if (interaction) {
        batcherRef.current?.flush(generation);
        const callId = interaction.source.callId;
        if (interaction.kind === "user-input" && callId && interaction.questions) {
          const secretQuestions = getSecretQuestionNames(interaction.questions);
          if (secretQuestions.length > 0)
            setSecretQuestionsByCallId((current) => ({ ...current, [callId]: secretQuestions }));
        }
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
    [refreshConversations, selectedProjectId, selectedTarget, syncPendingInteractions],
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
      nextNodePermissionModes: AgentflowNodePermissionMode[] = nodePermissionModes,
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
            syncPendingInteractions();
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
              nodePermissionModes: nextNodePermissionModes,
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
      syncPendingInteractions,
      nodePermissionModes,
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
      setNodePermissionModes([]);
      setSecretQuestionsByCallId({});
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
      setNodePermissionModes([]);
      setSecretQuestionsByCallId({});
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
    setNodePermissionModes([]);
    setSecretQuestionsByCallId({});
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
    setNodePermissionModes([]);
    setSecretQuestionsByCallId({});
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
      setNodePermissionModes([]);
      setSecretQuestionsByCallId({});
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
      setNodePermissionModes([]);
      setSecretQuestionsByCallId({});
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

  const setNodeMode = React.useCallback(
    (nodePath: string, agentId: string, nextMode: AgentMode) => {
      if (
        isConversationLoading() ||
        !selectedProjectId ||
        selectedTarget?.type !== "agentflow" ||
        !agentNodes.some(
          (node) => node.nodePath === nodePath && node.agentId === agentId && node.supportsMode,
        )
      ) {
        return;
      }
      const conversationId = ensureConversationId();
      const nodeMode: NativeNodeMode = {
        agentflowId: selectedTarget.id,
        conversationId,
        nodePath,
        nodeName: agentNodes.find((node) => node.nodePath === nodePath)!.nodeName,
        agentId,
        mode: nextMode,
        pending: true,
      };
      const key = getNodeModeKey(nodeMode);
      const previous = nodeModeOverrides[key];
      setNodeModeOverrides((current) => ({ ...current, [key]: nodeMode }));
      setOperationError(null);
      const generation = executionGenerationRef.current;
      void ensureConfiguredSession(conversationId, permissionMode)
        .then((configured) => {
          if (!configured || generation !== executionGenerationRef.current) return;
          return configured.session.setMode(agentId, nextMode, {
            agentflowId: selectedTarget.id,
            nodePath,
            ...(agentflowRevision === undefined ? {} : { agentflowRevision }),
          });
        })
        .catch((error) => {
          if (generation !== executionGenerationRef.current) return;
          setNodeModeOverrides((current) => {
            const next = { ...current };
            if (previous) next[key] = previous;
            else delete next[key];
            return next;
          });
          setOperationError(getErrorMessage(error));
        });
    },
    [
      agentNodes,
      agentflowRevision,
      ensureConfiguredSession,
      ensureConversationId,
      isConversationLoading,
      nodeModeOverrides,
      permissionMode,
      selectedProjectId,
      selectedTarget,
    ],
  );

  const setNodePermissionMode = React.useCallback(
    (nodePath: string, agentId: string, nextPermissionMode: PermissionMode | null) => {
      if (isConversationLoading() || !selectedProjectId || selectedTarget?.type !== "agentflow") {
        return;
      }
      const node = agentNodes.find(
        (candidate) => candidate.nodePath === nodePath && candidate.agentId === agentId,
      );
      if (
        !node ||
        (nextPermissionMode !== null &&
          !node.supportedPermissionModes?.includes(nextPermissionMode))
      ) {
        return;
      }
      const previous = nodePermissionModes;
      const target = { agentflowId: selectedTarget.id, nodePath, agentId };
      const next = updateNodePermissionModes(previous, target, nextPermissionMode);
      setNodePermissionModes(next);
      setOperationError(null);
      const conversationId = ensureConversationId();
      const generation = executionGenerationRef.current;
      void ensureConfiguredSession(conversationId, permissionMode, next)
        .then((configured) => {
          if (!configured || generation !== executionGenerationRef.current) return;
          return configured.session.setNodePermissionMode(target, nextPermissionMode);
        })
        .catch((error) => {
          if (generation !== executionGenerationRef.current) return;
          setNodePermissionModes(previous);
          setOperationError(getErrorMessage(error));
        });
    },
    [
      agentNodes,
      ensureConfiguredSession,
      ensureConversationId,
      isConversationLoading,
      nodePermissionModes,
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

  const submitHumanResponse = React.useCallback(
    async (response: InteractionResponse): Promise<boolean> => {
      const request = pendingInteractionsRef.current.get(response.interactionId);
      const session = executionSessionRef.current;
      if (
        !request ||
        !session ||
        request.interactionId !== response.interactionId ||
        request.kind !== response.kind
      )
        return false;
      const generation = executionGenerationRef.current;
      try {
        await session.submitHumanResponse({ turnId: request.turnId, response });
        if (
          generation !== executionGenerationRef.current ||
          session !== executionSessionRef.current
        )
          return false;
        pendingInteractionsRef.current.delete(response.interactionId);
        pendingInteractionPositionsRef.current.delete(response.interactionId);
        syncPendingInteractions();
        return true;
      } catch (caught) {
        if (
          generation === executionGenerationRef.current &&
          session === executionSessionRef.current
        ) {
          setOperationError(getErrorMessage(caught));
        }
        return false;
      }
    },
    [syncPendingInteractions],
  );

  const submitAsyncQuestionAnswer = React.useCallback(
    async (input: AsyncQuestionAnswerInput): Promise<boolean> => {
      const conversationId = readyConversationIdRef.current;
      if (!conversationId) return false;
      const generation = executionGenerationRef.current;
      try {
        const configured = await ensureConfiguredSession(conversationId, permissionMode);
        if (
          !configured ||
          generation !== executionGenerationRef.current ||
          readyConversationIdRef.current !== conversationId
        ) {
          return false;
        }
        await configured.session.submitAsyncQuestionAnswer(conversationId, input);
        return (
          generation === executionGenerationRef.current &&
          configured.session === executionSessionRef.current &&
          readyConversationIdRef.current === conversationId
        );
      } catch (caught) {
        if (generation === executionGenerationRef.current) {
          setOperationError(getErrorMessage(caught));
        }
        return false;
      }
    },
    [ensureConfiguredSession, permissionMode],
  );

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
    setNodePermissionModes([]);
    setSecretQuestionsByCallId({});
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
      agentSuggestionGroups,
      agentNodes,
      nodeModes,
      nodePermissionModes: visibleNodePermissionModes,
      secretQuestionsByCallId,
      supportsAgentMode,
      isSuggestionsLoading,
      suggestionsError,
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
      pendingInteractions,
      activeReplyInteractionId,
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
      setNodeMode,
      setNodePermissionMode,
      selectConversation,
      newChat,
      sendMessage,
      stopExecution,
      submitHumanResponse,
      submitAsyncQuestionAnswer,
      setActiveReplyInteractionId,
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
      agentSuggestionGroups,
      agentNodes,
      nodeModes,
      visibleNodePermissionModes,
      secretQuestionsByCallId,
      supportsAgentMode,
      isSuggestionsLoading,
      suggestionsError,
      projectsQuery,
      agentsQuery,
      agentflowsQuery,
      conversationsQuery,
      conversationDetailsQuery.isLoading,
      conversationDetailsQuery.error,
      isConversationListEnabled,
      isExecuting,
      reconnectState,
      pendingInteractions,
      activeReplyInteractionId,
      checkpointAvailability,
      operationError,
      dependencyError,
      conversationService,
      filesService,
      selectProject,
      selectConversation,
      setPermissionMode,
      setAgentMode,
      setNodeMode,
      setNodePermissionMode,
      newChat,
      sendMessage,
      stopExecution,
      submitHumanResponse,
      submitAsyncQuestionAnswer,
      setActiveReplyInteractionId,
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

function getNodeModeKey(
  nodeMode: Pick<NativeNodeMode, "agentflowId" | "conversationId" | "nodePath">,
): string {
  return JSON.stringify([nodeMode.agentflowId, nodeMode.conversationId, nodeMode.nodePath]);
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
