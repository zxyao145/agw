import type {
  ConversationSubscription,
  ExecutionStatusEvent,
  InteractionResponse,
  TurnPosition,
} from "@agw/execution-core";
import {
  addTokenUsage,
  createUuidV7,
  EMPTY_TOKEN_USAGE,
  getMessageTokenUsage,
  type AiMessage,
  type TokenUsage,
} from "@agw/api";
import {
  buildConversationRenderModel,
  getAgentflowCheckpointMessage,
  getPendingInteraction,
  getResolvedInteractionId,
  prepareConversationHistory,
  type AgentflowCheckpointAvailability,
  type ConversationRenderItem,
  type PendingInteraction,
} from "@agw/chat-core";
import {
  ASYNC_QUESTION_UPDATE_MESSAGE_TYPE,
  getAgentMode,
  getAsyncQuestionUpdate,
  getLatestAgentMode,
  getMessageStreamingScopeId,
  getTurnPosition,
  getTurnFinishedStatus,
  hasAsyncQuestionCard,
  isTurnStartMessage,
  isUserTurnMessage,
  mergeAsyncQuestionCard,
  markTurnMessage,
  mergeStreamingMessage,
  mergeStreamingMessages,
  scopeStreamingMessage,
  type AsyncQuestionAnswerInput,
  type AsyncQuestionCard,
  type AgentMode,
  type PermissionMode,
} from "@agw/execution-core";
import { createUserMessage, toExecutionUserInput, type ChatImageAttachment } from "@agw/chat-core";

import {
  ExecutionSession,
  getExecutionReconnectProgress,
  type ExecutionHubHandlers,
  type ExecutionReconnectState,
  type ExecutionRuntimeConfig,
} from "./execution-session";

export type ConversationTarget = { id: string; type: "agent" | "agentflow" };
export type ConversationSessionSeed = {
  revision: string | number;
  conversationId: string | null;
  messages: AiMessage[];
  usage?: TokenUsage;
};

export type ConversationRuntimeAdapter = {
  execution: ExecutionRuntimeConfig;
  clearRecords?(projectId: string, conversationId: string): Promise<void>;
  onConversationIdChange?(conversationId: string | null): void;
  onConversationChange?(): void | Promise<void>;
  onError?(error: unknown): void;
  createSession?(handlers: ExecutionHubHandlers): ExecutionSession;
};

export type ConversationControllerOptions = {
  adapter: ConversationRuntimeAdapter;
  projectId: string | null;
  target: ConversationTarget | null;
  agentResultFormats?: readonly import("@agw/chat-core").AgentResultFormat[];
  sessionSeed: ConversationSessionSeed;
  environmentVariables?: Record<string, string>;
  permissionMode?: PermissionMode;
};

export type ConversationControllerState = {
  conversationId: string | null;
  rawMessages: AiMessage[];
  items: ConversationRenderItem[];
  usage: TokenUsage;
  isExecuting: boolean;
  isTransitioning: boolean;
  reconnectState: ExecutionReconnectState | null;
  pendingInteractions: PendingInteraction[];
  checkpointAvailability: AgentflowCheckpointAvailability[];
  permissionMode: PermissionMode;
  activePermissionMode: PermissionMode | null;
  permissionChangePending: boolean;
  agentMode: AgentMode;
  error: string | null;
};

type Listener = () => void;

export class ConversationController {
  private readonly listeners = new Set<Listener>();
  private readonly pendingInteractions = new Map<string, PendingInteraction>();
  private readonly pendingInteractionPositions = new Map<string, TurnPosition | null>();
  private readonly pendingAsyncQuestionUpdates = new Map<string, AiMessage>();
  private options: ConversationControllerOptions;
  private agentResultFormatsKey: string;
  private state: ConversationControllerState;
  private session: ExecutionSession | null = null;
  private configuredConversationId: string | null = null;
  /** 已通知给外部的对话 ID；配置连接时分配的草稿 ID 在首次发送时才通知。 */
  private announcedConversationId: string | null;
  private activeStreamingScopeId: string | null = null;
  private resumeBuffer: AiMessage[] | null = null;
  private disposed = false;

