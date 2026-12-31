import type { JSONContent } from "@tiptap/core";
import type { TableCell } from "mdast";
import { fromMarkdown, type Handle } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import { previewSource } from "../markdown/front-matter";

type Marker = { offset: number; cell?: TableCell };

// 保存原文中的位置，等行内链接解析结束后排除引用链接。
// Keep source offsets and exclude reference links after inline parsing finishes.
export function taskOffsets(source: string): number[] {
  const { body, offset: bodyOffset } = previewSource(source);
  const markers: Marker[] = [];
  const collectCell: Handle = function (token) {
    if (this.stack.some((node) => node.type === "footnoteDefinition")) return;
    const offset = token.start.offset + 1;
    const table = this.stack.at(-3);
    const cell = this.stack.at(-1);
    if (cell?.type !== "tableCell" || table?.type !== "table" || table.children.length < 2) return;
    if (/^\[[ xX]\](?:\s|$)/u.test(this.sliceSerialize(token))) markers.push({ offset, cell });
  };
  fromMarkdown(body, {
    extensions: [gfm()],
    mdastExtensions: [
      gfmFromMarkdown(),
      {
        enter: {
          taskListCheck(token) {
            if (!this.stack.some((node) => node.type === "footnoteDefinition"))
              markers.push({ offset: token.start.offset + 1 });
          },
          tableContent: collectCell,
        },
      },
    ],
  });
  return markers
    .filter(({ cell }) => !cell || cell.children[0]?.type === "text")
    .map(({ offset }) => bodyOffset + offset);
}

type Parsed = { document: JSONContent; tasks: JSONContent[] };

export function toggleTask<T extends Parsed>(
  source: string,
  parsed: T,
  offsets: readonly number[],
  index: number,
  render: (text: string) => T,
): { text: string; rendered: T } | null {
  const task = parsed.tasks[index];
  if (!task || offsets.length !== parsed.tasks.length) return null;
  if (
    !offsets.every((offset, i) => {
      const marker = source[offset];
      return parsed.tasks[i].attrs!.checked ? marker === "x" || marker === "X" : marker === " ";
    })
  )
    return null;
  const offset = offsets[index];
  const checked = !task.attrs!.checked;
  const text = source.slice(0, offset) + (checked ? "x" : " ") + source.slice(offset + 1);
  const rendered = render(text);
  const expected = JSON.stringify(parsed.document, (_, value) =>
    value === task.attrs ? { ...task.attrs, checked } : value,
  );
  return JSON.stringify(rendered.document) === expected ? { text, rendered } : null;
}
