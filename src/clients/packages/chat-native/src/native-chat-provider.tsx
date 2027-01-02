import * as React from "react";

import type { ChatTargetOption, components } from "@agw/api";
import {
  createUserMessage,
  isReplyRequest,
  toExecutionUserInput,
  type ChatImageAttachment,
  type CommandSource,
  type PendingInteraction,
} from "@agw/chat-core";
import type {
  AgentflowNodePermissionMode,
  AsyncQuestionAnswerInput,
  AgentMode,
  InteractionResponse,
  PermissionMode,
} from "@agw/execution-core";
import type { ConversationSummary, ProjectFilesService } from "@agw/projects-core";
import type { ExecutionInputCapabilities } from "@agw/chat-runtime/chat-http-client";

import { pickChatImages } from "./image-picker";
import type { NativeConversation } from "./native-conversation";
import type { SteerNode } from "./managed-session";
import type { SubmissionMode } from "@agw/chat-runtime";

export type NativeAgentSuggestion = components["schemas"]["AgentSuggestionResponse"];
export type NativeAgentSuggestionGroup = {
  nodeName?: string;
  suggestions: NativeAgentSuggestion[];
  commandSource: CommandSource;
};
export type NativeAgentNodeCapability = NonNullable<
  ExecutionInputCapabilities["agentNodes"]
>[number] & {
  supportedPermissionModes?: readonly PermissionMode[];
  supportsNoTools?: boolean;
  reason?: string | null;
};
export type NativeNodeMode = {
  agentflowId: string;
  conversationId: string;
  nodePath: string;
  nodeName: string;
  agentId: string;
  mode: AgentMode;
  pending: boolean;
};
export type NativeChatBindings = {
  conversation?: NativeConversation;
  projectActivity?: Record<string, { running: number | null; waiting: boolean }>;
  conversationState?(id: string): string | null;
  drafts?: NativeConversation[];
  refreshActivity?(): void;
  newChat?(): void;
  supportsSteer?: boolean;
  steerNodes?: SteerNode[];
  canSubmit?: boolean;
  api?: import("@agw/api").AgwApiClient;
  projects: Array<{ id: string; name: string }>;
  conversations: ConversationSummary[];
  targets: ChatTargetOption[];
  selectedProjectId: string | null;
  selectedDirectoryId?: string | null;
  selectedConversationId: string | null;
  /** 本地状态已就绪、可以执行的对话。The conversation whose local state is ready to execute. */
  readyConversationId: string | null;
  selectedTargetValue: string | null;
  selectedTarget: ChatTargetOption | null;
  selectedProject: {
    id: string;
    name: string;
    additionalDirectories?: Array<{ id: string }> | null;
  } | null;
  permissionMode: PermissionMode;
  activePermissionMode?: PermissionMode | null;
  permissionChangePending?: boolean;
  supportedPermissionModes?: readonly PermissionMode[];
  permissionReason?: string | null;
  permissionUnavailable?: string | null;
  agentMode: AgentMode;
  commandSource: CommandSource;
  agentSuggestions: NativeAgentSuggestion[];
  agentSuggestionGroups: NativeAgentSuggestionGroup[];
  agentNodes: NativeAgentNodeCapability[];
  nodeModes: NativeNodeMode[];
  nodePermissionModes: AgentflowNodePermissionMode[];
  pendingInteractions: PendingInteraction[];
  activeReplyInteractionId: string | null;
  secretQuestionsByCallId: Readonly<Record<string, readonly string[]>>;
  supportsAgentMode: boolean;
  isSuggestionsLoading: boolean;
  suggestionsError: string | null;
  isHistoryLoading: boolean;
  isHistoryLoadingMore: boolean;
  isHistoryLoadMoreError: boolean;
  isHistoryRefreshError: boolean;
  historyError: string | null;
  hasMoreConversations: boolean;
  isExecuting: boolean;
  filesService: ProjectFilesService | null;
  selectTarget(value: string): void;
  selectProject(projectId: string): void;
  selectConversation(conversationId: string): void;
  setPermissionMode(mode: PermissionMode): void;
  setAgentMode(mode: AgentMode): void;
  setNodeMode(nodePath: string, agentId: string, mode: AgentMode): void;
  setNodePermissionMode(
    nodePath: string,
    agentId: string,
    permissionMode: PermissionMode | null,
  ): void;
  sendMessage(
    text: string,
    attachments: readonly ChatImageAttachment[],
    mode?: SubmissionMode,
    node?: SteerNode,
  ): Promise<void | boolean>;
  stopExecution(): void;
  submitHumanResponse(response: InteractionResponse): Promise<boolean>;
  submitAsyncQuestionAnswer?(input: AsyncQuestionAnswerInput): Promise<boolean>;
  setActiveReplyInteractionId(interactionId: string | null): void;
  renameConversation(conversationId: string, title: string): Promise<void>;
  deleteConversation(conversationId: string): Promise<void>;
  refreshConversations(): Promise<void>;
  loadMoreConversations(): Promise<void>;
};