  public constructor(options: ConversationControllerOptions) {
    this.options = options;
    this.agentResultFormatsKey = getAgentResultFormatsKey(options.agentResultFormats);
    this.captureAsyncQuestionUpdates(options.sessionSeed.messages);
    const history = this.prepareHistoryWithAsyncQuestionUpdates(options.sessionSeed.messages);
    this.announcedConversationId = options.sessionSeed.conversationId;
    this.state = {
      conversationId: options.sessionSeed.conversationId,
      rawMessages: history,
      items: [],
      usage: options.sessionSeed.usage ?? EMPTY_TOKEN_USAGE,
      isExecuting: false,
      isTransitioning: false,
      reconnectState: null,
      pendingInteractions: [],
      checkpointAvailability: [],
      permissionMode: options.permissionMode ?? "fullAccess",
      activePermissionMode: null,
      permissionChangePending: false,
      agentMode: getLatestAgentMode(options.sessionSeed.messages),
      error: null,
    };
    this.rebuildItems();
  }

  public readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  public readonly getSnapshot = (): ConversationControllerState => this.state;

  public updateOptions(options: ConversationControllerOptions): void {
    const formatsKey = getAgentResultFormatsKey(options.agentResultFormats);
    const formatsChanged = this.agentResultFormatsKey !== formatsKey;
    this.agentResultFormatsKey = formatsKey;
    const previousKey = `${this.options.projectId}:${this.options.target?.type}:${this.options.target?.id}`;
    const nextKey = `${options.projectId}:${options.target?.type}:${options.target?.id}`;
    this.options = options;
    if (previousKey !== nextKey) {
      this.clearPendingInteractions();
      this.pendingAsyncQuestionUpdates.clear();
      void this.disposeSession();
      this.patch({ pendingInteractions: [], checkpointAvailability: [] });
    } else if (formatsChanged) {
      this.patch({});
    }
  }

  public hydrate(seed: ConversationSessionSeed): void {
    if (seed.conversationId !== this.state.conversationId) this.pendingAsyncQuestionUpdates.clear();
    this.captureAsyncQuestionUpdates(seed.messages);
    this.clearPendingInteractions();
    this.activeStreamingScopeId = null;
    this.resumeBuffer = null;
    this.announcedConversationId = seed.conversationId;
    this.patch({
      conversationId: seed.conversationId,
      rawMessages: this.prepareHistoryWithAsyncQuestionUpdates(seed.messages),
      usage: seed.usage ?? EMPTY_TOKEN_USAGE,
      pendingInteractions: [],
      checkpointAvailability: [],
      agentMode: getLatestAgentMode(seed.messages),
      isExecuting: false,
      isTransitioning: false,
      reconnectState: null,
      error: null,
    });
  }

  public async send(text: string, attachments: readonly ChatImageAttachment[]): Promise<void> {
    if (
      this.state.isExecuting ||
      getExecutionReconnectProgress(this.state.reconnectState) !== null ||
      !this.options.projectId ||
      !this.options.target ||
      (!text.trim() && attachments.length === 0)
    ) {
      return;
    }

    const conversationId = this.ensureConversationId(true);
    // turnId 就是服务端的 turnId，也是本轮所有消息与历史记录共用的 scope。
    // The turnId is the server's turnId and the scope shared by this turn's messages and history.
    const turnId = createUuidV7();
    const userMessage = markTurnMessage(createUserMessage(text, attachments), turnId);
    const scopedUserMessage = scopeStreamingMessage(userMessage, turnId);
    this.activeStreamingScopeId = turnId;
    this.clearPendingInteractions();
    this.patch({
      rawMessages: [...this.state.rawMessages, scopedUserMessage],
      pendingInteractions: [],
      isExecuting: true,
      error: null,
    });

    try {
      const session = await this.ensureSession(conversationId);
      await session.execute({
        conversationId,
        agentId: this.options.target.id,
        agentType: this.options.target.type === "agentflow" ? 1 : 0,
        turnId,
        stream: true,
        input: toExecutionUserInput(userMessage),
      });
    } catch (error) {
      if (!this.session?.hasRunningTurn()) this.activeStreamingScopeId = null;
      this.fail(error);
    }
  }

  public async stop(reason = "Stop requested by user."): Promise<void> {
    try {
      await this.session?.interrupt(reason);
    } catch (error) {
      this.fail(error);
    }
  }

  public async clearRecords(): Promise<void> {
    const { conversationId } = this.state;
    if (!conversationId || !this.options.projectId) return;
    await this.options.adapter.clearRecords?.(this.options.projectId, conversationId);
    this.clearPendingInteractions();
    this.pendingAsyncQuestionUpdates.clear();
    this.patch({ rawMessages: [], usage: EMPTY_TOKEN_USAGE, pendingInteractions: [] });
  }

