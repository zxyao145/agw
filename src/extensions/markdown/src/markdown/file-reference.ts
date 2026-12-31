import {
  Node,
  type JSONContent,
  type MarkdownParseHelpers,
  type MarkdownToken,
} from "@tiptap/core";
import { slug } from "github-slugger";

const reference = /\[\[((?:\.{1,2}\/|#)[^\r\n[\]\\|]+)\]\]/;
const atStart = new RegExp("^" + reference.source + "(?!\\()");
export const fileReferenceInput = new RegExp("(?<!\\\\)" + reference.source + "$");

export function fileReferenceName(path: string, heading?: string | null): string {
  return path.slice(path.lastIndexOf("/") + 1) + (heading ? "#" + heading : "");
}

export function fileReferenceHref(path: string, heading?: string | null): string {
  const href = path.split("/").map(encodeURIComponent).join("/");
  return heading ? href + "#" + encodeURIComponent(slug(heading)) : href;
}

// 只有笔记扩展名之后的 # 分隔标题。Only a # after a note extension separates the heading from a path.
const headingSeparator = /(?:^|(?<=\.md|\.markdown))#(?=.)/i;

export function fileReferenceSource(path: string, heading?: string | null): string {
  const escape = (part: string) => part.replace(/[%[\]|\t\r\n]/g, encodeURIComponent);
  const file = escape(path).replace(/(?<=\.md|\.markdown)#/gi, "%23");
  return "[[" + file + (heading ? "#" + escape(heading) : "") + "]]";
}

export function readFileReference(value: string) {
  const split = value.search(headingSeparator);
  const path = split < 0 ? value : value.slice(0, split);
  const decode = (part: string) => part.replace(/%(?:25|5B|5D|7C|09|0A|0D)/gi, decodeURIComponent);
  return {
    path: decode(path.replace(/(?<=\.md|\.markdown)%23/gi, "#")),
    heading: split < 0 ? null : decode(value.slice(split + 1)),
  };
}

export const FileReference = Node.create({
  name: "fileReference",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes: () => ({
    path: { default: "", rendered: false },
    heading: { default: null, rendered: false },
  }),
  parseHTML: () => [
    {
      tag: "span[data-file-reference]",
      getAttrs: (element) => {
        const path = element.getAttribute("data-file-reference")!;
        const heading = element.getAttribute("data-heading");
        return /^\.{1,2}\//.test(path) || (!path && heading) ? { path, heading } : false;
      },
    },
  ],
  renderHTML: ({
    node: {
      attrs: { path, heading },
    },
  }) => [
    "span",
    {
      "data-file-reference": path,
      "data-heading": heading,
      title: path + (heading ? "#" + heading : ""),
      role: "link",
      tabindex: 0,
    },
    fileReferenceName(path, heading),
  ],
  renderText: ({ node }) => fileReferenceSource(node.attrs.path, node.attrs.heading),
  markdownTokenizer: {
    name: "fileReference",
    level: "inline",
    start: "[[",
    tokenize(src) {
      const match = atStart.exec(src);
      if (match) {
        return { type: "fileReference", raw: match[0], ...readFileReference(match[1]) };
      }
    },
  },
  parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) =>
    helpers.createNode("fileReference", { path: token.path, heading: token.heading }),
  renderMarkdown: (node: JSONContent) => fileReferenceSource(node.attrs!.path, node.attrs!.heading),
});
