import { ApiError, createUuidV7 } from "@agw/api";
import {
  type ChatConversationScope,
  type ChatHttpClient,
  createUserTextMessage,
  type ExecutionHubHandlers,
  type ExecutionRuntimeConfig,
  type ExecutionSession,
  toExecutionUserInput,
} from "@agw/chat-runtime";
import {
  type ChatEventOrigin,
  getTurnFinishedStatus,
  isTurnStartMessage,
  type ExecutionMessage,
  type InteractionResponse,
  type PermissionMode,
} from "@agw/execution-core";
import { createExtensionError, type ExecutionCloseReason } from "@agw/extension-sdk";
import type { ContextService } from "./context-service";

export const MAX_SESSIONS_PER_EXTENSION = 4;

/** 会话所属的 frame 页面。The frame page that owns a session. */
export type SessionOwner = { extensionId: string; frameId: string; pageId: string };

/** `ExecutionSession` 中服务使用的部分。The part of `ExecutionSession` the service uses. */
export type ExecutionSessionLike = Pick<
  ExecutionSession,
  "configure" | "execute" | "interrupt" | "submitHumanResponse" | "setPermissionMode" | "dispose"
>;

export type ExecutionServiceOptions = {
  context: ContextService;
  /** 只发给会话所属的 frame 页面。Delivered only to the owning frame page. */
  deliver(
    owner: SessionOwner,
    event: "execution.message" | "execution.closed",
    data: unknown,
  ): void;
  /** 会话的 Project 是当前 Project 时刷新对话列表。Refreshes the conversation list for the current Project. */
  refreshConversations(projectId: string): void;
  /**
   * 创建会话并读取对话详情的通信入口。
   * The traffic entry point that creates sessions and reads conversation details.
   */
  chat: Pick<ChatHttpClient, "createExecutionSession" | "getConversation">;
};

type SessionRecord = {
  sessionId: string;
  owner: SessionOwner;
  projectId: string;
  conversationId: string;
  session: ExecutionSessionLike;
  pendingMessages: ExecutionMessage[];
  listening: boolean;
};

type PendingCreation = { sessionId: string; owner: SessionOwner; controller: AbortController };

/** 服务端对只读请求方的写入操作返回 ConversationReadOnly（4030008）。The server answers a read-only requester's writes with ConversationReadOnly (4030008). */
function isConversationReadOnly(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("HubException: 4030008:");
}

function conversationReadOnly(): Error {
  return createExtensionError(
    "ERR_CONVERSATION_READ_ONLY",
    "The conversation is read-only for this extension.",
  );
}

/** 只读的写入失败转换为 ERR_CONVERSATION_READ_ONLY。Turns a read-only write failure into ERR_CONVERSATION_READ_ONLY. */
async function mapReadOnly<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (error) {
    if (isConversationReadOnly(error)) throw conversationReadOnly();
    throw error;
  }
}

/** 对话不存在（草稿对话）时详情接口返回 404 与 ResourceNotFound（4040007）。The details endpoint answers a missing (draft) conversation with 404 and ResourceNotFound (4040007). */
function isDraftConversation(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 404 &&
    (error.body as { code?: unknown } | null)?.code === 4040007
  );
}

function isExecutionBusy(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("4090021") ||
    message.includes("already has a running task") ||
    message.includes("The previous execution is currently in progress")
  );
}

/** extension 的执行会话：每个会话一条独立的 SignalR 连接。Extension execution sessions, each with its own SignalR connection. */
export class ExecutionService {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly pending = new Set<PendingCreation>();

  public constructor(private readonly options: ExecutionServiceOptions) {
    options.context.onConnectionChanged(() =>
      this.closeWhere(() => true, "connection-changed", true),
    );
  }

  public count(predicate: (owner: SessionOwner) => boolean): number {
    return [...this.sessions.values()].filter((record) => predicate(record.owner)).length;
  }

