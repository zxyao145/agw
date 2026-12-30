import type { JSONContent } from "@tiptap/core";
import type { Token, TokenizerExtension } from "marked";
import { parseFragment } from "parse5";

// 仅识别编辑器写出的单个文字节点。链接和图片继续使用 Markdown。
// Recognize only a single text run written by the editor. Links and images stay in Markdown.
const formats = [
  { mark: "highlight", tag: "mark", token: "highlight" },
  { mark: "underline", tag: "u", token: "underline" },
  { mark: "bold", tag: "strong", token: "strong" },
  { mark: "italic", tag: "em", token: "em" },
  { mark: "strike", tag: "del", token: "del" },
  { mark: "code", tag: "code", token: "codespan" },
] as const;

type Format = (typeof formats)[number];

function wrap(text: string, styles: Format[]): string {
  // 避免 marked 把内容当作表格分隔符、链接边界或外层强调标记。
  // Keep literals out of marked's table, link and emphasis delimiter matching.
  const escaped = text.replace(/[&<>\\|[\]`*_~\r\n\t]/g, (char) => `&#${char.charCodeAt(0)};`);
  return styles.reduceRight(
    (inner, { tag }, index) => `<${tag}${index === 0 ? " data-agw" : ""}>${inner}</${tag}>`,
    escaped,
  );
}

export function inlineHtml(node: JSONContent, codeOnly: boolean): JSONContent {
  const styles = formats.filter(
    ({ mark }) =>
      (!codeOnly || mark === "code") && node.marks?.some((entry) => entry.type === mark),
  );
  if (!styles.length) return node;
  return {
    type: "rawInline",
    attrs: { raw: wrap(node.text!, styles) },
    marks: node.marks?.filter((entry) => !styles.some(({ mark }) => entry.type === mark)),
  };
}

export const inlineHtmlTokenizer: TokenizerExtension = {
  name: "agwInlineHtml",
  level: "inline",
  tokenizer(src) {
    if (!src.startsWith("<")) return;
    const outer = formats.find(({ tag }) => src.startsWith(`<${tag} data-agw>`));
    if (!outer) return;
    const close = `</${outer.tag}>`;
    const end = src.indexOf(close);
    if (end < 0) return;
    const raw = src.slice(0, end + close.length);
    // 只读取文字和允许的格式，不向 DOM 插入 HTML。Read text and allowed marks without mounting HTML.
    let children = parseFragment(raw).childNodes;
    const styles: Format[] = [];
    let previous = -1;
    while (children.length === 1 && "tagName" in children[0]) {
      const element = children[0];
      const index = formats.findIndex(({ tag }) => tag === element.tagName);
      if (index <= previous) return;
      styles.push(formats[index]);
      previous = index;
      children = element.childNodes;
    }
    if (children.length !== 1 || !("value" in children[0])) return;
    const text = children[0].value;
    if (wrap(text, styles) !== raw) return;
    let token: Token = { type: "escape", raw, text };
    for (const { token: type } of styles.reverse()) {
      token = type === "codespan" ? { type, raw, text } : { type, raw, text, tokens: [token] };
    }
    return token;
  },
};
