import type { Editor } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Mapping, StepMap } from "@tiptap/pm/transform";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { common, createLowlight } from "lowlight";

import { changedBlockRanges, editsTextOutside } from "./changed-ranges";

export const syntax = createLowlight(common);
const key = new PluginKey<DecorationSet>("lowlight");
type Token = { from: number; to: number; className: string };
const tokens = new WeakMap<Node, Token[]>();

function highlight(node: Node, pos: number): Decoration[] {
  let spans = tokens.get(node);
  if (!spans) {
    const language = node.attrs.language;
    const tree =
      language && syntax.registered(language)
        ? syntax.highlight(language, node.textContent)
        : syntax.highlightAuto(node.textContent);
    const result: Token[] = [];
    let offset = 1;
    function visit(children: typeof tree.children, classes: string[]) {
      for (const child of children) {
        if (child.type === "element") {
          const names = child.properties.className;
          visit(child.children, Array.isArray(names) ? classes.concat(names.map(String)) : classes);
        } else if (child.type === "text") {
          const end = offset + child.value.length;
          if (classes.length) result.push({ from: offset, to: end, className: classes.join(" ") });
          offset = end;
        }
      }
    }
    visit(tree.children, []);
    spans = result;
    tokens.set(node, spans);
  }
  return spans.map(({ from, to, className }) =>
    Decoration.inline(pos + from, pos + to, { class: className }, { node }),
  );
}

/** 没有视口的文档同步更新改动范围。Documents without a viewport update changed ranges synchronously. */
export function codeHighlight() {
  const deferred = typeof IntersectionObserver !== "undefined";
  return new Plugin<DecorationSet>({
    key,
    state: {
      init(_, { doc }) {
        if (deferred) return DecorationSet.empty;
        const decorations: Decoration[] = [];
        doc.descendants((node, pos) => {
          if (node.type.name === "codeBlock") decorations.push(...highlight(node, pos));
          return !node.isTextblock;
        });
        return DecorationSet.create(doc, decorations);
      },
      apply(tr, previous) {
        const additions: Decoration[] | undefined = tr.getMeta(key);
        if (additions) return previous.add(tr.doc, additions);
        if (!tr.docChanged) return previous;
        let next = previous.map(tr.mapping, tr.doc);
        if (editsTextOutside(tr, "codeBlock")) return next;
        for (const { from, to } of changedBlockRanges([tr], tr.doc)) {
          const fresh: Decoration[] = [];
          const retained = new Set<Node>();
          tr.doc.nodesBetween(from, to, (node, pos) => {
            if (node.type.name === "codeBlock") {
              if (tr.before.nodeAt(tr.mapping.invert().map(pos)) === node) retained.add(node);
              else if (!deferred) fresh.push(...highlight(node, pos));
            }
            return !node.isTextblock;
          });
          // 等长替换一次清除范围内的装饰，避免逐个删除时反复扫描同一块的全部 token。
          // An equal-size replacement drops the decorations in one pass instead of scanning all tokens per removal.
          if (!retained.size && from < to) {
            next = next.map(new Mapping([new StepMap([from, to - from, to - from])]), tr.doc);
          } else {
            next = next.remove(next.find(from, to, (spec) => !retained.has(spec.node)));
          }
          if (fresh.length) next = next.add(tr.doc, fresh);
        }
        return next;
      },
    },
    props: { decorations: (state) => key.getState(state) },
  });
}

type Block = { position: () => number | undefined; rendered?: Node };
const queues = new WeakMap<Editor, ReturnType<typeof createQueue>>();

function createQueue(editor: Editor) {
  const blocks = new Map<Element, Block>();
  const visible = new Set<Element>();
  let frame = 0;
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) visible.add(entry.target);
        else visible.delete(entry.target);
      }
      schedule();
    },
    { rootMargin: "100% 0px" },
  );

  function schedule() {
    if (!frame && visible.size)
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(render);
      });
  }

  function render() {
    frame = 0;
    if (editor.isDestroyed || document.hidden) return;
    if (editor.view.composing) return schedule();
    const { state } = editor;
    const deadline = performance.now() + 4;
    const additions: Decoration[] = [];
    for (const element of visible) {
      const block = blocks.get(element);
      const pos = block?.position();
      if (!block || pos === undefined) continue;
      const node = state.doc.nodeAt(pos);
      if (node?.type.name !== "codeBlock" || block.rendered === node) continue;
      additions.push(...highlight(node, pos));
      block.rendered = node;
      if (performance.now() >= deadline) {
        schedule();
        break;
      }
    }
    if (additions.length && editor.state === state) {
      editor.view.dispatch(state.tr.setMeta(key, additions).setMeta("addToHistory", false));
    }
  }
  document.addEventListener("visibilitychange", schedule);
  return {
    observe(element: Element, position: Block["position"]) {
      blocks.set(element, { position });
      observer.observe(element);
      return {
        schedule,
        destroy() {
          observer.unobserve(element);
          visible.delete(element);
          blocks.delete(element);
          if (!blocks.size) {
            observer.disconnect();
            cancelAnimationFrame(frame);
            document.removeEventListener("visibilitychange", schedule);
            queues.delete(editor);
          }
        },
      };
    },
  };
}

export function observeCode(editor: Editor, element: Element, position: Block["position"]) {
  if (typeof IntersectionObserver === "undefined") return;
  let queue = queues.get(editor);
  if (!queue) queues.set(editor, (queue = createQueue(editor)));
  return queue.observe(element, position);
}
