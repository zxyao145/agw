import { createUuidV7, getTargetValueFromMetadata, type AiMessage } from "@agw/api";
import {
  getAgentflowCheckpointMessage,
  getClaudeInitCommands,
  getPendingInteraction,
  getResolvedInteractionId,
  getSecretQuestionNames,
  liveMessageScope,
  mergeOlderHistory,
  mergeRecoveredHistory,
  prepareClaudeHistory,
  type AgentflowCheckpointAvailability,
  type ChatImageAttachment,
  type FileComment,
  type PendingInteraction,
} from "@agw/chat-core";
import type {
  ChatHttpClient,
  ExecutionSessionKey,
  ExecutionSessionManager,
  ExecutionReconnectState,
  ExecutionSubmission,
} from "@agw/chat-runtime";
import {
  createStreamingMessageBatcher,
  getAgentMode,
  getLatestAgentMode,
  getStreamingIdentity,
  getTurnFinishedStatus,
  getTurnPosition,
  isSupersededTurnMessage,
  isTurnStartMessage,
  isUserTurnMessage,
  mergeAsyncQuestionCard,
  mergeStreamingMessages,
  readAsyncQuestionCard,
  resetTurnForReplay,
  scopeMessagesByUserTurn,
  scopeStreamingMessage,
  type AgentMode,
  type AgentflowNodePermissionMode,
  type AsyncQuestionCard,
  type ExecutionStatusEvent,
  type InteractionResponse,
  type PermissionMode,
  type TurnPosition,
} from "@agw/execution-core";
import type { ConversationDetails, ConversationMessagePage } from "@agw/projects-core";
import { ManagedMobileSession } from "./native-execution-session";
import type { NativeNodeMode } from "./native-chat-provider";
import type { MobileInput } from "./managed-session";

export type TaskNotice = "completed" | "failed" | "approval" | "question";
export type InputDraft = {
  text: string;
  attachments: ChatImageAttachment[];
  comments: FileComment[];
};
export const emptyDraft = (): InputDraft => ({ text: "", attachments: [], comments: [] });

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export async function readRecent(
  client: ChatHttpClient,
  scope: ExecutionSessionKey,
  signal: AbortSignal,
) {
  const [details, page] = await Promise.all([
    client.getConversation(scope, signal),
    client.getConversationMessages(scope, { direction: "older", pageSize: 50, signal }),
  ]);
  return { details, page };
}

// 会话持有回调，切换界面不会替换它们。The conversation owns its callbacks across navigation.
export class NativeConversation {
  readonly key: ExecutionSessionKey;
  saved: boolean;
  hydrated: boolean;
  draft = emptyDraft();
  target: string | null = null;
  permission: PermissionMode = "fullAccess";
  activePermission: PermissionMode | null = null;
  permissionPending = false;
  mode: AgentMode = "execute";
  confirmedMode: AgentMode = "execute";
  nodeModes = new Map<string, NativeNodeMode>();
  nodePermissions: AgentflowNodePermissionMode[] = [];
  messages: AiMessage[] = [];
  commands: string[] = [];
  secrets: Record<string, readonly string[]> = {};
  checkpoints: AgentflowCheckpointAvailability[] = [];
  pending = new Map<string, PendingInteraction>();
  private positions = new Map<string, TurnPosition | null>();
  private responding = new Set<string>();
  private cards = new Map<string, AsyncQuestionCard>();
  private notified = new Set<string>();
  replyId: string | null = null;
  turn: string | null = null;
  executing = false;
  reconnect: ExecutionReconnectState | null = null;
  error: string | null = null;
  session?: ManagedMobileSession;
  private configuring?: Promise<void>;
  configured = false;
  private generation = 0;
  private cursor: string | null = null;
  historyTurns: ConversationMessagePage["turns"] = [];
  loadingOlder = false;
  private loadRequest?: AbortController;
  private latestRequest?: AbortController;
  private checkpointBuffer: AiMessage[] | null = null;
  private batch = createStreamingMessageBatcher<AiMessage>((incoming) => {
    if (this.checkpointBuffer)
      this.checkpointBuffer = mergeStreamingMessages(this.checkpointBuffer, incoming);
    else this.messages = mergeStreamingMessages(this.messages, incoming);
    this.change();
  });

  constructor(
    serverId: string,
    projectId: string,
    id: string | null,
    readonly manager: ExecutionSessionManager,
    private client: ChatHttpClient,
    readonly change: () => void,
    private refresh: () => void,
    private notify: (notice: TaskNotice) => void,
  ) {
    this.key = { serverId, projectId, conversationId: id ?? createUuidV7() };
    this.saved = !!id;
    this.hydrated = !id;
  }

