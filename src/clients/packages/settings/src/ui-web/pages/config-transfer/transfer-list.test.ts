import assert from "node:assert/strict";
import test from "node:test";
import { setupDomEnvironment } from "@agw/test-harness";

import type { TransferItem } from "../../../lib/config-transfer";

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

test("an issue opens its configuration row when search hides it", async () => {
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
  fireEvent.change(screen.getByRole("searchbox", { name: "Search configurations" }), {
    target: { value: "other" },
  });
  assert.equal(screen.queryByRole("checkbox", { name: "reviewer" }), null);
  fireEvent.click(screen.getByRole("link", { name: "reviewer" }));
  await waitFor(() => assert.equal(document.activeElement?.id, "transfer-row-Agent/reviewer"));
});
