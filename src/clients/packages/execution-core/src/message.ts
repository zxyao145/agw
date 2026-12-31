import type { ExecutionMessage, ExecutionMessageContent } from "@agw/execution-types";
import {
  ASYNC_QUESTION_MESSAGE_TYPE,
  ASYNC_QUESTION_UPDATE_MESSAGE_TYPE,
  getTurnPosition,
  isSteerUserMessage,
  STEP_DISCARDED_MESSAGE_TYPE,
  type AsyncQuestionCard,
} from "./protocol";

const TEXT_CONTENT_TYPES = new Set(["TextContent", "text"]);
const FUNCTION_RESULT_CONTENT_TYPE = "FunctionResultContent";

function isReasoningContent(
  content: ExecutionMessageContent,
): content is ExecutionMessageContent & { content: string } {
  return content.type === "TextReasoningContent" && typeof content.content === "string";
}

export function isTextContent(
  content: ExecutionMessageContent,
): content is ExecutionMessageContent & { content: string } {
  return TEXT_CONTENT_TYPES.has(content.type) && typeof content.content === "string";
}

export function cloneMessageContent<T extends ExecutionMessageContent>(content: T): T {
  return {
    ...content,
    additionalProperties: content.additionalProperties
      ? { ...content.additionalProperties }
      : undefined,
  };
}

export function cloneMessage<T extends ExecutionMessage>(message: T): T {
  return {
    ...message,
    contents: message.contents.map(cloneMessageContent),
    additionalProperties: message.additionalProperties
      ? { ...message.additionalProperties }
      : undefined,
  };
}

function normalizeStreamingScopeId(message: ExecutionMessage): string | null {
  return message.streamingScopeId ?? null;
}

export function hasSameStreamingIdentity(
  message: ExecutionMessage,
  incoming: ExecutionMessage,
): boolean {
  if (message.messageId !== incoming.messageId) return false;
  const producer = readString(message.additionalProperties?.producerScopeId);
  const incomingProducer = readString(incoming.additionalProperties?.producerScopeId);
  if (producer || incomingProducer) return producer === incomingProducer;
  return (
    normalizeStreamingScopeId(message) === normalizeStreamingScopeId(incoming) &&
    (message.role ?? null) === (incoming.role ?? null) &&
    (message.author ?? null) === (incoming.author ?? null)
  );
}

