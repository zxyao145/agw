import type { AiMessage } from "@agw/api";
import {
  getMessageStreamingScopeId,
  getStreamingIdentity,
  isSteerUserMessage,
  isUserTurnMessage,
} from "@agw/execution-core";

export function liveMessageScope(message: AiMessage, activeScope: string | null) {
  const turn = message.additionalProperties?.turnId;
  const turnId = typeof turn === "string" && turn.trim() ? turn : null;
  return getMessageStreamingScopeId(message) ?? turnId ?? activeScope ?? message.messageId;
}

export function mergeOlderHistory(olderMessages: AiMessage[], currentMessages: AiMessage[]) {
  const turns = new Set<string>();
  for (const message of olderMessages) {
    const turn = getMessageStreamingScopeId(message);
    if (turn) turns.add(turn);
  }
  return mergeRecoveredHistory(olderMessages, currentMessages, turns);
}

/**
 * 按历史顺序保留消息，在共有消息之间插入实时更新。
 * Keep saved messages in order and insert live updates between shared messages.
 */
export function mergeRecoveredHistory(
  history: AiMessage[],
  live: AiMessage[],
  completeTurns: ReadonlySet<string>,
) {
  const saved = new Map<string, number>();
  const turns = new Map<string, { start: number; end: number }>();
  for (const [index, message] of history.entries()) {
    saved.set(getStreamingIdentity(message), index);
    const turn = getMessageStreamingScopeId(message);
    if (turn) turns.set(turn, { start: turns.get(turn)?.start ?? index, end: index + 1 });
  }

  const rows = history.slice();
  const insertions = new Map<number, AiMessage[]>();
  let pending: AiMessage[] = [];
  for (const [index, message] of live.entries()) {
    const turn = getMessageStreamingScopeId(message);
    const position = saved.get(getStreamingIdentity(message));
    if (position !== undefined) {
      if (turn && completeTurns.has(turn)) {
        // 补入分页之外的 Result 时仍需历史序号。Off-page Results still need the saved sequence.
        const conversationSequence = history[position].additionalProperties?.conversationSequence;
        rows[position] =
          conversationSequence === undefined
            ? message
            : {
                ...message,
                additionalProperties: { ...message.additionalProperties, conversationSequence },
              };
      }
      continue;
    }

    pending.push(message);
    const next = live[index + 1];
    const sameTurn = next && getMessageStreamingScopeId(next) === turn;
    const nextPosition = sameTurn ? saved.get(getStreamingIdentity(next)) : undefined;
    if (sameTurn && nextPosition === undefined) continue;

    // 分页可能缺少本轮开头。其余实时消息放在下一条共有消息之前，或本轮末尾。
    // A page may omit the start of a turn. Other updates precede the next shared row or end the turn.
    const range = turn ? turns.get(turn) : undefined;
    const startsTurn = isUserTurnMessage(pending[0]) && !isSteerUserMessage(pending[0]);
    const at = (startsTurn ? range?.start : (nextPosition ?? range?.end)) ?? history.length;
    const existing = insertions.get(at);
    if (existing) existing.push(...pending);
    else insertions.set(at, pending);
    pending = [];
  }

  if (!insertions.size) return rows;
  const result: AiMessage[] = [];
  for (const [index, message] of rows.entries()) {
    const before = insertions.get(index);
    if (before) result.push(...before);
    result.push(message);
  }
  return result.concat(insertions.get(rows.length) ?? []);
}
