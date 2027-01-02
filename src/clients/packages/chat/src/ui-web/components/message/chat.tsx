"use client";

import {
  getTurnPosition,
  isSteerUserMessage,
  isTurnStartMessage,
  resetTurnForReplay,
  type ExecutionStatusEvent,
  type InteractionResponse,
  type AsyncQuestionAnswerInput,
  type TurnPosition,
} from "@agw/execution-core";
import { updateNodePermissionModes, type AgentflowNodePermissionMode } from "@agw/execution-core";

import * as React from "react";
import { useQueries, useQuery, useQueryClient } from "@agw/components/query";
import { toast } from "sonner";

import {
  createConversationRenderModelBuilder,
  EMPTY_AGENTFLOW_NODE_RUN_STATE,
  getAgentflowTodoItems,
  getResolvedInteractionId,
  getSecretQuestionNames,
  isReplyRequest,
  prepareConversationHistory,
  updateAutoScrollState,
  type AutoScrollState,
} from "@agw/chat-core";
import {
  DEFAULT_AGENT_MODE,
  getExecutionReconnectProgress,
  getAgentMode,
  getAgentflowCheckpointMessage,
  getPendingInteraction,
  getTurnFinishedStatus,
  getLatestAgentMode,
  isUserTurnMessage,
  type AgentMode,
  type AgentflowCheckpointAvailability,
  type ExecutionReconnectState,
  type PendingInteraction,
  type PermissionMode,
  createStreamingMessageBatcher,
  createUserMessage,
  mergeStreamingMessages,
  scopeStreamingMessage,
  type StreamingMessageBatcher,
  chatHttpClient,
  EMPTY_EXECUTION_QUEUE,
  executionSessionManager,
  isSubmittableInput,
  useConversationTokenUsage,
  type ManagedExecutionHandle,
  type ManagedExecutionHandlers,
  type QueuedExecution,
  type SteerRejectedEvent,
  type SubmissionMode,
} from "@agw/chat-runtime";
import { type LineComment, type ProjectDirectoryOption } from "@agw/projects";
import { selectAsideAgentflow } from "./aside-agentflow";
import { ChatAside } from "./chat-aside";
import { ChatInput } from "./chat-input";
import { Conversation } from "./conversation";
import { ConversationImageFileProvider } from "./conversation-image-file";
import type { UserInputRef } from "./user-input";
import { getSteerRejectionMessage, type SteerAvailability } from "./composer-submit";
import { useSubmitModePreference } from "../../../lib/chat/submit-mode-preference";
import type {
  ChatComposerHandle,
  ChatMessageActionArgs,
  ExtensionMenuItem,
} from "./chat-extension-types";
import {
  getAgentSuggestionQueryParams,
  toCommandSource,
} from "../../../lib/chat/agent-suggestions";
import { getClaudeInitCommands } from "../../../lib/chat/ai-message-handlers";
import { createUuidV7 } from "@agw/api";
import { cn } from "@agw/components";
import { useExecutionPlatform } from "../../execution-platform";
import { useAgentflowsQuery } from "../../use-agentflows-query";
import type { AiMessage, ConversationHistoryTurn } from "@agw/api";
import type { ChatTargetOption } from "@agw/api";
import { conversationComposerStorage } from "../../../lib/chat/conversation-composer-storage";
import {
  liveMessageScope,
  mergeOlderHistory,
  mergeRecoveredHistory,
} from "../../../lib/chat/recovered-history";
import { notifyImageDraftError, useConversationImageDraft } from "./use-conversation-image-draft";
import { createChatContextPromptBuilder } from "../../../lib/chat/chat-context-prompt";
import type { ChatImageAttachment } from "../../../lib/chat/image-attachments";
import { ToolDirectoriesContext } from "./tool-directory";
import { userInputKey } from "./user-input-navigation";
import { getAgentflowRevisionForTarget } from "./agentflow-revision";

export interface ChatSessionSeed {
  revision: string | number;
  /** 这份历史所属的已保存对话；新对话为 null。The saved conversation this history belongs to; null for a new conversation. */
  conversationId: string | null;
  messages: AiMessage[];
  historyTurns: ConversationHistoryTurn[];
  olderMessagesCursor: string | null;
  hasOlderMessages: boolean;
  agentMode: AgentMode | null;
}

export type ConversationChangeOptions = {
  cancelConversationLoad?: boolean;
};

export interface ChatProps {
  visible?: boolean;
  projectName?: string;
  conversationTitle?: string | null;
  target:
    | (Pick<ChatTargetOption, "id" | "type"> &
        Partial<Pick<ChatTargetOption, "label">> & { agentflowRevision?: number })
    | null;
  agentResultFormats?: readonly import("@agw/chat-core").AgentResultFormat[];
  projectId: string | null;
  directoryId?: string | null;
  searchDirectoryIds?: readonly (string | null)[];
  directories?: readonly ProjectDirectoryOption[];
  conversationId: string | null;
  sessionSeed: ChatSessionSeed;
  isLoadingConversation?: boolean;
  isOpeningConversation?: boolean;
  keepLiveDuringRecovery?: boolean;
  environmentVariables?: Record<string, string>;
  /** 只接收 result 消息，并拒绝本轮的人机交互。 */
  resultOnly?: boolean;
  placeholder?: string;
  className?: string;
  /** 输入框上方左侧的附加内容，例如 Agent 选择器。 */
  inputTopLeft?: React.ReactNode;
  /**
   * 按对话把输入草稿保存在本地，切换回该对话时恢复。
   * Keeps the input draft locally per conversation and restores it when the conversation returns.
   */
  persistInputDraft?: boolean;
  draftId?: string;
  newConversationId?: string | null;
  onSubmitted?: () => void;
  /**
   * 新对话的首轮被服务端受理时通知；这时对话才保存到服务端。
   * Reports when the first turn of a new conversation is accepted by the server; only then is the conversation saved.
   */
  onConversationAccepted?: (conversationId: string) => void;
  onConversationChange?: (options?: ConversationChangeOptions) => void | Promise<void>;
  onExecutionError?: (error: unknown) => void;
  /** 收到的每一个状态事件。Every status event received. */
  onExecutionStatus?: (status: ExecutionStatusEvent) => void;
  /** 收到的每一条对话消息，包括 Turn 的开始与结束。Every conversation message received, including turn start and finish. */
  onExecutionMessage?: (message: AiMessage) => void;
  pendingFileComments?: readonly LineComment[];
  onPendingFileCommentsRemove?: (commentIds: readonly string[]) => void;
  context?: Readonly<Record<string, string>>;
  showUserInputNavigation?: boolean;
  /** 将 SignalR 重连状态与重试入口同步给更高层的工作区遮罩。Reports the SignalR reconnect state and a retry action to the workspace overlay. */
  onReconnectStateChange?: (
    state: ExecutionReconnectState | null,
    retry: () => Promise<void>,
  ) => void;
  /** 历史水合后订阅对话并恢复活动 Turn。Subscribes to the conversation and restores its active turn after history hydration. */
  restoreExecution?: boolean;
  active?: boolean;
  /** "+" 菜单 Extensions 分组的菜单项。Items of the Extensions group in the "+" menu. */
  composerActions?: readonly ExtensionMenuItem<Record<string, never>>[];
  /** 对话输入框句柄。Handle of the composer. */
  composerRef?: React.Ref<ChatComposerHandle>;
  /** 消息操作菜单的扩展菜单项。Extension items of the message action menu. */
  messageActions?: readonly ExtensionMenuItem<ChatMessageActionArgs>[];
}

const EMPTY_FILE_COMMENTS: readonly LineComment[] = [];
const EMPTY_CHAT_CONTEXT: Readonly<Record<string, string>> = {};
const EMPTY_PROJECT_DIRECTORIES: readonly ProjectDirectoryOption[] = [];

function truncateAtCheckpoint(
  messages: AiMessage[],
  occurrenceId: string,
  resumedMessages: AiMessage[],
): AiMessage[] {
  let boundaryIndex = -1;
  for (let index = 0; index < messages.length; index += 1) {
    if (getAgentflowCheckpointMessage(messages[index])?.occurrenceId === occurrenceId) {
      boundaryIndex = index;
    }
  }
  if (boundaryIndex < 0) return messages;

  return [...messages.slice(0, boundaryIndex + 1), ...resumedMessages];
}

function mergeHistoryTurns(
  current: readonly ConversationHistoryTurn[],
  incoming: readonly ConversationHistoryTurn[],
): ConversationHistoryTurn[] {
  const turns = new Map(current.map((turn) => [turn.turnId, turn]));
  for (const turn of incoming) turns.set(turn.turnId, turn);
  return [...turns.values()];
}

// 消息持续合并，只有可见页面订阅最新快照。
// Messages keep merging while only the visible pane subscribes to snapshots.
function createChatMessages(initial: AiMessage[]) {
  let current = initial;
  let notify: (() => void) | undefined;
  return {
    snapshot: () => current,
    replace(messages: AiMessage[]) {
      current = messages;
      notify?.();
    },
    subscribe(listener: () => void) {
      notify = listener;
      return () => {
        notify = undefined;
      };
    },
  };
}

const hiddenMessages = () => null;
const noSubscription = () => () => {};

// Activity 暂停测量和历史加载，隐藏期间沿用上次显示的消息树。
// Activity pauses measurement and history loading. Retain the last visible tree while hidden.
const MessageList = React.memo(
  ({ children }: { visible: boolean; children: React.ReactNode }) => children,
  (_, next) => !next.visible,
);

/**
 * Shared chat container that owns session state, execution, message rendering, and input.
 * 共享聊天容器，拥有会话状态、执行、消息渲染和输入。
 * */