  public async setMode(mode: AgentMode): Promise<void> {
    if (!this.options.target || this.options.target.type !== "agent") return;
    const previous = this.state.agentMode;
    this.patch({ agentMode: mode });
    try {
      await (
        await this.ensureSession(this.ensureConversationId(false))
      ).setMode(this.options.target.id, mode);
    } catch (error) {
      this.patch({ agentMode: previous });
      this.fail(error);
    }
  }

  public async setPermissionMode(mode: PermissionMode): Promise<void> {
    const previous = this.state.permissionMode;
    this.patch({ permissionMode: mode, isTransitioning: true });
    try {
      await (await this.ensureSession(this.ensureConversationId(false))).setPermissionMode(mode);
    } catch (error) {
      this.patch({ permissionMode: previous });
      this.fail(error);
    } finally {
      this.patch({ isTransitioning: false });
    }
  }

  public async submitHumanResponse(response: InteractionResponse): Promise<void> {
    const request = this.pendingInteractions.get(response.interactionId);
    if (
      !request ||
      !this.session ||
      request.interactionId !== response.interactionId ||
      request.kind !== response.kind
    )
      return;
    const session = this.session;
    try {
      await session.submitHumanResponse({ turnId: request.turnId, response });
      if (this.session === session) {
        this.pendingInteractions.delete(response.interactionId);
        this.pendingInteractionPositions.delete(response.interactionId);
        this.patch({ pendingInteractions: Array.from(this.pendingInteractions.values()) });
      }
    } catch (error) {
      this.fail(error);
    }
  }

  public async submitAsyncQuestionAnswer(input: AsyncQuestionAnswerInput): Promise<void> {
    const conversationId = this.state.conversationId;
    if (!this.options.projectId || !conversationId) return;
    try {
      const session = await this.ensureSession(conversationId);
      await session.submitAsyncQuestionAnswer(conversationId, input);
    } catch (error) {
      this.fail(error);
    }
  }

  public async resumeCheckpoint(occurrenceId: string): Promise<void> {
    if (
      !this.options.projectId ||
      !this.options.target ||
      this.options.target.type !== "agentflow"
    ) {
      return;
    }
    const checkpointIndex = this.state.rawMessages.findIndex(
      (message) => getAgentflowCheckpointMessage(message)?.occurrenceId === occurrenceId,
    );
    if (checkpointIndex < 0) return;

    const resumeTurnId = createUuidV7();
    this.resumeBuffer = [];
    this.clearPendingInteractions();
    this.patch({ isTransitioning: true, pendingInteractions: [], error: null });
    try {
      const session = await this.ensureSession(this.ensureConversationId(false));
      await session.resumeCheckpoint({
        checkpointOccurrenceId: occurrenceId,
        agentflowId: this.options.target.id,
        resumeTurnId,
      });
      const retained = this.state.rawMessages.slice(0, checkpointIndex + 1);
      const buffered = this.resumeBuffer;
      this.resumeBuffer = null;
      this.patch({
        rawMessages: buffered ? buffered.reduce(mergeStreamingMessage, retained) : retained,
        isExecuting: true,
      });
    } catch (error) {
      this.resumeBuffer = null;
      this.fail(error);
    } finally {
      this.patch({ isTransitioning: false });
    }
  }

