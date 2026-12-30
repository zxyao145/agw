import type { Editor, EditorEvents } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import GithubSlugger from "github-slugger";

import { fileReferenceName } from "../markdown/file-reference";
import { isOutlineLevel, outlineLabel, sameOutline, type OutlineHeading } from "../shared/outline";
import { editsTextOutside } from "./changed-ranges";

/** 锚点包含全部六级标题，按 Preview 的顺序编号。Anchors include all six levels, numbered in Preview order. */
export function headingPosition(doc: ProseMirrorNode, id: string): number | null {
  const slugger = new GithubSlugger();
  const footnotes = new Map<string, number>();
  function leafText(node: ProseMirrorNode): string {
    if (node.type.name === "fileReference") return fileReferenceName(node.attrs.path);
    if (node.type.name === "rawInline") return String(node.attrs.raw);
    if (node.type.name !== "footnoteReference") return "";
    const label = String(node.attrs.label);
    if (!footnotes.has(label)) footnotes.set(label, footnotes.size + 1);
    return String(footnotes.get(label));
  }

  let position: number | null = null;
  doc.descendants((node, pos) => {
    if (position !== null) return false;
    if (node.type.name === "footnoteReference") leafText(node);
    if (node.type.name !== "heading") return true;
    if (slugger.slug(node.textBetween(0, node.content.size, "", leafText)) === id) position = pos;
    return false;
  });
  return position;
}

export function focusHeading(editor: Editor, pos: number): void {
  editor.commands.focus(pos + 1, { scrollIntoView: false });
  (editor.view.nodeDOM(pos) as HTMLElement).scrollIntoView({ block: "start" });
}

export class EditOutline {
  private document: ProseMirrorNode | undefined;
  private currentHeadings: readonly OutlineHeading[] = [];
  private positions: number[] = [];
  private readonly listeners = new Set<() => void>();

  public constructor(private readonly editor: Editor) {
    this.update();
    editor.on("transaction", this.onTransaction);
  }

  /** 大纲中的标题不变时为同一个数组。The same array while the outline headings are unchanged. */
  public get headings(): readonly OutlineHeading[] {
    return this.currentHeadings;
  }

  /** 返回第 index 项的标题节点位置，越界时抛出。Returns the heading's position and throws if out of range. */
  public position(index: number): number {
    const position = this.positions[index];
    if (position === undefined) throw new RangeError(`No outline heading at index ${index}.`);
    return position;
  }

  /** 供 useSyncExternalStore 订阅大纲变化。Subscribes to outline changes for useSyncExternalStore. */
  public readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public dispose(): void {
    this.editor.off("transaction", this.onTransaction);
    this.listeners.clear();
  }

  private readonly onTransaction = ({
    transaction,
    appendedTransactions,
  }: EditorEvents["transaction"]): void => {
    const { doc } = this.editor.state;
    if (doc === this.document) return;
    const transactions = [transaction, ...appendedTransactions];
    if (
      transaction.before === this.document &&
      transactions.every((tr) => editsTextOutside(tr, "heading"))
    ) {
      // 每步只替换一个非标题文本块里的文字，只有它后面的标题会移动。
      // Each step replaces text within one non-heading block. Only later headings shift.
      for (const tr of transactions) {
        for (const map of tr.mapping.maps) {
          map.forEach((from, end, _start, nextEnd) => {
            const delta = nextEnd - end;
            if (!delta) return;
            for (let i = this.positions.length - 1; i >= 0 && this.positions[i]! > from; i--)
              this.positions[i] = this.positions[i]! + delta;
          });
        }
      }
      this.document = doc;
      return;
    }
    this.update();
  };

  private update(): void {
    const { doc } = this.editor.state;
    if (this.document === doc) return;
    this.document = doc;

    const headings: OutlineHeading[] = [];
    const positions: number[] = [];
    doc.descendants((node, pos) => {
      // 表格单元格只包含 paragraph。Table cells contain only paragraphs.
      if (node.type.name !== "heading") {
        return node.type.name !== "table" && !node.isTextblock && !node.isAtom;
      }
      const level = node.attrs.level;
      if (!isOutlineLevel(level)) return false;
      const label = outlineLabel(
        node.textBetween(0, node.content.size, "", (leaf) => {
          if (leaf.type.name === "fileReference") return fileReferenceName(leaf.attrs.path);
          return leaf.type.name === "rawInline" ? String(leaf.attrs.raw) : " ";
        }),
      );
      if (label) {
        headings.push({ level, label });
        positions.push(pos);
      }
      return false;
    });

    this.positions = positions;
    if (sameOutline(headings, this.currentHeadings)) return;
    this.currentHeadings = headings;
    for (const listener of this.listeners) listener();
  }
}
