import {
  NativeConversationHistoryHost,
  type NativeConversationHistoryHandle,
} from "@agw/chat-native/conversation";
import { getExecutionReconnectProgress } from "@agw/chat-native/execution";
import React from "react";
import { isChatFileLink, parseChatFileLink } from "@agw/projects-core";
import { Alert, Linking } from "react-native";
import { router } from "expo-router";

import { useWorkspace } from "@/features/workspace/workspace-provider";

export const ChatScreen = React.forwardRef<NativeConversationHistoryHandle>(
  function ChatScreen(_, ref) {
    const workspace = useWorkspace();
    const { conversation, filesService, selectedProjectId } = workspace;
    const request = React.useRef<AbortController | null>(null);
    React.useEffect(() => () => request.current?.abort(), [conversation]);
    const open = async (href: string) => {
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      try {
        if (!isChatFileLink(href)) {
          if (/^(https?|mailto|tel|sms):/i.test(href)) await Linking.openURL(href);
          else throw new Error("Unsupported link.");
          return;
        }
        if (!selectedProjectId || !filesService) return;
        const location = await filesService.resolveLink(
          selectedProjectId,
          parseChatFileLink(href),
          controller.signal,
        );
        if (controller.signal.aborted) return;
        router.push({
          pathname: "/file-preview",
          params: {
            projectId: selectedProjectId,
            directoryId: location.directoryId ?? "",
            path: location.path,
          },
        });
      } catch (error) {
        if (!controller.signal.aborted)
          Alert.alert(
            "Unable to open link",
            error instanceof Error ? error.message : String(error),
          );
      }
    };
    return (
      <NativeConversationHistoryHost
        key={conversation?.key.conversationId}
        onRetry={workspace.retry}
        onLoadOlder={conversation?.hasOlder ? () => void conversation.older() : undefined}
        loadingOlder={conversation?.loadingOlder}
        onLinkPress={(href) => void open(href)}
        ref={ref}
        messages={workspace.messages}
        historyTurns={conversation?.historyTurns}
        conversationKey={JSON.stringify([
          workspace.selectedProjectId,
          workspace.selectedConversationId,
          workspace.readyConversationId,
        ])}
        isCurrentTurnActive={workspace.isExecuting}
        activeAgentId={
          workspace.selectedTarget?.type === "agent" ? workspace.selectedTarget.id : null
        }
        agentResultFormats={workspace.agents}
        pendingInteractions={workspace.pendingInteractions}
        secretQuestionsByCallId={workspace.secretQuestionsByCallId}
        checkpointAvailability={workspace.checkpointAvailability}
        loading={workspace.isChatLoading}
        reconnectState={workspace.reconnectState}
        error={workspace.error}
        permissionMode={workspace.activePermissionMode ?? undefined}
        showCheckpointResume={workspace.selectedTarget?.type === "agentflow"}
        checkpointResumeDisabled={
          workspace.isExecuting || getExecutionReconnectProgress(workspace.reconnectState) !== null
        }
        onCheckpointResume={(occurrenceId) => void workspace.resumeCheckpoint(occurrenceId)}
        onHumanResponse={(response) => void workspace.submitHumanResponse(response)}
        onAsyncQuestionAnswer={(input) => workspace.submitAsyncQuestionAnswer(input)}
      />
    );
  },
);
