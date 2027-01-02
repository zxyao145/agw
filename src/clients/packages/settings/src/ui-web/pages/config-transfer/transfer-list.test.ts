import assert from "node:assert/strict";
import test from "node:test";
import { setupDomEnvironment } from "@agw/test-harness";

import type { TransferItem } from "../../../lib/config-transfer";
import { formatByteSize, formatTransferKindLabel } from "./transfer-meta";

const { React, fireEvent, render, screen, waitFor } = await setupDomEnvironment();
const { TransferList } = await import("./transfer-list.tsx");

function item(kind: string, key: string, changes: Partial<TransferItem> = {}): TransferItem {
  return {
    kind,
    key,
    name: key,
    selected: false,
    root: false,
    external: false,
    requiredBy: [],
    action: "create",
    allowedActions: ["create"],
    candidates: [],
    differences: [],
    files: [],
    secrets: [],
    ...changes,
  };
}

test("the configuration list shows dependency sources and filters by search", () => {
  const agent = item("Agent", "reviewer", { selected: true, root: true });
  const provider = item("Provider", "shared", { selected: true, requiredBy: ["Agent/reviewer"] });
  const toggles: string[] = [];
  const kept: string[] = [];
  render(
    React.createElement(TransferList, {
      items: [agent, provider],
      checked: (entry) => entry.selected,
      explicit: (entry) => entry.root,
      excluded: () => false,
      selectable: () => true,
      onToggle: (entry) => toggles.push(entry.key),
      onGroup: () => {},
      onClearAll: () => {},
      onKeep: (entry) => kept.push(entry.key),
    }),
  );
  assert.ok(screen.getByText("Used by Agent · reviewer"));
  assert.ok(screen.getByRole("checkbox", { name: "shared" }));
  fireEvent.click(screen.getByRole("button", { name: "Keep independently" }));
  assert.deepEqual(kept, ["shared"]);
  fireEvent.click(screen.getByRole("checkbox", { name: "reviewer" }));
  assert.deepEqual(toggles, ["reviewer"]);
  fireEvent.change(screen.getByRole("searchbox", { name: "Search configurations" }), {
    target: { value: "shared" },
  });
  assert.equal(screen.queryByRole("checkbox", { name: "reviewer" }), null);
  assert.ok(screen.getByRole("checkbox", { name: "shared" }));
});

test("category pills, selected-only scope, and group collapse filter visible rows", () => {
  const reviewer = item("Agent", "reviewer", { selected: true, root: true });
  const writer = item("Agent", "writer", { selected: false });
  const binding = item("ModelProvider", "gpt-binding", {
    selected: true,
    requiredBy: ["Agent/reviewer"],
  });
  render(
    React.createElement(TransferList, {
      items: [reviewer, writer, binding],
      checked: (entry) => entry.selected,
      explicit: (entry) => entry.root,
      excluded: () => false,
      selectable: () => true,
      onToggle: () => {},
      onGroup: () => {},
      onClearAll: () => {},
    }),
  );

  // 多子类型分组展示子类型标签。Multi-kind groups display the sub-kind label.
  assert.ok(screen.getByText("Model binding"));

  // Selected 筛选仅保留已选配置。Selected-only scope hides unselected rows.
  fireEvent.click(screen.getByRole("button", { name: "Selected (2)" }));
  assert.equal(screen.queryByRole("checkbox", { name: "writer" }), null);
  assert.ok(screen.getByRole("checkbox", { name: "reviewer" }));
  fireEvent.click(screen.getByRole("button", { name: "Selected (2)" }));
  assert.ok(screen.getByRole("checkbox", { name: "writer" }));

  // 分类胶囊保持固定总数文案（不拼接已选斜杠计数），切换聚焦单个分类。
  // Category pills keep a constant total-count label without slash expansion and isolate a category on click.
  const toolbar = screen.getByRole("toolbar", { name: "Filter by configuration category" });
  const modelsPill = Array.from(toolbar.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes("Models"),
  );
  assert.ok(modelsPill);
  assert.equal(modelsPill.textContent?.includes("/"), false);
  fireEvent.click(modelsPill);
  assert.equal(screen.queryByRole("checkbox", { name: "reviewer" }), null);
  assert.ok(screen.getByRole("checkbox", { name: "gpt-binding" }));
});

test("an issue opens its configuration row even when search or group collapse hides it", async () => {
  const agent = item("Agent", "reviewer");
  render(
    React.createElement(TransferList, {
      items: [agent],
      issues: [
        {
          kind: "Agent",
          key: "reviewer",
          reason: "missingCredential",
          message: "Provide a credential.",
          blocking: true,
        },
      ],
      checked: () => true,
      explicit: () => true,
      excluded: () => false,
      selectable: () => true,
      onToggle: () => {},
      onGroup: () => {},
      onClearAll: () => {},
    }),
  );

  // 折叠 Agents 分组并输入不匹配搜索词。Collapse the Agents group and filter it out via search.
  const collapseButton = screen
    .getAllByRole("button")
    .find(
      (btn) => btn.getAttribute("aria-expanded") === "true" && btn.textContent?.includes("Agents"),
    );
  assert.ok(collapseButton);
  fireEvent.click(collapseButton);
  fireEvent.change(screen.getByRole("searchbox", { name: "Search configurations" }), {
    target: { value: "other" },
  });
  assert.equal(screen.queryByRole("checkbox", { name: "reviewer" }), null);

  fireEvent.click(screen.getByRole("link", { name: "reviewer" }));
  await waitFor(() => assert.equal(document.activeElement?.id, "transfer-row-Agent/reviewer"));
});

test("transfer metadata helpers format sizes and kind labels cleanly", () => {
  assert.equal(formatByteSize(512), "512 B");
  assert.equal(formatByteSize(2048), "2.0 KB");
  assert.equal(formatByteSize(2 * 1024 * 1024), "2.0 MB");
  assert.equal(formatTransferKindLabel("ModelProvider"), "Model binding");
  assert.equal(formatTransferKindLabel("McpServer"), "MCP server");
  assert.equal(formatTransferKindLabel("Installation"), "Plugin");
});
