import assert from "node:assert/strict";
import test from "node:test";

import { getTraceContentView } from "./trace-content-utils.ts";
import type { ExecutionTraceContent } from "./execution-trace-types";

const content = (
  value: string | null,
  recorded = true,
  truncated = false,
): ExecutionTraceContent => ({
  recorded,
  truncated,
  value,
});

test("model message content keeps each message in order", () => {
  const result = getTraceContentView(
    content(
      JSON.stringify([
        { role: "user", parts: [{ text: "first message" }] },
        { role: "user", parts: [{ text: "second message" }] },
      ]),
    ),
    "No messages",
    false,
    true,
  );

  assert.deepEqual(result, {
    state: "value",
    values: ["first message", "second message"],
    truncated: false,
  });
});

test("missing content, absent roles, and truncated values remain distinct", () => {
  assert.deepEqual(getTraceContentView(content(null, false), "No messages"), {
    state: "missing",
    values: ["Content not recorded"],
    truncated: false,
  });
  assert.deepEqual(getTraceContentView(content(null), "No messages"), {
    state: "empty",
    values: ["No messages"],
    truncated: false,
  });
  assert.equal(getTraceContentView(content("prompt", true, true), "No messages").truncated, true);
});

test("prompt messages show attachment labels and preserve message order", () => {
  const result = getTraceContentView(
    content(
      JSON.stringify([
        {
          role: "user",
          parts: [
            { type: "text", content: "Check this image" },
            { type: "blob", mime_type: "image/png", content: "aW1hZ2U=" },
          ],
        },
        {
          role: "user",
          parts: [{ type: "uri", uri: "https://example.test/audio", modality: "audio" }],
        },
        { role: "user", parts: [{ type: "file", file_id: "file-1" }] },
        { role: "user", parts: [] },
      ]),
    ),
    "No messages",
    false,
    true,
  );

  assert.deepEqual(result.values, [
    "Check this image\n[image/png attachment]",
    "[audio attachment]",
    "[attachment]",
    "No text in message",
  ]);
});

test("assistant tool-only records show No text response", () => {
  const result = getTraceContentView(
    content(JSON.stringify([{ role: "assistant", tool_calls: [{ id: "call-1" }] }])),
    "No text response",
    false,
    true,
  );

  assert.deepEqual(result.values, ["No text response"]);
});

test("tool JSON values retain empty arrays, null, strings, and objects", () => {
  assert.deepEqual(getTraceContentView(content("[]"), "Not recorded", true).values, ["[]"]);
  assert.deepEqual(getTraceContentView(content("null"), "Not recorded", true).values, ["null"]);
  assert.deepEqual(getTraceContentView(content('""'), "Not recorded", true).values, ['""']);
  assert.deepEqual(getTraceContentView(content('{"ok":true}'), "Not recorded", true).values, [
    '{\n  "ok": true\n}',
  ]);
});