  public async createSession(
    owner: SessionOwner,
    options: {
      projectId: string;
      conversationId?: string;
      environmentVariables?: Record<string, string>;
      permissionMode?: PermissionMode;
    },
    signal: AbortSignal,
  ): Promise<{ sessionId: string; conversationId: string; readOnly: boolean }> {
    const sessionId = crypto.randomUUID();
    const pending: PendingCreation = { sessionId, owner, controller: new AbortController() };
    const open =
      this.count((item) => item.extensionId === owner.extensionId) +
      [...this.pending].filter(
        (item) =>
          item.owner.extensionId === owner.extensionId && !this.sessions.has(item.sessionId),
      ).length;
    if (open >= MAX_SESSIONS_PER_EXTENSION) {
      throw createExtensionError(
        "ERR_TOO_MANY_SESSIONS",
        `An extension can open at most ${MAX_SESSIONS_PER_EXTENSION} execution sessions.`,
      );
    }
    const abort = () => pending.controller.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    this.pending.add(pending);

    const conversationId = options.conversationId ?? createUuidV7();
    let session: ExecutionSessionLike | null = null;
    try {
      return await this.options.context.request(async (requestSignal, identity) => {
        const scope: ChatConversationScope = {
          serverId: identity.profileId,
          projectId: options.projectId,
          conversationId,
        };
        const origin: ChatEventOrigin = { kind: "extension", extensionId: owner.extensionId };
        // 新对话不需要请求；已有对话在建立 SignalR 连接之前读取详情。
        // A new conversation needs no request; an existing one reads its details before the SignalR connection is made.
        const readOnly =
          options.conversationId !== undefined &&
          (await this.isReadOnly(scope, owner, requestSignal, origin));
        const handlers: ExecutionHubHandlers = {
          onMessage: (message) => this.receive(sessionId, message),
          onReconnectFailed: () => this.closeSession(sessionId, "connection-lost", true),
        };
        // SignalR 的 stop 等待启动结束；中止时直接关闭仍在握手的 WebSocket，使连接立即结束。
        // SignalR's stop waits for start to finish; an abort closes sockets still handshaking so the connection ends now.
        const sockets = new Set<WebSocket>();
        const TrackedWebSocket = class extends WebSocket {
          public constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols);
            sockets.add(this);
            this.addEventListener("close", () => sockets.delete(this));
          }
        };
        const runtime: ExecutionRuntimeConfig = {
          baseUrl: identity.baseUrl,
          token: identity.token,
          webSocket: TrackedWebSocket,
        };
        session = this.options.chat.createExecutionSession(scope, handlers, { runtime, origin });
        const created = session;
        this.sessions.set(sessionId, {
          sessionId,
          owner,
          projectId: options.projectId,
          conversationId,
          session: created,
          pendingMessages: [],
          listening: false,
        });
        const stop = () => {
          for (const socket of sockets)
            if (socket.readyState === WebSocket.CONNECTING) socket.close();
          void created.dispose();
        };
        requestSignal.addEventListener("abort", stop, { once: true });
        try {
          await created.configure({
            projectId: options.projectId,
            conversationId,
            environmentVariables: options.environmentVariables,
            permissionMode: options.permissionMode ?? "alwaysAsk",
          });
        } finally {
          requestSignal.removeEventListener("abort", stop);
        }
        if (requestSignal.aborted) throw requestSignal.reason;
        if (!this.sessions.has(sessionId)) {
          throw createExtensionError("ERR_SESSION_CLOSED", "The execution session is closed.");
        }
        return { sessionId, conversationId, readOnly };
      }, pending.controller.signal);
    } catch (error) {
      if (this.sessions.has(sessionId)) await this.closeSession(sessionId, "disposed", false);
      else if (session) await (session as ExecutionSessionLike).dispose();
      throw error;
    } finally {
      this.pending.delete(pending);
      signal.removeEventListener("abort", abort);
    }
  }

  public async send(
    owner: SessionOwner,
    sessionId: string,
    input: { target: { type: "agent" | "agentflow"; id: string }; text: string },
  ): Promise<{ turnId: string }> {
    const record = this.owned(owner, sessionId);
    const turnId = createUuidV7();
    try {
      await record.session.execute({
        agentId: input.target.id,
        agentType: input.target.type === "agent" ? 0 : 1,
        conversationId: record.conversationId,
        turnId,
        input: toExecutionUserInput(createUserTextMessage(input.text)),
      });
    } catch (error) {
      if (isConversationReadOnly(error)) throw conversationReadOnly();
      if (isExecutionBusy(error)) {
        throw createExtensionError(
          "ERR_EXECUTION_BUSY",
          "The previous turn of this conversation is still running.",
        );
      }
      throw error;
    }
    return { turnId };
  }

  public async interrupt(owner: SessionOwner, sessionId: string): Promise<null> {
    await mapReadOnly(this.owned(owner, sessionId).session.interrupt());
    return null;
  }

  public async respond(
    owner: SessionOwner,
    sessionId: string,
    response: InteractionResponse,
  ): Promise<null> {
    await mapReadOnly(this.owned(owner, sessionId).session.submitHumanResponse({ response }));
    return null;
  }

  public async setPermissionMode(
    owner: SessionOwner,
    sessionId: string,
    mode: PermissionMode,
  ): Promise<null> {
    await mapReadOnly(this.owned(owner, sessionId).session.setPermissionMode(mode));
    return null;
  }

  /** 首次监听时交付配置阶段积压的消息，之后继续实时交付。Starts delivery after draining the setup buffer. */
  public listen(owner: SessionOwner, sessionId: string): null {
    const record = this.owned(owner, sessionId);
    if (!record.listening) {
      record.listening = true;
      const pending = record.pendingMessages;
      record.pendingMessages = [];
      for (const message of pending) {
        this.options.deliver(record.owner, "execution.message", { sessionId, message });
      }
    }
    return null;
  }

  public async dispose(owner: SessionOwner, sessionId: string): Promise<null> {
    this.owned(owner, sessionId);
    await this.closeSession(sessionId, "disposed", true);
    return null;
  }

  /** 中止该 frame 尚未完成的 createSession。Aborts the frame's unfinished createSession calls. */
  public abortPendingCreations(frameId: string, reason: Error): void {
    for (const pending of this.pending) {
      if (pending.owner.frameId === frameId) pending.controller.abort(reason);
    }
  }

  /** 关闭 frame 拥有的会话；`notify` 为 true 时发送 `execution.closed`。Closes the frame's sessions. */
  public closeFrame(frameId: string, reason: ExecutionCloseReason, notify: boolean): Promise<void> {
    return this.closeWhere((owner) => owner.frameId === frameId, reason, notify);
  }

  /** 页面被替换：旧页面已经不存在，不发送 `execution.closed`。A replaced page no longer exists, so nothing is sent. */
  public closePage(frameId: string, pageId: string): Promise<void> {
    return this.closeWhere(
      (owner) => owner.frameId === frameId && owner.pageId === pageId,
      "frame-unloaded",
      false,
    );
  }

  public closeExtension(
    extensionId: string,
    reason: ExecutionCloseReason,
    notify: boolean,
  ): Promise<void> {
    return this.closeWhere((owner) => owner.extensionId === extensionId, reason, notify);
  }

  private owned(owner: SessionOwner, sessionId: string): SessionRecord {
    const record = this.sessions.get(sessionId);
    if (!record || record.owner.frameId !== owner.frameId || record.owner.pageId !== owner.pageId) {
      throw createExtensionError("ERR_SESSION_CLOSED", "The execution session is closed.");
    }
    return record;
  }

  private async closeWhere(
    predicate: (owner: SessionOwner) => boolean,
    reason: ExecutionCloseReason,
    notify: boolean,
  ): Promise<void> {
    const sessionIds = [...this.sessions.values()]
      .filter((record) => predicate(record.owner))
      .map((record) => record.sessionId);
    await Promise.all(sessionIds.map((sessionId) => this.closeSession(sessionId, reason, notify)));
  }

  /** 先关闭 SignalR 连接，再通知所属 frame。Closes the SignalR connection first, then notifies the owner. */
  private async closeSession(
    sessionId: string,
    reason: ExecutionCloseReason,
    notify: boolean,
  ): Promise<void> {
    const record = this.sessions.get(sessionId);
    if (!record) return;
    this.sessions.delete(sessionId);
    record.pendingMessages = [];
    await record.session.dispose();
    if (notify) this.options.deliver(record.owner, "execution.closed", { sessionId, reason });
  }

  /**
   * 已保存的对话不是开放对话、并且由其他一方创建时，会话只读；草稿对话可以写入，其他失败继续抛出。只读由服务端判定，这里只供 extension 提前显示。
   * A session is read-only when the saved conversation is not open and another party created it; a draft conversation is writable and other failures are rethrown. The server decides; this only lets the extension show it early.
   */
  private async isReadOnly(
    scope: ChatConversationScope,
    owner: SessionOwner,
    signal: AbortSignal,
    origin: ChatEventOrigin,
  ): Promise<boolean> {
    try {
      const details = await this.options.chat.getConversation(scope, signal, origin);
      return !(details.openToExtensions || details.extensionId === owner.extensionId);
    } catch (error) {
      if (isDraftConversation(error)) return false;
      throw error;
    }
  }

  private receive(sessionId: string, message: ExecutionMessage): void {
    const record = this.sessions.get(sessionId);
    if (!record) return;
    if (record.listening) {
      this.options.deliver(record.owner, "execution.message", { sessionId, message });
    } else {
      record.pendingMessages.push(message);
    }
    const currentProject = this.options.context.snapshot().project;
    if (
      currentProject?.id === record.projectId &&
      (isTurnStartMessage(message) || getTurnFinishedStatus(message) !== null)
    ) {
      this.options.refreshConversations(record.projectId);
    }
  }
}
