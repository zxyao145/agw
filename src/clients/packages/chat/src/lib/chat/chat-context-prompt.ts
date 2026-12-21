import { buildFileCommentPrompt } from "./file-comment-prompt";
import type { LineComment } from "@agw/projects";

const CHAT_CONTEXT_SUFFIX =
  /^<chat_context>([\s\S]*?)<\/chat_context>(?:\r?\n\r?\n(<file_comments>[\s\S]*<\/file_comments>))?\s*$/u;

/** 仅提取追加在正文和可选文件批注之间的上下文。Extract only the context appended before optional file comments. */
export function parseChatContextPrompt(input: string) {
  const start = input.lastIndexOf("\n<chat_context>") + 1;
  const block = CHAT_CONTEXT_SUFFIX.exec(input.slice(start));
  if (!block) return null;
  const [, json, comments] = block;

  let context: unknown;
  try {
    context = JSON.parse(json);
  } catch {
    return null;
  }
  if (!context || typeof context !== "object" || Array.isArray(context)) return null;
  const values = Object.values(context);
  if (!values.length || values.some((value) => typeof value !== "string")) return null;

  const text = [input.slice(0, start).trimEnd(), comments].filter(Boolean).join("\n\n");
  return { text, context: context as Record<string, string> };
}

export function buildChatContextPrompt(
  input: string,
  context: Readonly<Record<string, string>>,
  comments: readonly LineComment[] = [],
): string {
  const contextBlock = Object.keys(context).length
    ? `<chat_context>\n${JSON.stringify(context, null, 2)}\n</chat_context>`
    : "";
  const prompt = [input.trim(), contextBlock].filter(Boolean).join("\n\n");
  return buildFileCommentPrompt(prompt, comments);
}

export function createChatContextPromptBuilder(
  context: Readonly<Record<string, string>>,
  comments: readonly LineComment[],
): (input: string) => string {
  const contextSnapshot = { ...context };
  const commentSnapshot = comments.map((comment) => ({ ...comment }));
  return (input) => buildChatContextPrompt(input, contextSnapshot, commentSnapshot);
}
