import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import test from "node:test";
import { getSchema } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { history, redo, undo } from "@tiptap/pm/history";
import { codeHighlight } from "./code-highlight";
import { editorExtensions } from "./editor-extensions";
import { loadMarkdown } from "./markdown-loader";

test("an edit highlights only the affected code block", async () => {
  const profiler = new Session();
  profiler.connect();
  try {
    await profiler.post("Profiler.enable");
    await profiler.post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
    const calls = async () => {
      const { result } = await profiler.post("Profiler.takePreciseCoverage");
      return result
        .filter(({ url }) => url.endsWith("/lowlight/lib/index.js"))
        .flatMap(({ functions }) => functions)
        .filter(({ functionName }) => functionName === "highlight")
        .reduce((total, fn) => total + fn.ranges[0].count, 0);
    };
    for (const count of [100, 500, 1000]) {
      const schema = getSchema(editorExtensions);
      const { doc } = loadMarkdown(
        "Text\n\n" + "```ts\nconst value = 42;\n```\n\n".repeat(count),
        schema,
      );
      await calls();
      let state = EditorState.create({ doc, plugins: [codeHighlight()] });
      assert.equal(await calls(), count);
      state = state.apply(state.tr.insertText("x", 2));
      assert.equal(await calls(), 0);
      const pos = state.doc.resolve(0).posAtIndex(count / 2);
      state = state.apply(state.tr.insertText("x", pos + 3));
      assert.equal(await calls(), 1);
      state = state.apply(state.tr.setNodeAttribute(pos, "language", "python"));
      assert.equal(await calls(), 1);
      state.apply(state.tr.delete(pos, pos + state.doc.nodeAt(pos)!.nodeSize));
      assert.equal(await calls(), 0);
    }
  } finally {
    profiler.disconnect();
  }
});

for (const count of [100, 500, 1000]) {
  test(`incremental decorations match a full highlight across edits to ${count} blocks`, () => {
    const schema = getSchema(editorExtensions);
    const { doc } = loadMarkdown(
      "Text\n\n" + "```ts\nconst value = 42;\n```\n\n".repeat(count),
      schema,
    );
    const plugin = codeHighlight();
    let state = EditorState.create({ doc, plugins: [plugin, history()] });
    const spans = (current: EditorState) =>
      plugin
        .getState(current)!
        .find()
        .map((decoration) => [
          decoration.from,
          decoration.to,
          (decoration as unknown as { type: { attrs: { class: string } } }).type.attrs.class,
        ]);
    function check() {
      const fresh = schema.nodeFromJSON(state.doc.toJSON());
      assert.deepEqual(spans(state), spans(EditorState.create({ doc: fresh, plugins: [plugin] })));
    }
    const first = plugin.getState(state)!.find()[0].spec;
    state = state.apply(state.tr.insertText("x", 2));
    assert.equal(plugin.getState(state)!.find()[0].spec, first);
    const pos = state.doc.resolve(0).posAtIndex(count / 2);
    state = state.apply(state.tr.insertText("let", pos + 1, pos + 6));
    check();
    state = state.apply(state.tr.setNodeAttribute(pos, "language", "python"));
    check();
    state = state.apply(state.tr.delete(pos, pos + state.doc.nodeAt(pos)!.nodeSize));
    check();
    const pasted = schema.nodes.blockquote.create(null, schema.nodeFromJSON(doc.child(1).toJSON()));
    state = state.apply(state.tr.insert(pos, pasted));
    check();
    assert.ok(
      undo(state, (tr) => {
        state = state.apply(tr);
      }),
    );
    check();
    assert.ok(
      redo(state, (tr) => {
        state = state.apply(tr);
      }),
    );
    check();
  });
}
