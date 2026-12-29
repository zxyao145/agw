import type {
  AsyncQuestionAnswerInput,
  AgentflowNodePermissionMode,
  ConversationSubscription,
  ConversationSubscriptionRequest,
  HumanResponseCommandInput,
} from "@agw/execution-core";
import {
  HubConnection,
  HubConnectionBuilder,
  HubConnectionState,
  HttpTransportType,
  LogLevel,
  type IHttpConnectionOptions,
  type IRetryPolicy,
} from "@microsoft/signalr";

import { createUuidV7, type AiMessage } from "@agw/api";
import {
  buildAnswerAsyncQuestionCommand,
  buildExecCommand as buildCoreExecCommand,
  buildHumanResponseCommand,
  buildInterruptCommand,
  buildResumeCheckpointCommand,
  buildSetModeCommand,
  buildSetPermissionModeCommand,
  buildSettingCommand as buildCoreSettingCommand,
  buildSteerCommand,
  DEFAULT_AGENT_MODE,
  executionReconnectDelaysMs,
  executionSilentReconnectAttempts,
  getAgentMode,
  getExecutionStatus,
  getExecutionReconnectDelay,
  getLatestAgentMode,
  getMessageStreamingScopeId,
  getTurnFinishedStatus,
  getTurnPosition,
  isSupersededTurnMessage,
  isTurnStartMessage,
  isUserTurnMessage,
  parseAgentflowNodeSnapshot,
  scopeStreamingMessage,
  updateNodePermissionModes,
  type AgentMode,
  type ExecutionHubMethod,
  type ExecutionStatusEvent,
  type ExecutionUserInput as CoreExecutionUserInput,
  type PermissionMode as CorePermissionMode,
  type TurnFinishedStatus,
  type TurnPosition,
} from "@agw/execution-core";
import {
  getAgentflowCheckpointMessage,
  getPendingInteraction,
  getResolvedInteractionId,
  getSecretQuestionNames,
  type AgentflowCheckpointAvailability,
  type PendingInteraction,
} from "@agw/chat-core";

export { getAgentflowCheckpointMessage, getPendingInteraction } from "@agw/chat-core";
export type {
  AgentflowCheckpointAvailability,
  AgentflowCheckpointMarkerInfo,
  AgentflowCheckpointMessage,
  PendingInteraction,
} from "@agw/chat-core";

export type ExecutionRuntimeConfig = {
  baseUrl: string;
  token: string | null;
  withCredentials?: boolean;
  webSocket?: typeof WebSocket;
};

let executionRuntime: ExecutionRuntimeConfig = { baseUrl: "", token: null };

export { executionReconnectDelaysMs, getExecutionReconnectDelay, getTurnFinishedStatus };

/** 描述当前 SignalR 自动重连尝试。 */
export type ExecutionReconnectState = {
  /** 当前处于自动重试，或所有自动重试均已失败。 */
  status: "reconnecting" | "failed";
  /** 即将进行的重连次数，从 1 开始。 */
  retryAttempt: number;
  /** 距离本次重连尝试的等待时间。 */
  retryDelayMs: number;
};

/** 前五次重连静默；对用户仅呈现后五次的进度，内部计数保持不变。 */
export function getExecutionReconnectProgress(
  state: ExecutionReconnectState | null,
): { attempt: number; total: number } | null {
  if (
    !state ||
    (state.status === "reconnecting" && state.retryAttempt <= executionSilentReconnectAttempts)
  ) {
    return null;
  }
  const total = executionReconnectDelaysMs.length - executionSilentReconnectAttempts;
  return {
    attempt:
      state.status === "failed" ? total : state.retryAttempt - executionSilentReconnectAttempts,
    total,
  };
}

/** 判断 SignalR 是否已经完成最后一次自动重连尝试。 */
export function isExecutionReconnectExhausted(state: ExecutionReconnectState | null): boolean {
  return (
    state?.status === "reconnecting" && state.retryAttempt === executionReconnectDelaysMs.length
  );
}

export function configureExecutionRuntime(config: ExecutionRuntimeConfig): void {
  executionRuntime = config;
}

/** configureExecutionRuntime 的当前配置。The current configuration of configureExecutionRuntime. */
export function getExecutionRuntime(): ExecutionRuntimeConfig {
  return executionRuntime;
}

/** ExecutionSession 向 ChatHttpClient 报告通信。How ExecutionSession reports traffic to ChatHttpClient. */
export type ExecutionTrafficObserver = {
  /**
   * hub 调用发出前调用；返回的函数在调用结束时接收结果。
   * Called before a hub call; the returned function receives its outcome.
   */
  request(
    method: ExecutionHubMethod,
    args: readonly unknown[],
  ): (outcome: { ok: true; value: unknown } | { ok: false; error: unknown }) => void;
  /** 处理 ReceiveMessage 后调用。Called after a ReceiveMessage has been handled. */
  message(message: AiMessage): void;
};

export type ExecutionUserInput = CoreExecutionUserInput<AiMessage>;

export type PermissionMode = CorePermissionMode;
export {
  buildSetModeCommand,
  buildSetPermissionModeCommand,
  DEFAULT_AGENT_MODE,
  getAgentMode,
  getLatestAgentMode,
  isUserTurnMessage,
};
export type { AgentMode };