export function getStreamingIdentity(message: ExecutionMessage): string {
  if (readString(message.additionalProperties?.producerScopeId))
    return JSON.stringify([message.additionalProperties?.producerScopeId, message.messageId]);
  return JSON.stringify([
    normalizeStreamingScopeId(message),
    message.messageId,
    message.role ?? null,
    message.author ?? null,
  ]);
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export function getMessageStreamingScopeId(message: ExecutionMessage): string | undefined {
  return (
    readString(message.additionalProperties?.streamingScopeId) ??
    readString(message.streamingScopeId)
  );
}

function getFirstTextContent(
  contents: ExecutionMessageContent[],
): (ExecutionMessageContent & { content: string }) | undefined {
  return contents.find(isTextContent);
}

export function getMessageTextContent(message: ExecutionMessage): string {
  return getFirstTextContent(message.contents)?.content ?? "";
}

export function isUserTurnMessage(message: ExecutionMessage): boolean {
  return (
    message.role === "user" &&
    message.additionalProperties?.agentflowInput !== true &&
    message.additionalProperties?.modelHistoryExcluded !== true &&
    readString(message.additionalProperties?.asyncQuestionId) === undefined &&
    !message.contents.some((content) => content.type === FUNCTION_RESULT_CONTENT_TYPE)
  );
}

export function getAsyncQuestionUpdate(message: ExecutionMessage): AsyncQuestionCard | null {
  if (message.additionalProperties?.type !== ASYNC_QUESTION_UPDATE_MESSAGE_TYPE) return null;
  return readAsyncQuestionCard(message.additionalProperties.asyncQuestion);
}

export function hasAsyncQuestionCard(
  messages: readonly ExecutionMessage[],
  question: Pick<AsyncQuestionCard, "sourceTurnId" | "cardId">,
): boolean {
  return findAsyncQuestionCardIndex(messages, question) >= 0;
}

export function mergeAsyncQuestionCard(
  current: AsyncQuestionCard,
  incoming: AsyncQuestionCard,
): AsyncQuestionCard {
  if (isTerminalAsyncQuestionStatus(current.status)) return current;
  return JSON.stringify(current) === JSON.stringify(incoming) ? current : incoming;
}

export function appendStreamingContents(
  existing: ExecutionMessage,
  incoming: ExecutionMessage,
): void {
  if (
    (!existing.createdAt || !Number.isFinite(Date.parse(existing.createdAt))) &&
    incoming.createdAt &&
    Number.isFinite(Date.parse(incoming.createdAt))
  ) {
    existing.createdAt = incoming.createdAt;
  }
  for (const incomingContent of incoming.contents) {
    const blockId = readString(incomingContent.additionalProperties?.blockId);
    const previousContent = blockId
      ? existing.contents.find((content) => content.additionalProperties?.blockId === blockId)
      : existing.contents.at(-1);
    const canAppendText =
      previousContent &&
      readString(previousContent.additionalProperties?.blockId) === blockId &&
      ((isTextContent(previousContent) && isTextContent(incomingContent)) ||
        (isReasoningContent(previousContent) && isReasoningContent(incomingContent)));
    if (canAppendText) {
      previousContent.content += incomingContent.content;
      if (incomingContent.additionalProperties) {
        previousContent.additionalProperties = {
          ...previousContent.additionalProperties,
          ...incomingContent.additionalProperties,
        };
      }
      continue;
    }

    existing.contents.push(cloneMessageContent(incomingContent));
  }
  if (incoming.additionalProperties) {
    existing.additionalProperties = {
      ...existing.additionalProperties,
      ...incoming.additionalProperties,
    };
  }
}

function cloneStreamingMessage<T extends ExecutionMessage>(message: T): T {
  if (message.contents.length <= 1) return cloneMessage(message);
  const cloned = { ...message, contents: [], additionalProperties: undefined };
  appendStreamingContents(cloned, message);
  return cloned;
}

/**
 * 给本地创建的用户消息写入所属 turnId，使它与服务端保存的输入行形状一致：历史锚点按 turnId + messageId 识别输入。
 * Writes the owning turnId on a locally created user message so it matches the input row the server stores: history anchors identify inputs by turnId + messageId.
 */
export function markTurnMessage<T extends ExecutionMessage>(message: T, turnId: string): T {
  return {
    ...message,
    additionalProperties: { ...message.additionalProperties, turnId },
  };
}

export function scopeStreamingMessage<T extends ExecutionMessage>(
  message: T,
  streamingScopeId: string,
): T {
  const scoped = cloneStreamingMessage(message);
  scoped.streamingScopeId = streamingScopeId;
  return scoped;
}

export function scopeMessagesByUserTurn<T extends ExecutionMessage>(messages: T[]): T[] {
  let currentScopeId: string | null = null;

  return messages.map((message, index) => {
    if (isUserTurnMessage(message)) {
      currentScopeId =
        getMessageStreamingScopeId(message) || message.messageId || `history-user-${index}`;
    }

    return scopeStreamingMessage(
      message,
      getMessageStreamingScopeId(message) ??
        readString(message.additionalProperties?.turnId) ??
        currentScopeId ??
        `history-prelude-${index}`,
    );
  });
}

export function mergeStreamingMessage<T extends ExecutionMessage>(messages: T[], incoming: T): T[] {
  return mergeStreamingMessages(messages, [incoming]);
}

export function mergeStreamingMessages<T extends ExecutionMessage>(
  messages: T[],
  incomingMessages: T[],
): T[] {
  if (incomingMessages.length === 0) {
    return messages;
  }

  const asyncQuestionUpdates = incomingMessages.filter(
    (message) => message.additionalProperties?.type === ASYNC_QUESTION_UPDATE_MESSAGE_TYPE,
  );
  const streamingMessages = asyncQuestionUpdates.length
    ? incomingMessages.filter(
        (message) => message.additionalProperties?.type !== ASYNC_QUESTION_UPDATE_MESSAGE_TYPE,
      )
    : incomingMessages;
  if (streamingMessages.length === 0) {
    return mergeAsyncQuestionUpdates(messages, asyncQuestionUpdates);
  }

  let updated = [...messages];
  let indexByIdentity: Map<string, number> | undefined;
  let searchedHistory = false;
  const mutableIndexes = new Set<number>();

  for (const incoming of streamingMessages) {
    if (incoming.additionalProperties?.type === STEP_DISCARDED_MESSAGE_TYPE) {
      const end = getTurnPosition(incoming);
      const { fromSequence, completedSteps } = incoming.additionalProperties;
      if (
        end &&
        typeof fromSequence === "number" &&
        Number.isSafeInteger(fromSequence) &&
        fromSequence > 0 &&
        typeof completedSteps === "number" &&
        Number.isSafeInteger(completedSteps) &&
        completedSteps >= 0
      ) {
        // 序号上界保证重复回放撤销事件时不会删除接管后的输出。
        // The exclusive upper bound protects replacement output when replaying a discard.
        updated = updated.filter((message) => {
          const position = getTurnPosition(message);
          const step = message.additionalProperties?.stepIndex;
          return (
            message.role !== "assistant" ||
            position?.turnId !== end.turnId ||
            position.turnSequence < fromSequence ||
            position.turnSequence >= end.turnSequence ||
            (typeof step === "number" && step > 0 && step <= completedSteps)
          );
        });
        indexByIdentity = undefined;
        searchedHistory = false;
        mutableIndexes.clear();
      }
      continue;
    }
    const tailIndex = updated.length - 1;
    let existingIndex: number | undefined;
    if (tailIndex < 0 || hasSameStreamingIdentity(updated[tailIndex], incoming)) {
      existingIndex = tailIndex;
    } else if (!searchedHistory) {
      // 同一批增量通常只需查找一次。Most batches need just one lookup outside the tail.
      searchedHistory = true;
      existingIndex = updated.findLastIndex((message) =>
        hasSameStreamingIdentity(message, incoming),
      );
    } else {
      if (!indexByIdentity) {
        indexByIdentity = new Map();
        for (let index = 0; index < updated.length; index++) {
          indexByIdentity.set(getStreamingIdentity(updated[index]), index);
        }
      }
      existingIndex = indexByIdentity.get(getStreamingIdentity(incoming));
    }
    if (existingIndex === undefined || existingIndex < 0) {
      const appendedIndex = updated.length;
      updated.push(cloneStreamingMessage(incoming));
      indexByIdentity?.set(getStreamingIdentity(incoming), appendedIndex);
      mutableIndexes.add(appendedIndex);
      continue;
    }

    // Node inputs and delivered Steer user messages are complete snapshots. Replaying an event must not concatenate its text.
    if (incoming.additionalProperties?.agentflowInput === true || isSteerUserMessage(incoming)) {
      continue;
    }

    if (!hasSameStreamingIdentity(updated[existingIndex], incoming)) {
      continue;
    }

    if (isAsyncQuestionCardMessage(incoming)) {
      updated[existingIndex] = replaceAsyncQuestionCardMessage(updated[existingIndex], incoming);
      mutableIndexes.add(existingIndex);
      continue;
    }
    if (isAsyncQuestionCardMessage(updated[existingIndex])) {
      continue;
    }

    if (!mutableIndexes.has(existingIndex)) {
      updated[existingIndex] = cloneStreamingMessage(updated[existingIndex]);
      mutableIndexes.add(existingIndex);
    }
    appendStreamingContents(updated[existingIndex], incoming);
  }

  return mergeAsyncQuestionUpdates(updated, asyncQuestionUpdates);
}

function isAsyncQuestionCardMessage(message: ExecutionMessage): boolean {
  return message.additionalProperties?.type === ASYNC_QUESTION_MESSAGE_TYPE;
}

function replaceAsyncQuestionCardMessage<T extends ExecutionMessage>(existing: T, incoming: T): T {
  const replacement = cloneMessage(incoming);
  if (!replacement.createdAt && existing.createdAt) replacement.createdAt = existing.createdAt;
  if (!replacement.streamingScopeId && existing.streamingScopeId) {
    replacement.streamingScopeId = existing.streamingScopeId;
  }
  const current = readAsyncQuestionCard(existing.additionalProperties?.asyncQuestion);
  const next = readAsyncQuestionCard(incoming.additionalProperties?.asyncQuestion);
  if (
    current &&
    next &&
    current.sourceTurnId === next.sourceTurnId &&
    current.cardId === next.cardId
  ) {
    const asyncQuestion = mergeAsyncQuestionCard(current, next);
    if (asyncQuestion !== next) {
      replacement.additionalProperties = {
        ...incoming.additionalProperties,
        asyncQuestion,
      };
    }
  }
  return replacement;
}

function mergeAsyncQuestionUpdates<T extends ExecutionMessage>(messages: T[], updates: T[]): T[] {
  let updated = messages;
  for (const message of updates) {
    const incoming = getAsyncQuestionUpdate(message);
    if (!incoming) continue;
    const index = findAsyncQuestionCardIndex(updated, incoming);
    if (index < 0) continue;
    const existing = updated[index];
    const current = readAsyncQuestionCard(existing.additionalProperties?.asyncQuestion);
    if (!current) continue;
    const asyncQuestion = mergeAsyncQuestionCard(current, incoming);
    if (asyncQuestion === current) continue;
    if (updated === messages) updated = [...messages];
    const replacement = cloneMessage(existing);
    replacement.additionalProperties = {
      ...existing.additionalProperties,
      asyncQuestion,
    };
    updated[index] = replacement;
  }
  return updated;
}

function findAsyncQuestionCardIndex(
  messages: readonly ExecutionMessage[],
  question: Pick<AsyncQuestionCard, "sourceTurnId" | "cardId">,
): number {
  return messages.findIndex((message) => {
    if (message.additionalProperties?.type !== ASYNC_QUESTION_MESSAGE_TYPE) return false;
    const card = readAsyncQuestionCard(message.additionalProperties.asyncQuestion);
    return card?.sourceTurnId === question.sourceTurnId && card.cardId === question.cardId;
  });
}

export function readAsyncQuestionCard(value: unknown): AsyncQuestionCard | null {
  if (!isRecord(value)) return null;
  if (typeof value.cardId !== "string" || value.cardId.length === 0) return null;
  if (typeof value.sourceTurnId !== "string" || value.sourceTurnId.length === 0) return null;
  if (
    value.status !== "pending" &&
    value.status !== "sending" &&
    value.status !== "answered" &&
    value.status !== "cancelled"
  )
    return null;
  if (!Array.isArray(value.questions) || value.questions.length === 0) return null;
  if (
    !value.questions.every(
      (question) =>
        isRecord(question) &&
        typeof question.title === "string" &&
        (question.options === undefined ||
          question.options === null ||
          (Array.isArray(question.options) &&
            question.options.every((option) => typeof option === "string"))),
    )
  ) {
    return null;
  }
  if (
    value.answers !== undefined &&
    value.answers !== null &&
    (!Array.isArray(value.answers) || !value.answers.every((answer) => typeof answer === "string"))
  ) {
    return null;
  }
  return value as AsyncQuestionCard;
}

function isTerminalAsyncQuestionStatus(status: AsyncQuestionCard["status"]): boolean {
  return status === "answered" || status === "cancelled";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mergeStreamingMessagesById<T extends ExecutionMessage>(messages: T[]): T[] {
  return mergeStreamingMessages([], messages);
}

/**
 * 重放 Turn 时移除该 Turn 的现有消息，同时保留输入消息与其他 Turn 的消息。
 * Clears existing messages in a turn before replay while preserving its input and every other turn.
 */
export function resetTurnForReplay<T extends ExecutionMessage>(messages: T[], turnId: string): T[] {
  return messages.filter((message) => {
    if (getMessageStreamingScopeId(message) !== turnId) return true;
    return isUserTurnMessage(message) && !isSteerUserMessage(message);
  });
}

/**
 * Replaces all messages in one streaming turn while preserving the position of
 * that turn and every message belonging to other turns.
 */
export function replaceStreamingScope<T extends ExecutionMessage>(
  messages: T[],
  replacement: readonly T[],
  streamingScopeId: string,
): T[] {
  const firstMatchIndex = messages.findIndex(
    (message) => getMessageStreamingScopeId(message) === streamingScopeId,
  );
  const remaining = messages.filter(
    (message) => getMessageStreamingScopeId(message) !== streamingScopeId,
  );

  if (firstMatchIndex < 0) {
    return [...remaining, ...replacement];
  }

  remaining.splice(Math.min(firstMatchIndex, remaining.length), 0, ...replacement);
  return remaining;
}
