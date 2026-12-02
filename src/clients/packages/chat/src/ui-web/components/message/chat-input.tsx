"use client";

import * as React from "react";
import {
  ArrowDown,
  ArrowUp,
  CornerDownRight,
  Eraser,
  LoaderCircle,
  RotateCcw,
  Square,
  X,
} from "lucide-react";

import { QuickTextDialog, type LineComment } from "@agw/projects";
import {
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@agw/components";
import { Separator } from "@agw/components";
import {
  decodeNodePathSegments,
  createUserMessage,
  getActiveReplyRequest,
  getReplyMessage,
  getSuggestionTrigger,
  isReplyRequest,
  resolveInputSuggestions,
  searchCommand,
  toExecutionUserInput,
  type CommandSource,
  type SuggestionItem,
} from "@agw/chat-core";
import { searchFile } from "../../../lib/chat/search-file";
import type { ChatImageAttachment } from "../../../lib/chat/image-attachments";
import type {
  AgentMode,
  ExecutionQueueSnapshot,
  PendingInteraction,
  PermissionMode,
  SubmissionMode,
} from "@agw/chat-runtime";
import { ChatInputQueue } from "./chat-input-queue";
import type { SteerAvailability } from "./composer-submit";
import {
  ChatInputToolbar,
  type AgentNodeCapability,
  type AgentSuggestionGroup,
  type NodeModeState,
} from "./chat-input-toolbar";
import type { ExtensionMenuItem } from "./chat-extension-types";
import type { ConversationImageSource } from "./conversation-image";
import type {
  AgentExecutionStatusEvent,
  AgentflowNodePermissionMode,
  InteractionResponse,
} from "@agw/execution-core";
import { ConversationImagePreview } from "./conversation-image-preview";
import { UserInput, type UserInputRef, type UserInputSuggestion } from "./user-input";

interface ChatInputProps {
  /** 当前对话有执行在运行；输入仍可编辑，提交进入队列。A turn of this conversation is running; the input stays editable and submissions join the queue. */
  isExecuting: boolean;
  /** 加载或状态切换中，禁止编辑与提交。Loading or switching state; editing and submitting are blocked. */
  isTransitioning: boolean;
  isLoadingHistory: boolean;
  hasMessages: boolean;
  imageAttachments: readonly ChatImageAttachment[];
  isImageDraftBusy: boolean;
  onAddImages: (files: readonly File[]) => void;
  onRemoveImage: (attachmentId: string) => void;
  /** 返回 true 表示已受理，清空本次文字、图片和代码评论；false 时保留草稿。mode 是这次提交使用的方式。True means accepted, clearing this text, images and code comments; false keeps the draft. mode is the submission mode of this send. */
  onExecute: (
    value: string,
    imageAttachments: readonly ChatImageAttachment[],
    mode: SubmissionMode,
  ) => boolean;
  onInterrupt: () => void;
  /** 目标对 Steer 的支持情况；省略时执行中只有普通发送。Whether the target supports Steer; omitted, a running turn only has the plain send. */
  steerAvailability?: SteerAvailability;
  /** 默认提交方式，初始为 queue。The default submission mode, queue at first. */
  preferredSubmitMode?: SubmissionMode;
  onPreferredSubmitModeChange?: (mode: SubmissionMode) => void;
  /** 备用快捷键选中了不可用的方式。The alternate shortcut picked an unavailable mode. */
  onSubmitBlocked?: (reason: string) => void;
  /** 显示在输入框下方的提交错误，例如被拒绝的 Steer。A submission error shown under the input, such as a rejected Steer. */
  submitError?: string | null;
  queue: ExecutionQueueSnapshot;
  onQueueEditStart: (itemId: string) => boolean;
  onQueueEditCancel: () => void;
  onQueueEditSave: (itemId: string, text: string) => boolean;
  onQueueRemove: (itemId: string) => void;
  onQueueResume: () => void;
  onClearSession: () => void;
  onScrollToBottom: () => void;
  onScrollToTop: () => void;
  showResume: boolean;
  canResume: boolean;
  onResume: () => void;
  projectId: string | null;
  directoryIds: readonly (string | null)[];
  commandSource: CommandSource;
  permissionMode: PermissionMode;
  activePermissionMode?: PermissionMode | null;
  permissionChangePending?: boolean;
  supportedPermissionModes?: readonly PermissionMode[];
  permissionReason?: string;
  permissionUnavailable?: string;
  agentMode: AgentMode;
  onPermissionModeChange: (mode: PermissionMode) => void;
  onAgentModeChange: (mode: AgentMode) => void;
  pendingFileCommentCount: number;
  pendingFileComments?: readonly LineComment[];
  onClearPendingFileComments: () => void;
  context?: Readonly<Record<string, string>>;
  placeholder?: string;
  userInputRef?: React.RefObject<UserInputRef | null>;
  /** 用户编辑输入后的新值，用于保存草稿。 */
  onInputDraftChange?: (value: string) => void;
  /** 输入框上方左侧的附加内容，例如 Agent 选择器。 */
  topLeft?: React.ReactNode;
  /** "+" 菜单 Extensions 分组的菜单项。Items of the Extensions group in the "+" menu. */
  composerActions?: readonly ExtensionMenuItem<Record<string, never>>[];
  pendingInteractions?: readonly PendingInteraction[];
  replyAgentName?: string;
  onHumanReply?: (response: InteractionResponse) => Promise<boolean>;
  undeliveredSteer?: { nodeName: string; nodePath: string } | null;
  steerTargets?: readonly AgentExecutionStatusEvent[];
  selectedSteerExecutionId?: string | null;
  onSteerTargetChange?: (executionId: string) => void;
  suggestionGroups?: readonly AgentSuggestionGroup[];
  agentflowId?: string | null;
  agentNodes?: readonly AgentNodeCapability[];
  nodeModes?: readonly NodeModeState[];
  nodePermissionModes?: readonly AgentflowNodePermissionMode[];
  onNodeModeChange?: (nodePath: string, agentId: string, mode: AgentMode) => void;
  onNodePermissionModeChange?: (
    agentflowId: string,
    nodePath: string,
    agentId: string,
    permissionMode: PermissionMode | null,
  ) => void;
}

export function ChatInput({
  isExecuting,
  isTransitioning,
  isLoadingHistory,
  hasMessages,
  imageAttachments,
  isImageDraftBusy,
  onAddImages,
  onRemoveImage,
  onExecute,
  onInterrupt,
  steerAvailability,
  preferredSubmitMode,
  onPreferredSubmitModeChange,
  onSubmitBlocked,
  submitError,
  queue,
  onQueueEditStart,
  onQueueEditCancel,
  onQueueEditSave,
  onQueueRemove,
  onQueueResume,
  onClearSession,
  onScrollToBottom,
  onScrollToTop,
  showResume,
  canResume,
  onResume,
  projectId,
  directoryIds,
  commandSource,
  permissionMode,
  activePermissionMode,
  permissionChangePending,
  supportedPermissionModes,
  permissionReason,
  permissionUnavailable,
  agentMode,
  onPermissionModeChange,
  onAgentModeChange,
  pendingFileCommentCount,
  pendingFileComments = [],
  onClearPendingFileComments,
  context,
  placeholder,
  userInputRef: externalUserInputRef,
  onInputDraftChange,
  topLeft,
  composerActions,
  pendingInteractions = [],
  replyAgentName,
  onHumanReply,
  undeliveredSteer,
  steerTargets = [],
  selectedSteerExecutionId,
  onSteerTargetChange,
  suggestionGroups,
  agentflowId,
  agentNodes,
  nodeModes,
  nodePermissionModes,
  onNodeModeChange,
  onNodePermissionModeChange,
}: ChatInputProps) {
  const internalUserInputRef = React.useRef<UserInputRef | null>(null);
  const userInputRef = externalUserInputRef ?? internalUserInputRef;
  const isBusy = isExecuting || isTransitioning;
  const contextEntries = Object.entries(context ?? {});
  const replyRequests = pendingInteractions.filter(isReplyRequest);
  const [selectedReplyInteractionId, setSelectedReplyInteractionId] = React.useState<string | null>(
    null,
  );
  const activeReplyRequest = getActiveReplyRequest(replyRequests, selectedReplyInteractionId);
  React.useEffect(() => {
    if (
      selectedReplyInteractionId &&
      !replyRequests.some((interaction) => interaction.interactionId === selectedReplyInteractionId)
    ) {
      setSelectedReplyInteractionId(null);
    }
  }, [replyRequests, selectedReplyInteractionId]);
  const replyTargetName = activeReplyRequest?.source.nodeName ?? replyAgentName ?? "Agent";
  const replyMessage = getReplyMessage(activeReplyRequest);
  const replyMode =
    isExecuting && activeReplyRequest && onHumanReply
      ? {
          label: `Reply ${replyTargetName}`,
          onSubmit: async (value: string) => {
            const input = toExecutionUserInput(createUserMessage(value, imageAttachments));
            const accepted = await onHumanReply({
              kind: "user-input",
              interactionId: activeReplyRequest.interactionId,
              cancelled: false,
              responseData: { input },
            });
            if (accepted) imageAttachments.forEach((attachment) => onRemoveImage(attachment.id));
            return accepted;
          },
        }
      : undefined;
  const replyTargetControl =
    replyRequests.length > 1 && activeReplyRequest ? (
      <Select
        value={activeReplyRequest.interactionId}
        onValueChange={setSelectedReplyInteractionId}
      >
        <SelectTrigger
          size="sm"
          className="h-7 w-auto max-w-48 cursor-pointer gap-1 rounded-full border-0 bg-transparent px-2 shadow-none hover:bg-muted"
          aria-label="Reply target"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="popper" align="end">
          {replyRequests.map((interaction) => (
            <SelectItem
              key={interaction.interactionId}
              value={interaction.interactionId}
              className="cursor-pointer"
            >
              {interaction.source.nodeName ?? replyAgentName ?? "Agent"}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    ) : null;
  const selectedSteerTarget =
    steerTargets.find((target) => target.executionId === selectedSteerExecutionId) ??
    steerTargets[0] ??
    null;
  const steerTargetControl =
    steerTargets.length > 1 && selectedSteerTarget ? (
      <Select value={selectedSteerTarget.executionId} onValueChange={onSteerTargetChange}>
        <SelectTrigger
          size="sm"
          className="h-7 w-auto max-w-52 cursor-pointer gap-1 rounded-full border-0 bg-transparent px-2 shadow-none hover:bg-muted"
          aria-label="Steer target"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="popper" align="end">
          {steerTargets.map((steerTarget) => (
            <SelectItem
              key={steerTarget.executionId}
              value={steerTarget.executionId}
              className="cursor-pointer"
            >
              {steerTarget.nodeName} · {decodeNodePathSegments(steerTarget.nodePath).join(" / ")}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    ) : steerTargets.length === 1 && !replyMode && selectedSteerTarget ? (
      <span className="max-w-40 truncate px-2 text-xs text-muted-foreground">
        → {selectedSteerTarget.nodeName}
      </span>
    ) : null;

  const handleQuickCommand = (text: string) => {
    userInputRef.current?.insertText(text);
  };

  const handlePaste = React.useCallback(
    (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const clipboardFiles = Array.from(event.clipboardData.items)
        .filter((item) => item.kind === "file")
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null);
      const imageFiles = clipboardFiles.filter((file) => file.type.startsWith("image/"));
      if (imageFiles.length === 0) {
        return;
      }

      event.preventDefault();
      if (isTransitioning) return;
      onAddImages(imageFiles);
    },
    [isTransitioning, onAddImages],
  );

  const handleExecute = React.useCallback(
    (value: string, mode: SubmissionMode) => {
      return onExecute(value, imageAttachments, mode);
    },
    [imageAttachments, onExecute],
  );

  const handleSuggestion = React.useCallback(
    (input: string, caretIndex: number): UserInputSuggestion[] | Promise<UserInputSuggestion[]> => {
      const receiverGroups = suggestionGroups?.length
        ? suggestionGroups
        : [{ nodeName: undefined, commandSource }];
      const trigger = getSuggestionTrigger(input, caretIndex);
      if (trigger?.type === "command" && receiverGroups.length > 1) {
        return receiverGroups.flatMap((group) => {
          return searchCommand(trigger.query, group.commandSource).map((suggestion) => ({
            ...suggestion,
            ...(group.nodeName ? { groupLabel: group.nodeName } : {}),
          }));
        });
      }
      return resolveInputSuggestions(
        input,
        caretIndex,
        receiverGroups[0]?.commandSource ?? commandSource,
        (keyword) => searchFile(projectId, keyword, directoryIds),
      );
    },
    [commandSource, directoryIds, projectId, suggestionGroups],
  );

  return (
    <UserInput
      ref={userInputRef}
      expandOverlay={hasMessages}
      isExecuting={isExecuting}
      isDisabled={isTransitioning}
      isSubmitDisabled={isImageDraftBusy || (!replyMode && Boolean(permissionUnavailable))}
      canSubmitWithoutText={imageAttachments.length > 0 || pendingFileCommentCount > 0}
      onExecute={handleExecute}
      onStop={onInterrupt}
      steerAvailability={steerAvailability}
      preferredSubmitMode={preferredSubmitMode}
      onPreferredSubmitModeChange={onPreferredSubmitModeChange}
      onSubmitBlocked={onSubmitBlocked}
      onPaste={handlePaste}
      onValueChange={onInputDraftChange}
      onSuggestion={handleSuggestion}
      placeholder={placeholder}
      replyMode={replyMode}
    >
      <UserInput.Queue>
        <ChatInputQueue
          queue={queue}
          disabled={isTransitioning}
          onEditStart={onQueueEditStart}
          onEditCancel={onQueueEditCancel}
          onEditSave={onQueueEditSave}
          onRemove={onQueueRemove}
          onResume={onQueueResume}
        />
      </UserInput.Queue>
      {pendingFileCommentCount > 0 ||
      imageAttachments.length > 0 ||
      contextEntries.length > 0 ||
      (replyMode && replyMessage) ||
      undeliveredSteer ? (
        <UserInput.Context>
          <div className="space-y-2">
            {undeliveredSteer ? (
              <div role="status" className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs">
                Not delivered {undeliveredSteer.nodeName} (finished)
              </div>
            ) : null}
            {replyMode && replyMessage ? (
              <div
                aria-label="Message awaiting your reply"
                className="whitespace-pre-wrap rounded-lg bg-muted px-3 py-2 text-sm"
              >
                {replyMessage}
              </div>
            ) : null}
            {contextEntries.length > 0 ? (
              <details className="rounded-lg bg-muted px-3 py-2">
                <summary className="cursor-pointer text-sm font-medium">Message context</summary>
                <dl className="mt-2 space-y-1 text-xs">
                  {contextEntries.map(([key, value]) => (
                    <div key={key} className="grid grid-cols-[auto_minmax(0,1fr)] gap-2">
                      <dt className="font-medium text-muted-foreground">{key}</dt>
                      <dd className="min-w-0 break-all">{value}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            ) : null}
            {imageAttachments.length > 0 ? (
              <ul
                className="agw-scrollbar flex gap-2 overflow-x-auto pb-1"
                aria-label="Pasted images"
              >
                {imageAttachments.map((attachment) => (
                  <DraftImageThumbnail
                    key={attachment.id}
                    attachment={attachment}
                    removeDisabled={isTransitioning || isImageDraftBusy}
                    onRemove={onRemoveImage}
                  />
                ))}
              </ul>
            ) : null}
            {pendingFileCommentCount > 0 ? (
              <div className="flex min-h-10 items-center justify-between gap-3 rounded-lg bg-muted px-3 py-2">
                <div className="flex min-w-0 items-center gap-2 text-sm font-medium text-primary">
                  <CornerDownRight className="size-4 shrink-0" />
                  <details className="min-w-0">
                    <summary className="cursor-pointer">
                      {pendingFileCommentCount} code comment
                      {pendingFileCommentCount === 1 ? "" : "s"}
                    </summary>
                    <ul className="mt-2 space-y-2 text-xs font-normal text-foreground">
                      {pendingFileComments.map((comment) => (
                        <li key={comment.id} className="rounded-md border bg-background p-2">
                          <p className="font-medium">
                            {comment.filePath}:{comment.lineNumber}
                          </p>
                          <p className="mt-1 whitespace-pre-wrap">{comment.content}</p>
                        </li>
                      ))}
                    </ul>
                  </details>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-7 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
                  onClick={onClearPendingFileComments}
                  disabled={isTransitioning}
                  aria-label="Clear pending code comments"
                  title="Clear pending code comments"
                >
                  <X className="size-4" />
                </Button>
              </div>
            ) : null}
          </div>
        </UserInput.Context>
      ) : null}
      {submitError ? (
        <UserInput.Help>
          <p role="alert" className="text-destructive">
            {submitError}
          </p>
        </UserInput.Help>
      ) : null}
      {topLeft ? <UserInput.TopLeft>{topLeft}</UserInput.TopLeft> : null}
      <UserInput.BottomLeft>
        <ChatInputToolbar
          commandSource={commandSource}
          isExecuting={isExecuting}
          isTransitioning={isTransitioning}
          permissionMode={permissionMode}
          activePermissionMode={activePermissionMode}
          permissionChangePending={permissionChangePending}
          supportedPermissionModes={supportedPermissionModes}
          permissionReason={permissionReason}
          permissionUnavailable={permissionUnavailable}
          agentMode={agentMode}
          onCommandSelect={handleQuickCommand}
          onPermissionModeChange={onPermissionModeChange}
          onAgentModeChange={onAgentModeChange}
          suggestionGroups={suggestionGroups}
          agentflowId={agentflowId}
          agentNodes={agentNodes}
          nodeModes={nodeModes}
          nodePermissionModes={nodePermissionModes}
          onNodeModeChange={onNodeModeChange}
          onNodePermissionModeChange={onNodePermissionModeChange}
          composerActions={composerActions}
        />
      </UserInput.BottomLeft>
      {replyTargetControl || steerTargetControl ? (
        <UserInput.SubmitControl>
          <div className="flex min-w-0 items-center gap-1">
            {replyTargetControl}
            {steerTargetControl}
          </div>
        </UserInput.SubmitControl>
      ) : null}
      <UserInput.TopRight>
        {showResume ? (
          <>
            <Button
              type="button"
              onClick={onResume}
              disabled={!canResume}
              variant="ghost"
              size="sm"
              title={canResume ? "Resume from the latest checkpoint" : "No checkpoint available"}
            >
              <RotateCcw className="size-4" />
              Resume
            </Button>
            <Separator orientation="vertical" />
          </>
        ) : null}
        <QuickTextDialog onCommandSelect={handleQuickCommand} />
        <Separator orientation="vertical" />
        <Button
          onClick={onClearSession}
          disabled={isBusy || !hasMessages}
          variant="ghost"
          size="sm"
        >
          <Eraser className="size-4" />
        </Button>
        <Separator orientation="vertical" />
        <Button
          className="has-[>svg]:pl-2"
          onClick={onScrollToBottom}
          disabled={!hasMessages || isLoadingHistory}
          title="Go to latest message"
          aria-label="Go to latest message"
          variant="ghost"
          size="sm"
        >
          <ArrowDown className="size-4" />
        </Button>
        <Separator className="data-[orientation=vertical]:h-[60%]" orientation="vertical" />
        <Button
          className="has-[>svg]:pr-2"
          onClick={onScrollToTop}
          disabled={!hasMessages || isLoadingHistory}
          title={isLoadingHistory ? "Loading complete conversation history" : "Go to first message"}
          aria-label={
            isLoadingHistory ? "Loading complete conversation history" : "Go to first message"
          }
          variant="ghost"
          size="sm"
        >
          {isLoadingHistory ? (
            <LoaderCircle className="animate-spin" width={16} />
          ) : (
            <ArrowUp className="size-4" />
          )}
        </Button>
      </UserInput.TopRight>
      {isExecuting && !isTransitioning ? (
        <UserInput.Sender>
          <Square fill="currentColor" className="size-3.5" />
        </UserInput.Sender>
      ) : null}
    </UserInput>
  );
}

function DraftImageThumbnail({
  attachment,
  removeDisabled,
  onRemove,
}: {
  attachment: ChatImageAttachment;
  removeDisabled: boolean;
  onRemove: (id: string) => void;
}) {
  const [preview, setPreview] = React.useState<{
    image: ConversationImageSource;
    trigger: HTMLButtonElement;
  } | null>(null);
  const { dataUrl, name, id } = attachment;

  return (
    <li className="group relative size-20 shrink-0 overflow-hidden rounded-xl border bg-muted shadow-xs">
      <button
        type="button"
        className="block size-full cursor-pointer rounded-xl focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        aria-label={`Preview image: ${name}`}
        aria-haspopup="dialog"
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          setPreview({ image: { src: dataUrl, alt: name, name }, trigger: event.currentTarget });
        }}
      >
        <img src={dataUrl} alt={name} className="size-full object-cover" />
      </button>
      <Button
        type="button"
        variant="secondary"
        size="icon-sm"
        className="absolute right-1 top-1 size-6 rounded-full border border-white/20 bg-black/75 text-white shadow-sm hover:bg-black"
        onClick={() => onRemove(id)}
        disabled={removeDisabled}
        aria-label={`Remove ${name}`}
        title={`Remove ${name}`}
      >
        <X className="size-3.5" />
      </Button>
      {preview ? <ConversationImagePreview {...preview} onClose={() => setPreview(null)} /> : null}
    </li>
  );
}