export type ExecutionSetting = {
  projectId: string;
  /** 连接所属的对话；草稿对话同样使用它，首次受理时服务端才保存对话。 */
  conversationId: string;
  environmentVariables?: Record<string, string> | null;
  permissionMode?: PermissionMode;
  nodePermissionModes?: AgentflowNodePermissionMode[] | null;
  resultOnly?: boolean;
};

/**
 * 服务端明确拒绝启动，或确认该 turnId 不存在；这次发送没有执行。
 * The server explicitly refused the start, or confirmed the turnId does not exist; this send did not run.
 */
export class ExecutionStartRejectedError extends Error {
  public constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ExecutionStartRejectedError";
  }
}

export type ExecutionConfigurationResult = {
  restoredDurableExecution: boolean;
};

export type ExecutionTarget = {
  agentId: string;
  agentType: number;
  agentflowRevision?: number;
};

export type ExecutionRequest = ExecutionTarget & {
  /** 客户端生成的 Project Conversation 标识。 */
  conversationId: string;
  /** 客户端生成的稳定执行标识，用于 durable 启动幂等和断线恢复。 */
  turnId?: string;
  stream?: boolean;
  input: ExecutionUserInput;
};

export type { TurnFinishedStatus };

/** 发往进行中 Turn 的 Steer；steerId 同时是 input.messageId。A Steer for the running turn; the steerId is also input.messageId. */
export type ExecutionSteerRequest = {
  conversationId: string;
  turnId: string;
  steerId: string;
  executionId?: string;
  input: ExecutionUserInput;
};

export type ExecutionHubHandlers = {
  onMessage: (message: AiMessage) => void;
  onStatus?: (status: ExecutionStatusEvent) => void;
  onTurnRestoring?: (turnId: string) => void;
  onInteractionsSynced?: (result: ConversationSubscription) => void;
  onError?: (error: Error) => void;
  onClose?: (error?: Error) => void;
  /** SignalR 进入重连，或准备下一次重试时触发。 */
  onReconnecting?: (state: ExecutionReconnectState) => void;
  /** SignalR 已耗尽自动重试，或手动重试仍然失败时触发。 */
  onReconnectFailed?: (state: ExecutionReconnectState) => void;
  /** SignalR 重连并恢复服务端执行上下文后触发。 */
  onReconnected?: () => void;
};

/** 构建固定使用 WebSocket 的 SignalR 连接参数，并按当前运行环境附加 Bearer Token。 */
export function buildExecutionHubOptions(
  runtime: ExecutionRuntimeConfig = executionRuntime,
  getReconnectState?: () => ExecutionReconnectState | null,
) {
  const baseUrl = runtime.baseUrl.replace(/\/+$/u, "");
  const options: IHttpConnectionOptions & { WebSocket?: typeof WebSocket } = {
    transport: HttpTransportType.WebSockets,
    skipNegotiation: true,
    withCredentials: runtime.withCredentials ?? !baseUrl,
    ...(runtime.token ? { accessTokenFactory: async () => runtime.token! } : {}),
    ...(runtime.webSocket ? { WebSocket: runtime.webSocket } : {}),
  };
  const Socket =
    runtime.webSocket ?? (typeof window === "undefined" ? undefined : window.WebSocket);
  if (Socket && getReconnectState) {
    const currentState = getReconnectState;
    // SignalR 在握手结束后才安排下一次重试。仅限制前两次重连的建连时间。
    // SignalR waits for the upgrade before retrying. Bound only the first two reconnect handshakes.
    options.WebSocket = class extends Socket {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args);
        const state = currentState();
        if (state?.status !== "reconnecting" || state.retryAttempt > 2) return;

        const timeout = setTimeout(() => {
          if (this.readyState === this.CONNECTING) this.close();
        }, 1_000);
        const clear = () => {
          clearTimeout(timeout);
          this.removeEventListener("open", clear);
          this.removeEventListener("close", clear);
        };
        this.addEventListener("open", clear);
        this.addEventListener("close", clear);
      }
    };
  }
  return {
    url: `${baseUrl}/api/hubs/exec`,
    options,
  };
}

export function buildSettingCommand(setting: ExecutionSetting) {
  return buildCoreSettingCommand(setting);
}

export function buildExecCommand(request: ExecutionRequest) {
  return buildCoreExecCommand(request);
}

/** 读取服务端持久化的作用域；委托给 platform-neutral 的 execution-core，保持单一来源。 */
export { getMessageStreamingScopeId };

const executionInterruptTimeoutMs = 3_000;

/** 服务端以 AgwException 拒绝的命令在 SignalR 错误中带有 HubException 标记。 */
export function isServerRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("HubException:");
}

/**
 * 读取 HubException 消息中的七位错误码；不是服务端拒绝时返回 null。
 * Reads the seven-digit code from a HubException message; returns null when the error is not a server rejection.
 */
export function getHubErrorCode(error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error);
  return /HubException: (\d{7})\b/u.exec(message)?.[1] ?? null;
}

/**
 * 等待 interrupt 与对应的 Turn 结束，并在超时后拒绝。
 * Waits for the interrupt and corresponding turn finish, rejecting after the timeout.
 */
