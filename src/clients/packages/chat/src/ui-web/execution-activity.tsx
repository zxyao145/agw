"use client";

import * as React from "react";

import {
  executionSessionManager,
  isActiveExecutionStatus,
  type ExecutionStatus,
} from "@agw/chat-runtime";
import { useExecutionPlatform } from "./execution-platform";

export function useExecutionActivity() {
  const version = React.useSyncExternalStore(
    executionSessionManager.subscribe,
    executionSessionManager.getSnapshot,
    executionSessionManager.getSnapshot,
  );
  const platform = useExecutionPlatform();
  const serverId = platform.serverId;
  const conversations = React.useMemo(() => executionSessionManager.getConversations(), [version]);
  const activeCount = conversations.filter(({ status }) => isActiveExecutionStatus(status)).length;

  React.useEffect(() => {
    platform.onActiveCountChange?.(activeCount);
  }, [activeCount, platform]);

  return {
    activeCount,
    conversations,
    getProjectStatus: (projectId: string): ExecutionStatus =>
      executionSessionManager.getProjectStatus(serverId, projectId),
  };
}
