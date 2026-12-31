import { getStreamingIdentity, hasSameStreamingIdentity } from "./message";
import type {
  ExecutionMessage,
  ExecutionMessageContent,
  MessageFragment,
  ProcessedMessageItem,
} from "@agw/execution-types";

export const FunctionCallContent = "FunctionCallContent";
export const FunctionResultContent = "FunctionResultContent";

type ToolGroup<T extends ExecutionMessage> = {
  firstCallIndex: number;
  calls: MessageFragment<T>[];
  results: MessageFragment<T>[];
};

export function isResultMessage(message: ExecutionMessage): boolean {
  return (
    message.additionalProperties?.type === "result" ||
    message.contents.some((content) => content.additionalProperties?.type === "result")
  );
}

function isFunctionCall(content: ExecutionMessageContent): boolean {
  return content.type === FunctionCallContent;
}

function isFunctionResult(content: ExecutionMessageContent): boolean {
  return content.type === FunctionResultContent;
}

function readCallId(content: ExecutionMessageContent): string | null {
  const callId = content.additionalProperties?.callId;
  return typeof callId === "string" && callId.length > 0 ? callId : null;
}

function readToolName(content: ExecutionMessageContent): string {
  const toolName = content.additionalProperties?.toolName;
  return typeof toolName === "string" ? toolName : "";
}

const messageFragmentCache = new WeakMap<ExecutionMessage, MessageFragment[]>();

export function createMessageFragments<T extends ExecutionMessage>(
  message: T,
): MessageFragment<T>[] {
  const cached = messageFragmentCache.get(message);
  if (cached) {
    return cached as MessageFragment<T>[];
  }

  const fragments: MessageFragment<T>[] = [];
  const scopeId = message.streamingScopeId ?? null;

  if (isResultMessage(message)) {
    fragments.push({ type: "result", message, callId: null, groupKey: null, toolName: "" });
    messageFragmentCache.set(message, fragments);
    return fragments;
  }

  if (message.contents.length === 0) {
    fragments.push({ type: "normal", message, callId: null, groupKey: null, toolName: "" });
    messageFragmentCache.set(message, fragments);
    return fragments;
  }

  let normalContents: ExecutionMessageContent[] = [];
  const flushNormalContents = () => {
    if (normalContents.length === 0) {
      return;
    }

    fragments.push({
      type: "normal",
      message: { ...message, contents: normalContents } as T,
      callId: null,
      groupKey: null,
      toolName: "",
    });
    normalContents = [];
  };

  for (const content of message.contents) {
    if (!isFunctionCall(content) && !isFunctionResult(content)) {
      normalContents.push(content);
      continue;
    }

    flushNormalContents();
    const callId = readCallId(content);
    const groupKey = callId === null ? null : JSON.stringify([scopeId, callId]);
    fragments.push({
      type: isFunctionCall(content) ? "function-call" : "function-result",
      message: { ...message, contents: [{ ...content }] },
      callId,
      groupKey,
      toolName: readToolName(content),
    });
  }

  flushNormalContents();
  messageFragmentCache.set(message, fragments);
  return fragments;
}

export function processMessages<T extends ExecutionMessage>(
  messages: T[],
): ProcessedMessageItem<T>[] {
  const items: ProcessedMessageItem<T>[] = [];
  const fragments = messages.flatMap(createMessageFragments);

  const exactGroups = new Map<string, ToolGroup<T>>();
  const closestByCallId = new Map<string, ToolGroup<T>>();
  // Phase 1: establish every logical Tool use in call order before inspecting results.
  for (const [index, fragment] of fragments.entries()) {
    if (fragment.type !== "function-call" || !fragment.callId || !fragment.groupKey) continue;

    let group = exactGroups.get(fragment.groupKey);
    if (!group) {
      group = {
        firstCallIndex: index,
        calls: [],
        results: [],
      };
      exactGroups.set(fragment.groupKey, group);
      if (!closestByCallId.has(fragment.callId)) closestByCallId.set(fragment.callId, group);
    }
    group.calls.push(fragment);
  }

  // 优先匹配同一轮次。回放时按 callId 使用最近的前序调用，结果先到时使用首次调用。
  // Prefer the exact turn. Replayed results use the latest preceding call, or the first if none precedes them.
  if (exactGroups.size) {
    for (const [index, fragment] of fragments.entries()) {
      if (!fragment.callId || !fragment.groupKey) continue;
      const group = exactGroups.get(fragment.groupKey);
      if (fragment.type === "function-call") {
        if (group?.firstCallIndex === index) closestByCallId.set(fragment.callId, group);
      } else {
        (group ?? closestByCallId.get(fragment.callId))?.results.push(fragment);
      }
    }
  }

  // Phase 2: emit each completed group at its first Tool use position.
  for (const [index, fragment] of fragments.entries()) {
    if (fragment.type === "result") {
      items.push({ type: "result", message: fragment.message });
      continue;
    }

    if (fragment.type === "normal") {
      items.push({ type: "normal", message: fragment.message });
      continue;
    }

    if (fragment.type === "function-result") {
      if (fragment.callId && closestByCallId.has(fragment.callId)) continue;

      items.push({ type: "normal", message: fragment.message });
      continue;
    }

    const group = fragment.groupKey ? exactGroups.get(fragment.groupKey) : undefined;
    if (!group || group.results.length === 0) {
      items.push({ type: "normal", message: fragment.message });
      continue;
    }

    if (index !== group.firstCallIndex) continue;
    items.push({
      type: "accordion",
      messages: coalesceFragmentMessages(group),
      toolName: group.calls[0].toolName,
    });
  }

  return items;
}

// 同一条源消息可能向同一个 Tool 组贡献多个内容片段，合并回一条消息，保持消息身份唯一
// One source message may contribute several fragments to one Tool group; fold them back
// into one message so message identity stays unique.
function coalesceFragmentMessages<T extends ExecutionMessage>({
  calls,
  results,
}: ToolGroup<T>): T[] {
  if (calls.length === 1 && results.length === 1) {
    const call = calls[0].message;
    const result = results[0].message;
    if (!hasSameStreamingIdentity(call, result)) return [call, result];
  }

  const messagesByIdentity = new Map<string, { message: T; merged?: ExecutionMessageContent[] }>();
  for (const { message } of calls.concat(results)) {
    const identity = getStreamingIdentity(message);
    const existing = messagesByIdentity.get(identity);
    if (existing) {
      existing.merged ??= [...existing.message.contents];
      existing.merged.push(...message.contents);
    } else {
      messagesByIdentity.set(identity, { message });
    }
  }
  return Array.from(messagesByIdentity.values(), ({ message, merged }) =>
    merged ? { ...message, contents: merged } : message,
  );
}
