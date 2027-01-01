import type { RootContent } from "hast";
import type { ElementContent } from "hast";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import { common, createLowlight } from "lowlight";

const highlighter = createLowlight(
  Object.fromEntries(Object.entries(common).filter(([name]) => name !== "plaintext")),
);
highlighter.register({ dockerfile });
const MAX_HIGHLIGHT_BYTES = 512 * 1024;

function splitNode(node: RootContent): RootContent[][] {
  if (node.type === "text")
    return node.value.split("\n").map((value) => (value ? [{ ...node, value }] : []));
  if (node.type !== "element") return [[node]];
  return splitChildren(node.children).map((children) =>
    children.length > 0 ? [{ ...node, children: children as ElementContent[] }] : [],
  );
}

function splitChildren(children: readonly RootContent[]): RootContent[][] {
  const lines: RootContent[][] = [[]];
  for (const child of children) {
    const parts = splitNode(child);
    for (const node of parts[0]) lines.at(-1)!.push(node);
    for (let index = 1; index < parts.length; index++) lines.push(parts[index]!);
  }
  return lines;
}

/** 根据文件名选择 highlighter 语言。Selects a highlighter language from the file name. */
export function languageForPath(path: string): string | null {
  const name = path.split(/[\\/]/u).at(-1)?.toLowerCase() ?? "";
  const language =
    name === "dockerfile" || name === "makefile"
      ? name
      : name.startsWith(".") || !name.includes(".")
        ? ""
        : name.slice(name.lastIndexOf(".") + 1);
  return language && highlighter.registered(language) ? language : null;
}

/** 按行高亮不超过 512 KiB 的完整文件。Highlights a complete file up to 512 KiB, split by line. */
export function highlightLines(content: string, path: string): RootContent[][] | null {
  const language = languageForPath(path);
  if (!language || content.length > MAX_HIGHLIGHT_BYTES) return null;
  if (new TextEncoder().encode(content).byteLength > MAX_HIGHLIGHT_BYTES) return null;
  return splitChildren(highlighter.highlight(language, content).children);
}
