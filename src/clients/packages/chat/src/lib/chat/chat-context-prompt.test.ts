import assert from "node:assert/strict";
import test from "node:test";

import type { LineComment } from "@agw/projects";
import {
  buildChatContextPrompt,
  createChatContextPromptBuilder,
  parseChatContextPrompt,
} from "./chat-context-prompt";

function comment(): LineComment {
  return {
    id: "comment-1",
    side: "current",
    filePath: "notes/plan.md",
    lineNumber: 4,
    content: "Keep the relative path.",
    timestamp: new Date("2026-08-19T00:00:00Z"),
  };
}

test("context prompt appends context before file comments", () => {
  const prompt = buildChatContextPrompt("review this", { projectRelativePath: "notes/plan.md" }, [
    comment(),
  ]);

  assert.ok(
    prompt.startsWith(
      'review this\n\n<chat_context>\n{\n  "projectRelativePath": "notes/plan.md"\n}\n</chat_context>',
    ),
  );
  assert.ok(prompt.includes('"comment": "Keep the relative path."'));
  assert.ok(prompt.indexOf("<chat_context>") < prompt.indexOf("<file_comments>"));
});

test("context prompt omits empty context and blank text", () => {
  assert.equal(buildChatContextPrompt("  text  ", {}), "text");
  assert.equal(
    buildChatContextPrompt("  ", { projectRelativePath: "notes/plan.md" }).startsWith(
      "<chat_context>",
    ),
    true,
  );
});

test("only the appended context is removed, keeping examples and file comments", () => {
  const input = buildChatContextPrompt("Example", { projectId: "example" }) + "\n\n<chat_context>";
  const context = { projectRelativePath: "a&b.md", selection: "one\ntwo" };
  const prompt = buildChatContextPrompt(input, context, [comment()]);
  assert.deepEqual(parseChatContextPrompt(prompt), {
    text: buildChatContextPrompt(input, {}, [comment()]),
    context,
  });
  const windowsPrompt = buildChatContextPrompt("", context).replaceAll("\n", "\r\n");
  assert.deepEqual(parseChatContextPrompt(windowsPrompt), { text: "", context });
});

test("incomplete, malformed and non-trailing context stays in the message", () => {
  for (const text of [
    "<chat_context>\n{}",
    "<chat_context>\ninvalid\n</chat_context>",
    "<chat_context>\n[]\n</chat_context>",
    "<chat_context>\n{}\n</chat_context>",
    '<chat_context>\n{"a":1}\n</chat_context>',
    buildChatContextPrompt("Example", { branch: "main" }) + "\nmore text",
  ]) {
    assert.equal(parseChatContextPrompt(text), null);
  }
});

test("queued prompt builder retains its context and comments snapshot", () => {
  const context = { projectRelativePath: "notes/plan.md" };
  const fileComment = comment();
  const createPrompt = createChatContextPromptBuilder(context, [fileComment]);
  context.projectRelativePath = "notes/other.md";
  fileComment.content = "Changed after submit";

  const prompt = createPrompt("review");
  assert.ok(prompt.includes('"projectRelativePath": "notes/plan.md"'));
  assert.ok(prompt.includes('"comment": "Keep the relative path."'));
  assert.equal(prompt.includes("Changed after submit"), false);
});
