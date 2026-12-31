import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { createEditHost, fileUri, settle, until } from "../editor/test-edit-host";
import { PreviewDocument, type DocumentState } from "./preview-document";

const original = "- [ ] First\n- [X] Second\n\n| Done |\n| --- |\n| [ ] |\n";

async function open(context: TestContext) {
  const host = createEditHost();
  const name = "preview.md";
  host.files.set(name, original);
  const states: DocumentState[] = [];
  const viewer = new PreviewDocument(
    host.api,
    { name, uri: fileUri(name), projectId: "project-1" },
    (state) => states.push(state),
  );
  context.after(async () => {
    viewer.dispose();
    await settle();
    host.close();
  });
  await until(() => viewer.canSwitchFile, "Preview to load");
  return { host, viewer, name, states };
}

test("consecutive Preview clicks save list items and table cells in order", async (context) => {
  const { host, viewer, name } = await open(context);
  viewer.toggle(0);
  viewer.toggle(1);
  viewer.toggle(2);
  assert.equal(viewer.canSwitchFile, false);
  await until(() => viewer.canSwitchFile, "Preview saves");
  assert.equal(
    host.files.get(name),
    original.replace("[ ] First", "[x] First").replace("[X]", "[ ]").replace("| [ ]", "| [x]"),
  );
  assert.deepEqual(host.notifications, []);
});

test("rapid clicks keep pending changes after a failed automatic save", async (context) => {
  const { host, viewer, name } = await open(context);
  host.failNextWrite = "ERR_NETWORK";
  viewer.toggle(0);
  viewer.toggle(1);
  await until(() => host.notifications.length > 0, "save failure");
  await viewer.flushDraft();
  assert.equal(viewer.session.state, "dirty");
  assert.equal(host.files.get(name), original);
  await viewer.session.save();
  assert.equal(
    host.files.get(name),
    original.replace("[ ] First", "[x] First").replace("[X]", "[ ]"),
  );
});

test("a failed save and subsequent edits remain dirty until the user saves", async (context) => {
  const { host, viewer, name } = await open(context);
  host.failNextWrite = "ERR_NETWORK";
  viewer.toggle(0);
  await until(() => host.notifications.length > 0, "save failure");
  assert.equal(viewer.session.state, "dirty");
  viewer.toggle(1);
  await settle();
  assert.equal(host.files.get(name), original);
  assert.equal(viewer.canSwitchFile, false);
  await viewer.session.save();
  assert.equal(
    host.files.get(name),
    original.replace("[ ] First", "[x] First").replace("[X]", "[ ]"),
  );
});

for (const [answer, label] of ["Overwrite", "Reload", "Cancel"].entries()) {
  test(`Preview handles a file conflict with ${label}`, async (context) => {
    const { host, viewer, name } = await open(context);
    host.files.set(name, "External change\n");
    host.answers.push(answer);
    viewer.toggle(0);
    await until(() => host.messageBoxes.length === 1, "conflict dialog");
    await until(() => ["clean", "dirty"].includes(viewer.session.state), "conflict resolution");
    assert.equal(
      host.files.get(name),
      answer === 0 ? original.replace("[ ] First", "[x] First") : "External change\n",
    );
    assert.equal(viewer.session.state, answer === 2 ? "dirty" : "clean");
  });
}
