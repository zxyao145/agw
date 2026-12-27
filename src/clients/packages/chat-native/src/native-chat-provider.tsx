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
  sendMessage(text: string, attachments: readonly ChatImageAttachment[]): Promise<void>;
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
  submit(interactionId?: string): Promise<void>;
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
  const [text, setText] = React.useState("");
  const [attachments, setAttachments] = React.useState<ChatImageAttachment[]>([]);
  const [error, setError] = React.useState<string | null>(null);
  const [quickTextOpen, setQuickTextOpen] = React.useState(false);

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
      submit: async (interactionId) => {
        if (!text.trim() && attachments.length === 0) return;
        if (bindings.isExecuting) {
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
          setText("");
          setAttachments([]);
          setError(null);
          return;
        }
        if (
          bindings.selectedConversationId &&
          bindings.readyConversationId !== bindings.selectedConversationId
        ) {
          return;
        }
        const submittedText = text;
        const submittedAttachments = attachments;
        setText("");
        setAttachments([]);
        setError(null);
        await bindings.sendMessage(submittedText, submittedAttachments);
      },
      openQuickText: () => setQuickTextOpen(true),
      closeQuickText: () => setQuickTextOpen(false),
      selectQuickText: (value) => {
        setText(`${value} `);
        setQuickTextOpen(false);
      },
    }),
    [attachments, bindings, error, quickTextOpen, text],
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
