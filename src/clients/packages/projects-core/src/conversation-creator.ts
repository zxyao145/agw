import type { ConversationSummary } from "./task-client";

/** 宿主创建的对话的 `extensionId`。The `extensionId` of a conversation the host created. */
export const HOST_EXTENSION_ID = "host";

export function getConversationCreator({
  kind,
  extensionId,
}: Pick<ConversationSummary, "kind" | "extensionId">): {
  icon: "Clock3" | "MessageCircleText" | "Puzzle";
  label: string;
} | null {
  if (kind === "event:timer") return { icon: "Clock3", label: "Created by timer" };
  if (extensionId === null) return null;
  return extensionId === HOST_EXTENSION_ID
    ? { icon: "MessageCircleText", label: "Created by Agw" }
    : { icon: "Puzzle", label: `Created by extension "${extensionId}"` };
}
