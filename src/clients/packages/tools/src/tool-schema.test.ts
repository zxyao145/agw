import assert from "node:assert/strict";
import test from "node:test";
import { setupDomEnvironment } from "@agw/test-harness";

const { React, render, screen, fireEvent } = await setupDomEnvironment();
const { ToolSchema } = await import("./tool-schema.tsx");

test("schema fields show nested arrays, constraints and the expandable original schema", () => {
  const schema = {
    type: "object",
    required: ["questions"],
    properties: { questions: { type: "array", items: { $ref: "#/$defs/question" } } },
    $defs: {
      question: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["single", "multi"], default: "single" },
          next: { $ref: "#/$defs/question" },
        },
      },
    },
  };
  const view = render(
    React.createElement(ToolSchema, { inputSchema: schema, outputSchema: null, extension: true }),
  );
  const questions = screen.getByRole("button", { name: "questions" });
  assert.equal(questions.getAttribute("aria-expanded"), "true");
  assert.equal(screen.getByText("mode").getAttribute("title"), "questions[].mode");
  assert.ok(screen.getByText("object[]"));
  assert.ok(screen.getByText("Required"));
  assert.ok(screen.getByText("Values: single, multi"));
  assert.ok(screen.getByText('Default: "single"'));
  fireEvent.click(questions);
  assert.equal(questions.getAttribute("aria-expanded"), "false");
  assert.equal(screen.queryByText("mode"), null);
  fireEvent.click(questions);
  assert.ok(screen.getByText("mode"));
  const toggle = screen.getByRole("button", { name: "JSON Schema" });
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.ok(
    screen.getByText("mode").compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING,
  );
  assert.deepEqual(JSON.parse(view.container.querySelector("pre")!.textContent!), schema);
  fireEvent.click(toggle);
  assert.equal(view.container.querySelector("pre"), null);
  fireEvent.click(toggle);
  assert.deepEqual(JSON.parse(view.container.querySelector("pre")!.textContent!), schema);
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Response" }), { button: 0 });
  assert.ok(screen.getByText("扩展未声明响应结构"));
  assert.equal(view.container.querySelector("pre"), null);
  view.unmount();
});

test("switching to the response updates the JSON and exposes nested dictionary fields", () => {
  const outputSchema = {
    type: "object",
    properties: {
      annotations: {
        type: ["object", "null"],
        additionalProperties: { type: "object", properties: { notes: { type: "string" } } },
      },
    },
  };
  const view = render(
    React.createElement(ToolSchema, {
      inputSchema: { type: "object", properties: {} },
      outputSchema,
      extension: false,
    }),
  );
  assert.ok(screen.getByText("No parameters."));
  assert.equal(
    screen.getByRole("button", { name: "JSON Schema" }).getAttribute("aria-expanded"),
    "true",
  );
  fireEvent.keyDown(screen.getByRole("tab", { name: "Response" }), { key: "Enter" });
  assert.deepEqual(JSON.parse(view.container.querySelector("pre")!.textContent!), outputSchema);
  const entry = screen.getByRole("button", { name: "[key]" });
  assert.equal(entry.getAttribute("aria-expanded"), "false");
  fireEvent.click(entry);
  assert.ok(screen.getByTitle("annotations[key].notes"));
  view.unmount();
});