export async function waitForExecutionTerminal(
  interrupt: Promise<void>,
  turnFinished: Promise<void>,
  timeoutMs = executionInterruptTimeoutMs,
): Promise<void> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(
      () => reject(new Error("Timed out waiting for execution to stop.")),
      timeoutMs,
    );
  });

  try {
    await Promise.race([interrupt.then(() => turnFinished), timeout]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

export class ExecutionSession {
  private readonly connection: HubConnection;
  private handlers: ExecutionHubHandlers;
  private disposed = false;
  private hasActiveTurn = false;
  private lifecycleRevision = 0;
  /** 当前用户轮次的稳定渲染作用域，确保实时 Tool Call/Result 可跨 UI 重附着配对。 */
  private activeStreamingScopeId: string | null = null;
  private readonly turnFinishedWaiters = new Set<() => void>();
  private readonly interactionRequests = new Map<string, PendingInteraction>();
  private readonly seenInteractionIds = new Set<string>();
  /** 重连后必须先恢复的服务端执行设置。 */
  private setting: ExecutionSetting | null = null;
  private activeTurnId: string | null = null;
  /** 当前 Turn 最后连续处理成功的位置。The last consecutively processed position of the current turn. */
  private streamCursor: string | null = null;
  /**
   * 正在处理或处理失败、尚未确认的 Turn 位置；存在时只重新处理这个位置的消息。
   * The turn position being processed, or failed and not confirmed; while it exists only that position is processed again.
   */
  private pendingPosition: TurnPosition | null = null;
  private readonly observer: ExecutionTrafficObserver | null;
  private readonly extensionId: string | null;
  private startAttemptTurnId: string | null = null;
  private startAttemptFinished = false;
  /** 当前自动重连状态，用于通知 UI 每一次重试计划。 */
  private reconnectState: ExecutionReconnectState | null = null;
  /** 初始化和 checkpoint 查询共享同一次连接建立。 */
  private connectionStart: Promise<void> | null = null;
  /** 标记 SignalR 已进入自动重连生命周期。 */
  private reconnecting = false;
  /** 当前自动重连等待的截止时间，用于避免重复执行已经开始的尝试。 */
  private automaticReconnectDeadlineMs: number | null = null;
  /** 标记手动重试已接管 SignalR 的当前自动重连轮次。 */
  private manualReconnectActive = false;
  /** 当前手动接管的重连任务，重复点击只会跳过下一段等待。 */
  private manualReconnectPromise: Promise<void> | null = null;
  /** 允许手动 Retry 提前结束当前重连等待。 */
  private resumeReconnectDelay: (() => void) | null = null;
  /** 让业务命令等待重连和执行上下文恢复完成。 */
  private reconnectCompletion: {
    promise: Promise<Error | null>;
    resolve: (error: Error | null) => void;
  } | null = null;

  /**
   * @param extensionId 会话代表的 Desktop extension；每个 SettingCommand 都带上它，宿主的会话为 null。
   * The Desktop extension the session represents; every SettingCommand carries it, and host sessions pass null.
   */
  public constructor(
    handlers: ExecutionHubHandlers,
    runtime: ExecutionRuntimeConfig = executionRuntime,
    observer: ExecutionTrafficObserver | null = null,
    extensionId: string | null = null,
  ) {
    this.handlers = handlers;
    this.observer = observer;
    this.extensionId = extensionId;
    const hub = buildExecutionHubOptions(runtime, () => this.reconnectState);
    const reconnectPolicy: IRetryPolicy = {
      nextRetryDelayInMilliseconds: (context) => {
        const retryDelayMs = getExecutionReconnectDelay(context.previousRetryCount);
        this.automaticReconnectDeadlineMs =
          retryDelayMs === null ? null : Date.now() + retryDelayMs;
        if (retryDelayMs !== null) {
          this.updateReconnectState({
            status: "reconnecting",
            retryAttempt: context.previousRetryCount + 1,
            retryDelayMs,
          });
        }
        return retryDelayMs;
      },
    };
    this.connection = new HubConnectionBuilder()
      .withUrl(hub.url, hub.options)
      .configureLogging(LogLevel.Warning)
      .withAutomaticReconnect(reconnectPolicy)
      .build();

    this.connection.on("ReceiveMessage", (message: AiMessage) => this.receiveMessage(message));
    this.connection.onreconnecting(() => {
      this.reconnecting = true;
      this.beginReconnect();
      this.updateReconnectState(
        this.reconnectState ?? {
          status: "reconnecting",
          retryAttempt: 1,
          retryDelayMs: 0,
        },
      );
    });
    this.connection.onclose((error) => {
      if (this.manualReconnectActive) return;

      this.automaticReconnectDeadlineMs = null;
      const reconnectExhausted =
        this.reconnecting && isExecutionReconnectExhausted(this.reconnectState);
      this.reconnecting = false;

      if (reconnectExhausted && !this.disposed) {
        this.failReconnect(new Error("Execution connection retries exhausted."));
        return;
      }

      if (!this.disposed && this.hasRunningTurn()) {
        this.failReconnect(error ?? new Error("Execution connection closed."));
        return;
      }
      this.reconnectState = null;
      this.finishReconnect(error ?? new Error("Execution connection closed."));
      if (!this.disposed) this.handlers.onClose?.(error);
    });
    this.connection.onreconnected(() => {
      void this.completeReconnectAfterRestore();
    });
  }

  public setHandlers(handlers: ExecutionHubHandlers): void {
    this.handlers = handlers;
  }

  public async configure(setting: ExecutionSetting): Promise<ExecutionConfigurationResult> {
    this.setting = setting;
    try {
      await this.ensureConnected();
      await this.dispatch(this.createSettingCommand(setting));
      await this.subscribeConversation();
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.failReconnect(normalized);
      throw normalized;
    }

    return { restoredDurableExecution: this.hasRunningTurn() };
  }

  public hasRunningTurn(): boolean {
    return this.hasActiveTurn || this.activeTurnId !== null;
  }

  public async execute(request: ExecutionRequest): Promise<void> {
    if (this.hasRunningTurn()) throw new Error("This conversation already has a running task.");
    const turnId = request.turnId ?? globalThis.crypto.randomUUID();
    this.startAttemptTurnId = turnId;
    this.startAttemptFinished = false;
    this.activeTurnId = turnId;
    this.activeStreamingScopeId = turnId;
    this.streamCursor = null;
    this.pendingPosition = null;
    this.hasActiveTurn = true;
    try {
      await this.ensureConnected();
      await this.dispatch(buildExecCommand({ ...request, turnId }));
    } catch (error) {
      try {
        if (await this.reconcileStartFailure(turnId, error)) return;
        throw error;
      } finally {
        this.startAttemptTurnId = null;
      }
    }
    this.startAttemptTurnId = null;
  }

  /**
   * 把输入送入进行中的 Turn；成功只表示服务端已受理，不表示已送达。Hub 拒绝时抛出带七位错误码的 HubException。
   * Sends input into the running turn; success only means the server accepted it, not that it was delivered. A Hub rejection throws a HubException carrying the seven-digit code.
   */
  public async steer(request: ExecutionSteerRequest): Promise<void> {
    await this.dispatch(buildSteerCommand(request));
  }

  public async listAgentflowCheckpoints(
    agentflowId: string,
  ): Promise<AgentflowCheckpointAvailability[]> {
    try {
      await this.ensureConnected();
      return await this.invoke<AgentflowCheckpointAvailability[]>(
        "GetAgentflowCheckpoints",
        agentflowId,
      );
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.handlers.onError?.(normalized);
      throw normalized;
    }
  }

  public async resumeCheckpoint(args: {
    checkpointOccurrenceId: string;
    agentflowId: string;
    resumeTurnId?: string;
  }): Promise<string> {
    if (this.hasRunningTurn()) throw new Error("This conversation already has a running task.");
    const resumeTurnId = args.resumeTurnId ?? globalThis.crypto.randomUUID();
    this.startAttemptTurnId = resumeTurnId;
    this.startAttemptFinished = false;
    this.activeTurnId = resumeTurnId;
    this.streamCursor = null;
    this.pendingPosition = null;
    this.hasActiveTurn = true;

    try {
      await this.ensureConnected();
      await this.dispatch(
        buildResumeCheckpointCommand({
          checkpointOccurrenceId: args.checkpointOccurrenceId,
          resumeTurnId,
          agentflowId: args.agentflowId,
        }),
      );
      this.startAttemptTurnId = null;
      return resumeTurnId;
    } catch (error) {
      try {
        if (await this.reconcileStartFailure(resumeTurnId, error)) return resumeTurnId;
        throw error;
      } finally {
        this.startAttemptTurnId = null;
      }
    }
  }

  public async setMode(
    agentId: string,
    mode: AgentMode,
    target?: { nodePath?: string; agentflowId?: string; agentflowRevision?: number },
  ): Promise<void> {
    await this.dispatch(buildSetModeCommand(agentId, mode, target));
  }

  public async setPermissionMode(permissionMode: PermissionMode): Promise<void> {
    const previousSetting = this.setting;
    if (previousSetting) this.setting = { ...previousSetting, permissionMode };
    try {
      await this.dispatch(buildSetPermissionModeCommand(permissionMode));
    } catch (error) {
      this.setting = previousSetting;
      throw error;
    }
  }

  public async setNodePermissionMode(
    target: Pick<AgentflowNodePermissionMode, "agentflowId" | "nodePath" | "agentId">,
    permissionMode: PermissionMode | null,
  ): Promise<void> {
    const previousSetting = this.setting;
    if (previousSetting) {
      this.setting = {
        ...previousSetting,
        nodePermissionModes: updateNodePermissionModes(
          previousSetting.nodePermissionModes,
          target,
          permissionMode,
        ),
      };
    }
    try {
      await this.dispatch(buildSetPermissionModeCommand(permissionMode, target));
    } catch (error) {
      this.setting = previousSetting;
      throw error;
    }
  }

  public async interrupt(reason?: string): Promise<void> {
    await this.dispatch(buildInterruptCommand(this.activeTurnId ?? undefined, reason));
  }

  public async interruptAndWait(reason?: string): Promise<void> {
    if (!this.hasRunningTurn()) {
      await this.interrupt(reason);
      return;
    }

    let resolveTurnFinished!: () => void;
    const turnFinished = new Promise<void>((resolve) => {
      resolveTurnFinished = resolve;
      this.turnFinishedWaiters.add(resolve);
    });

    try {
      await waitForExecutionTerminal(this.interrupt(reason), turnFinished);
    } finally {
      this.turnFinishedWaiters.delete(resolveTurnFinished);
    }
  }

  public async submitHumanResponse(args: HumanResponseCommandInput): Promise<void> {
    const command = buildHumanResponseCommand({
      turnId: args.turnId ?? this.activeTurnId ?? undefined,
      response: args.response,
    });
    const interaction = this.interactionRequests.get(args.response.interactionId);
    const observerCommand = redactHumanResponseCommand(command, interaction);
    await this.dispatch(command, observerCommand);
    this.interactionRequests.delete(args.response.interactionId);
  }

  public async submitAsyncQuestionAnswer(
    conversationId: string,
    input: AsyncQuestionAnswerInput,
  ): Promise<void> {
    await this.dispatch(
      buildAnswerAsyncQuestionCommand({
        ...input,
        conversationId,
        requestId: createUuidV7(),
      }),
    );
  }

  /** 立即执行当前重连次数；失败后继续等待下一次，耗尽后可重新开始一轮。 */
  public retryConnection(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("Execution connection is disposed"));

    if (this.manualReconnectPromise) {
      this.skipManualReconnectDelay();
      return this.manualReconnectPromise;
    }

    const state = this.reconnectState;
    if (!state) return Promise.resolve();
    if (
      state.status === "reconnecting" &&
      (state.retryDelayMs === 0 ||
        this.automaticReconnectDeadlineMs === null ||
        Date.now() >= this.automaticReconnectDeadlineMs)
    ) {
      return Promise.resolve();
    }

    const retryAttempt = state.status === "failed" ? 1 : state.retryAttempt;
    const cancelAutomaticReconnect = state.status === "reconnecting";
    const manualReconnectPromise = this.runManualReconnect(retryAttempt, cancelAutomaticReconnect);
    this.manualReconnectPromise = manualReconnectPromise;
    const clearManualReconnectPromise = () => {
      if (this.manualReconnectPromise === manualReconnectPromise) {
        this.manualReconnectPromise = null;
      }
    };
    void manualReconnectPromise.then(clearManualReconnectPromise, clearManualReconnectPromise);
    return manualReconnectPromise;
  }

  public async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.automaticReconnectDeadlineMs = null;
    this.resumeReconnectDelay?.();
    this.finishReconnect(new Error("Execution connection is disposed"));
    if (this.connection.state !== HubConnectionState.Disconnected) {
      await this.connection.stop();
    }
  }

  private async dispatch(command: unknown, observerCommand: unknown = command): Promise<void> {
    try {
      await this.ensureConnected();
      await this.invokeWithObserverArgs("DispatchCommand", [command], [observerCommand]);
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.handlers.onError?.(normalized);
      throw normalized;
    }
  }

  /**
   * 调用 hub 方法，并在发出前、结束后报告给观察者；观察者抛出的异常让这次调用失败。
   * Invokes a hub method, reporting it to the observer before sending and after it ends; an exception the observer throws fails the call.
   */
  private async invoke<T>(method: ExecutionHubMethod, ...args: unknown[]): Promise<T> {
    return this.invokeWithObserverArgs(method, args, args);
  }

  private async invokeWithObserverArgs<T>(
    method: ExecutionHubMethod,
    args: readonly unknown[],
    observerArgs: readonly unknown[],
  ): Promise<T> {
    const complete = this.observer?.request(method, observerArgs);
    let value: T;
    try {
      value = await this.connection.invoke<T>(method, ...args);
    } catch (error) {
      complete?.({ ok: false, error });
      throw error;
    }
    complete?.({ ok: true, value });
    return value;
  }

  private async ensureConnected(): Promise<void> {
    if (this.disposed) throw new Error("Execution connection is disposed");
    if (this.reconnectCompletion) {
      await this.waitForReconnect();
      return;
    }
    if (this.connection.state === HubConnectionState.Connected) return;
    if (this.connectionStart) {
      await this.connectionStart;
      return;
    }
    if (this.connection.state === HubConnectionState.Reconnecting) {
      this.beginReconnect();
      await this.waitForReconnect();
      return;
    }
    if (this.connection.state !== HubConnectionState.Disconnected) {
      throw new Error(`Execution connection is ${this.connection.state}`);
    }
    const start = this.connection.start();
    this.connectionStart = start;
    try {
      await start;
    } finally {
      if (this.connectionStart === start) this.connectionStart = null;
    }
  }

  /** 创建一个可被业务命令等待的重连完成信号。 */
  private beginReconnect(): void {
    if (this.reconnectCompletion) return;
    let resolve!: (error: Error | null) => void;
    const promise = new Promise<Error | null>((complete) => {
      resolve = complete;
    });
    this.reconnectCompletion = { promise, resolve };
  }

  /** 完成当前重连等待，并把恢复错误传递给等待中的业务命令。 */
  private finishReconnect(error: Error | null): void {
    const completion = this.reconnectCompletion;
    this.reconnectCompletion = null;
    completion?.resolve(error);
  }

  /** 等待 SignalR 重连及服务端执行上下文恢复完成。 */
  private async waitForReconnect(): Promise<void> {
    const completion = this.reconnectCompletion;
    if (!completion) return;
    const error = await completion.promise;
    if (error) throw error;
    if (this.connection.state !== HubConnectionState.Connected) {
      throw new Error(`Execution connection is ${this.connection.state}`);
    }
  }

  /** 更新重试计划，并在重连期间同步给当前 UI。 */
  private updateReconnectState(state: ExecutionReconnectState): void {
    this.reconnectState = state;
    if (this.reconnecting && !this.disposed) this.handlers.onReconnecting?.(state);
  }

  /** 接管当前自动重连，并从当前次数开始执行可跳过等待的剩余计划。 */
  private async runManualReconnect(
    initialRetryAttempt: number,
    cancelAutomaticReconnect: boolean,
  ): Promise<void> {
    this.manualReconnectActive = true;
    this.automaticReconnectDeadlineMs = null;
    this.reconnecting = true;
    this.beginReconnect();
    this.updateReconnectState({
      status: "reconnecting",
      retryAttempt: initialRetryAttempt,
      retryDelayMs: 0,
    });

    let retryAttempt = initialRetryAttempt;
    let retryError = new Error("Execution connection retry failed.");

    try {
      if (cancelAutomaticReconnect) {
        await this.connection.stop();
      }

      while (!this.disposed && retryAttempt <= executionReconnectDelaysMs.length) {
        if (retryAttempt > initialRetryAttempt) {
          const retryDelayMs = getExecutionReconnectDelay(retryAttempt - 1);
          if (retryDelayMs === null) break;
          this.updateReconnectState({ status: "reconnecting", retryAttempt, retryDelayMs });
          await this.waitForManualReconnectDelay(retryDelayMs);
          if (this.disposed) return;
          this.updateReconnectState({ status: "reconnecting", retryAttempt, retryDelayMs: 0 });
        }

        try {
          if (this.connection.state === HubConnectionState.Disconnected) {
            await this.connection.start();
          } else if (this.connection.state !== HubConnectionState.Connected) {
            throw new Error(`Execution connection is ${this.connection.state}`);
          }
          await this.restoreAfterReconnect();
          this.finishReconnectSuccessfully();
          return;
        } catch (error) {
          retryError = error instanceof Error ? error : new Error(String(error));
          if (this.disposed) return;
          if (this.connection.state !== HubConnectionState.Disconnected) {
            await this.connection.stop();
          }
          retryAttempt += 1;
        }
      }

      if (!this.disposed) this.failReconnect(retryError);
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      if (!this.disposed) this.failReconnect(normalized);
    } finally {
      this.resumeReconnectDelay = null;
      this.manualReconnectActive = false;
    }
  }

  /** 等待下一次重连；Retry 可解析此 Promise 来立即消费该次尝试。 */
  private async waitForManualReconnectDelay(retryDelayMs: number): Promise<void> {
    await new Promise<void>((resolve) => {
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const resume = () => {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        if (this.resumeReconnectDelay === resume) this.resumeReconnectDelay = null;
        resolve();
      };
      this.resumeReconnectDelay = resume;
      timeoutId = setTimeout(resume, retryDelayMs);
    });
  }

  /** 跳过手动接管后的当前等待，并同步 UI 为立即尝试。 */
  private skipManualReconnectDelay(): void {
    const state = this.reconnectState;
    if (!this.resumeReconnectDelay || state?.status !== "reconnecting") return;
    this.updateReconnectState({ ...state, retryDelayMs: 0 });
    this.resumeReconnectDelay();
  }

  /** 重连成功后先恢复设置和 durable 订阅，再解除 Chat 阻塞。 */
  private async completeReconnectAfterRestore(): Promise<void> {
    try {
      await this.restoreAfterReconnect();
      this.finishReconnectSuccessfully();
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      if (!this.disposed) this.failReconnect(normalized);
    }
  }

  /** 清理重连状态，并在 execution 上下文恢复后解除 Chat 阻塞。 */
  private finishReconnectSuccessfully(): void {
    this.reconnecting = false;
    this.automaticReconnectDeadlineMs = null;
    this.reconnectState = null;
    this.finishReconnect(null);
    if (!this.disposed) this.handlers.onReconnected?.();
  }

  /** 保留可手动重试的失败状态，并结束当前重连等待。 */
  private failReconnect(error: Error): void {
    this.reconnecting = false;
    this.automaticReconnectDeadlineMs = null;
    const failedState: ExecutionReconnectState = {
      status: "failed",
      retryAttempt: executionReconnectDelaysMs.length,
      retryDelayMs: 0,
    };
    this.reconnectState = failedState;
    this.finishReconnect(error);
    if (!this.disposed) this.handlers.onReconnectFailed?.(failedState);
  }

  /** 重连后恢复设置并订阅当前对话。Restores settings and subscribes to the conversation after reconnecting. */
  private async restoreAfterReconnect(): Promise<void> {
    if (this.disposed || !this.setting) return;
    await this.invoke("DispatchCommand", this.createSettingCommand(this.setting));
    await this.subscribeConversation();
  }

  /**
   * 启动命令失败后确认结果：活动或已结束的 Turn 表示服务端已受理；其他结果表示未启动，探测失败时保留状态。
   * Confirms a failed start command: an active or finished turn means the server accepted it; other results mean it did not start, while a failed probe preserves state.
   */
  private async reconcileStartFailure(turnId: string, error: unknown): Promise<boolean> {
    if (isServerRejection(error)) {
      if (this.activeTurnId === turnId) this.finishActiveTurn();
      throw new ExecutionStartRejectedError(error);
    }
    if (this.connection.state !== HubConnectionState.Connected) return false;
    try {
      await this.subscribeConversation();
    } catch {
      return false;
    }
    if (this.activeTurnId === turnId) return true;
    if (this.startAttemptFinished) return true;
    throw new ExecutionStartRejectedError(error);
  }

  /**
   * 本会话的 SettingCommand：extension 的会话带上它的身份，宿主的会话从不带；设置中多传的 extensionId 被覆盖。
   * This session's SettingCommand: an extension session carries its identity and a host session never does; an extensionId passed in the settings is overridden.
   */
  private createSettingCommand(setting: ExecutionSetting) {
    return buildCoreSettingCommand({ ...setting, extensionId: this.extensionId ?? undefined });
  }

  private async subscribeConversation(): Promise<ConversationSubscription> {
    const lifecycleRevision = this.lifecycleRevision;
    const turnId = this.activeTurnId;
    const cursor = this.streamCursor;
    if (turnId !== null && cursor !== null) {
      this.activeStreamingScopeId = turnId;
      this.handlers.onTurnRestoring?.(turnId);
      await this.restoreAgentflowNodeStatuses(turnId);
    }

    const request: ConversationSubscriptionRequest = {
      resume:
        this.activeTurnId === null
          ? null
          : { turnId: this.activeTurnId, cursor: this.streamCursor },
    };
    const result = await this.invoke<ConversationSubscription>("SubscribeConversation", request);
    if (this.disposed) return result;
    const lifecycleChanged = lifecycleRevision !== this.lifecycleRevision;
    if (!lifecycleChanged) this.applySubscriptionResult(result);
    const pendingInteractionIds = new Set(result.pendingInteractionIds);
    for (const interactionId of this.interactionRequests.keys()) {
      if (!pendingInteractionIds.has(interactionId)) this.interactionRequests.delete(interactionId);
    }
    this.handlers.onInteractionsSynced?.(result);
    return result;
  }

  private applySubscriptionResult(result: ConversationSubscription): void {
    if (result.activeTurnId !== null) {
      if (this.activeTurnId !== result.activeTurnId) {
        this.activeTurnId = result.activeTurnId;
        this.streamCursor = null;
        this.pendingPosition = null;
        this.activeStreamingScopeId = result.activeTurnId;
      }
      this.hasActiveTurn = true;
      return;
    }

    if (this.activeTurnId !== null || this.hasActiveTurn) this.finishActiveTurn();
  }

  private async restoreAgentflowNodeStatuses(turnId: string): Promise<void> {
    const setting = this.setting;
    if (!setting) return;
    const revision = this.lifecycleRevision;
    const result = await this.invoke<unknown>(
      "GetAgentflowNodeStatuses",
      setting.projectId,
      setting.conversationId,
      turnId,
    );
    if (result === null || revision !== this.lifecycleRevision) return;
    const snapshot = parseAgentflowNodeSnapshot(result);
    if (snapshot.turnId !== turnId) return;
    this.handlers.onStatus?.(snapshot);
  }

  private receiveMessage(message: AiMessage): void {
    const position = getTurnPosition(message);
    const superseded = isSupersededTurnMessage(message);
    const interaction = getPendingInteraction(message);
    const interactionId = interaction?.interactionId;
    const interactionSeen =
      interactionId !== undefined && this.seenInteractionIds.has(interactionId);
    let trackedPosition = superseded ? null : position;
    if (trackedPosition) {
      if (
        trackedPosition.turnId === this.activeTurnId &&
        this.streamCursor !== null &&
        trackedPosition.turnSequence <= Number(this.streamCursor)
      ) {
        if (!interaction || interactionSeen) return;
        trackedPosition = null;
      }
      if (
        trackedPosition &&
        this.pendingPosition &&
        !isSamePosition(this.pendingPosition, trackedPosition)
      ) {
        return;
      }
      if (trackedPosition) this.beginPosition(trackedPosition);
    }
    if (interactionSeen) {
      if (trackedPosition) {
        this.pendingPosition = null;
        this.confirmPosition(trackedPosition);
      }
      return;
    }
    const scopedMessage = this.scopeIncomingMessage(message);
    const resolved = getResolvedInteractionId(message);
    if (resolved) {
      this.interactionRequests.delete(resolved);
      this.seenInteractionIds.add(resolved);
    }
    const finished = getTurnFinishedStatus(scopedMessage) !== null;
    if (!superseded && isTurnStartMessage(scopedMessage)) {
      this.lifecycleRevision++;
      const turnId = trackedPosition?.turnId ?? message.additionalProperties?.turnId;
      if (typeof turnId === "string" && turnId.length > 0) this.activeTurnId = turnId;
      this.hasActiveTurn = true;
    }

    if (!this.disposed && interaction) {
      this.interactionRequests.set(interaction.interactionId, {
        ...interaction,
        streamingScopeId: interaction.streamingScopeId ?? this.activeStreamingScopeId ?? undefined,
      });
    }
    if (!this.disposed) {
      const status = getExecutionStatus(scopedMessage);
      if (status) this.handlers.onStatus?.(status);
      else this.handlers.onMessage(scopedMessage);
      this.observer?.message(message);
    }
    if (!this.disposed && interactionId) this.seenInteractionIds.add(interactionId);
    if (trackedPosition) {
      this.pendingPosition = null;
      this.confirmPosition(trackedPosition);
    }
    if (!superseded && finished && this.pendingPosition === null) {
      this.lifecycleRevision++;
      const turnId =
        trackedPosition?.turnId ?? message.additionalProperties?.turnId ?? this.activeTurnId;
      if (typeof turnId === "string" && turnId.length > 0 && turnId === this.startAttemptTurnId) {
        this.startAttemptFinished = true;
      }
      this.finishActiveTurn();
    }
  }

  /** 切换到消息所属的 Turn，并记录待确认位置。Switches to the message's turn and records its position for confirmation. */
  private beginPosition(position: TurnPosition): void {
    if (this.activeTurnId !== position.turnId) {
      this.activeTurnId = position.turnId;
      this.streamCursor = null;
      this.pendingPosition = null;
      this.activeStreamingScopeId = null;
    }
    this.hasActiveTurn = true;
    this.pendingPosition = position;
  }

  /** 处理函数与观察者都成功返回后推进内存 cursor。Advances the in-memory cursor after handlers and observer return successfully. */
  private confirmPosition(position: TurnPosition): void {
    const confirmed = this.streamCursor === null ? 0 : Number(this.streamCursor);
    if (position.turnSequence > confirmed) this.streamCursor = String(position.turnSequence);
  }

  private scopeIncomingMessage(message: AiMessage): AiMessage {
    const explicitScopeId = getMessageStreamingScopeId(message);
    const scopeId = explicitScopeId ?? this.activeStreamingScopeId ?? message.messageId;
    if (!isSupersededTurnMessage(message) && (explicitScopeId || isTurnStartMessage(message))) {
      this.activeStreamingScopeId = scopeId;
    }
    return scopeStreamingMessage(message, scopeId);
  }

  private finishActiveTurn(): void {
    this.hasActiveTurn = false;
    this.activeTurnId = null;
    this.activeStreamingScopeId = null;
    this.streamCursor = null;
    this.pendingPosition = null;
    this.interactionRequests.clear();
    this.seenInteractionIds.clear();
    for (const resolve of this.turnFinishedWaiters) {
      resolve();
    }
    this.turnFinishedWaiters.clear();
  }
}

