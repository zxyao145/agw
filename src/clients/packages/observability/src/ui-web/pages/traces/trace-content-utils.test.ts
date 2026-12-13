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
    { modelContent: "messages" },
  );

  assert.deepEqual(result, {
    values: ["first message", "second message"],
    kind: "text",
    truncated: false,
  });
});

test("missing content, absent roles, and truncated values remain distinct", () => {
  assert.deepEqual(getTraceContentView(content(null, false), "No messages"), {
    values: ["Content not recorded"],
    kind: "placeholder",
    truncated: false,
  });
  assert.deepEqual(getTraceContentView(content(null), "No messages"), {
    values: ["No messages"],
    kind: "placeholder",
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
    { modelContent: "messages" },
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
    { modelContent: "messages" },
  );

  assert.deepEqual(result.values, ["No text response"]);
});

test("tool JSON values retain empty arrays, null, strings, and objects", () => {
  const options = { nullAsValue: true };
  assert.deepEqual(getTraceContentView(content("[]"), "Not recorded", options).values, ["[]"]);
  assert.deepEqual(getTraceContentView(content("null"), "Not recorded", options).values, ["null"]);
  assert.deepEqual(getTraceContentView(content('""'), "Not recorded", options).values, ['""']);
  assert.deepEqual(getTraceContentView(content('{"ok":true}'), "Not recorded", options).values, [
    '{\n  "ok": true\n}',
  ]);
});

test("system instructions show decoded text with its original line breaks and indentation", () => {
  const instructions = "# Role\n  Check every item.\n  Keep the original order.";
  const raw = JSON.stringify([{ type: "text", content: instructions }]);

  assert.deepEqual(
    getTraceContentView(content(raw), "No messages", { modelContent: "instructions" }),
    {
      values: [instructions],
      kind: "text",
      truncated: false,
    },
  );
  assert.deepEqual(
    getTraceContentView(content(raw), "No messages", {
      modelContent: "instructions",
      format: "json",
    }).values,
    [raw],
  );
});

test("JSON view preserves the recorded JSON, clipped payloads and missing-content labels", () => {
  const options = { format: "json" } as const;
  const raw = '{"reference":9007199254740993}';
  const truncated = raw.slice(0, -1);

  assert.deepEqual(getTraceContentView(content(raw), "No messages", options).values, [raw]);
  assert.deepEqual(getTraceContentView(content(truncated, true, true), "No messages", options), {
    values: [truncated],
    kind: "json",
    truncated: true,
  });
  assert.deepEqual(getTraceContentView(content("plain\ntext"), "No messages", options).values, [
    '"plain\\ntext"',
  ]);
  assert.deepEqual(getTraceContentView(content(raw, false), "No messages", options).values, [
    "Content not recorded",
  ]);
});