export type NativeComposerState = {
  text: string;
  attachments: ChatImageAttachment[];
  error: string | null;
  quickTextOpen: boolean;
  setText(value: string): void;
  pickImages(): Promise<void>;
  removeAttachment(id: string): void;
  submit(interactionId?: string, mode?: SubmissionMode, node?: SteerNode): Promise<void>;
  openQuickText(): void;
  closeQuickText(): void;
  selectQuickText(value: string): void;
};

const NativeChatContext = React.createContext<NativeChatBindings | null>(null);
const NativeComposerContext = React.createContext<NativeComposerState | null>(null);

export function NativeChatProvider({
  bindings,
  composer: composerOverride,
  children,
}: React.PropsWithChildren<{
  bindings: NativeChatBindings;
  composer?: NativeComposerState;
}>) {
  "use no memo";
  const [localText, setLocalText] = React.useState("");
  const [localImages, setLocalImages] = React.useState<ChatImageAttachment[]>([]);
  const conversation = bindings.conversation;
  const text = conversation?.draft.text ?? localText;
  const attachments = conversation?.draft.attachments ?? localImages;
  const submitting = React.useRef(new Set<NativeConversation>());
  const setText = React.useCallback(
    (value: string) => {
      if (!conversation) return setLocalText(value);
      conversation.draft.text = value;
      conversation.change();
    },
    [conversation],
  );
  const setAttachments = React.useCallback(
    (update: React.SetStateAction<ChatImageAttachment[]>) => {
      if (!conversation) return setLocalImages(update);
      conversation.draft.attachments =
        typeof update === "function" ? update(conversation.draft.attachments) : update;
      conversation.change();
    },
    [conversation],
  );
  const [error, setError] = React.useState<string | null>(null);
  const [quickTextOpen, setQuickTextOpen] = React.useState(false);
  React.useEffect(() => {
    setError(null);
    setQuickTextOpen(false);
  }, [conversation]);

  const internalComposer = React.useMemo<NativeComposerState>(
    () => ({
      text,
      attachments,
      error,
      quickTextOpen,
      setText,
      pickImages: async () => {
        try {
          const selected = await pickChatImages(attachments);
          setAttachments((current) => [...current, ...selected]);
          setError(null);
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      },
      removeAttachment: (id) =>
        setAttachments((current) => current.filter((attachment) => attachment.id !== id)),
      submit: async (interactionId, mode, node) => {
        const comments = conversation?.draft.comments;
        if (!text.trim() && attachments.length === 0 && (interactionId || !comments?.length))
          return;
        if (bindings.isExecuting && interactionId) {
          const request = bindings.pendingInteractions.find(
            (item) => item.interactionId === interactionId && isReplyRequest(item),
          );
          if (!request) return;
          const accepted = await bindings.submitHumanResponse({
            kind: "user-input",
            interactionId: request.interactionId,
            cancelled: false,
            responseData: {
              input: toExecutionUserInput(createUserMessage(text, attachments)),
            },
          });
          if (!accepted) return;
          if (!conversation || conversation.draft.text === text) setText("");
          setAttachments((current) => current.filter((image) => !attachments.includes(image)));
          setError(null);
          return;
        }
        if (
          bindings.selectedConversationId &&
          bindings.readyConversationId !== bindings.selectedConversationId
        ) {
          return;
        }
        if (conversation && submitting.current.has(conversation)) return;
        if (conversation) submitting.current.add(conversation);
        try {
          const accepted = mode
            ? await bindings.sendMessage(text, attachments, mode, node)
            : await bindings.sendMessage(text, attachments);
          if (accepted === false) return;
          if (!conversation || conversation.draft.text === text) setText("");
          setAttachments((current) => current.filter((image) => !attachments.includes(image)));
          if (conversation && comments) {
            conversation.draft.comments = conversation.draft.comments.filter(
              (comment) => !comments.includes(comment),
            );
            conversation.change();
          }
          setError(null);
        } finally {
          if (conversation) submitting.current.delete(conversation);
        }
      },
      openQuickText: () => setQuickTextOpen(true),
      closeQuickText: () => setQuickTextOpen(false),
      selectQuickText: (value) => {
        setText(`${value} `);
        setQuickTextOpen(false);
      },
    }),
    [attachments, bindings, conversation, error, quickTextOpen, setAttachments, setText, text],
  );

  return (
    <NativeChatContext.Provider value={bindings}>
      <NativeComposerContext.Provider value={composerOverride ?? internalComposer}>
        {children}
      </NativeComposerContext.Provider>
    </NativeChatContext.Provider>
  );
}

export function useNativeChat(): NativeChatBindings {
  const value = React.useContext(NativeChatContext);
  if (!value) throw new Error("useNativeChat must be used inside NativeChatProvider.");
  return value;
}

export function useNativeComposer(): NativeComposerState {
  const value = React.useContext(NativeComposerContext);
  if (!value) throw new Error("useNativeComposer must be used inside NativeChatProvider.");
  return value;
}