function redactHumanResponseCommand(
  command: ReturnType<typeof buildHumanResponseCommand>,
  request: PendingInteraction | undefined,
): ReturnType<typeof buildHumanResponseCommand> {
  const response = command.response;
  if (response.kind !== "user-input") return command;
  if (!request) {
    return { ...command, response: { ...response, responseData: "******" } };
  }
  if (request.kind !== "user-input" || request.inputKind !== "questions") return command;
  if (!request.questions) {
    return { ...command, response: { ...response, responseData: "******" } };
  }
  const secretQuestions = getSecretQuestionNames(request.questions);
  if (secretQuestions.length === 0) return command;
  if (!isRecord(response.responseData) || !isRecord(response.responseData.answers)) {
    return { ...command, response: { ...response, responseData: "******" } };
  }

  const answers = { ...response.responseData.answers };
  const responseData: Record<string, unknown> = { ...response.responseData, answers };
  for (const question of secretQuestions) {
    if (Object.hasOwn(answers, question)) answers[question] = "******";
  }
  if (Object.hasOwn(responseData, "annotations")) {
    if (!isRecord(responseData.annotations)) {
      return { ...command, response: { ...response, responseData: "******" } };
    }
    const annotations = { ...responseData.annotations };
    for (const question of secretQuestions) {
      if (!Object.hasOwn(annotations, question)) continue;
      const annotation = annotations[question];
      if (!isRecord(annotation)) {
        annotations[question] = "******";
        continue;
      }
      annotations[question] = {
        ...annotation,
        ...(Object.hasOwn(annotation, "notes") ? { notes: "******" } : {}),
        ...(Object.hasOwn(annotation, "preview") ? { preview: "******" } : {}),
      };
    }
    responseData.annotations = annotations;
  }
  return { ...command, response: { ...response, responseData } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSamePosition(left: TurnPosition, right: TurnPosition): boolean {
  return left.turnId === right.turnId && left.turnSequence === right.turnSequence;
}

export { ExecutionSession as ExecutionHubClient };

export type {
  AnswerAsyncQuestionCommandInput,
  AsyncQuestionAnswerInput,
  AsyncQuestionCard,
  AsyncQuestionQuestion,
  AsyncQuestionStatus,
  InteractionResponse,
  ApprovalScope,
  HumanResponseCommandInput,
} from "@agw/execution-core";