export function Chat({
  visible = true,
  projectName,
  conversationTitle,
  target,
  agentResultFormats,
  projectId,
  directoryId,
  searchDirectoryIds,
  directories = EMPTY_PROJECT_DIRECTORIES,
  conversationId,
  sessionSeed,
  isLoadingConversation = false,
  isOpeningConversation = false,
  keepLiveDuringRecovery = false,
  environmentVariables,
  resultOnly = false,
  placeholder = "Type your message...",
  className,
  inputTopLeft,
  persistInputDraft = false,
  draftId,
  newConversationId = null,
  onSubmitted,
  onConversationAccepted,
  onConversationChange,
  onExecutionError,
  onExecutionStatus,
  onExecutionMessage,
  pendingFileComments = EMPTY_FILE_COMMENTS,
  onPendingFileCommentsRemove,
  context = EMPTY_CHAT_CONTEXT,
  showUserInputNavigation = false,
  onReconnectStateChange,
  restoreExecution = false,
  composerActions,
  composerRef,
  messageActions,
}: ChatProps) {
  if (persistInputDraft && !draftId) throw new Error("persistInputDraft requires draftId.");
  const executionServerId = useExecutionPlatform().serverId;
  const queryClient = useQueryClient();
  const preparedHistory = React.useMemo(
    () => prepareConversationHistory(sessionSeed.messages),
    [sessionSeed.revision],
  );
  const [isExecuting, setIsExecuting] = React.useState(false);
  const [isTransitioning, setIsTransitioning] = React.useState(false);
  const [reconnectState, setReconnectState] = React.useState<ExecutionReconnectState | null>(null);
  const [liveMessages] = React.useState(() => createChatMessages(preparedHistory.messages));
  const snapshot = visible ? liveMessages.snapshot : hiddenMessages;
  const messages = React.useSyncExternalStore<AiMessage[] | null>(
    visible ? liveMessages.subscribe : noSubscription,
    snapshot,
    snapshot,
  );
  const visibleRef = React.useRef(visible);
  React.useLayoutEffect(() => {
    visibleRef.current = visible;
  }, [visible]);
  const [secretQuestionsByCallId, setSecretQuestionsByCallId] = React.useState<
    Record<string, string[]>
  >({});
  const [claudeCommands, setClaudeCommands] = React.useState<string[]>(preparedHistory.commands);
  // 新对话在首次配置或发送前分配的草稿 ID；它不代表对话已经保存到服务端。
  // The draft ID a new conversation gets before its first configuration or send; it does not mean the conversation is saved.
  const recoverDraftId = () =>
    !conversationId &&
    newConversationId &&
    projectId &&
    executionSessionManager.has({
      serverId: executionServerId,
      projectId,
      conversationId: newConversationId,
    })
      ? newConversationId
      : null;
  const [draftConversationId, setDraftConversationId] = React.useState(recoverDraftId);
  const recoveringTurns = React.useRef<Set<string> | null>(null);
  if (keepLiveDuringRecovery && sessionSeed.revision === 0 && !recoveringTurns.current) {
    recoveringTurns.current = new Set();
  }
  const [hydratedSessionRevision, setHydratedSessionRevision] = React.useState(
    sessionSeed.revision,
  );
  const [permissionMode, setPermissionMode] = React.useState<PermissionMode>("fullAccess");
  const [activePermissionMode, setActivePermissionMode] = React.useState<PermissionMode | null>(
    null,
  );
  const [permissionChangePending, setPermissionChangePending] = React.useState(false);
  const permissionCapabilities = useQuery({
    queryKey: [
      "execution-permissions",
      executionServerId,
      target?.type,
      target?.id,
      target?.agentflowRevision,
    ],
    enabled: Boolean(target),
    queryFn: ({ signal }) =>
      chatHttpClient.getPermissionCapabilities(
        { serverId: executionServerId, projectId, conversationId: executionConversationId },
        target!,
        signal,
      ),
  });
  const [preferredSubmitMode, setPreferredSubmitMode] = useSubmitModePreference();
  const [submitError, setSubmitError] = React.useState<string | null>(null);
  const [undeliveredSteer, setUndeliveredSteer] = React.useState<{
    nodeName: string;
    nodePath: string;
  } | null>(null);
  const [selectedSteerExecutionId, setSelectedSteerExecutionId] = React.useState<string | null>(
    null,
  );
  const [nodePermissionModes, setNodePermissionModes] = React.useState<
    AgentflowNodePermissionMode[]
  >([]);
  const [nodeModeStates, setNodeModeStates] = React.useState<
    Record<string, { agentflowId: string; nodePath: string; mode: AgentMode; pending: boolean }>
  >({});
  const supportedPermissionModes = permissionCapabilities.data?.supportedPermissionModes ?? [];
  const permissionUnavailable = !supportedPermissionModes.includes(permissionMode)
    ? permissionCapabilities.isPending
      ? "Loading permissions…"
      : permissionCapabilities.error
        ? "Unable to load supported permissions. Retry before sending."
        : "Select a supported permission mode before sending."
    : undefined;
  const [agentMode, setAgentMode] = React.useState<AgentMode>(
    () => sessionSeed.agentMode ?? getLatestAgentMode(sessionSeed.messages),
  );
  const [hasOlderMessages, setHasOlderMessages] = React.useState(sessionSeed.hasOlderMessages);
  const [historyTurns, setHistoryTurns] = React.useState(sessionSeed.historyTurns);
  const [expandedWorkSummaryKeys, setExpandedWorkSummaryKeys] = React.useState<ReadonlySet<string>>(
    new Set(),
  );
  const [isLoadingOlderMessages, setIsLoadingOlderMessages] = React.useState(false);
  const [isJumpingToTop, setIsJumpingToTop] = React.useState(false);
  const [acceptedConversationId, setAcceptedConversationId] = React.useState<string | null>(null);
  const [pendingInteractions, setPendingInteractionsState] = React.useState<PendingInteraction[]>(
    [],
  );
  const pendingInteractionsRef = React.useRef<PendingInteraction[]>([]);
  const pendingInteractionPositionsRef = React.useRef(new Map<string, TurnPosition | null>());
  const setPendingInteractions = React.useCallback<
    React.Dispatch<React.SetStateAction<PendingInteraction[]>>
  >((next) => {
    const interactions = typeof next === "function" ? next(pendingInteractionsRef.current) : next;
    pendingInteractionsRef.current = interactions;
    setPendingInteractionsState(interactions);
  }, []);
  const clearPendingInteractions = React.useCallback(() => {
    pendingInteractionPositionsRef.current.clear();
    setPendingInteractions([]);
  }, [setPendingInteractions]);
  const removePendingInteraction = React.useCallback(
    (interactionId: string) => {
      pendingInteractionPositionsRef.current.delete(interactionId);
      setPendingInteractions((current) =>
        current.filter((interaction) => interaction.interactionId !== interactionId),
      );
    },
    [setPendingInteractions],
  );
  const addPendingInteraction = React.useCallback(
    (interaction: PendingInteraction, position: TurnPosition | null) => {
      pendingInteractionPositionsRef.current.set(interaction.interactionId, position);
      setPendingInteractions((current) => {
        const existingIndex = current.findIndex(
          (item) => item.interactionId === interaction.interactionId,
        );
        if (existingIndex < 0) return [...current, interaction];
        return current.map((item, index) => (index === existingIndex ? interaction : item));
      });
    },
    [setPendingInteractions],
  );
  const [checkpointAvailability, setCheckpointAvailability] = React.useState<
    AgentflowCheckpointAvailability[]
  >([]);
  const conversationIdRef = React.useRef<string | null>(conversationId);
  const announcedConversationIdRef = React.useRef<string | null>(conversationId);
  const conversationScrollRef = React.useRef<HTMLDivElement>(null);
  const imagePreviewOpenRef = React.useRef(false);
  const handleImagePreviewOpenChange = React.useCallback((open: boolean) => {
    imagePreviewOpenRef.current = open;
  }, []);
  const conversationContentRef = React.useRef<HTMLDivElement>(null);
  const [userInputNavigationHost, setUserInputNavigationHost] =
    React.useState<HTMLDivElement | null>(null);
  const userInputRef = React.useRef<UserInputRef | null>(null);
  React.useImperativeHandle(
    composerRef,
    () => ({
      insertText: (text: string) => {
        const userInput = userInputRef.current;
        if (!userInput) throw new Error("The composer is not mounted.");
        userInput.insertText(text);
      },
    }),
    [],
  );
  const executionClientRef = React.useRef<ManagedExecutionHandle | null>(null);
  const configuredSessionRef = React.useRef<string | null>(null);
  const [restoredExecutionKey, setRestoredExecutionKey] = React.useState<string | null>(null);
  const executionGenerationRef = React.useRef(0);
  const streamingMessageBatcherRef = React.useRef<StreamingMessageBatcher | null>(null);
  const checkpointResumeBufferRef = React.useRef<AiMessage[] | null>(null);
  const pendingTeardownCountRef = React.useRef(0);
  const activeStreamingScopeRef = React.useRef<string | null>(null);
  const olderMessagesAbortRef = React.useRef<AbortController | null>(null);
  const olderMessagesCursorRef = React.useRef<string | null>(sessionSeed.olderMessagesCursor);
  const hasOlderMessagesRef = React.useRef(sessionSeed.hasOlderMessages);
  const isLoadingOlderMessagesRef = React.useRef(false);
  const pendingPrependAnchorRef = React.useRef<{
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);
  const confirmedAgentModeRef = React.useRef<AgentMode>(agentMode);
  const observedLiveMode = React.useRef<AgentMode | null>(null);
  const confirmLiveMode = React.useCallback((mode: AgentMode) => {
    observedLiveMode.current = mode;
    confirmedAgentModeRef.current = mode;
    setAgentMode(mode);
  }, []);
  const autoScrollStateRef = React.useRef<AutoScrollState>({
    shouldAutoScroll: true,
    scrollHeight: 0,
    scrollTop: 0,
  });
  const targetKey = target ? `${target.type}:${target.id}` : "";
  const previousTargetKeyRef = React.useRef(targetKey);
  const inputDraftScope = React.useMemo(
    () => (persistInputDraft && projectId ? { serverId: executionServerId, projectId } : null),
    [executionServerId, persistInputDraft, projectId],
  );
  const draftKey = React.useMemo(
    () => (conversationId === null ? { draftId: draftId ?? "" } : { conversationId }),
    [conversationId, draftId],
  );
  const imageDraft = useConversationImageDraft(inputDraftScope, draftKey, sessionSeed.revision);
  const { draft: currentImageDraft } = imageDraft;

  if (streamingMessageBatcherRef.current === null) {
    streamingMessageBatcherRef.current = createStreamingMessageBatcher(
      (incomingMessages, generation) => {
        if (generation !== executionGenerationRef.current) {
          return;
        }

        if (checkpointResumeBufferRef.current) {
          checkpointResumeBufferRef.current = mergeStreamingMessages(
            checkpointResumeBufferRef.current,
            incomingMessages,
          );
          return;
        }

        liveMessages.replace(mergeStreamingMessages(liveMessages.snapshot(), incomingMessages));
      },
    );
  }

  const executionConversationId = conversationId ?? draftConversationId;
  const viewRef = React.useRef({ visible, projectName, title: conversationTitle });
  React.useLayoutEffect(() => {
    viewRef.current = { visible, projectName, title: conversationTitle };
    const client = executionClientRef.current;
    if (
      projectId &&
      executionConversationId &&
      client?.matchesKey({
        serverId: executionServerId,
        projectId,
        conversationId: executionConversationId,
      })
    ) {
      client.updateView(viewRef.current);
    }
  }, [
    visible,
    projectName,
    conversationTitle,
    projectId,
    executionConversationId,
    executionServerId,
  ]);
  // 已保存到服务端的对话：历史属于它，或它的首轮已被受理。
  // A conversation saved on the server: the history belongs to it, or its first turn was accepted.
  const persistedConversationId =
    executionConversationId !== null &&
    (executionConversationId === sessionSeed.conversationId ||
      executionConversationId === acceptedConversationId ||
      (conversationId !== null && conversationId === draftConversationId))
      ? executionConversationId
      : null;

  const retryReconnect = React.useCallback(async () => {
    if (!projectId || !executionConversationId) {
      throw new Error("Execution session is not available.");
    }
    await executionSessionManager.retryConnection({
      serverId: executionServerId,
      projectId,
      conversationId: executionConversationId,
    });
  }, [executionConversationId, executionServerId, projectId]);

  React.useEffect(() => {
    onReconnectStateChange?.(reconnectState, retryReconnect);
  }, [onReconnectStateChange, reconnectState, retryReconnect]);

  React.useEffect(() => {
    conversationIdRef.current = conversationId ?? draftConversationId;
    announcedConversationIdRef.current = conversationId;
  }, [conversationId]);

  React.useEffect(() => {
    setSecretQuestionsByCallId({});
  }, [executionConversationId]);

  // 选中的对话还没有载入它的历史时仍在加载。A selected conversation whose history has not loaded yet is still loading.
  const needsSessionHistory =
    isLoadingConversation ||
    hydratedSessionRevision !== sessionSeed.revision ||
    (conversationId !== null && persistedConversationId !== conversationId);
  const isHydratingSession = isOpeningConversation || needsSessionHistory;
  const executionRestoreKey =
    restoreExecution && projectId && persistedConversationId
      ? JSON.stringify([
          executionServerId,
          projectId,
          persistedConversationId,
          sessionSeed.revision,
        ])
      : null;
  const isRestoringExecution =
    executionRestoreKey !== null && restoredExecutionKey !== executionRestoreKey;
  const showReconnect = getExecutionReconnectProgress(reconnectState) !== null;
  const userInputsQuery = useQuery({
    queryKey: [
      "conversation-turn-inputs",
      executionServerId,
      persistedConversationId,
      sessionSeed.revision,
    ],
    enabled:
      showUserInputNavigation &&
      projectId !== null &&
      persistedConversationId !== null &&
      !isHydratingSession,
    queryFn: ({ signal }) =>
      chatHttpClient.getConversationTurnInputs(
        {
          serverId: executionServerId,
          projectId: projectId!,
          conversationId: persistedConversationId!,
        },
        signal,
      ),
  });
  const queueKey =
    projectId && executionConversationId
      ? { serverId: executionServerId, projectId, conversationId: executionConversationId }
      : null;
  const conversationUsage = useConversationTokenUsage(queueKey);
  React.useSyncExternalStore(
    executionSessionManager.subscribeQueue,
    executionSessionManager.getQueueVersion,
    executionSessionManager.getQueueVersion,
  );
  const executionQueue = queueKey
    ? executionSessionManager.getQueue(queueKey)
    : EMPTY_EXECUTION_QUEUE;
  React.useSyncExternalStore(
    executionSessionManager.subscribeAgentflowNodeRuns,
    executionSessionManager.getAgentflowNodeRunVersion,
    executionSessionManager.getAgentflowNodeRunVersion,
  );
  const nodeRun = queueKey
    ? executionSessionManager.getAgentflowNodeRun(queueKey)
    : EMPTY_AGENTFLOW_NODE_RUN_STATE;
  const steerTargets = React.useMemo(
    () =>
      Object.values(nodeRun.agentExecutionById)
        .filter(
          (execution) =>
            (execution.status === "running" || execution.status === "waiting") &&
            execution.steerable,
        )
        .sort((left, right) => right.executionId.localeCompare(left.executionId)),
    [nodeRun.agentExecutionById],
  );
  const defaultSteerTarget =
    (undeliveredSteer
      ? steerTargets.find((execution) => execution.nodePath === undeliveredSteer.nodePath)
      : undefined) ??
    steerTargets[0] ??
    null;
  const selectedSteerTarget =
    steerTargets.find((execution) => execution.executionId === selectedSteerExecutionId) ??
    defaultSteerTarget;
  React.useEffect(() => {
    if (
      selectedSteerExecutionId &&
      !steerTargets.some((execution) => execution.executionId === selectedSteerExecutionId)
    ) {
      setSelectedSteerExecutionId(null);
    }
  }, [selectedSteerExecutionId, steerTargets]);
  const capabilityRevision = getAgentflowRevisionForTarget(target, nodeRun);
  const inputCapabilities = useQuery({
    queryKey: [
      "execution-input-capabilities",
      executionServerId,
      target?.type,
      target?.id,
      capabilityRevision,
      projectId,
    ],
    enabled: Boolean(target),
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: "always",
    queryFn: ({ signal }) =>
      chatHttpClient.fetchInputCapabilities(
        { serverId: executionServerId, projectId, conversationId: executionConversationId },
        {
          type: target!.type,
          id: target!.id,
          agentflowRevision: capabilityRevision,
          projectId: projectId ?? undefined,
        },
        signal,
      ),
  });
  const steerAvailability: SteerAvailability = inputCapabilities.data
    ? inputCapabilities.data.supportsSteer
      ? { supported: true }
      : {
          supported: false,
          reason: inputCapabilities.data.reason ?? "This target does not support steering.",
        }
    : {
        supported: false,
        reason: inputCapabilities.error
          ? "Unable to check whether this target supports steering."
          : "Checking whether this target supports steering...",
      };
  const effectiveSteerAvailability: SteerAvailability =
    target?.type === "agentflow" && isExecuting
      ? steerTargets.length > 0
        ? { supported: true }
        : {
            supported: false,
            reason: "No running agent accepts input right now.",
          }
      : steerAvailability;
  const agentNodes = React.useMemo(
    () =>
      (inputCapabilities.data?.agentNodes ?? []).map((node) => {
        const permissionNode = permissionCapabilities.data?.agentNodes?.find(
          (item) => item.nodePath === node.nodePath,
        );
        const defaultMode: AgentMode | null =
          node.defaultMode === "plan" ? "plan" : node.defaultMode === "execute" ? "execute" : null;
        return {
          ...node,
          defaultMode,
          supportedPermissionModes: permissionNode?.supportedPermissionModes ?? [],
          reason: permissionNode?.reason,
        };
      }),
    [inputCapabilities.data?.agentNodes, permissionCapabilities.data?.agentNodes],
  );
  const replyInteraction = pendingInteractions.find(isReplyRequest);
  const isReplyPending = replyInteraction !== undefined;
  const replyAgentId =
    target?.type === "agent"
      ? target.id
      : agentNodes.find((node) => node.nodePath === replyInteraction?.source.nodePath)?.agentId;
  const suggestionQueryParams = React.useMemo(() => {
    const suggestionTarget =
      isReplyPending && replyAgentId
        ? { id: replyAgentId, type: "agent" as const, projectId }
        : target
          ? { id: target.id, type: target.type, projectId }
          : null;
    const receiver = isReplyPending
      ? { kind: "reply" as const }
      : target?.type === "agentflow" &&
          isExecuting &&
          preferredSubmitMode === "steer" &&
          selectedSteerTarget
        ? { kind: "steer" as const, agentId: selectedSteerTarget.agentId }
        : target?.type === "agentflow"
          ? { kind: "turn-input" as const, agentNodes }
          : { kind: "agent" as const };
    return getAgentSuggestionQueryParams(suggestionTarget, receiver);
  }, [
    agentNodes,
    isExecuting,
    isReplyPending,
    preferredSubmitMode,
    projectId,
    replyAgentId,
    selectedSteerTarget,
    target,
  ]);
  const suggestionQueries = useQueries({
    queries: suggestionQueryParams.map((params) => ({
      queryKey: ["agentSuggestions", executionServerId, params.projectId, params.agentId],
      queryFn: ({ signal }) =>
        chatHttpClient.getAgentSuggestions(
          { serverId: executionServerId, projectId, conversationId: executionConversationId },
          params,
          signal,
        ),
      retry: false,
    })),
  });
  const suggestionGroups = React.useMemo(
    () =>
      suggestionQueryParams.map((params, index) => ({
        nodeName: params.nodeName,
        commandSource: toCommandSource(suggestionQueries[index]?.data, claudeCommands),
      })),
    [claudeCommands, suggestionQueries, suggestionQueryParams],
  );
  const commandSource = suggestionGroups[0]?.commandSource ?? { mode: "unsupported" as const };
  const currentNodeModes = React.useMemo(
    () =>
      target?.type === "agentflow"
        ? Object.values(nodeModeStates)
            .filter((mode) => mode.agentflowId === target.id)
            .map(({ nodePath, mode, pending }) => ({ nodePath, mode, pending }))
        : [],
    [nodeModeStates, target],
  );
  React.useEffect(() => {
    if (!projectId || !persistedConversationId || target?.type !== "agentflow") {
      return;
    }
    let cancelled = false;
    void chatHttpClient
      .getAgentflowNodeModes(
        {
          serverId: executionServerId,
          projectId,
          conversationId: persistedConversationId,
        },
        target.id,
      )
      .then((modes) => {
        if (cancelled) return;
        setNodeModeStates((current) => {
          const next = Object.fromEntries(
            Object.entries(current).filter(([, mode]) => mode.agentflowId !== target.id),
          );
          for (const { nodePath, mode } of modes) {
            next[`${target.id}:${nodePath}`] = {
              agentflowId: target.id,
              nodePath,
              mode,
              pending: true,
            };
          }
          return next;
        });
      })
      .catch((error: unknown) => {
        if (!cancelled) toast.error(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, [executionServerId, persistedConversationId, projectId, target]);
  React.useEffect(() => {
    if (target?.type !== "agentflow" || !inputCapabilities.data) return;
    setNodePermissionModes((current) =>
      current.filter((selection) => {
        if (selection.agentflowId !== target.id) return true;
        const node = agentNodes.find(
          (item) => item.nodePath === selection.nodePath && item.agentId === selection.agentId,
        );
        return node?.supportedPermissionModes.includes(selection.permissionMode) === true;
      }),
    );
  }, [agentNodes, inputCapabilities.data, target]);
  React.useSyncExternalStore(
    executionSessionManager.subscribeTodoStateChanges,
    executionSessionManager.getTodoStateVersion,
    executionSessionManager.getTodoStateVersion,
  );
  const agentflowTodoState = queueKey
    ? executionSessionManager.getAgentflowTodoState(queueKey)
    : null;
  const agentflows = useAgentflowsQuery(
    target?.type === "agentflow" || nodeRun.agentflowId !== null,
  );
  const asideAgentflow = selectAsideAgentflow(nodeRun, target, agentflows.data ?? []);
  const checkpointResumeDisabled =
    isExecuting || isTransitioning || isHydratingSession || isRestoringExecution || showReconnect;
  const renderOptions = React.useMemo(
    () => ({
      activeAgentId: target?.type === "agent" ? target.id : null,
      agentResultFormats,
      collapseToolRuns: true,
      historyTurns,
      pendingInteractions,
      checkpointAvailability,
    }),
    [
      checkpointAvailability,
      historyTurns,
      pendingInteractions,
      agentResultFormats,
      target?.id,
      target?.type,
    ],
  );
  const buildRenderModel = React.useMemo(createConversationRenderModelBuilder, []);
  const { items: renderItems, unloadedWorkSummaryKeys } = React.useMemo(
    () =>
      messages
        ? buildRenderModel(messages, renderOptions)
        : { items: [], unloadedWorkSummaryKeys: [] },
    [buildRenderModel, messages, renderOptions],
  );
  // 已载入且没有任何消息的对话只显示输入框：对话列只包住输入框，并在聊天区域中垂直居中。
  // A loaded conversation without any message shows only the composer: the column wraps just the composer and is
  // vertically centered in the chat area.
  const isEmptyConversation =
    renderItems.length === 0 && !hasOlderMessages && !isHydratingSession && !isRestoringExecution;
  const shouldAutoLoadOlderMessages =
    unloadedWorkSummaryKeys.length === 0 ||
    unloadedWorkSummaryKeys.some((key) => expandedWorkSummaryKeys.has(key));
  const currentTurnTodos =
    nodeRun.turnActive && nodeRun.agentflowId !== null
      ? getAgentflowTodoItems(agentflowTodoState)
      : queueKey
        ? executionSessionManager.getStandaloneTodoItems(queueKey)
        : [];
  const latestAvailableCheckpoint = React.useMemo(
    () =>
      checkpointAvailability
        .filter((checkpoint) => checkpoint.available)
        .reduce<AgentflowCheckpointAvailability | null>(
          (latest, checkpoint) =>
            !latest || checkpoint.boundarySequence > latest.boundarySequence ? checkpoint : latest,
          null,
        ),
    [checkpointAvailability],
  );

  const notifyExecutionError = React.useCallback(
    (error: unknown) => {
      if (onExecutionError) {
        onExecutionError(error);
        return;
      }

      toast.error(`Execute failed: ${error instanceof Error ? error.message : "Unknown error"}`);
    },
    [onExecutionError],
  );

  const interruptAndDispose = React.useCallback(async (reason: string) => {
    streamingMessageBatcherRef.current?.flush(executionGenerationRef.current);
    executionGenerationRef.current += 1;
    activeStreamingScopeRef.current = null;
    const client = executionClientRef.current;
    executionClientRef.current = null;
    configuredSessionRef.current = null;
    setReconnectState(null);
    pendingTeardownCountRef.current += 1;
    setIsTransitioning(true);

    try {
      if (client) {
        await client.interruptAndWait(reason).catch(() => undefined);
        await client.dispose().catch(() => undefined);
      }
    } finally {
      pendingTeardownCountRef.current -= 1;
      if (pendingTeardownCountRef.current === 0) {
        setIsTransitioning(false);
        setIsExecuting(false);
      }
    }
  }, []);

  const detachExecution = React.useCallback((flushBufferedMessages = true) => {
    if (flushBufferedMessages) {
      streamingMessageBatcherRef.current?.flush(executionGenerationRef.current);
    } else {
      streamingMessageBatcherRef.current?.discard();
    }
    executionGenerationRef.current += 1;
    activeStreamingScopeRef.current = null;
    executionClientRef.current?.detach();
    executionClientRef.current = null;
    configuredSessionRef.current = null;
    setReconnectState(null);
    setIsExecuting(false);
    setIsTransitioning(false);
  }, []);

  React.useEffect(() => {
    if (previousTargetKeyRef.current === targetKey) {
      return;
    }

    previousTargetKeyRef.current = targetKey;
    detachExecution();
    clearPendingInteractions();
    setCheckpointAvailability([]);
    setClaudeCommands([]);
    confirmedAgentModeRef.current = DEFAULT_AGENT_MODE;
    setAgentMode(DEFAULT_AGENT_MODE);
  }, [clearPendingInteractions, detachExecution, targetKey]);

  React.useEffect(() => {
    if (!keepLiveDuringRecovery) observedLiveMode.current = null;
    const restoredMode =
      observedLiveMode.current ?? sessionSeed.agentMode ?? getLatestAgentMode(sessionSeed.messages);
    confirmedAgentModeRef.current = restoredMode;
    setAgentMode(restoredMode);
    if (keepLiveDuringRecovery && sessionSeed.conversationId) {
      streamingMessageBatcherRef.current?.flush(executionGenerationRef.current);
      const complete = recoveringTurns.current ?? new Set<string>();
      recoveringTurns.current = null;
      liveMessages.replace(
        mergeRecoveredHistory(preparedHistory.messages, liveMessages.snapshot(), complete),
      );
      setHistoryTurns(sessionSeed.historyTurns);
      setHasOlderMessages(sessionSeed.hasOlderMessages);
      hasOlderMessagesRef.current = sessionSeed.hasOlderMessages;
      olderMessagesCursorRef.current = sessionSeed.olderMessagesCursor;
      if (preparedHistory.commands.length)
        setClaudeCommands((current) => (current.length ? current : preparedHistory.commands));
      setHydratedSessionRevision(sessionSeed.revision);
      return;
    }
    olderMessagesAbortRef.current?.abort();
    olderMessagesAbortRef.current = null;
    detachExecution();
    clearPendingInteractions();
    setCheckpointAvailability([]);
    autoScrollStateRef.current = {
      shouldAutoScroll: true,
      scrollHeight: 0,
      scrollTop: 0,
    };
    liveMessages.replace(preparedHistory.messages);
    setHistoryTurns(sessionSeed.historyTurns);
    setExpandedWorkSummaryKeys(new Set());
    setClaudeCommands(preparedHistory.commands);
    const recoveredDraftId = recoverDraftId();
    conversationIdRef.current = conversationId ?? recoveredDraftId;
    setDraftConversationId(recoveredDraftId);
    setAcceptedConversationId(null);
    announcedConversationIdRef.current = conversationId;
    setHasOlderMessages(sessionSeed.hasOlderMessages);
    setIsLoadingOlderMessages(false);
    setIsJumpingToTop(false);
    olderMessagesCursorRef.current = sessionSeed.olderMessagesCursor;
    hasOlderMessagesRef.current = sessionSeed.hasOlderMessages;
    isLoadingOlderMessagesRef.current = false;
    pendingPrependAnchorRef.current = null;
    setHydratedSessionRevision(sessionSeed.revision);
  }, [clearPendingInteractions, detachExecution, sessionSeed.revision]);

  // 会话或对话变化时载入该对话的本地草稿；不保存草稿时清空输入。
  // Loads the conversation's local draft when the session or conversation changes; clears the input without drafts.
  React.useEffect(() => {
    userInputRef.current?.setInput(
      inputDraftScope
        ? (conversationComposerStorage.get(inputDraftScope, draftKey).input ?? "")
        : "",
    );
  }, [draftKey, inputDraftScope, sessionSeed.revision]);

  const handleInputDraftChange = React.useCallback(
    (value: string) => {
      if (inputDraftScope) {
        conversationComposerStorage.set(inputDraftScope, draftKey, { input: value });
      }
    },
    [draftKey, inputDraftScope],
  );

  React.useEffect(() => {
    return () => {
      olderMessagesAbortRef.current?.abort();
      detachExecution(false);
    };
  }, [detachExecution]);

  const syncConversationScrollPosition = React.useCallback(() => {
    const scrollContainer = conversationScrollRef.current;
    if (!visibleRef.current || !scrollContainer || imagePreviewOpenRef.current) {
      return;
    }

    const prependAnchor = pendingPrependAnchorRef.current;
    if (prependAnchor) {
      pendingPrependAnchorRef.current = null;
      scrollContainer.scrollTop =
        prependAnchor.scrollTop + (scrollContainer.scrollHeight - prependAnchor.scrollHeight);
      autoScrollStateRef.current = {
        ...autoScrollStateRef.current,
        shouldAutoScroll: false,
        scrollHeight: scrollContainer.scrollHeight,
        scrollTop: scrollContainer.scrollTop,
      };
      return;
    }

    if (autoScrollStateRef.current.shouldAutoScroll) {
      scrollContainer.scrollTop = scrollContainer.scrollHeight;
    }

    autoScrollStateRef.current = {
      ...autoScrollStateRef.current,
      scrollHeight: scrollContainer.scrollHeight,
      scrollTop: scrollContainer.scrollTop,
    };
  }, []);

  React.useEffect(() => {
    // 普通尺寸变化由 ResizeObserver 同步，历史插入仍需立即恢复锚点。
    // ResizeObserver handles size changes. History prepends still need their anchor restored.
    if (pendingPrependAnchorRef.current || typeof ResizeObserver === "undefined") {
      syncConversationScrollPosition();
    }
  }, [messages, pendingInteractions.length, syncConversationScrollPosition]);

  React.useEffect(() => {
    const conversationContent = conversationContentRef.current;
    if (!visible || !conversationContent || typeof ResizeObserver === "undefined") {
      return;
    }

    const resizeObserver = new ResizeObserver(syncConversationScrollPosition);
    resizeObserver.observe(conversationContent);
    return () => resizeObserver.disconnect();
  }, [syncConversationScrollPosition, visible]);

  const refreshAgentflowCheckpoints = React.useCallback(
    async (client: ManagedExecutionHandle, generation: number) => {
      if (!target || target.type !== "agentflow") {
        setCheckpointAvailability([]);
        return;
      }

      const checkpoints = await client.listAgentflowCheckpoints(target.id);
      if (generation === executionGenerationRef.current && executionClientRef.current === client) {
        setCheckpointAvailability(checkpoints);
      }
    },
    [target],
  );

  const applyExecutionStatus = React.useCallback(
    (status: ExecutionStatusEvent, generation: number) => {
      if (generation !== executionGenerationRef.current) return;
      if (status.type === "agentflow-node-snapshot") return;
      onExecutionStatus?.(status);
      if (status.type === "permission-status") {
        setActivePermissionMode(status.activePermissionMode);
        if (status.nextPermissionMode) setPermissionMode(status.nextPermissionMode);
        setPermissionChangePending(status.permissionChangePending);
        if (status.nextNodePermissionModes) {
          setNodePermissionModes(status.nextNodePermissionModes);
        }
      } else if (status.type === "mode-change-failed") {
        streamingMessageBatcherRef.current?.flush(generation);
        setAgentMode(confirmedAgentModeRef.current);
        toast.error(status.message ?? "Failed to change agent mode");
      } else if (status.type === "mode-status") {
        streamingMessageBatcherRef.current?.flush(generation);
        if (status.nodePath && target?.type === "agentflow") {
          const key = `${target.id}:${status.nodePath}`;
          setNodeModeStates((current) => ({
            ...current,
            [key]: {
              agentflowId: target.id,
              nodePath: status.nodePath!,
              mode: status.mode,
              pending: status.pending === true,
            },
          }));
        } else {
          confirmLiveMode(status.mode);
        }
      }
    },
    [confirmLiveMode, onExecutionStatus, target],
  );

  const applyExecutionMessage = React.useCallback(
    (message: AiMessage, generation: number) => {
      if (generation !== executionGenerationRef.current) return;
      onExecutionMessage?.(message);

      const nextAgentMode = getAgentMode(message);
      if (nextAgentMode) {
        streamingMessageBatcherRef.current?.flush(generation);
        confirmLiveMode(nextAgentMode);
      }

      const initCommands = getClaudeInitCommands(message);
      if (initCommands !== null) {
        streamingMessageBatcherRef.current?.flush(generation);
        setClaudeCommands(initCommands);
        return;
      }

      if (getAgentflowCheckpointMessage(message)) {
        streamingMessageBatcherRef.current?.flush(generation);
        const scopedMessage = scopeStreamingMessage(
          message,
          liveMessageScope(message, activeStreamingScopeRef.current),
        );
        streamingMessageBatcherRef.current?.enqueue(scopedMessage, generation);
        const client = executionClientRef.current;
        if (client) {
          void refreshAgentflowCheckpoints(client, generation).catch(() => undefined);
        }
        return;
      }

      const resolved = getResolvedInteractionId(message);
      if (resolved) {
        removePendingInteraction(resolved);
        return;
      }
      const interaction = getPendingInteraction(message);
      if (interaction) {
        streamingMessageBatcherRef.current?.flush(generation);
        const callId = interaction.source.callId;
        if (interaction.kind === "user-input" && callId && interaction.questions) {
          const secretQuestions = getSecretQuestionNames(interaction.questions);
          if (secretQuestions.length > 0)
            setSecretQuestionsByCallId((current) => ({ ...current, [callId]: secretQuestions }));
        }
        addPendingInteraction(
          interaction.kind === "user-input"
            ? {
                ...interaction,
                streamingScopeId:
                  interaction.streamingScopeId ?? activeStreamingScopeRef.current ?? undefined,
              }
            : interaction,
          getTurnPosition(message),
        );
        return;
      }

      if (isTurnStartMessage(message)) {
        streamingMessageBatcherRef.current?.flush(generation);
        const turnId = liveMessageScope(message, activeStreamingScopeRef.current);
        activeStreamingScopeRef.current = turnId;
        recoveringTurns.current?.add(turnId);
        liveMessages.replace(resetTurnForReplay(liveMessages.snapshot(), turnId));
        setIsExecuting(true);
        const acceptedId = conversationIdRef.current;
        setAcceptedConversationId(acceptedId);
        // 受理后对话才保存到服务端，此时才通知上层。The conversation is saved only once accepted, so the parent learns of it now.
        if (acceptedId && announcedConversationIdRef.current !== acceptedId) {
          announcedConversationIdRef.current = acceptedId;
          onConversationAccepted?.(acceptedId);
        }
        void onConversationChange?.();
        return;
      }

      const terminalStatus = getTurnFinishedStatus(message);
      if (terminalStatus) {
        const hadActiveTurn = activeStreamingScopeRef.current !== null;
        streamingMessageBatcherRef.current?.flush(generation);
        activeStreamingScopeRef.current = null;
        setIsExecuting(false);
        clearPendingInteractions();
        if (hadActiveTurn) void onConversationChange?.();
        const client = executionClientRef.current;
        if (client) {
          void refreshAgentflowCheckpoints(client, generation).catch(() => undefined);
        }
        if (terminalStatus === "failed") {
          notifyExecutionError(new Error("Execution failed"));
        }
        return;
      }

      // 本地提交的用户消息已在发送时加入；送达 Turn 的 Steer 用户消息只来自服务端，按 messageId 与 scope 合并进该 Turn。
      // A locally submitted user message was added when it was sent; the user message of a delivered Steer comes only from the server and merges into its turn by messageId and scope.
      if (!isUserTurnMessage(message) || isSteerUserMessage(message)) {
        const scopedMessage = scopeStreamingMessage(
          message,
          liveMessageScope(message, activeStreamingScopeRef.current),
        );
        streamingMessageBatcherRef.current?.enqueue(scopedMessage, generation);
      }
    },
    [
      addPendingInteraction,
      removePendingInteraction,
      clearPendingInteractions,
      confirmLiveMode,
      notifyExecutionError,
      onConversationAccepted,
      onConversationChange,
      onExecutionMessage,
      refreshAgentflowCheckpoints,
    ],
  );

  /**
   * 队列条目开始发送时，它的用户消息进入消息区域。
   * When a queue entry starts sending, its user message enters the message area.
   */
  const applySubmissionStarted = React.useCallback(
    (item: QueuedExecution, message: AiMessage, generation: number) => {
      if (generation !== executionGenerationRef.current) return;
      streamingMessageBatcherRef.current?.flush(generation);
      // 条目的 turnId 就是服务端的 turnId，与按 turnId 划分 scope 的历史记录一致。
      // The entry's turnId is the server's turnId, matching history scoped by turnId.
      activeStreamingScopeRef.current = item.turnId;
      recoveringTurns.current?.add(item.turnId);
      const scopedUserMessage = scopeStreamingMessage(message, item.turnId);
      liveMessages.replace(mergeStreamingMessages(liveMessages.snapshot(), [scopedUserMessage]));
      clearPendingInteractions();
      setIsExecuting(true);
    },
    [clearPendingInteractions],
  );

  /**
   * 发送的条目回到队首：从消息区域移除它的用户消息，并显示原因。
   * A sent entry returned to the queue head: its user message leaves the message area and the reason is shown.
   */
  const applySubmissionReturned = React.useCallback(
    (item: QueuedExecution, error: Error, generation: number) => {
      if (generation !== executionGenerationRef.current) return;
      streamingMessageBatcherRef.current?.flush(generation);
      if (activeStreamingScopeRef.current === item.turnId) {
        activeStreamingScopeRef.current = null;
      }
      liveMessages.replace(
        liveMessages.snapshot().filter((message) => message.messageId !== item.id),
      );
      setIsExecuting(false);
      notifyExecutionError(error);
    },
    [notifyExecutionError],
  );

  /**
   * Hub 拒绝了 Steer：文字与图片放回输入框，输入框下方显示错误。
   * The Hub rejected a Steer: the text and images go back into the input and the error shows under it.
   */
  const applySteerRejected = React.useCallback(
    (event: SteerRejectedEvent, generation: number) => {
      if (generation !== executionGenerationRef.current) return;
      const submission = "input" in event ? event.input : event.submission;
      if ("input" in event) {
        setUndeliveredSteer({ nodeName: event.nodeName, nodePath: event.nodePath });
        setSubmitError(null);
      } else {
        setSubmitError(getSteerRejectionMessage(event.error));
      }
      const input = userInputRef.current;
      const current = input?.value ?? "";
      const restored = current.trim() ? `${submission.text}\n\n${current}` : submission.text;
      input?.setInput(restored);
      handleInputDraftChange(restored);
      void currentImageDraft.restore(submission.attachments).catch(notifyImageDraftError);
    },
    [currentImageDraft, handleInputDraftChange],
  );

  const createExecutionHandlers = React.useCallback(
    (generation: number, getClient: () => ManagedExecutionHandle): ManagedExecutionHandlers => {
      const isCurrent = () =>
        generation === executionGenerationRef.current && executionClientRef.current === getClient();
      return {
        onMessage: (message) => applyExecutionMessage(message, generation),
        onStatus: (status) => applyExecutionStatus(status, generation),
        onInteractionsSynced: (result) => {
          if (generation !== executionGenerationRef.current) return;
          const client = executionClientRef.current;
          const running = ["running", "waiting-approval", "detached"].includes(
            client?.getStatus() ?? "idle",
          );
          const snapshot = client?.getActiveTurnSnapshot();
          if (snapshot) activeStreamingScopeRef.current = snapshot.streamingScopeId;
          else if (!running) activeStreamingScopeRef.current = null;
          else if (activeStreamingScopeRef.current === null)
            activeStreamingScopeRef.current = result.activeTurnId;
          setIsExecuting(running);
          const pendingIds = new Set(result.pendingInteractionIds);
          const remaining = pendingInteractionsRef.current.filter((interaction) => {
            const position = pendingInteractionPositionsRef.current.get(interaction.interactionId);
            const reconciled =
              (result.activeTurnId === null && !running) ||
              (position?.turnId === result.activeTurnId &&
                position.turnSequence <= result.throughSequence);
            if (pendingIds.has(interaction.interactionId) || !reconciled) return true;
            pendingInteractionPositionsRef.current.delete(interaction.interactionId);
            return false;
          });
          if (remaining.length !== pendingInteractionsRef.current.length) {
            setPendingInteractions(remaining);
          }
        },
        onSubmissionStarted: ({ item, message }) =>
          applySubmissionStarted(item, message, generation),
        onSubmissionReturned: ({ item, error }) => applySubmissionReturned(item, error, generation),
        onSteerRejected: (event) => applySteerRejected(event, generation),
        onClose: (error) => {
          if (!isCurrent()) return;
          executionClientRef.current = null;
          configuredSessionRef.current = null;
          // A closed connection does not confirm that the active turn has finished.
          setReconnectState(null);
          setIsExecuting(false);
          clearPendingInteractions();
          if (error) notifyExecutionError(error);
        },
        onReconnecting: (state) => {
          if (isCurrent()) setReconnectState(state);
        },
        onReconnectFailed: (state) => {
          if (isCurrent()) setReconnectState(state);
        },
        onReconnected: () => {
          if (!isCurrent()) return;
          const client = getClient();
          setReconnectState(null);
          const stillActive = ["running", "waiting-approval", "detached"].includes(
            client.getStatus(),
          );
          if (!stillActive) activeStreamingScopeRef.current = null;
          setIsExecuting(stillActive);
          void refreshAgentflowCheckpoints(client, generation).catch(() => undefined);
        },
      };
    },
    [
      applyExecutionMessage,
      applyExecutionStatus,
      applySteerRejected,
      applySubmissionReturned,
      applySubmissionStarted,
      clearPendingInteractions,
      notifyExecutionError,
      refreshAgentflowCheckpoints,
      setPendingInteractions,
    ],
  );

  const restoreActiveTurnSnapshot = React.useCallback(
    (client: ManagedExecutionHandle, generation: number) => {
      if (generation !== executionGenerationRef.current) {
        return;
      }

      const snapshot = client.getActiveTurnSnapshot();
      if (!snapshot) {
        return;
      }

      const prepared = prepareConversationHistory(snapshot.messages);
      recoveringTurns.current?.add(snapshot.streamingScopeId);
      const nextMessages = mergeRecoveredHistory(
        liveMessages.snapshot(),
        prepared.messages,
        new Set([snapshot.streamingScopeId]),
      );
      liveMessages.replace(nextMessages);
      activeStreamingScopeRef.current = snapshot.streamingScopeId;

      let nextCommands: string[] | null = null;
      let nextMode: AgentMode | null = null;
      for (const message of snapshot.messages) {
        const initCommands = getClaudeInitCommands(message);
        if (initCommands !== null) {
          nextCommands = initCommands;
        }

        const messageMode = getAgentMode(message);
        if (messageMode) {
          nextMode = messageMode;
        }
      }
      if (nextCommands !== null) {
        setClaudeCommands(nextCommands);
      }
      if (nextMode) {
        confirmLiveMode(nextMode);
      }
      for (const status of snapshot.statuses) applyExecutionStatus(status, generation);
    },
    [applyExecutionStatus, confirmLiveMode],
  );

  const waitForHistory = needsSessionHistory && !keepLiveDuringRecovery;
  const attachmentRevision = keepLiveDuringRecovery ? 0 : sessionSeed.revision;
  React.useEffect(() => {
    if (waitForHistory) {
      return;
    }
    if (!projectId || !executionConversationId) {
      setReconnectState(null);
      return;
    }
    if (executionClientRef.current) return;
    const key = { serverId: executionServerId, projectId, conversationId: executionConversationId };
    if (!executionSessionManager.has(key)) {
      setReconnectState(null);
      return;
    }

    const generation = executionGenerationRef.current;
    let client!: ManagedExecutionHandle;
    client = executionSessionManager.attach(
      key,
      createExecutionHandlers(generation, () => client),
      {
        replayPendingMessages: !keepLiveDuringRecovery || Number(sessionSeed.revision) > 0,
        view: viewRef.current,
      },
    );
    executionClientRef.current = client;
    setReconnectState(client.getReconnectState());
    setIsExecuting(["running", "waiting-approval", "detached"].includes(client.getStatus()));
    restoreActiveTurnSnapshot(client, generation);

    return () => {
      if (executionClientRef.current === client) executionClientRef.current = null;
      client.detach();
    };
  }, [
    createExecutionHandlers,
    executionConversationId,
    executionServerId,
    waitForHistory,
    projectId,
    restoreActiveTurnSnapshot,
    attachmentRevision,
    targetKey,
  ]);

  /**
   * 同步附着到对话的执行连接；提交先进入队列，配置完成后才发送。
   * Attaches to the conversation's execution connection synchronously; a submission joins the queue first and is sent once configuration completes.
   */
  const attachManagedClient = React.useCallback(
    (nextConversationId: string, generation: number): ManagedExecutionHandle => {
      if (!projectId) {
        throw new Error("Please select a project");
      }

      const key = { serverId: executionServerId, projectId, conversationId: nextConversationId };
      const current = executionClientRef.current;
      if (current?.matchesKey(key)) {
        return current;
      }
      if (current) {
        current.detach();
        executionClientRef.current = null;
        configuredSessionRef.current = null;
      }
      let client!: ManagedExecutionHandle;
      client = executionSessionManager.attach(
        key,
        createExecutionHandlers(generation, () => client),
        { view: viewRef.current },
      );
      executionClientRef.current = client;
      setReconnectState(client.getReconnectState());
      restoreActiveTurnSnapshot(client, generation);
      return client;
    },
    [createExecutionHandlers, executionServerId, projectId, restoreActiveTurnSnapshot],
  );

  const ensureConfiguredClient = React.useCallback(
    async (
      nextConversationId: string,
      generation: number,
      nextPermissionMode: PermissionMode = permissionMode,
    ): Promise<ManagedExecutionHandle | null> => {
      if (!projectId) {
        throw new Error("Please select a project");
      }

      const client = attachManagedClient(nextConversationId, generation);
      const activeNodePermissionModes =
        target?.type === "agentflow" ? nodePermissionModes : undefined;
      const configurationKey = JSON.stringify({
        projectId,
        conversationId: nextConversationId,
        environmentVariables,
        resultOnly,
        nodePermissionModes: activeNodePermissionModes,
      });
      if (configuredSessionRef.current !== configurationKey) {
        await client.configure({
          projectId,
          conversationId: nextConversationId,
          environmentVariables,
          permissionMode: nextPermissionMode,
          resultOnly,
          nodePermissionModes: activeNodePermissionModes,
        });
        if (
          generation !== executionGenerationRef.current ||
          executionClientRef.current !== client
        ) {
          return null;
        }
        configuredSessionRef.current = configurationKey;
      }

      return generation === executionGenerationRef.current && executionClientRef.current === client
        ? client
        : null;
    },
    [
      attachManagedClient,
      environmentVariables,
      nodePermissionModes,
      permissionMode,
      projectId,
      resultOnly,
      target,
    ],
  );

  React.useEffect(() => {
    if (
      !projectId ||
      !persistedConversationId ||
      target?.type !== "agentflow" ||
      hydratedSessionRevision !== sessionSeed.revision
    ) {
      setCheckpointAvailability([]);
      return;
    }

    const generation = executionGenerationRef.current;
    void ensureConfiguredClient(persistedConversationId, generation)
      .then((client) =>
        client ? refreshAgentflowCheckpoints(client, generation) : Promise.resolve(),
      )
      .catch(() => {
        if (generation === executionGenerationRef.current) {
          setCheckpointAvailability([]);
        }
      });
  }, [
    ensureConfiguredClient,
    hydratedSessionRevision,
    persistedConversationId,
    projectId,
    refreshAgentflowCheckpoints,
    sessionSeed.revision,
    target?.type,
  ]);

  React.useEffect(() => {
    if (!executionRestoreKey || !projectId || !persistedConversationId || isHydratingSession)
      return;
    let cancelled = false;
    const generation = executionGenerationRef.current;
    void ensureConfiguredClient(persistedConversationId, generation)
      .then((client) => {
        if (
          cancelled ||
          !client ||
          generation !== executionGenerationRef.current ||
          executionClientRef.current !== client
        )
          return;
        setIsExecuting(["running", "waiting-approval", "detached"].includes(client.getStatus()));
        setRestoredExecutionKey(executionRestoreKey);
      })
      .catch(() => {
        // configure 保留失败的 reconnect 状态；查询失败不能解除发送阻塞。
        if (!cancelled && generation === executionGenerationRef.current)
          setRestoredExecutionKey(executionRestoreKey);
      });
    return () => {
      cancelled = true;
    };
  }, [
    executionRestoreKey,
    projectId,
    persistedConversationId,
    isHydratingSession,
    ensureConfiguredClient,
    targetKey,
  ]);

  /**
   * 首次配置或发送前分配对话 ID；草稿 ID 只在本组件内使用，受理后才通知上层。
   * Allocates the conversation ID before the first configuration or send; the draft ID stays inside this component until acceptance.
   */
  const ensureConversationId = React.useCallback(() => {
    const existingConversationId = conversationIdRef.current;
    if (existingConversationId) return existingConversationId;
    const nextConversationId = newConversationId ?? createUuidV7();
    conversationIdRef.current = nextConversationId;
    setDraftConversationId(nextConversationId);
    return nextConversationId;
  }, [newConversationId]);

  /**
   * 点击发送与 Ctrl/Shift+Enter 的共同入口：内容进入对话的队列，空闲时立即开始发送。返回 false 时保留草稿。
   * The shared entry of the send button and Ctrl/Shift+Enter: the content joins the conversation's queue and starts at once when idle. False keeps the draft.
   */
  const handleExecute = React.useCallback(
    (
      value: string,
      imageAttachments: readonly ChatImageAttachment[],
      mode: SubmissionMode,
    ): boolean => {
      if (isHydratingSession || isRestoringExecution || showReconnect) return false;
      if (isTransitioning) {
        toast.error("Please wait for the previous execution to stop");
        return false;
      }
      if (permissionUnavailable) {
        toast.error(permissionUnavailable);
        return false;
      }
      const submittedFileComments = [...pendingFileComments];
      if (
        !isSubmittableInput({
          text: value,
          attachments: imageAttachments,
          fileCommentCount: submittedFileComments.length,
        })
      ) {
        toast.error("Enter a prompt, attach an image, or add code comments before sending.");
        return false;
      }
      if (!projectId) {
        toast.error("Please select a project");
        return false;
      }
      if (!target) {
        toast.error("Please select an execution target");
        return false;
      }

      const nextConversationId = ensureConversationId();
      const generation = executionGenerationRef.current;
      const submittedTarget = target;
      const steerOptions =
        mode === "steer" && submittedTarget.type === "agentflow"
          ? selectedSteerTarget
            ? {
                executionId: selectedSteerTarget.executionId,
                nodeName: selectedSteerTarget.nodeName,
                nodePath: selectedSteerTarget.nodePath,
              }
            : null
          : undefined;
      if (steerOptions === null) {
        toast.info("No running agent accepts input right now.");
        return false;
      }
      const createPrompt = createChatContextPromptBuilder(context, submittedFileComments);
      try {
        const client = attachManagedClient(nextConversationId, generation);
        // 先交出当前设置：configure 在调用时同步记录，设置变化后队列等新设置生效再发送。
        // Hand over the current settings first: configure records them synchronously on call, and after a change the queue sends only once they apply.
        void ensureConfiguredClient(nextConversationId, generation).catch((error: unknown) => {
          if (generation === executionGenerationRef.current) notifyExecutionError(error);
        });
        client.submit(
          {
            target: {
              agentId: submittedTarget.id,
              agentType: submittedTarget.type === "agent" ? 0 : 1,
              ...(submittedTarget.agentflowRevision === undefined
                ? {}
                : { agentflowRevision: submittedTarget.agentflowRevision }),
            },
            text: value,
            attachments: imageAttachments,
            fileCommentCount: submittedFileComments.length,
            createMessage: (text, messageId) => {
              const userMessage = {
                ...createUserMessage(createPrompt(text), imageAttachments),
                messageId,
              };
              const firstContent = userMessage.contents[0];
              if (firstContent) {
                firstContent.additionalProperties = {
                  ...firstContent.additionalProperties,
                  targetType: submittedTarget.type,
                  targetId: submittedTarget.id,
                };
              }
              return userMessage;
            },
          },
          mode,
          steerOptions,
        );
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Unable to send the message");
        return false;
      }
      setSubmitError(null);
      setUndeliveredSteer(null);
      onSubmitted?.();
      if (submittedFileComments.length > 0) {
        onPendingFileCommentsRemove?.(submittedFileComments.map((comment) => comment.id));
      }
      return true;
    },
    [
      attachManagedClient,
      context,
      ensureConfiguredClient,
      ensureConversationId,
      isHydratingSession,
      isRestoringExecution,
      isTransitioning,
      notifyExecutionError,
      onPendingFileCommentsRemove,
      onSubmitted,
      pendingFileComments,
      permissionUnavailable,
      projectId,
      showReconnect,
      target,
      selectedSteerTarget,
    ],
  );

  const handleQueueEditStart = React.useCallback((itemId: string): boolean => {
    const client = executionClientRef.current;
    if (!client) return false;
    try {
      client.setEditingQueuedItem(itemId);
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to edit the message");
      return false;
    }
  }, []);

  const handleQueueEditCancel = React.useCallback(() => {
    executionClientRef.current?.setEditingQueuedItem(null);
  }, []);

  const handleQueueEditSave = React.useCallback((itemId: string, text: string): boolean => {
    const client = executionClientRef.current;
    if (!client) return false;
    try {
      client.updateQueuedItem(itemId, text);
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to save the message");
      return false;
    }
  }, []);

  const handleQueueRemove = React.useCallback((itemId: string) => {
    executionClientRef.current?.removeQueuedItem(itemId);
  }, []);

  const handleQueueResume = React.useCallback(() => {
    const conversationToResume = conversationIdRef.current;
    if (!conversationToResume) return;
    const generation = executionGenerationRef.current;
    void ensureConfiguredClient(conversationToResume, generation)
      .then((client) => client?.resumeQueue())
      .catch((error: unknown) => {
        if (generation === executionGenerationRef.current) notifyExecutionError(error);
      });
  }, [ensureConfiguredClient, notifyExecutionError]);

  const handlePermissionModeChange = React.useCallback(
    (nextPermissionMode: PermissionMode) => {
      if (!supportedPermissionModes.includes(nextPermissionMode)) return;
      const previousPermissionMode = permissionMode;
      setPermissionMode(nextPermissionMode);
      if (!projectId) return;

      const nextConversationId = ensureConversationId();
      const generation = executionGenerationRef.current;
      setIsTransitioning(true);
      const currentClient = executionClientRef.current;
      const clientPromise = currentClient
        ? Promise.resolve(currentClient)
        : ensureConfiguredClient(nextConversationId, generation, nextPermissionMode);
      void clientPromise
        .then(async (client) => {
          if (!client) return;
          await client.setPermissionMode(nextPermissionMode);
        })
        .catch((error) => {
          if (generation !== executionGenerationRef.current) return;
          setPermissionMode(previousPermissionMode);
          notifyExecutionError(error);
        })
        .finally(() => {
          if (generation === executionGenerationRef.current) setIsTransitioning(false);
        });
    },
    [
      ensureConfiguredClient,
      ensureConversationId,
      notifyExecutionError,
      permissionMode,
      projectId,
      supportedPermissionModes,
    ],
  );

  const handleAgentModeChange = React.useCallback(
    (nextAgentMode: AgentMode) => {
      if (!projectId || !target || target.type !== "agent") {
        toast.error("Please select a mode-capable agent");
        return;
      }

      const previousAgentMode = agentMode;
      setAgentMode(nextAgentMode);
      const nextConversationId = ensureConversationId();
      const generation = executionGenerationRef.current;
      void ensureConfiguredClient(nextConversationId, generation)
        .then((client) => client?.setMode(target.id, nextAgentMode))
        .catch((error) => {
          if (generation !== executionGenerationRef.current) return;
          setAgentMode(previousAgentMode);
          notifyExecutionError(error);
        });
    },
    [
      agentMode,
      ensureConfiguredClient,
      ensureConversationId,
      notifyExecutionError,
      projectId,
      target,
    ],
  );

  const handleNodeModeChange = React.useCallback(
    (nodePath: string, agentId: string, nextMode: AgentMode) => {
      if (!projectId || !target || target.type !== "agentflow") return;
      const key = `${target.id}:${nodePath}`;
      const previous = nodeModeStates[key];
      setNodeModeStates((current) => ({
        ...current,
        [key]: {
          agentflowId: target.id,
          nodePath,
          mode: nextMode,
          pending: true,
        },
      }));
      const nextConversationId = ensureConversationId();
      const generation = executionGenerationRef.current;
      void ensureConfiguredClient(nextConversationId, generation)
        .then((client) =>
          client?.setNodeMode({
            agentflowId: target.id,
            nodePath,
            agentId,
            mode: nextMode,
            agentflowRevision: capabilityRevision,
          }),
        )
        .catch((error: unknown) => {
          if (generation !== executionGenerationRef.current) return;
          setNodeModeStates((current) => {
            const next = { ...current };
            if (previous) next[key] = previous;
            else delete next[key];
            return next;
          });
          notifyExecutionError(error);
        });
    },
    [
      ensureConfiguredClient,
      ensureConversationId,
      nodeModeStates,
      capabilityRevision,
      notifyExecutionError,
      projectId,
      target,
    ],
  );

  const handleNodePermissionModeChange = React.useCallback(
    (
      agentflowId: string,
      nodePath: string,
      agentId: string,
      nextPermissionMode: PermissionMode | null,
    ) => {
      if (!projectId || target?.type !== "agentflow" || target.id !== agentflowId) return;
      const previous = nodePermissionModes;
      const next = updateNodePermissionModes(
        previous,
        { agentflowId, nodePath, agentId },
        nextPermissionMode,
      );
      setNodePermissionModes(next);
      const nextConversationId = ensureConversationId();
      const generation = executionGenerationRef.current;
      setIsTransitioning(true);
      void ensureConfiguredClient(nextConversationId, generation)
        .then((client) =>
          client?.setNodePermissionMode({
            agentflowId,
            nodePath,
            agentId,
            permissionMode: nextPermissionMode,
          }),
        )
        .catch((error: unknown) => {
          if (generation !== executionGenerationRef.current) return;
          setNodePermissionModes(previous);
          notifyExecutionError(error);
        })
        .finally(() => {
          if (generation === executionGenerationRef.current) setIsTransitioning(false);
        });
    },
    [
      ensureConfiguredClient,
      ensureConversationId,
      nodePermissionModes,
      notifyExecutionError,
      projectId,
      target,
    ],
  );

  // 用户终止：先清空队列并取消尚未开始的发送，再请求终止执行。
  // A user stop clears the queue and cancels sends not yet started before requesting the stop.
  const handleInterrupt = React.useCallback(() => {
    const client = executionClientRef.current;
    if (!client) {
      toast.error("No active session to interrupt");
      return;
    }

    const generation = executionGenerationRef.current;
    streamingMessageBatcherRef.current?.flush(generation);
    void client.stop("Stop requested by user.").catch((error) => {
      if (generation === executionGenerationRef.current && executionClientRef.current === client) {
        notifyExecutionError(error);
      }
    });
  }, [notifyExecutionError]);

  const handleResumeCheckpoint = React.useCallback(
    (occurrenceId?: string) => {
      if (!projectId || !persistedConversationId || target?.type !== "agentflow") {
        return;
      }
      if (checkpointResumeDisabled) {
        return;
      }

      const selectedCheckpoint = occurrenceId
        ? checkpointAvailability.find(
            (checkpoint) => checkpoint.occurrenceId === occurrenceId && checkpoint.available,
          )
        : latestAvailableCheckpoint;
      if (!selectedCheckpoint) {
        toast.error("No resumable checkpoint is available");
        return;
      }

      const generation = executionGenerationRef.current;
      const resumeTurnId = globalThis.crypto.randomUUID();
      streamingMessageBatcherRef.current?.flush(generation);
      checkpointResumeBufferRef.current = [];
      activeStreamingScopeRef.current = null;
      clearPendingInteractions();
      setIsTransitioning(true);

      void ensureConfiguredClient(persistedConversationId, generation)
        .then(async (client) => {
          if (!client) {
            throw new Error("Execution session is no longer available");
          }
          await client.resumeCheckpoint({
            checkpointOccurrenceId: selectedCheckpoint.occurrenceId,
            agentflowId: target.id,
            resumeTurnId,
          });
          if (
            generation !== executionGenerationRef.current ||
            executionClientRef.current !== client
          ) {
            return;
          }

          streamingMessageBatcherRef.current?.flush(generation);
          const resumedMessages = checkpointResumeBufferRef.current ?? [];
          checkpointResumeBufferRef.current = null;
          const retainedMessages = truncateAtCheckpoint(
            liveMessages.snapshot(),
            selectedCheckpoint.occurrenceId,
            resumedMessages,
          );
          liveMessages.replace(retainedMessages);
          setCheckpointAvailability((current) =>
            current.filter(
              (checkpoint) => checkpoint.boundarySequence <= selectedCheckpoint.boundarySequence,
            ),
          );
          setIsExecuting(true);
          void onConversationChange?.();
          void refreshAgentflowCheckpoints(client, generation).catch(() => undefined);
        })
        .catch((error) => {
          if (generation !== executionGenerationRef.current) return;
          checkpointResumeBufferRef.current = null;
          const stillActive = ["running", "waiting-approval", "detached"].includes(
            executionClientRef.current?.getStatus() ?? "idle",
          );
          if (!stillActive) activeStreamingScopeRef.current = null;
          setIsExecuting(stillActive);
          notifyExecutionError(error);
        })
        .finally(() => {
          if (generation === executionGenerationRef.current) {
            setIsTransitioning(false);
          }
        });
    },
    [
      clearPendingInteractions,
      checkpointAvailability,
      checkpointResumeDisabled,
      ensureConfiguredClient,
      latestAvailableCheckpoint,
      persistedConversationId,
      notifyExecutionError,
      onConversationChange,
      projectId,
      refreshAgentflowCheckpoints,
      target,
    ],
  );

  const submitInteractionResponse = React.useCallback(
    async (response: InteractionResponse): Promise<boolean> => {
      const client = executionClientRef.current;
      const interaction = pendingInteractionsRef.current.find(
        (item) => item.interactionId === response.interactionId,
      );
      if (!interaction || !client || interaction.kind !== response.kind) {
        return false;
      }

      const generation = executionGenerationRef.current;
      try {
        await client.submitHumanResponse({
          turnId: interaction.turnId,
          response,
        });
        if (
          generation !== executionGenerationRef.current ||
          executionClientRef.current !== client
        ) {
          return false;
        }
        removePendingInteraction(interaction.interactionId);
        return true;
      } catch (error) {
        if (
          generation === executionGenerationRef.current &&
          executionClientRef.current === client
        ) {
          notifyExecutionError(error);
        }
        return false;
      }
    },
    [notifyExecutionError, removePendingInteraction],
  );

  const submitAsyncQuestionAnswer = React.useCallback(
    async (input: AsyncQuestionAnswerInput): Promise<boolean> => {
      if (!persistedConversationId) return false;
      const generation = executionGenerationRef.current;
      try {
        const client = await ensureConfiguredClient(persistedConversationId, generation);
        if (!client) return false;
        await client.submitAsyncQuestionAnswer(input);
        return (
          generation === executionGenerationRef.current && executionClientRef.current === client
        );
      } catch (error) {
        if (generation === executionGenerationRef.current) notifyExecutionError(error);
        return false;
      }
    },
    [ensureConfiguredClient, notifyExecutionError, persistedConversationId],
  );

  const clearInFlightRef = React.useRef(false);
  const handleClear = React.useCallback(() => {
    if (clearInFlightRef.current) return;
    const conversationToClear = conversationId;
    const generation = executionGenerationRef.current;
    const clearLocalState = async () => {
      olderMessagesAbortRef.current?.abort();
      olderMessagesAbortRef.current = null;
      await interruptAndDispose("Conversation cleared.");
      clearPendingInteractions();
      setSecretQuestionsByCallId({});
      setCheckpointAvailability([]);
      liveMessages.replace([]);
      setHistoryTurns([]);
      setExpandedWorkSummaryKeys(new Set());
      const inputQueries = {
        queryKey: ["conversation-turn-inputs", executionServerId, conversationToClear],
      };
      await queryClient.cancelQueries(inputQueries);
      queryClient.setQueriesData(inputQueries, []);
      setClaudeCommands([]);
      setHasOlderMessages(false);
      setIsLoadingOlderMessages(false);
      setIsJumpingToTop(false);
      olderMessagesCursorRef.current = null;
      hasOlderMessagesRef.current = false;
      isLoadingOlderMessagesRef.current = false;
      userInputRef.current?.setInput("");
      handleInputDraftChange("");
    };

    clearInFlightRef.current = true;
    void (async () => {
      try {
        if (projectId && conversationToClear) {
          const cleared = await chatHttpClient.clearConversationRecords({
            serverId: executionServerId,
            projectId,
            conversationId: conversationToClear,
          });
          if (!cleared) throw new Error("Conversation not found.");
          const imagesCleared = currentImageDraft.clear();
          executionSessionManager.conversationStatuses.reset(
            { serverId: executionServerId, projectId },
            conversationToClear,
          );
          const isStillCurrent =
            conversationIdRef.current === conversationToClear &&
            executionGenerationRef.current === generation;
          await onConversationChange?.(
            isStillCurrent ? { cancelConversationLoad: true } : undefined,
          );
          if (
            conversationIdRef.current === conversationToClear &&
            executionGenerationRef.current === generation
          ) {
            await clearLocalState();
          }
          await imagesCleared;
        } else {
          const imagesCleared = currentImageDraft.clear();
          await clearLocalState();
          await imagesCleared;
          await onConversationChange?.();
        }
      } catch (error) {
        notifyExecutionError(error);
      } finally {
        clearInFlightRef.current = false;
      }
    })();
  }, [
    clearPendingInteractions,
    conversationId,
    currentImageDraft,
    executionServerId,
    handleInputDraftChange,
    interruptAndDispose,
    notifyExecutionError,
    onConversationChange,
    projectId,
    queryClient,
  ]);

  const handleClearPendingFileComments = React.useCallback(() => {
    if (pendingFileComments.length === 0) return;
    onPendingFileCommentsRemove?.(pendingFileComments.map((comment) => comment.id));
  }, [onPendingFileCommentsRemove, pendingFileComments]);

  const loadOlderMessages = React.useCallback(
    async (manual = false) => {
      const activeProjectId = projectId;
      const activeConversationId = conversationIdRef.current;
      if (
        !visibleRef.current ||
        !activeProjectId ||
        !activeConversationId ||
        !hasOlderMessagesRef.current ||
        !olderMessagesCursorRef.current ||
        isLoadingOlderMessagesRef.current ||
        isJumpingToTop ||
        (!manual && !shouldAutoLoadOlderMessages)
      ) {
        return;
      }

      const abortController = new AbortController();
      olderMessagesAbortRef.current?.abort();
      olderMessagesAbortRef.current = abortController;
      isLoadingOlderMessagesRef.current = true;
      setIsLoadingOlderMessages(true);

      try {
        const page = await chatHttpClient.getConversationMessages(
          {
            serverId: executionServerId,
            projectId: activeProjectId,
            conversationId: activeConversationId,
          },
          {
            direction: "older",
            cursor: olderMessagesCursorRef.current,
            pageSize: 50,
            signal: abortController.signal,
          },
        );
        if (abortController.signal.aborted || conversationIdRef.current !== activeConversationId) {
          return;
        }

        if (page.items.length > 0) {
          const scrollContainer = conversationScrollRef.current;
          if (scrollContainer && visibleRef.current) {
            pendingPrependAnchorRef.current = {
              scrollHeight: scrollContainer.scrollHeight,
              scrollTop: scrollContainer.scrollTop,
            };
          }
          const { messages: older, commands: pageCommands } = prepareConversationHistory(
            page.items,
          );
          liveMessages.replace(mergeOlderHistory(older, liveMessages.snapshot()));
          setHistoryTurns((current) => mergeHistoryTurns(current, page.turns));
          if (pageCommands.length > 0) {
            setClaudeCommands((current) => (current.length === 0 ? pageCommands : current));
          }
        } else {
          pendingPrependAnchorRef.current = null;
        }

        setHasOlderMessages(page.hasMore);
        olderMessagesCursorRef.current = page.nextCursor;
        hasOlderMessagesRef.current = page.hasMore;
      } catch (error) {
        pendingPrependAnchorRef.current = null;
        if (!abortController.signal.aborted) {
          notifyExecutionError(error);
        }
      } finally {
        if (olderMessagesAbortRef.current === abortController) {
          olderMessagesAbortRef.current = null;
          isLoadingOlderMessagesRef.current = false;
          setIsLoadingOlderMessages(false);
        }
      }
    },
    [
      executionServerId,
      isJumpingToTop,
      notifyExecutionError,
      projectId,
      shouldAutoLoadOlderMessages,
    ],
  );

  // 返回历史是否已经加载到目标输入；没有目标时表示是否已经加载到对话开头。
  // Returns whether history now reaches the target input; without a target, whether it reaches the conversation start.
  const loadHistoryThroughInput = React.useCallback(
    async (inputKey?: string): Promise<boolean> => {
      const scrollContainer = conversationScrollRef.current;
      if (!scrollContainer) return false;

      autoScrollStateRef.current = {
        ...autoScrollStateRef.current,
        shouldAutoScroll: false,
      };

      if (!hasOlderMessagesRef.current || !olderMessagesCursorRef.current) {
        if (!inputKey) scrollContainer.scrollTo({ top: 0, behavior: "auto" });
        return !inputKey;
      }

      const activeProjectId = projectId;
      const activeConversationId = conversationIdRef.current;
      if (!activeProjectId || !activeConversationId) {
        return false;
      }

      const abortController = new AbortController();
      olderMessagesAbortRef.current?.abort();
      olderMessagesAbortRef.current = abortController;
      pendingPrependAnchorRef.current = null;
      isLoadingOlderMessagesRef.current = true;
      setIsLoadingOlderMessages(true);
      setIsJumpingToTop(true);

      let cursor: string | null = olderMessagesCursorRef.current;
      let hasMore: boolean = hasOlderMessagesRef.current;
      const pages: AiMessage[][] = [];
      const fetchedTurns: ConversationHistoryTurn[] = [];

      try {
        while (hasMore && cursor) {
          const page = await chatHttpClient.getConversationMessages(
            {
              serverId: executionServerId,
              projectId: activeProjectId,
              conversationId: activeConversationId,
            },
            { direction: "older", cursor, pageSize: 50, signal: abortController.signal },
          );
          if (
            abortController.signal.aborted ||
            conversationIdRef.current !== activeConversationId
          ) {
            return false;
          }

          pages.push(page.items);
          fetchedTurns.push(...page.turns);
          cursor = page.nextCursor;
          hasMore = page.hasMore && cursor !== null;
          if (
            inputKey &&
            page.items.some((message) => userInputKey(message.messageId) === inputKey)
          ) {
            break;
          }
        }

        const olderMessages = pages.reverse().flat();
        if (olderMessages.length > 0) {
          setHistoryTurns((current) => mergeHistoryTurns(current, fetchedTurns));
          const { messages: older, commands: historyCommands } =
            prepareConversationHistory(olderMessages);
          liveMessages.replace(mergeOlderHistory(older, liveMessages.snapshot()));
          if (historyCommands.length > 0) {
            setClaudeCommands((current) => (current.length === 0 ? historyCommands : current));
          }
        }

        olderMessagesCursorRef.current = cursor;
        hasOlderMessagesRef.current = hasMore;
        setHasOlderMessages(hasMore);

        if (
          inputKey &&
          !liveMessages
            .snapshot()
            .some((message) => userInputKey(message.messageId) === inputKey) &&
          !olderMessages.some((message) => userInputKey(message.messageId) === inputKey)
        ) {
          throw new Error("The selected user input was not found in conversation history.");
        }

        if (!inputKey)
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              if (visibleRef.current && conversationIdRef.current === activeConversationId) {
                conversationScrollRef.current?.scrollTo({ top: 0, behavior: "auto" });
              }
            });
          });
        return true;
      } catch (error) {
        if (!abortController.signal.aborted) {
          notifyExecutionError(error);
        }
        return false;
      } finally {
        if (olderMessagesAbortRef.current === abortController) {
          olderMessagesAbortRef.current = null;
          isLoadingOlderMessagesRef.current = false;
          setIsLoadingOlderMessages(false);
          setIsJumpingToTop(false);
        }
      }
    },
    [executionServerId, notifyExecutionError, projectId],
  );

  const handleScrollToTop = React.useCallback(
    () => loadHistoryThroughInput(),
    [loadHistoryThroughInput],
  );

  const handleScrollToBottom = React.useCallback(() => {
    const scrollContainer = conversationScrollRef.current;
    if (!scrollContainer) return;

    autoScrollStateRef.current = {
      ...autoScrollStateRef.current,
      shouldAutoScroll: true,
    };
    const scrollToLatestMessage = () => {
      if (!visibleRef.current) return;
      const currentScrollContainer = conversationScrollRef.current;
      currentScrollContainer?.scrollTo({
        top: currentScrollContainer.scrollHeight,
        behavior: "auto",
      });
    };

    scrollToLatestMessage();
    requestAnimationFrame(() => {
      requestAnimationFrame(scrollToLatestMessage);
    });
  }, []);

  const handleConversationScroll = React.useCallback(
    (event: React.UIEvent<HTMLDivElement>) => {
      if (!visibleRef.current || imagePreviewOpenRef.current) return;
      autoScrollStateRef.current = updateAutoScrollState(
        autoScrollStateRef.current,
        event.currentTarget,
      );
      if (event.currentTarget.scrollTop <= 320) {
        void loadOlderMessages();
      }
    },
    [loadOlderMessages],
  );

  const handleUserInputNavigate = React.useCallback(() => {
    autoScrollStateRef.current = {
      ...autoScrollStateRef.current,
      shouldAutoScroll: false,
    };
  }, []);

  const handleWorkSummaryExpansionChange = React.useCallback((keys: ReadonlySet<string>) => {
    setExpandedWorkSummaryKeys((current) =>
      current.size === keys.size && [...current].every((key) => keys.has(key))
        ? current
        : new Set(keys),
    );
  }, []);

  const handleAnchorNavigate = React.useCallback(() => {
    olderMessagesAbortRef.current?.abort();
    olderMessagesAbortRef.current = null;
    isLoadingOlderMessagesRef.current = false;
    setIsLoadingOlderMessages(false);
    setIsJumpingToTop(false);
    pendingPrependAnchorRef.current = null;
    handleUserInputNavigate();
  }, [handleUserInputNavigate]);

  return (
    <div
      className={cn(
        "agw-chat [container-type:size] relative h-full min-h-0 w-full overflow-hidden",
        className,
      )}
    >
      <div
        ref={conversationScrollRef}
        tabIndex={-1}
        inert={showReconnect}
        aria-hidden={showReconnect}
        className="agw-chat-scroll h-full w-full overflow-y-auto agw-scrollbar"
        onScroll={handleConversationScroll}
      >
        <div ref={conversationContentRef} className="mx-auto flex min-h-full w-full justify-center">
          {/* UserInputNavigation */}
          {showUserInputNavigation ? (
            <div
              ref={setUserInputNavigationHost}
              className="agw-chat-navigation pointer-events-none sticky top-0 z-20 hidden h-0 w-6 shrink-0 self-start @min-[56rem]:block"
            />
          ) : null}

          {/* agw-chat-* 类名供 Desktop 的工作区背景样式使用。The agw-chat-* classes serve Desktop's workspace backdrop styles. */}
          <div className="agw-chat-column-area relative flex min-h-full min-w-0 max-w-5xl flex-1">
            {/* 对话列表和输入框共用同一个宽度容器，保证两者严格对齐 */}
            <div
              data-empty={isEmptyConversation || undefined}
              className={cn(
                "agw-chat-column mx-auto flex w-full max-w-3xl flex-col",
                isEmptyConversation ? "self-center" : "min-h-full",
              )}
            >
              <ToolDirectoriesContext.Provider value={directories}>
                {/* 对话列表 */}
                <React.Activity mode={visible ? "visible" : "hidden"}>
                  <MessageList visible={visible}>
                    {isEmptyConversation || !messages ? null : (
                      <ConversationImageFileProvider
                        projectId={projectId}
                        serverId={executionServerId}
                        conversationId={executionConversationId}
                        directories={directories}
                        messages={messages}
                      >
                        <Conversation
                          items={renderItems}
                          conversationKey={JSON.stringify([
                            executionServerId,
                            projectId,
                            executionConversationId,
                          ])}
                          onWorkSummaryToggle={handleUserInputNavigate}
                          onImagePreviewOpenChange={handleImagePreviewOpenChange}
                          onWorkSummaryExpansionChange={handleWorkSummaryExpansionChange}
                          scrollElementRef={conversationScrollRef}
                          userInputNavigationHost={userInputNavigationHost}
                          onUserInputNavigate={handleAnchorNavigate}
                          userInputs={userInputsQuery.data}
                          onLoadUserInput={loadHistoryThroughInput}
                          activeStreamingScopeId={activeStreamingScopeRef.current}
                          hasOlderMessages={hasOlderMessages}
                          isLoadingOlderMessages={isLoadingOlderMessages}
                          isInitialLoading={isLoadingConversation}
                          onLoadOlderMessages={() => void loadOlderMessages(true)}
                          onAutoLoadOlderMessages={() => void loadOlderMessages()}
                          autoLoadBlockedSummaryKeys={unloadedWorkSummaryKeys}
                          permissionMode={activePermissionMode ?? undefined}
                          onHumanResponse={submitInteractionResponse}
                          onAsyncQuestionAnswer={submitAsyncQuestionAnswer}
                          secretQuestionsByCallId={secretQuestionsByCallId}
                          showCheckpointResume={target?.type === "agentflow"}
                          checkpointResumeDisabled={checkpointResumeDisabled}
                          onCheckpointResume={handleResumeCheckpoint}
                          messageActions={messageActions}
                        />
                      </ConversationImageFileProvider>
                    )}
                  </MessageList>
                </React.Activity>
              </ToolDirectoriesContext.Provider>

              <div
                inert={showReconnect}
                aria-hidden={showReconnect}
                className={cn(
                  "agw-chat-composer pointer-events-none sticky bottom-0 z-10 min-h-30 px-3 bg-linear-to-t from-background from-50% via-background/80 via-70% to-transparent ",
                  isEmptyConversation && "py-3",
                )}
              >
                {/* 输入框 */}
                <div className="pointer-events-auto">
                  <ChatInput
                    isExecuting={isExecuting}
                    isTransitioning={
                      isTransitioning ||
                      isHydratingSession ||
                      isLoadingConversation ||
                      isRestoringExecution
                    }
                    isLoadingHistory={isLoadingOlderMessages || isJumpingToTop}
                    hasMessages={renderItems.length > 0}
                    imageAttachments={imageDraft.attachments}
                    isImageDraftBusy={imageDraft.isBusy}
                    onAddImages={(files) =>
                      void currentImageDraft.add(files).catch(notifyImageDraftError)
                    }
                    onRemoveImage={(id) =>
                      void currentImageDraft.removeImages([id]).catch(notifyImageDraftError)
                    }
                    onExecute={(value, _attachments, mode) =>
                      imageDraft.submit(value, (text, images) => handleExecute(text, images, mode))
                    }
                    onInterrupt={handleInterrupt}
                    steerAvailability={effectiveSteerAvailability}
                    steerTargets={steerTargets}
                    selectedSteerExecutionId={selectedSteerTarget?.executionId ?? null}
                    onSteerTargetChange={setSelectedSteerExecutionId}
                    preferredSubmitMode={preferredSubmitMode}
                    onPreferredSubmitModeChange={setPreferredSubmitMode}
                    onSubmitBlocked={(reason) => toast.info(reason)}
                    submitError={submitError}
                    queue={executionQueue}
                    onQueueEditStart={handleQueueEditStart}
                    onQueueEditCancel={handleQueueEditCancel}
                    onQueueEditSave={handleQueueEditSave}
                    onQueueRemove={handleQueueRemove}
                    onQueueResume={handleQueueResume}
                    onClearSession={handleClear}
                    onScrollToBottom={handleScrollToBottom}
                    onScrollToTop={handleScrollToTop}
                    showResume={target?.type === "agentflow"}
                    canResume={!checkpointResumeDisabled && latestAvailableCheckpoint !== null}
                    onResume={() => handleResumeCheckpoint()}
                    projectId={projectId}
                    directoryIds={
                      searchDirectoryIds?.length ? searchDirectoryIds : [directoryId ?? null]
                    }
                    commandSource={commandSource}
                    suggestionGroups={suggestionGroups}
                    agentflowId={target?.type === "agentflow" ? target.id : null}
                    agentNodes={agentNodes}
                    nodeModes={currentNodeModes}
                    nodePermissionModes={nodePermissionModes}
                    onNodeModeChange={handleNodeModeChange}
                    onNodePermissionModeChange={handleNodePermissionModeChange}
                    permissionMode={permissionMode}
                    activePermissionMode={activePermissionMode}
                    permissionChangePending={permissionChangePending && isExecuting}
                    supportedPermissionModes={supportedPermissionModes}
                    permissionReason={permissionCapabilities.data?.reason ?? undefined}
                    permissionUnavailable={permissionUnavailable}
                    agentMode={agentMode}
                    onPermissionModeChange={handlePermissionModeChange}
                    onAgentModeChange={handleAgentModeChange}
                    pendingFileCommentCount={pendingFileComments.length}
                    pendingFileComments={pendingFileComments}
                    onClearPendingFileComments={handleClearPendingFileComments}
                    context={context}
                    placeholder={placeholder}
                    topLeft={inputTopLeft}
                    userInputRef={userInputRef}
                    onInputDraftChange={(value) => {
                      setSubmitError(null);
                      handleInputDraftChange(value);
                    }}
                    composerActions={composerActions}
                    pendingInteractions={pendingInteractions}
                    replyAgentName={target?.type === "agent" ? target.label : undefined}
                    onHumanReply={submitInteractionResponse}
                    undeliveredSteer={undeliveredSteer}
                  />
                </div>
              </div>
            </div>
          </div>

          {/* usage 等 panel */}
          {renderItems.length > 0 ? (
            <ChatAside
              usage={conversationUsage}
              todos={currentTurnTodos}
              agentflow={asideAgentflow}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
