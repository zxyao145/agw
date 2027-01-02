import type { ChatTargetOption } from "@agw/api";
import {
  buildFileCommentPrompt,
  createUserMessage,
  type ChatImageAttachment,
  type FileComment,
} from "@agw/chat-core";
import type {
  ExecutionSessionManager,
  ExecutionSessionKey,
  ManagedExecutionHandlers,
  ManagedExecutionHandle,
  ExecutionSetting,
  PermissionMode,
  SubmissionMode,
} from "@agw/chat-runtime";

export type SteerNode = { executionId: string; nodeName: string; nodePath: string };
export type MobileInput = {
  conversationId: string;
  target: ChatTargetOption;
  revision?: number;
  text: string;
  attachments: readonly ChatImageAttachment[];
  comments: readonly FileComment[];
  mode: SubmissionMode;
  node?: SteerNode;
};

export function createSubmission(input: MobileInput) {
  const { target, revision, text } = input;
  const fileComments = input.comments.map((comment) => ({ ...comment }));
  const attachments = [...input.attachments];
  return {
    target: {
      agentId: target.id,
      agentType: target.type === "agent" ? 0 : 1,
      agentflowRevision: revision,
    },
    text,
    attachments,
    fileCommentCount: fileComments.length,
    fileComments,
    createMessage(body: string, messageId: string) {
      const message = createUserMessage(buildFileCommentPrompt(body, fileComments), attachments);
      message.messageId = messageId;
      const first = message.contents[0];
      if (first)
        first.additionalProperties = {
          ...first.additionalProperties,
          targetType: target.type,
          targetId: target.id,
        };
      return message;
    },
  };
}

export class ManagedMobileSession {
  readonly handle: ManagedExecutionHandle;
  private readonly scope: ExecutionSessionKey;

  constructor(
    options: ManagedExecutionHandlers & {
      scope: ExecutionSessionKey;
      manager: ExecutionSessionManager;
    },
  ) {
    const { manager, scope, ...handlers } = options;
    this.scope = scope;
    this.handle = manager.attach(scope, handlers);
  }

  configure(setting: ExecutionSetting) {
    return this.handle.configure(setting);
  }

  setPermissionMode(mode: PermissionMode) {
    return this.handle.setPermissionMode(mode);
  }

  execute(input: MobileInput) {
    if (input.conversationId !== this.scope.conversationId)
      throw new Error("The active conversation changed.");
    return this.handle.submit(createSubmission(input), input.mode, input.node);
  }

  dispose() {
    return this.handle.dispose();
  }
}