  get waiting() {
    return (
      this.pending.size > 0 || [...this.cards.values()].some((card) => card.status === "pending")
    );
  }
  get queue() {
    return this.manager.getQueue(this.key);
  }
  get hasOlder() {
    return this.cursor !== null;
  }
  get busy() {
    return (
      this.executing ||
      !!this.configuring ||
      this.waiting ||
      !!this.reconnect ||
      this.queue.stopping ||
      this.queue.items.length > 0 ||
      this.queue.steers.length > 0
    );
  }
  get handle() {
    return this.session?.handle;
  }

  private signal(id: string, notice: TaskNotice) {
    if (this.notified.has(id)) return;
    this.notified.add(id);
    this.notify(notice);
  }

  hydrate(details: ConversationDetails, page: ConversationMessagePage) {
    const resume = details.resumeState;
    this.target ??= getTargetValueFromMetadata(resume?.targetType, resume?.targetId);
    const prepared = prepareClaudeHistory(page.items);
    this.messages = scopeMessagesByUserTurn(prepared.messages);
    this.historyTurns = page.turns ?? [];
    this.cards.clear();
    for (const message of this.messages) this.trackQuestion(message, false);
    this.commands = prepared.commands;
    this.mode = this.confirmedMode =
      resume?.agentMode === "plan" || resume?.agentMode === "execute"
        ? resume.agentMode
        : getLatestAgentMode(this.messages);
    this.cursor = page.hasMore ? page.nextCursor : null;
    this.hydrated = true;
    this.error = null;
    this.change();
  }

