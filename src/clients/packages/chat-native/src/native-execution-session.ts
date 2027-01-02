import type {
  AsyncQuestionAnswerInput,
  ConversationSubscription,
  ExecutionStatusEvent,
  HumanResponseCommandInput,
} from "@agw/execution-core";
import type { AiMessage } from "@agw/api";
import type { ChatConversationScope, ChatHttpClient } from "@agw/chat-runtime/chat-http-client";
import type {
  ExecutionReconnectState,
  ExecutionSession,
} from "@agw/chat-runtime/execution-session";
import {
  buildSettingCommand,
  type AgentflowNodePermissionMode,
  type AgentMode,
  type ExecutionUserInput,
  type PermissionMode,
  type TurnFinishedStatus,
} from "@agw/execution-core";
import { getTurnFinishedStatus } from "@agw/execution-core";
import type { AgentflowCheckpointAvailability } from "@agw/chat-core";

export type NativeExecutionSetting = {
  projectId: string;
  conversationId: string;
  permissionMode: PermissionMode;
  nodePermissionModes?: AgentflowNodePermissionMode[];
};

export type NativeExecutionRequest = {
  conversationId: string;
  agentId: string;
  agentType: 0 | 1;
  turnId: string;
  input: ExecutionUserInput<AiMessage>;
};

export type NativeExecutionSessionOptions = {
  client: ChatHttpClient;
  scope: ChatConversationScope;
  onMessage(message: AiMessage): void;
  onStatus?(status: ExecutionStatusEvent): void;
  onInteractionsSynced?(result: ConversationSubscription): void;
  onClose?(error: Error): void;
  onReconnecting?(state: ExecutionReconnectState | null): void;
};

export function buildMobileSettingCommand(setting: NativeExecutionSetting) {
  return buildSettingCommand(setting);
}

type TerminalWaiter = {
  turnId: string;
  promise: Promise<void>;
  resolve(): void;
  reject(error: Error): void;
};

export class NativeExecutionSession {
  private readonly session: ExecutionSession;
  private readonly options: NativeExecutionSessionOptions;
  private terminal: TerminalWaiter | null = null;

  public constructor(options: NativeExecutionSessionOptions) {
    this.options = options;
    this.session = options.client.createExecutionSession(options.scope, {
      onMessage: (message) => this.handleMessage(message),
      onStatus: (status) => this.options.onStatus?.(status),
      onInteractionsSynced: (result) => this.options.onInteractionsSynced?.(result),
      onClose: (error) => {
        const normalized = error ?? new Error("Execution connection closed.");
        this.finishTerminal(null, normalized);
        this.options.onClose?.(normalized);
      },
      onReconnecting: (state) => this.options.onReconnecting?.(state),
      onReconnectFailed: (state) => this.options.onReconnecting?.(state),
      onReconnected: () => {
        if (!this.session.hasRunningTurn()) {
          this.finishTerminal(
            null,
            new Error(
              "Execution stopped while disconnected; its outcome is unknown. Reload conversation history.",
            ),
          );
        }
        this.options.onReconnecting?.(null);
      },
    });
  }

  public async configure(setting: NativeExecutionSetting): Promise<void> {
    await this.session.configure(setting);
  }

  public async execute(request: NativeExecutionRequest): Promise<void> {
    if (this.session.hasRunningTurn()) {
      throw new Error("This conversation already has a running task.");
    }
    const terminal = this.beginTerminal(request.turnId);
    try {
      await Promise.all([
        this.session.execute({ ...request, stream: true }).catch((error: unknown) => {
          // ACK 丢失时核心会保留本轮执行；继续等终态或恢复查询确认结束。
          if (!this.session.hasRunningTurn()) throw error;
        }),
        terminal.promise,
      ]);
    } catch (error) {
      this.finishTerminal(request.turnId, toError(error));
      throw error;
    }
  }

  public async setMode(
    agentId: string,
    mode: AgentMode,
    target?: { nodePath?: string; agentflowId?: string; agentflowRevision?: number },
  ): Promise<void> {
    await this.session.setMode(agentId, mode, target);
  }

  public async setNodePermissionMode(
    target: Pick<AgentflowNodePermissionMode, "agentflowId" | "nodePath" | "agentId">,
    permissionMode: PermissionMode | null,
  ): Promise<void> {
    await this.session.setNodePermissionMode(target, permissionMode);
  }

  public async setPermissionMode(permissionMode: PermissionMode): Promise<void> {
    await this.session.setPermissionMode(permissionMode);
  }

  public async interrupt(reason?: string): Promise<void> {
    await this.session.interrupt(reason);
  }

  public async submitHumanResponse(args: HumanResponseCommandInput): Promise<void> {
    await this.session.submitHumanResponse(args);
  }

  public async submitAsyncQuestionAnswer(
    conversationId: string,
    input: AsyncQuestionAnswerInput,
  ): Promise<void> {
    await this.session.submitAsyncQuestionAnswer(conversationId, input);
  }

  public async listAgentflowCheckpoints(
    agentflowId: string,
  ): Promise<AgentflowCheckpointAvailability[]> {
    return this.session.listAgentflowCheckpoints(agentflowId);
  }

  public async resumeCheckpoint(args: {
    checkpointOccurrenceId: string;
    agentflowId: string;
    resumeTurnId: string;
  }): Promise<void> {
    await this.session.resumeCheckpoint(args);
  }

  public async dispose(): Promise<void> {
    this.finishTerminal(null, new Error("Execution session was disposed."));
    await this.session.dispose();
  }

  public hasRunningTurn(): boolean {
    return this.session.hasRunningTurn();
  }

  private handleMessage(message: AiMessage): void {
    const status = getTurnFinishedStatus(message);
    if (status) this.finishTerminal(readTurnId(message), terminalError(status, message));
    this.options.onMessage(message);
  }

  private beginTerminal(turnId: string): TerminalWaiter {
    if (this.terminal) throw new Error("This conversation already has a running task.");
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((complete, fail) => {
      resolve = complete;
      reject = fail;
    });
    const terminal = { turnId, promise, resolve, reject };
    this.terminal = terminal;
    return terminal;
  }

  private finishTerminal(turnId: string | null, error?: Error): void {
    const terminal = this.terminal;
    if (!terminal || (turnId && terminal.turnId !== turnId)) return;
    this.terminal = null;
    if (error) terminal.reject(error);
    else terminal.resolve();
  }
}

/** 结束消息的 turnId 即发起执行时的 turnId；连接层的结束消息没有 turnId。 */
function readTurnId(message: AiMessage): string | null {
  const value = message.additionalProperties?.turnId;
  return typeof value === "string" && value.trim() ? value : null;
}

function terminalError(status: TurnFinishedStatus, message: AiMessage): Error | undefined {
  if (status !== "failed") return undefined;
  const content = message.contents[0]?.content;
  return new Error(typeof content === "string" && content.trim() ? content : "Execution failed.");
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export { NativeExecutionSession as MobileExecutionSession };
export { ManagedMobileSession } from "./managed-session";
export type {
  NativeExecutionRequest as MobileExecutionRequest,
  NativeExecutionSessionOptions as MobileExecutionSessionOptions,
  NativeExecutionSetting as MobileExecutionSetting,
};
export type { ExecutionReconnectState };

export { getExecutionReconnectProgress } from "@agw/chat-runtime/execution-session";
export { ChatHttpClient, type ChatConversationScope } from "@agw/chat-runtime/chat-http-client";
