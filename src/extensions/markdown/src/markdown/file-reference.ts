import {
  Node,
  type JSONContent,
  type MarkdownParseHelpers,
  type MarkdownToken,
} from "@tiptap/core";

const reference = /\[\[(\.{1,2}\/[^\r\n[\]\\|]+)\]\]/;
const atStart = new RegExp("^" + reference.source + "(?!\\()");
export const fileReferenceInput = new RegExp(reference.source + "$");

export function fileReferenceName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function fileReferenceHref(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

// 路径使用原文件名，保留方括号和表格分隔符的转义。Keep filenames readable and escape brackets and table separators.
export function fileReferenceSource(path: string): string {
  return "[[" + path.replace(/[%[\]|\t\r\n]/g, encodeURIComponent) + "]]";
}

export function readFileReferencePath(value: string): string {
  return value.replace(/%(?:25|5B|5D|7C|09|0A|0D)/gi, decodeURIComponent);
}

export const FileReference = Node.create({
  name: "fileReference",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes: () => ({ path: { default: "", rendered: false } }),
  parseHTML: () => [
    {
      tag: "span[data-file-reference]",
      getAttrs: (element) => {
        const path = element.getAttribute("data-file-reference")!;
        return /^\.{1,2}\//.test(path) ? { path } : false;
      },
    },
  ],
  renderHTML: ({ node }) => [
    "span",
    { "data-file-reference": node.attrs.path, title: node.attrs.path, role: "link", tabindex: 0 },
    fileReferenceName(node.attrs.path),
  ],
  renderText: ({ node }) => fileReferenceSource(node.attrs.path),
  markdownTokenizer: {
    name: "fileReference",
    level: "inline",
    start: "[[",
    tokenize(src) {
      const match = atStart.exec(src);
      if (match) {
        return { type: "fileReference", raw: match[0], path: readFileReferencePath(match[1]) };
      }
    },
  },
  parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) =>
    helpers.createNode("fileReference", { path: token.path }),
  renderMarkdown: (node: JSONContent) => fileReferenceSource(node.attrs!.path),
});
