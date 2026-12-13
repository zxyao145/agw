import { formatLocalDateExact, parseApiDateTime } from "@agw/components/date-time";
import type { ConversationPage, ConversationSummary } from "@agw/projects";

export type DatedConversation = {
  conversation: ConversationSummary;
  time: Date;
};

type ConversationDateGroup = {
  dateKey: string;
  label: string;
  items: DatedConversation[];
};

function conversationTimestamp(conversation: ConversationSummary): string {
  return conversation.updateTime ?? conversation.createTime;
}

export function conversationTime(conversation: ConversationSummary): Date {
  const time = parseApiDateTime(conversationTimestamp(conversation));
  if (!time) throw new Error(`Invalid timestamp for conversation ${conversation.conversationId}`);
  return time;
}

export function mergeConversationPages(pages: readonly ConversationPage[]): ConversationSummary[] {
  const conversations = new Map<string, ConversationSummary>();
  for (const page of pages) {
    for (const item of page.items) {
      if (!conversations.has(item.conversationId)) conversations.set(item.conversationId, item);
    }
  }
  return [...conversations.values()];
}

function subMillisecondDigits(conversation: ConversationSummary): string {
  // 保留 Date 精度之外的数字，忽略末尾的零。Keep the digits beyond Date precision and ignore trailing zeroes.
  const fraction = /\.(\d+)/u.exec(conversationTimestamp(conversation))?.[1];
  return fraction?.slice(3).replace(/0+$/u, "") ?? "";
}

export function insertActiveConversation(
  conversations: readonly ConversationSummary[],
  active: ConversationSummary | null | undefined,
): readonly ConversationSummary[] {
  if (
    !active ||
    conversations.some(({ conversationId }) => conversationId === active.conversationId)
  )
    return conversations;

  const activeTime = conversationTime(active).getTime();
  const activeFraction = subMillisecondDigits(active);
  const index = conversations.findIndex((item) => {
    const time = conversationTime(item).getTime();
    if (time !== activeTime) return time < activeTime;
    const fraction = subMillisecondDigits(item);
    if (fraction !== activeFraction) return fraction < activeFraction;
    return item.conversationId < active.conversationId;
  });
  return index === -1
    ? [...conversations, active]
    : [...conversations.slice(0, index), active, ...conversations.slice(index)];
}

export function groupConversationsByDate(
  conversations: readonly ConversationSummary[],
  now: Date,
): ConversationDateGroup[] {
  const today = formatLocalDateExact(now);
  const previousDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yesterday = formatLocalDateExact(previousDay);
  const groups = new Map<string, ConversationDateGroup>();
  for (const conversation of conversations) {
    const time = conversationTime(conversation);
    const dateKey = formatLocalDateExact(time);
    let group = groups.get(dateKey);
    if (!group) {
      const label = dateKey === today ? "Today" : dateKey === yesterday ? "Yesterday" : dateKey;
      group = { dateKey, label, items: [] };
      groups.set(dateKey, group);
    }
    group.items.push({ conversation, time });
  }
  return [...groups.values()];
}

export function nextLocalMidnight(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
}