  async older() {
    if (!this.cursor || this.loadingOlder) return;
    const controller = new AbortController();
    this.loadRequest = controller;
    this.loadingOlder = true;
    this.error = null;
    this.change();
    try {
      const page = await this.client.getConversationMessages(this.key, {
        direction: "older",
        cursor: this.cursor,
        pageSize: 50,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const prepared = prepareClaudeHistory(page.items);
      this.messages = mergeOlderHistory(scopeMessagesByUserTurn(prepared.messages), this.messages);
      this.historyTurns = [
        ...new Map(
          [...(page.turns ?? []), ...this.historyTurns].map((t) => [t.turnId, t]),
        ).values(),
      ];
      this.cursor = page.hasMore ? page.nextCursor : null;
      this.change();
    } catch (error) {
      if (!controller.signal.aborted) this.error = errorText(error);
    } finally {
      this.loadingOlder = false;
      this.change();
    }
  }

  private trackQuestion(message: AiMessage, notify: boolean) {
    const card = readAsyncQuestionCard(message.additionalProperties?.asyncQuestion);
    if (!card) return false;
    const id = JSON.stringify([card.sourceTurnId, card.cardId]);
    const old = this.cards.get(id);
    const current = old ? mergeAsyncQuestionCard(old, card) : card;
    this.cards.set(id, current);
    if (notify && !old && current.status === "pending") this.signal("card:" + id, "question");
    return true;
  }

  private onStatus(status: ExecutionStatusEvent) {
    if (status.type === "permission-status") {
      this.activePermission = status.activePermissionMode;
      this.permission = status.nextPermissionMode ?? this.permission;
      this.permissionPending = status.permissionChangePending;
      if (status.nextNodePermissionModes) this.nodePermissions = status.nextNodePermissionModes;
    } else if (status.type === "mode-change-failed") {
      this.mode = this.confirmedMode;
      this.error = status.message ?? "Failed to change agent mode.";
    } else if (status.type === "mode-status") {
      if (status.nodePath && this.target?.startsWith("agentflow:")) {
        const existing = this.nodeModes.get(status.nodePath);
        this.nodeModes.set(status.nodePath, {
          agentflowId: this.target.slice(10),
          conversationId: this.key.conversationId,
          nodePath: status.nodePath,
          nodeName: existing?.nodeName ?? status.nodePath,
          agentId: status.agentId,
          mode: status.mode,
          pending: status.pending ?? false,
        });
      } else this.mode = this.confirmedMode = status.mode;
    }
    this.change();
  }

  private clearInteraction(id: string) {
    this.pending.delete(id);
    this.positions.delete(id);
    if (this.replyId === id) this.replyId = null;
  }

  async respond(response: InteractionResponse) {
    const id = response.interactionId;
    const request = this.pending.get(id);
    const handle = this.handle;
    if (!handle || !request || request.kind !== response.kind || this.responding.has(id))
      return false;
    this.responding.add(id);
    try {
      await handle.submitHumanResponse({ turnId: request.turnId, response });
      if (handle !== this.handle) return false;
      this.clearInteraction(id);
      this.change();
      return true;
    } catch (error) {
      if (handle === this.handle) {
        this.error = errorText(error);
        this.change();
      }
      return false;
    } finally {
      this.responding.delete(id);
    }
  }

  private receive(message: AiMessage) {
    if (isSupersededTurnMessage(message)) return;
    const mode = getAgentMode(message);
    if (mode) this.mode = this.confirmedMode = mode;
    const commands = getClaudeInitCommands(message);
    const interaction = getPendingInteraction(message);
    const resolved = getResolvedInteractionId(message);
    const finished = getTurnFinishedStatus(message);
    const scope = liveMessageScope(message, this.turn);
    if (commands !== null) this.commands = commands;
    else if (resolved) this.clearInteraction(resolved);
    else if (interaction) {
      const id = interaction.interactionId;
      this.pending.set(id, {
        ...interaction,
        streamingScopeId: interaction.streamingScopeId ?? this.turn ?? undefined,
      });
      this.positions.set(id, getTurnPosition(message));
      if (interaction.kind === "user-input" && interaction.source.callId && interaction.questions) {
        this.secrets = {
          ...this.secrets,
          [interaction.source.callId]: getSecretQuestionNames(interaction.questions),
        };
      }
      if (this.configured && !this.reconnect)
        this.signal(
          "interaction:" + scope + ":" + id,
          interaction.kind === "user-input" ? "question" : "approval",
        );
    } else if (isTurnStartMessage(message)) {
      this.batch.flush(this.generation);
      if (this.turn && this.turn !== scope) {
        this.pending.clear();
        this.positions.clear();
        this.replyId = null;
      }
      this.turn = scope;
      this.executing = true;
      this.saved = true;
      this.messages = resetTurnForReplay(this.messages, scope);
      const target = getTargetValueFromMetadata(
        message.additionalProperties?.agentType,
        message.additionalProperties?.agentId,
      );
      if (target) this.target = target;
      this.refresh();
    } else if (finished) {
      this.batch.flush(this.generation);
      if (
        this.turn &&
        message.additionalProperties?.turnId &&
        this.turn !== message.additionalProperties.turnId
      )
        return;
      if (this.turn && this.configured && !this.reconnect && finished !== "interrupted")
        this.signal("finish:" + this.turn, finished);
      this.turn = null;
      this.executing = false;
      this.pending.clear();
      this.positions.clear();
      this.replyId = null;
      this.refresh();
    } else {
      const card = this.trackQuestion(message, this.configured && !this.reconnect);
      if (
        isUserTurnMessage(message) &&
        this.messages.some((item) => item.messageId === message.messageId)
      )
        return;
      this.batch.enqueue(scopeStreamingMessage(message, scope), this.generation);
      if (!card && !mode && !getAgentflowCheckpointMessage(message)) return;
    }
    this.change();
  }

  private restore(input: ExecutionSubmission, error: string) {
    this.draft = {
      text: [input.text, this.draft.text].filter(Boolean).join("\n"),
      attachments: [...input.attachments, ...this.draft.attachments],
      comments: [...(input.fileComments ?? []), ...this.draft.comments],
    };
    this.error = error;
    this.change();
  }

  connect() {
    if (this.configuring) return this.configuring;
    if (this.configured) return Promise.resolve();
    if (!this.hydrated) throw new Error("Load the conversation first.");
    const generation = this.generation;
    const current = () => generation === this.generation;
    this.error = null;
    const session = (this.session ??= new ManagedMobileSession({
      manager: this.manager,
      scope: this.key,
      onStatus: (status) => {
        if (current()) this.onStatus(status);
      },
      onMessage: (message) => {
        if (current()) this.receive(message);
      },
      onSubmissionStarted: ({ message, item }) => {
        if (!current()) return;
        this.turn = item.turnId;
        this.executing = true;
        this.messages = [...this.messages, scopeStreamingMessage(message, item.turnId)];
        this.change();
      },
      onSubmissionReturned: ({ item, error }) => {
        if (!current()) return;
        this.messages = this.messages.filter((m) => m.messageId !== item.id);
        this.error = error.message;
        this.turn = null;
        this.executing = false;
        this.change();
      },
      onSteerRejected: (event) => {
        if (!current()) return;
        if ("input" in event)
          this.restore(
            event.input,
            "Not delivered to " + event.nodeName + ". Review before resending.",
          );
        else this.restore(event.submission, event.error.message);
      },
      onInteractionsSynced: (result) => {
        if (!current()) return;
        const running = session.handle.getStatus();
        this.executing = running === "running" || running === "waiting-approval";
        if (!this.executing) this.turn = null;
        else this.turn ??= result.activeTurnId;
        for (const id of this.pending.keys()) {
          const pos = this.positions.get(id);
          if (
            !result.pendingInteractionIds.includes(id) &&
            ((!this.executing && !result.activeTurnId) ||
              (pos &&
                pos.turnId === result.activeTurnId &&
                pos.turnSequence <= result.throughSequence))
          )
            this.clearInteraction(id);
        }
        this.change();
      },
      onReconnecting: (state) => {
        if (current()) {
          this.reconnect = state;
          this.change();
        }
      },
      onReconnectFailed: (state) => {
        if (current()) {
          this.reconnect = state;
          this.change();
        }
      },
      onReconnected: () => {
        if (current()) {
          this.reconnect = null;
          this.configured = true;
          this.error = null;
          this.refresh();
          this.change();
          if (this.saved) void this.reconcile(generation);
        }
      },
      onClose: (error) => {
        if (current()) {
          this.configured = false;
          this.error = error?.message ?? "Execution connection closed.";
          this.change();
        }
      },
      onError: (error) => {
        if (current()) {
          this.error = error.message;
          this.change();
        }
      },
    }));
    this.configuring = session
      .configure({
        ...this.key,
        permissionMode: this.permission,
        nodePermissionModes: this.nodePermissions,
      })
      .then(() => {
        if (!current()) return;
        this.configured = true;
        if (this.saved) void this.reconcile(generation);
      })
      .catch((error) => {
        if (current()) this.error = errorText(error);
        throw error;
      })
      .finally(() => {
        if (current()) {
          this.configuring = undefined;
          this.change();
        }
      });
    return this.configuring;
  }

  // 补入读取历史和订阅之间结束的轮次。Catch turns completed between history and subscription.
  private async reconcile(generation: number) {
    this.latestRequest?.abort();
    const request = (this.latestRequest = new AbortController());
    try {
      const page = await this.client.getConversationMessages(this.key, {
        direction: "older",
        pageSize: 50,
        signal: request.signal,
      });
      if (generation !== this.generation || request.signal.aborted) return;
      const saved = scopeMessagesByUserTurn(prepareClaudeHistory(page.items).messages);
      this.batch.flush(generation);
      this.messages = mergeRecentPage(this.messages, saved, this.turn);
      for (const message of saved) this.trackQuestion(message, false);
      this.historyTurns = [
        ...new Map(
          [...this.historyTurns, ...(page.turns ?? [])].map((turn) => [turn.turnId, turn]),
        ).values(),
      ];
      this.change();
    } catch (error) {
      if (generation === this.generation && !request.signal.aborted) {
        this.error = errorText(error);
        this.change();
      }
    }
  }

  async submit(input: MobileInput) {
    const generation = this.generation;
    await this.connect();
    if (generation !== this.generation || !this.session)
      throw new Error("The conversation changed.");
    this.error = null;
    return this.session.execute(input);
  }

  async resume(occurrenceId: string, agentflowId: string) {
    const index = this.messages.findLastIndex(
      (m) => getAgentflowCheckpointMessage(m)?.occurrenceId === occurrenceId,
    );
    if (index < 0 || this.busy) return;
    await this.connect();
    if (!this.handle || this.executing) return;
    this.latestRequest?.abort();
    this.loadRequest?.abort();
    this.executing = true;
    this.change();
    this.checkpointBuffer = [];
    try {
      await this.handle.resumeCheckpoint({ checkpointOccurrenceId: occurrenceId, agentflowId });
      this.batch.flush(this.generation);
      this.messages = mergeStreamingMessages(
        this.messages.slice(0, index + 1),
        this.checkpointBuffer,
      );
      const kept = new Set(this.messages.map((message) => message.additionalProperties?.turnId));
      this.historyTurns = this.historyTurns.filter((turn) => kept.has(turn.turnId));
    } catch (error) {
      this.executing = false;
      throw error;
    } finally {
      this.checkpointBuffer = null;
      this.change();
    }
  }

  release() {
    this.generation++;
    this.loadRequest?.abort();
    this.latestRequest?.abort();
    this.batch.discard();
    this.pending.clear();
    this.positions.clear();
    this.cards.clear();
    this.messages = [];
    this.historyTurns = [];
    this.secrets = {};
    this.checkpoints = [];
    this.configuring = undefined;
    this.configured = false;
    const session = this.session;
    this.session = undefined;
    if (session) void session.dispose();
  }
}

// 保留用户已向上浏览的历史。Keep older pages before the refreshed window.
export function mergeRecentPage(messages: AiMessage[], recent: AiMessage[], turn: string | null) {
  const keys = new Set(recent.map(getStreamingIdentity));
  const first = messages.findIndex((message) => keys.has(getStreamingIdentity(message)));
  if (first < 0) return mergeOlderHistory(messages, recent);
  return messages
    .slice(0, first)
    .concat(mergeRecoveredHistory(recent, messages.slice(first), new Set(turn ? [turn] : [])));
}
