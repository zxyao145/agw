import assert from "node:assert/strict";
import test from "node:test";

import { Editor } from "@tiptap/core";
import { Fragment, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { act } from "react";

import { parseEditorMarkdown } from "../editor/markdown-parser";
import { calloutBackspace, calloutEnter } from "./callout-commands";
import { CalloutView } from "./callout-view";
import { canTurnIntoSelection, turnInto } from "./block-commands";
import { editChatLocation } from "./edit-chat-location";
import { EditorInputRules } from "./editor-input-rules";
import { editorExtensions } from "./editor-extensions";
import { loadMarkdown } from "./markdown-loader";
import { writeMarkdown } from "./markdown-writer";
import { openMarkdown } from "./test-editor";
import { typeText } from "./test-edit-host";

function textblock(editor: Editor, text: string): { node: ProseMirrorNode; position: number } {
  let result: { node: ProseMirrorNode; position: number } | null = null;
  editor.state.doc.descendants((node, position) => {
    if (result === null && node.isTextblock && node.textContent === text) {
      result = { node, position };
    }
    return result === null;
  });
  assert.ok(result, `No text block reads "${text}".`);
  return result;
}

function startOf(editor: Editor, text: string): number {
  const found = textblock(editor, text);
  return found.position + 1;
}

function replaceText(editor: Editor, oldText: string, newText: string): void {
  const { node, position } = textblock(editor, oldText);
  editor.view.dispatch(
    editor.state.tr.replaceWith(
      position + 1,
      position + 1 + node.content.size,
      newText ? editor.schema.text(newText) : Fragment.empty,
    ),
  );
}

function calloutPosition(editor: Editor): number {
  let result: number | null = null;
  editor.state.doc.descendants((node, position) => {
    if (result === null && node.type.name === "callout") result = position;
    return result === null;
  });
  assert.notEqual(result, null, "No Callout node exists.");
  return result!;
}

function setCalloutKind(editor: Editor, kind: string): void {
  const position = calloutPosition(editor);
  const node = editor.state.doc.nodeAt(position)!;
  editor.view.dispatch(editor.state.tr.setNodeMarkup(position, undefined, { ...node.attrs, kind }));
}

test("Mixed writes changed title, body and kind, then reads the same document", () => {
  const { editor, baseline } = openMarkdown("> [!tip]- Old title\n> Old body");
  try {
    setCalloutKind(editor, "warning");
    replaceText(editor, "Old title", "New title");
    replaceText(editor, "Old body", "New body");

    const written = writeMarkdown(baseline, editor.state.doc);
    assert.ok(written);
    assert.equal(written.text, "> [!warning]- New title\n> New body");
    assert.deepEqual(
      JSON.parse(JSON.stringify(parseEditorMarkdown(written.text).content)),
      JSON.parse(JSON.stringify(editor.state.doc.toJSON().content)),
    );
  } finally {
    editor.destroy();
  }
});

test("the first divider and indented code body are written in portable forms", () => {
  const divider = openMarkdown("> [!note]\n> ***");
  const code = openMarkdown("> [!note]\n>     first\n>     second");
  try {
    setCalloutKind(divider.editor, "todo");
    const dividerText = writeMarkdown(divider.baseline, divider.editor.state.doc)?.text;
    assert.equal(dividerText, "> [!todo]\n> ***");

    setCalloutKind(code.editor, "todo");
    const codeText = writeMarkdown(code.baseline, code.editor.state.doc)?.text;
    assert.equal(codeText, "> [!todo]\n> ```\n> first\n> second\n> ```");
  } finally {
    divider.editor.destroy();
    code.editor.destroy();
  }
});

test("Turn into wraps only the current block and is unavailable in a Callout title", () => {
  const loaded = openMarkdown("> [!note] Title\n> Body");
  try {
    const titleStart = startOf(loaded.editor, "Title");
    loaded.editor.commands.setTextSelection(titleStart);
    assert.equal(canTurnIntoSelection(loaded.editor.state), false);
    loaded.editor.commands.setTextSelection(startOf(loaded.editor, "Body"));
    assert.equal(canTurnIntoSelection(loaded.editor.state), true);
    turnInto(loaded.editor, "callout");

    const outer = loaded.editor.state.doc.firstChild!;
    assert.equal(outer.type.name, "callout");
    assert.equal(outer.childCount, 2);
    assert.equal(outer.child(1).type.name, "callout");
    assert.equal(outer.child(1).child(1).textContent, "Body");
  } finally {
    loaded.editor.destroy();
  }
});

test("the Mixed Callout type picker updates the node and icon", async () => {
  const loaded = openMarkdown("> [!tip] Body");
  const position = calloutPosition(loaded.editor);
  const node = loaded.editor.state.doc.nodeAt(position)!;
  let view: CalloutView | undefined;
  await act(async () => {
    view = new CalloutView(node, loaded.editor, () => position);
  });
  assert.ok(view);
  const calloutView = view;
  try {
    const select = calloutView.dom.querySelector<HTMLSelectElement>(".callout-type-select")!;
    assert.equal(select.value, "tip");
    select.value = "warning";
    await act(async () => {
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      calloutView.update(loaded.editor.state.doc.nodeAt(position)!);
    });
    assert.equal(loaded.editor.state.doc.nodeAt(position)?.attrs.kind, "warning");
    assert.equal(calloutView.dom.dataset.calloutColor, "amber");
    assert.ok(calloutView.dom.querySelector(".callout-icon svg"));
  } finally {
    await act(async () => calloutView.destroy());
    loaded.editor.destroy();
  }
});

test("Enter and Backspace move between Callout title, body and quote blocks", () => {
  const loaded = openMarkdown("> [!note] beforeAfter\n> Existing");
  try {
    loaded.editor.commands.setTextSelection(startOf(loaded.editor, "beforeAfter") + 6);
    assert.equal(calloutEnter(loaded.editor), true);
    const callout = loaded.editor.state.doc.firstChild!;
    assert.equal(callout.child(0).textContent, "before");
    assert.equal(callout.child(1).textContent, "After");

    loaded.editor.commands.setTextSelection(startOf(loaded.editor, "before"));
    assert.equal(calloutBackspace(loaded.editor), true);
    assert.equal(loaded.editor.state.doc.firstChild?.type.name, "blockquote");
    assert.equal(loaded.editor.state.doc.firstChild?.firstChild?.textContent, "before");
  } finally {
    loaded.editor.destroy();
  }
});

test("Enter leaves a Callout after its final empty body paragraph", () => {
  const empty = openMarkdown("> [!note] title");
  try {
    empty.editor.commands.setTextSelection(startOf(empty.editor, "title") + "title".length);
    assert.equal(calloutEnter(empty.editor), true);
    assert.equal(calloutEnter(empty.editor), true);
    assert.equal(empty.editor.state.doc.child(1).type.name, "paragraph");
  } finally {
    empty.editor.destroy();
  }
});

test("Enter inside the final empty nested list paragraph stays in Callout", () => {
  const loaded = openMarkdown("> [!note]\n> - item");
  try {
    const { position } = textblock(loaded.editor, "item");
    const current = loaded.editor.state.doc.nodeAt(position)!;
    loaded.editor.view.dispatch(
      loaded.editor.state.tr.replaceWith(
        position + 1,
        position + 1 + current.content.size,
        Fragment.empty,
      ),
    );
    loaded.editor.commands.setTextSelection(position + 1);
    assert.equal(calloutEnter(loaded.editor), false);
  } finally {
    loaded.editor.destroy();
  }
});

test("Enter inside the final empty table paragraph stays in Callout", () => {
  const loaded = openMarkdown("> [!note]\n> | a |\n> | --- |\n> | item |");
  try {
    const { position } = textblock(loaded.editor, "item");
    const current = loaded.editor.state.doc.nodeAt(position)!;
    loaded.editor.view.dispatch(
      loaded.editor.state.tr.replaceWith(
        position + 1,
        position + 1 + current.content.size,
        Fragment.empty,
      ),
    );
    loaded.editor.commands.setTextSelection(position + 1);
    assert.equal(calloutEnter(loaded.editor), false);
  } finally {
    loaded.editor.destroy();
  }
});

test("Mixed Chat line numbers start Callout bodies after their header lines", () => {
  for (const [source, text, expected] of [
    ["> [!note] Heading\n> body", "body", 2],
    ["> [!note]\n> > [!tip]\n> > inner", "inner", 3],
  ] as const) {
    const loaded = openMarkdown(source);
    try {
      const location = editChatLocation(loaded.baseline)(startOf(loaded.editor, text));
      assert.equal(location.lineNumber, String(expected), source);
    } finally {
      loaded.editor.destroy();
    }
  }
});

test("typing a callout header at the start of a quote converts the quote", () => {
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [...editorExtensions, EditorInputRules],
    enableContentCheck: true,
  });
  try {
    const loaded = loadMarkdown("> remove\n>\n> body", editor.schema);
    editor.commands.setContent(loaded.doc.content, { emitUpdate: false });
    const start = startOf(editor, "remove");
    editor.commands.setTextSelection({ from: start, to: start + "remove".length });
    editor.commands.deleteSelection();
    typeText(editor, "[!note] ");
    assert.equal(editor.state.doc.firstChild?.type.name, "callout");
    assert.equal(editor.state.doc.firstChild?.attrs.kind, "note");
    assert.equal(editor.state.doc.firstChild?.lastChild?.textContent, "body");
  } finally {
    editor.destroy();
  }
});
