import assert from "node:assert/strict";
import test from "node:test";
import { errorNotification } from "./view";

test("Git error notifications preserve the full message up to the Desktop limit", () => {
  const message = "检查".repeat(682) + "\nend";
  assert.equal(Buffer.byteLength(message), 4096);
  assert.deepEqual(errorNotification(new Error(message)), { type: "error", message });
});

test("long Git notifications keep the command and final error within 4 KiB", () => {
  const start = "git commit failed: ";
  const end = "\nsrc/app/layout.tsx: Format issues found.";
  const error = new Error(start + "正在检查文件🔎\n".repeat(300) + end);
  const { message } = errorNotification(error);

  assert.ok(Buffer.byteLength(message) <= 4096);
  assert.ok(message.startsWith(start));
  assert.ok(message.endsWith(end));
  assert.ok(message.includes("…"));
  assert.ok(!message.includes("\uFFFD"));
});
