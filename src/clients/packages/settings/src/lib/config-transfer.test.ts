import assert from "node:assert/strict";
import test from "node:test";

import {
  createImportForm,
  createTransferCopyName,
  exportKey,
  exportRefs,
  getExportSeed,
  importCheckedKeys,
  importRoots,
  normalizeTransferPreview,
  setExportItems,
  setImportItems,
  setTransferDecision,
  toggleExportItem,
  transferCheckedKeys,
  validTransferName,
  type TransferItem,
} from "./config-transfer";

function item(kind: string, key: string, changes: Partial<TransferItem> = {}): TransferItem {
  return {
    kind,
    key,
    id: key,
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

test("quick export accepts a supported kind and preserves the identifier", () => {
  assert.deepEqual(getExportSeed("?kind=Agent&id=019b0000-0000-7000-8000-000000000001"), {
    roots: ["Agent/019b0000-0000-7000-8000-000000000001"],
    excluded: [],
  });
  assert.deepEqual(getExportSeed("?kind=Unknown&id=agent-1"), { roots: [], excluded: [] });
  assert.deepEqual(exportRefs(["Agent/agent-1", "Skill/skill-1"]), [
    { kind: "Agent", id: "agent-1" },
    { kind: "Skill", id: "skill-1" },
  ]);
});

test("one click selects an agent after clearing its export group", () => {
  const agent = item("Agent", "Pi");
  const cleared = setExportItems({ roots: ["Agent/Pi"], excluded: [] }, [agent], false);
  const checked = transferCheckedKeys(cleared.roots, cleared.excluded, [agent]);
  assert.deepEqual(toggleExportItem(cleared, agent, checked), {
    roots: ["Agent/Pi"],
    excluded: [],
  });
});

test("one click deselects a kept export dependency and another restores it as a dependency", () => {
  const provider = item("Provider", "shared", {
    selected: true,
    root: true,
    requiredBy: ["Agent/reviewer"],
  });
  const kept = { roots: ["Agent/reviewer", "Provider/shared"], excluded: [] };
  const removed = toggleExportItem(kept, provider, new Set(kept.roots));
  assert.deepEqual(removed, { roots: ["Agent/reviewer"], excluded: ["Provider/shared"] });
  const checked = transferCheckedKeys(removed.roots, removed.excluded, [provider]);
  assert.deepEqual(toggleExportItem(removed, provider, checked), {
    roots: ["Agent/reviewer"],
    excluded: [],
  });
});

test("export selection preserves independently kept and shared dependencies", () => {
  const dependency = item("Provider", "provider", {
    selected: true,
    requiredBy: ["Agent/first", "Agent/second"],
  });
  const selection = { roots: ["Agent/first", "Agent/second"], excluded: [] };
  const kept = setExportItems(selection, [dependency], true);
  assert.deepEqual(kept.roots, ["Agent/first", "Agent/second", "Provider/provider"]);
  assert.deepEqual(toggleExportItem(kept, item("Agent", "first"), new Set(kept.roots)).roots, [
    "Agent/second",
    "Provider/provider",
  ]);
  const checked = transferCheckedKeys(selection.roots, selection.excluded, [dependency]);
  const removed = toggleExportItem(selection, dependency, checked);
  assert.deepEqual(removed.excluded, [exportKey(dependency)]);
  assert.deepEqual(toggleExportItem(removed, dependency, new Set(removed.roots)), selection);
});

test("import selection keeps explicit dependencies and replaces decisions per item", () => {
  const agent = item("Agent", "reviewer", { selected: true, root: true });
  const provider = item("Provider", "shared", {
    selected: true,
    root: true,
    requiredBy: ["Agent/reviewer"],
  });
  const preview = {
    previewVersion: "v1",
    canApply: true,
    encrypted: false,
    items: [agent, provider],
    issues: [],
  };
  const options = { excluded: [], decisions: [], confirmRemote: false };
  assert.deepEqual(importRoots(options, preview.items), ["Agent/reviewer", "Provider/shared"]);
  const next = setImportItems(options, preview, [agent], false);
  assert.deepEqual(next.selected, ["Provider/shared"]);
  assert.deepEqual(next.excluded, ["Agent/reviewer"]);
  const renamed = setTransferDecision(next, {
    kind: "Provider",
    key: "shared",
    action: "rename",
    newName: "copy",
  });
  const mapped = setTransferDecision(renamed, {
    kind: "Provider",
    key: "shared",
    action: "map",
    targetId: "target",
  });
  assert.deepEqual(mapped.decisions, [
    { kind: "Provider", key: "shared", action: "map", targetId: "target" },
  ]);
});

test("import dependencies follow remaining roots and respect exclusions", () => {
  const items = [
    item("Agent", "first", { root: true, selected: true }),
    item("Agent", "second", { root: true, selected: true }),
    item("ModelProvider", "binding", {
      selected: true,
      requiredBy: ["Agent/first", "Agent/second"],
    }),
    item("Provider", "shared", { selected: true, requiredBy: ["ModelProvider/binding"] }),
  ];
  const options = { selected: ["Agent/second"], excluded: [], decisions: [], confirmRemote: false };
  assert.deepEqual(
    [...importCheckedKeys(options, items)],
    ["Agent/second", "ModelProvider/binding", "Provider/shared"],
  );
  assert.deepEqual(
    [...importCheckedKeys({ ...options, excluded: ["ModelProvider/binding"] }, items)],
    ["Agent/second"],
  );
  assert.deepEqual([...importCheckedKeys({ ...options, selected: [] }, items)], []);
});

test("copy names respect type limits, aliases, and existing names", () => {
  const occupied = new Set(["Skill/review-copy", "Connection/account-copy"]);
  assert.equal(createTransferCopyName("Skill", "review", occupied), "review-copy-2");
  assert.equal(createTransferCopyName("Skill", "review", occupied), "review-copy-3");
  assert.equal(createTransferCopyName("Connection", "account", occupied), "account-copy-2");
  const provider = createTransferCopyName("Provider", "x".repeat(64), occupied);
  const skill = createTransferCopyName("Skill", "X".repeat(64), occupied);
  assert.equal(provider.length, 64);
  assert.equal(skill.length, 64);
  assert.ok(validTransferName("Skill", skill));
  assert.equal(validTransferName("Connection", "Invalid Alias"), false);
  assert.equal(validTransferName("Agent", "x".repeat(201)), false);
});

test("preview normalizes optional lists and multipart keeps credentials out of options", () => {
  const preview = normalizeTransferPreview({
    previewVersion: "v1",
    canApply: false,
    encrypted: true,
    issues: [],
    items: [
      {
        kind: "Agent",
        key: "reviewer",
        name: "Reviewer",
        selected: true,
        root: true,
        external: false,
        action: "create",
      },
    ],
  });
  assert.deepEqual(preview.items[0].secrets, []);
  const file = new File(["apiVersion: agw/v1"], "config.yaml", { type: "application/yaml" });
  const form = createImportForm(
    file,
    { excluded: [], decisions: [], confirmRemote: false },
    "password",
    {
      "credential-1": "secret",
      "credential-2": "",
    },
  );
  assert.equal(form.get("file"), file);
  assert.equal(form.get("password"), "password");
  assert.equal(form.get("secretValues"), '{"credential-1":"secret"}');
  assert.equal(form.get("options"), '{"excluded":[],"decisions":[],"confirmRemote":false}');
});