  public async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.disposeSession();
    this.listeners.clear();
  }

  private async ensureSession(conversationId: string): Promise<ExecutionSession> {
    if (!this.options.projectId) throw new Error("A project is required.");
    if (!this.session) {
      const handlers: ExecutionHubHandlers = {
        onMessage: (message) => this.receive(message),
        onStatus: (status) => this.receiveStatus(status),
        onInteractionsSynced: (result) => this.onInteractionsSynced(result),
        onError: (error) => this.fail(error),
        onClose: (error) => {
          this.patch({ isExecuting: false, reconnectState: null });
          if (error) this.fail(error);
        },
        onReconnecting: (state) => this.patch({ reconnectState: state }),
        onReconnectFailed: (state) => this.patch({ reconnectState: state }),
        onReconnected: () => {
          const isExecuting = this.session?.hasRunningTurn() ?? false;
          if (!isExecuting) this.activeStreamingScopeId = null;
          this.patch({
            reconnectState: null,
            isExecuting,
          });
        },
      };
      this.session =
        this.options.adapter.createSession?.(handlers) ??
        new ExecutionSession(handlers, this.options.adapter.execution);
    }
    if (this.configuredConversationId !== conversationId) {
      await this.session.configure({
        projectId: this.options.projectId,
        conversationId,
        permissionMode: this.state.permissionMode,
        environmentVariables: this.options.environmentVariables,
      });
      this.configuredConversationId = conversationId;
    }
    return this.session;
  }

  private receiveStatus(status: ExecutionStatusEvent): void {
    if (status.type === "permission-status") {
      this.patch({
        activePermissionMode: status.activePermissionMode,
        permissionChangePending: status.permissionChangePending,
        permissionMode: status.nextPermissionMode ?? this.state.permissionMode,
      });
    } else if (status.type === "mode-status") {
      this.patch({ agentMode: status.mode });
    } else if (status.type === "mode-change-failed") {
      this.patch({ error: status.message ?? "Failed to change agent mode." });
    }
  }

  private receive(message: AiMessage): void {
    const mode = getAgentMode(message);
    if (mode) this.patch({ agentMode: mode });

    const usage = getMessageTokenUsage(message);
    if (usage) this.patch({ usage: addTokenUsage(this.state.usage, usage) });

    if (message.additionalProperties?.type === ASYNC_QUESTION_UPDATE_MESSAGE_TYPE) {
      const question = getAsyncQuestionUpdate(message);
      if (question) {
        this.cacheAsyncQuestionUpdate(message, question);
        const messages = this.applyPendingAsyncQuestionUpdates(this.state.rawMessages);
        if (messages !== this.state.rawMessages) this.patch({ rawMessages: messages });
      }
      return;
    }

    const resolved = getResolvedInteractionId(message);
    if (resolved) {
      this.pendingInteractions.delete(resolved);
      this.pendingInteractionPositions.delete(resolved);
      this.patch({ pendingInteractions: Array.from(this.pendingInteractions.values()) });
      return;
    }
    const interaction = getPendingInteraction(message);
    if (interaction) {
      this.pendingInteractionPositions.set(interaction.interactionId, getTurnPosition(message));
      this.pendingInteractions.set(interaction.interactionId, {
        ...interaction,
        streamingScopeId: interaction.streamingScopeId ?? this.activeStreamingScopeId ?? undefined,
      });
      this.patch({ pendingInteractions: Array.from(this.pendingInteractions.values()) });
      return;
    }

    if (isTurnStartMessage(message)) {
      this.activeStreamingScopeId =
        getMessageStreamingScopeId(message) ?? this.activeStreamingScopeId ?? message.messageId;
      this.patch({ isExecuting: true });
      return;
    }

    const terminal = getTurnFinishedStatus(message);
    if (terminal) {
      this.activeStreamingScopeId = null;
      this.clearPendingInteractions();
      this.patch({
        isExecuting: false,
        pendingInteractions: [],
        error: terminal === "failed" ? "Execution failed." : this.state.error,
      });
      void this.options.adapter.onConversationChange?.();
      return;
    }

    if (isUserTurnMessage(message)) return;
    const scoped = scopeStreamingMessage(
      message,
      getMessageStreamingScopeId(message) ?? this.activeStreamingScopeId ?? message.messageId,
    );
    if (this.resumeBuffer) {
      this.resumeBuffer = this.applyPendingAsyncQuestionUpdates(
        mergeStreamingMessage(this.resumeBuffer, scoped),
      );
    } else {
      this.patch({
        rawMessages: this.applyPendingAsyncQuestionUpdates(
          mergeStreamingMessage(this.state.rawMessages, scoped),
        ),
      });
    }

    if (getAgentflowCheckpointMessage(scoped)) void this.refreshCheckpoints();
  }

  private async refreshCheckpoints(): Promise<void> {
    if (!this.session || this.options.target?.type !== "agentflow") return;
    try {
      const checkpoints = await this.session.listAgentflowCheckpoints(this.options.target.id);
      this.patch({ checkpointAvailability: checkpoints });
    } catch {
      // A stale checkpoint list must not interrupt message streaming.
    }
  }

  /**
   * 首次配置或发送前分配对话 ID；只有发送时才通知外部，配置连接不代表对话已经保存。
   * Allocates the conversation ID before the first configuration or send; only a send announces it, because configuring a connection does not save the conversation.
   */
  private ensureConversationId(announce: boolean): string {
    const conversationId = this.state.conversationId ?? createUuidV7();
    if (this.state.conversationId === null) this.patch({ conversationId });
    if (announce && this.announcedConversationId !== conversationId) {
      this.announcedConversationId = conversationId;
      this.options.adapter.onConversationIdChange?.(conversationId);
    }
    return conversationId;
  }

  private rebuildItems(): void {
    this.state = {
      ...this.state,
      items: buildConversationRenderModel(this.state.rawMessages, {
        isCurrentTurnActive:
          this.state.isExecuting ||
          this.state.isTransitioning ||
          this.state.reconnectState !== null ||
          this.activeStreamingScopeId !== null,
        activeAgentId: this.options.target?.type === "agent" ? this.options.target.id : null,
        agentResultFormats: this.options.agentResultFormats,
        pendingInteractions: this.state.pendingInteractions,
        checkpointAvailability: this.state.checkpointAvailability,
      }),
    };
  }

  private onInteractionsSynced(result: ConversationSubscription): void {
    const pendingIds = new Set(result.pendingInteractionIds);
    const isExecuting = this.session?.hasRunningTurn() ?? result.activeTurnId !== null;
    for (const [interactionId, position] of this.pendingInteractionPositions) {
      if (
        (result.activeTurnId === null && !isExecuting) ||
        (position?.turnId === result.activeTurnId &&
          position.turnSequence <= result.throughSequence &&
          !pendingIds.has(interactionId))
      ) {
        this.pendingInteractions.delete(interactionId);
        this.pendingInteractionPositions.delete(interactionId);
      }
    }
    this.patch({
      pendingInteractions: Array.from(this.pendingInteractions.values()),
      isExecuting,
    });
  }

  private patch(patch: Partial<ConversationControllerState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    this.rebuildItems();
    for (const listener of this.listeners) listener();
  }

  private clearPendingInteractions(): void {
    this.pendingInteractions.clear();
    this.pendingInteractionPositions.clear();
  }

  private captureAsyncQuestionUpdates(messages: readonly AiMessage[]): void {
    for (const message of messages) {
      const question = getAsyncQuestionUpdate(message);
      if (question) this.cacheAsyncQuestionUpdate(message, question);
    }
  }

  private cacheAsyncQuestionUpdate(message: AiMessage, question: AsyncQuestionCard): void {
    const key = getAsyncQuestionKey(question);
    const previous = this.pendingAsyncQuestionUpdates.get(key);
    if (!previous) {
      this.pendingAsyncQuestionUpdates.set(key, message);
      return;
    }
    const previousQuestion = getAsyncQuestionUpdate(previous);
    if (!previousQuestion) {
      this.pendingAsyncQuestionUpdates.set(key, message);
      return;
    }
    const merged = mergeAsyncQuestionCard(previousQuestion, question);
    if (merged === previousQuestion) return;
    this.pendingAsyncQuestionUpdates.set(key, {
      ...message,
      additionalProperties: { ...message.additionalProperties, asyncQuestion: merged },
    });
  }

  private prepareHistoryWithAsyncQuestionUpdates(messages: AiMessage[]): AiMessage[] {
    return this.applyPendingAsyncQuestionUpdates(prepareHistory(messages));
  }

  private applyPendingAsyncQuestionUpdates(messages: AiMessage[]): AiMessage[] {
    if (this.pendingAsyncQuestionUpdates.size === 0) return messages;
    const updates = [...this.pendingAsyncQuestionUpdates.values()];
    const merged = mergeStreamingMessages(messages, updates);
    for (const [key, update] of this.pendingAsyncQuestionUpdates) {
      const question = getAsyncQuestionUpdate(update);
      if (!question || hasAsyncQuestionCard(merged, question)) {
        this.pendingAsyncQuestionUpdates.delete(key);
      }
    }
    return merged;
  }

  private fail(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.patch({ error: message, isExecuting: this.session?.hasRunningTurn() ?? false });
    this.options.adapter.onError?.(error);
  }

  private async disposeSession(): Promise<void> {
    const session = this.session;
    this.session = null;
    this.configuredConversationId = null;
    if (session) await session.dispose().catch(() => undefined);
  }
}

function getAgentResultFormatsKey(
  formats: ConversationControllerOptions["agentResultFormats"],
): string {
  const byAgent = new Map(
    (formats ?? []).map((agent) => [agent.id.toLowerCase(), agent.resultFormat ?? "markdown"]),
  );
  return JSON.stringify([...byAgent].sort(([left], [right]) => left.localeCompare(right)));
}

function prepareHistory(messages: AiMessage[]): AiMessage[] {
  return prepareConversationHistory(messages).messages;
}

function getAsyncQuestionKey(question: Pick<AsyncQuestionCard, "sourceTurnId" | "cardId">): string {
  return JSON.stringify([question.sourceTurnId, question.cardId]);
}
