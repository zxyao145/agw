import type { ConversationSummary } from "@agw/projects-core";

export function createConversationMetaFormatter(): (conversation: ConversationSummary) => string {
  const dateFormatter = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return (conversation) => {
    const source = conversation.updateTime ?? conversation.createTime;
    const date = new Date(source);
    const time = Number.isNaN(date.getTime()) ? source : dateFormatter.format(date);
    return `${time} · ${conversation.messageCount} messages`;
  };
}
