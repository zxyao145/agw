import {
  Extension,
  flattenExtensions,
  Mark,
  Node,
  type AnyExtension,
  type Attributes,
  type CommandProps,
  type JSONContent,
  type MarkdownParseHelpers,
  type MarkdownRendererHelpers,
  type MarkdownToken,
  type MarkdownTokenizer,
  type RenderContext,
} from "@tiptap/core";
import { CodeBlock } from "@tiptap/extension-code-block";
import { Heading, type HeadingOptions } from "@tiptap/extension-heading";
import Highlight from "@tiptap/extension-highlight";
import { Image, type ImageOptions } from "@tiptap/extension-image";
import { Link } from "@tiptap/extension-link";
import { BulletList, ListItem, OrderedList, type ListItemOptions } from "@tiptap/extension-list";
import { Paragraph, type ParagraphOptions } from "@tiptap/extension-paragraph";
import {
  Table,
  TableCell,
  TableHeader,
  TableRow,
  type TableOptions,
} from "@tiptap/extension-table";
import { addRow, isInTable, selectedRect, TableMap } from "@tiptap/pm/tables";
import { StarterKit } from "@tiptap/starter-kit";
import { Lexer } from "marked";

import { calloutBackspace, calloutEnter } from "../editor/callout-commands";
import { codeHighlight } from "../editor/code-highlight";
import { Callout, CalloutTitle } from "./callout";
import { FileReference } from "./file-reference";
import { recordBlock } from "./markdown-blocks";
import {
  renderHeadingMarkdown,
  renderParagraphMarkdown,
  renderTableCellMarkdown,
  type SpellingBudget,
} from "./markdown-inline";

// Markdown 的 Tiptap 扩展。Preview 的扩展（markdownExtensions）只用于解析，渲染由 markdown-pipeline 完成；Mixed 的扩展
// （editMarkdownExtensions，在文件后半部分）用于解析与输出（renderMarkdown，设计 5.5）。
// Tiptap extensions for Markdown. Preview's extensions (markdownExtensions) only parse, and markdown-pipeline renders
// the result; Mixed's extensions (editMarkdownExtensions, in the second half of this file) parse and write
// (renderMarkdown, design section 5.5).

// 只含一张图片或 `&nbsp;` 的 paragraph 也保留为 paragraph。A paragraph holding only an image or `&nbsp;` stays a paragraph.
const MarkdownParagraph = Paragraph.extend({
  parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) =>
    helpers.createNode("paragraph", undefined, helpers.parseInline(token.tokens ?? [])),
});

const MarkdownImage = Image.configure({ inline: true }).extend({
  parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) => {
    const reference = (token.reference as string | undefined) ?? null;
    return helpers.createNode("image", {
      src: reference === null ? token.href : null,
      title: reference === null ? token.title : null,
      alt: token.text,
      width: token.width ?? null,
      reference,
      referenceKind: reference === null ? null : token.referenceKind,
    });
  },
});

// HTML 块显示为一个 paragraph 中的原文。token 保持 html 类型：marked 会把后续 paragraph 合并进类型为 paragraph 的前一个 token。
// An HTML block shows as its source text in one paragraph. The token stays an html token: marked merges a following
// paragraph into a preceding paragraph-typed token.
const LiteralHtmlBlock = Extension.create({
  name: "literalHtmlBlock",
  markdownTokenName: "html",
  parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) =>
    helpers.createNode("paragraph", undefined, [
      { type: "text", text: (token.raw ?? "").replace(/\n+$/, "") },
    ]),
});

// 标题 id 由 assignHeadingIds 按 GitHub 规则生成。assignHeadingIds generates heading ids by GitHub's rules.
const MarkdownHeading = Heading.extend({
  addAttributes() {
    return { ...this.parent?.(), id: { default: null, rendered: false } };
  },
});

function withTightness(result: unknown, token: MarkdownToken) {
  if (!result || Array.isArray(result)) return result;
  const node = result as JSONContent;
  return { ...node, attrs: { ...node.attrs, tight: !token.loose } };
}

const tightAttribute = { tight: { default: true, rendered: false } };

const MarkdownBulletList = BulletList.extend({
  addAttributes() {
    return { ...this.parent?.(), ...tightAttribute };
  },
  parseMarkdown(token: MarkdownToken, helpers: MarkdownParseHelpers) {
    return withTightness(this.parent?.(token, helpers), token) as JSONContent;
  },
});

const MarkdownOrderedList = OrderedList.extend({
  addAttributes() {
    return { ...this.parent?.(), ...tightAttribute };
  },
  // 列表项交给 ListItem 解析，处理任务项与 paragraph。List items go through ListItem for tasks and paragraphs.
  parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) => {
    if (!token.ordered) return [];
    const start = typeof token.start === "number" ? token.start : 1;
    return helpers.createNode(
      "orderedList",
      { start, tight: !token.loose },
      helpers.parseChildren(token.items ?? []),
    );
  },
  // 父类的 tokenizer 在块级阶段直接 inline 解析列表项，绕过 marked 的列表规则与脚注；null 让 MarkdownManager 不注册它。
  // The parent tokenizer inline-parses items during the block pass, bypassing marked's list rules and footnotes;
  // null keeps MarkdownManager from registering it.
  markdownTokenizer: null as unknown as undefined,
});

function withoutCheckbox(tokens: MarkdownToken[]): MarkdownToken[] {
  // 紧凑项的复选框在开头；非紧凑项的复选框在第一个 paragraph 开头。
  // A tight item starts with the checkbox; a loose item has it at the start of its first paragraph.
  if (tokens[0]?.type === "checkbox") return tokens.slice(1);
  const index = tokens.findIndex((token) => token.type === "paragraph");
  const paragraph = tokens[index];
  if (paragraph?.tokens?.[0]?.type !== "checkbox") return tokens;
  return tokens.with(index, { ...paragraph, tokens: paragraph.tokens.slice(1) });
}

const MarkdownListItem = ListItem.extend({
  addAttributes() {
    return { ...this.parent?.(), checked: { default: null, rendered: false } };
  },
  parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) => {
    const tokens = token.task ? withoutCheckbox(token.tokens ?? []) : (token.tokens ?? []);
    const [first, ...rest] = tokens;
    const content =
      first?.type === "text"
        ? [
            helpers.createNode("paragraph", undefined, helpers.parseInline(first.tokens ?? [])),
            ...helpers.parseChildren(rest),
          ]
        : helpers.parseChildren(tokens);
    return helpers.createNode("listItem", { checked: token.task ? token.checked : null }, content);
  },
});

const FencedCodeBlock = CodeBlock.extend({
  addAttributes() {
    return { ...this.parent?.(), fenced: { default: true, rendered: false } };
  },
  parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) =>
    helpers.createNode(
      "codeBlock",
      {
        language: (token.lang ?? "").split(/\s/, 1)[0] || null,
        fenced: token.codeBlockStyle !== "indented",
      },
      token.text ? [helpers.createTextNode(token.text)] : [],
    ),
});

const TABLE_DELIMITER_PATTERN = /^[ \t|:]*-[ \t|:-]*$/;

/** 第二行是 GFM 表格分隔行。The second line is a GFM delimiter row. */
function hasTableDelimiter(src: string): boolean {
  const firstEnd = src.indexOf("\n");
  if (firstEnd < 0) return false;
  const secondEnd = src.indexOf("\n", firstEnd + 1);
  const delimiter = src.slice(firstEnd + 1, secondEnd < 0 ? undefined : secondEnd);
  return TABLE_DELIMITER_PATTERN.test(delimiter) && delimiter.includes("|");
}

const tableTokenizer = Table.config.markdownTokenizer as MarkdownTokenizer;
const TABLE_WIDTHS = /^<!-- agw:table-widths (\[[1-9]\d{0,5}(?:,[ \t]*[1-9]\d{0,5})*\]) -->\n/;
const TODO_CELL_PATTERN = /^\[([ xX])\](?:[ \t]|$)/;

const MarkdownTableCell = TableCell.extend({
  addAttributes() {
    return { ...this.parent?.(), checked: { default: null } };
  },
});

const MarkdownTableHeader = TableHeader.extend({
  addAttributes() {
    return { ...this.parent?.(), checked: { default: null } };
  },
});

export function tableWidths(
  cells: readonly { attrs?: Record<string, unknown> }[] = [],
): number[] | null {
  const widths: number[] = [];
  for (const cell of cells) {
    const width = (cell.attrs?.colwidth as number[] | null)?.[0];
    if (!width || !Number.isInteger(width) || width < 1 || width > 999_999) return null;
    widths.push(width);
  }
  return widths.length ? widths : null;
}

// 原 start 与 tokenize 每次都处理剩余全文，耗时随文本长度按平方增长（tiptap issue #8458）；修复发布后删除这两个替换。
// The original start and tokenize process the whole remaining text on every call, growing quadratically
// (tiptap issue #8458); remove both replacements once the fix is released.
const MarkdownTable = Table.extend({
  markdownTokenizer: {
    ...tableTokenizer,
    start: (src: string) =>
      hasTableDelimiter(src) && src.slice(0, src.indexOf("\n")).includes("|") ? 0 : -1,
    tokenize: (src, tokens, helper) => {
      const prefix = TABLE_WIDTHS.exec(src);
      const body = prefix ? src.slice(prefix[0].length) : src;
      if (!hasTableDelimiter(body)) return undefined;
      // marked 用这条规则决定表格范围，原 tokenize 只处理当前这一张表格。
      // marked bounds a table with this rule, so the original tokenize handles this table only.
      const match = Lexer.rules.block.gfm.table.exec(body);
      if (!match) return undefined;
      if (!prefix) return tableTokenizer.tokenize(match[0], tokens, helper);
      // 注释和表格共用一个原文区间。Keep the comment and table in one source range.
      const [table] = helper.blockTokens(match[0]);
      const widths = JSON.parse(prefix[1]) as number[];
      if (table?.type !== "table" || table.header.length !== widths.length) return undefined;
      return { ...table, raw: prefix[0] + table.raw, widths };
    },
  },
  parseMarkdown(token: MarkdownToken, helpers: MarkdownParseHelpers) {
    const table = this.parent!(token, helpers) as JSONContent;
    const tokenRows = token.rows as { text: string; tokens?: { type?: string }[] }[][] | undefined;
    for (const [rowIndex, tokenRow] of (tokenRows ?? []).entries()) {
      const row = table.content?.[rowIndex + 1];
      if (!row) continue;
      for (const [column, tokenCell] of tokenRow.entries()) {
        const match = TODO_CELL_PATTERN.exec(tokenCell.text);
        const cell = row.content?.[column];
        if (!match || tokenCell.tokens?.[0]?.type === "link" || !cell) continue;
        const paragraph = cell.content?.[0];
        if (paragraph?.type !== "paragraph") continue;
        let remaining = match[0].length;
        const content: JSONContent[] = [];
        for (const node of paragraph.content ?? []) {
          if (remaining === 0 || node.type !== "text") {
            content.push(node);
            continue;
          }
          const removed = Math.min(remaining, node.text?.length ?? 0);
          remaining -= removed;
          const text = node.text?.slice(removed);
          if (text) content.push({ ...node, text });
        }
        if (remaining > 0)
          throw new Error("The Todo marker was not present in its parsed table cell.");
        cell.attrs = { ...cell.attrs, checked: match[1].toLowerCase() === "x" };
        paragraph.content = content;
      }
    }
    if (token.widths) {
      for (const row of table.content!) {
        row.content!.forEach((cell, column) => {
          cell.attrs = { ...cell.attrs, colwidth: [token.widths[column]] };
        });
      }
    }
    return table;
  },
});

type FootnoteToken = { label: string; refs: { id: string }[]; content: MarkdownToken[] };

const FootnoteReference = Node.create({
  name: "footnoteReference",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes: () => ({
    label: { default: "" },
    number: { default: "" },
    index: { default: 0 },
  }),
  renderHTML: ({ node }) => [
    "sup",
    {},
    [
      "a",
      {
        href: `#user-content-fn-${footnoteId(node.attrs.label)}`,
        id: `user-content-${footnoteRefId(node.attrs.label, node.attrs.index)}`,
        "data-footnote-ref": "",
        "aria-describedby": "footnote-label",
      },
      String(node.attrs.number),
    ],
  ],
  markdownTokenName: "footnoteRef",
  parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) =>
    helpers.createNode("footnoteReference", {
      label: token.label,
      number: token.id,
      index: token.index,
    }),
});

// 定义所在位置不输出内容，内容由脚注区域显示。A definition outputs nothing in place; the footnotes section shows it.
const FootnoteDefinition = Extension.create({
  name: "footnoteDefinition",
  markdownTokenName: "footnote",
  parseMarkdown: () => [],
});

const Footnotes = Node.create({
  name: "footnotes",
  group: "block",
  content: "footnoteItem+",
  renderHTML: () => [
    "section",
    { "data-footnotes": "", class: "footnotes" },
    ["h2", { class: "sr-only", id: "footnote-label" }, "Footnotes"],
    ["ol", 0],
  ],
  markdownTokenName: "footnotes",
  parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) =>
    helpers.createNode(
      "footnotes",
      undefined,
      (token.items as FootnoteToken[]).map((item) =>
        helpers.createNode(
          "footnoteItem",
          { label: item.label, number: item.refs[0].id, refCount: item.refs.length },
          helpers.parseChildren(item.content),
        ),
      ),
    ),
});

const FootnoteItem = Node.create({
  name: "footnoteItem",
  content: "block+",
  addAttributes: () => ({
    label: { default: "" },
    number: { default: "" },
    refCount: { default: 1 },
  }),
  renderHTML: ({ node }) => ["li", { id: `user-content-fn-${footnoteId(node.attrs.label)}` }, 0],
});

/** 脚注 id 中的标签部分，与 remark 相同使用小写。The label part of footnote ids, lowercased as in remark. */
export function footnoteId(label: string): string {
  return encodeURIComponent(label.toLowerCase());
}

/** 第 index 次引用（从 0 开始）的 id。The id of the index-th reference (zero-based). */
export function footnoteRefId(label: string, index: number): string {
  return `fnref-${footnoteId(label)}${index > 0 ? `-${index + 1}` : ""}`;
}

const MarkdownHighlight = Highlight.extend({
  markdownTokenizer: null as unknown as undefined,
  addInputRules: () => [],
  addPasteRules: () => [],
  parseMarkdown: markParse("highlight"),
});

export const markdownExtensions: AnyExtension[] = [
  StarterKit.configure({
    // `++text++` 会把 `C++ and C++` 识别为下划线。`++text++` would turn `C++ and C++` into an underline.
    underline: false,
    heading: false,
    paragraph: false,
    codeBlock: false,
    bulletList: false,
    orderedList: false,
    listItem: false,
    // 以下扩展只用于编辑。The following are editing-only.
    listKeymap: false,
    dropcursor: false,
    gapcursor: false,
    undoRedo: false,
    trailingNode: false,
  }),
  MarkdownParagraph,
  LiteralHtmlBlock,
  CalloutTitle,
  Callout,
  Extension.create({ name: "underline", parseMarkdown: markParse("underline") }),
  MarkdownHighlight,
  MarkdownHeading,
  MarkdownBulletList,
  MarkdownOrderedList,
  MarkdownListItem,
  FencedCodeBlock,
  MarkdownTable,
  TableRow,
  MarkdownTableHeader,
  MarkdownTableCell,
  MarkdownImage,
  FileReference,
  FootnoteReference,
  FootnoteDefinition,
  Footnotes,
  FootnoteItem,
];

// ---------------------------------------------------------------------------------------------------------------
// Mixed 的解析与输出。与 Preview 的差异见设计 5.2 与 5.5；块级扩展记录自己返回的节点（markdown-blocks.ts）。
// Mixed's parsing and output. The differences from Preview follow design sections 5.2 and 5.5; block-level extensions
// record the nodes they return (markdown-blocks.ts).
// ---------------------------------------------------------------------------------------------------------------

type MarkdownNodeJson = JSONContent & { attrs?: Record<string, unknown> };

// 标记加到每个行内节点上（包括图片等行内节点），带链接的图片保留链接；同类标记不重复。hardBreak 没有标记。
// The mark goes on every inline node (images and other inline nodes included), so a linked image keeps its link;
// a mark type is not added twice. hardBreak carries no marks.
function applyMark(
  type: string,
  content: JSONContent[],
  attrs?: Record<string, unknown>,
): JSONContent[] {
  const mark = attrs ? { type, attrs } : { type };
  return content.map((node) =>
    node.type === "hardBreak" || node.marks?.some((existing) => existing.type === type)
      ? node
      : { ...node, marks: [...(node.marks ?? []), mark] },
  );
}

function textContent(node: JSONContent): string {
  return (node.content ?? []).map((child) => child.text ?? "").join("");
}

const editStarterKitExtensions = new Map(
  flattenExtensions([
    StarterKit.configure({
      document: false,
      paragraph: false,
      heading: false,
      codeBlock: false,
      bulletList: false,
      orderedList: false,
      listItem: false,
      link: false,
      listKeymap: false,
      dropcursor: false,
      gapcursor: false,
      undoRedo: false,
      trailingNode: false,
    }),
  ]).map((extension) => [extension.name, extension]),
);

function starterKitNode(name: string): Node {
  return editStarterKitExtensions.get(name) as Node;
}

function starterKitMark(name: string): Mark {
  return editStarterKitExtensions.get(name) as Mark;
}

/**
 * 输出行内内容的 Mixed 扩展的选项：本次保存的行内写法搜索（见 markdown-inline.ts 的 SpellingBudget）。输出只发生在
 * 保存中，createEditorRenderer 用 configure 设置它；没有设置时输出抛出错误。
 * The option of the Mixed extensions that write inline content: this save's inline spelling search (see
 * SpellingBudget in markdown-inline.ts). Writing happens only while saving, and createEditorRenderer sets it with
 * configure; without it, writing throws.
 */
export type InlineWriterOptions = { spellingBudget: SpellingBudget | null };

/** 设置了 spellingBudget 选项的扩展名称。Names of the extensions that take the spellingBudget option. */
export const INLINE_WRITER_EXTENSIONS: ReadonlySet<string> = new Set([
  "paragraph",
  "heading",
  "listItem",
  "callout",
  "table",
  "image",
]);

function budgetOf(options: InlineWriterOptions): SpellingBudget {
  if (!options.spellingBudget) {
    throw new Error(
      "Inline Markdown is written only by the renderer createEditorRenderer makes, which sets spellingBudget.",
    );
  }
  return options.spellingBudget;
}

const EditParagraph = MarkdownParagraph.extend<ParagraphOptions & InlineWriterOptions>({
  addOptions() {
    return { ...this.parent!(), spellingBudget: null };
  },
  parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) =>
    recordBlock(
      helpers.createNode("paragraph", undefined, helpers.parseInline(token.tokens ?? [])),
    ),
  renderMarkdown(node: MarkdownNodeJson) {
    return renderParagraphMarkdown(node.content ?? [], budgetOf(this.options));
  },
});

const EditHeading = Heading.extend<HeadingOptions & InlineWriterOptions>({
  addOptions() {
    return { ...this.parent!(), spellingBudget: null };
  },
  addAttributes() {
    return { ...this.parent?.(), style: { default: "atx", rendered: false } };
  },
  parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) =>
    recordBlock(
      helpers.createNode(
        "heading",
        { level: token.depth, style: /^ {0,3}#/.test(token.raw ?? "") ? "atx" : "setext" },
        helpers.parseInline(token.tokens ?? []),
      ),
    ),
  // style 为 setext 时 1、2 级的单行标题用 setext 写法。A setext-style single-line level 1 or 2 heading keeps the setext
  // form.
  renderMarkdown(node: MarkdownNodeJson) {
    return renderHeadingMarkdown(
      Number(node.attrs?.level ?? 1),
      node.attrs?.style === "setext",
      node.content ?? [],
      budgetOf(this.options),
    );
  },
});

// 相邻的嵌套列表也需要不同符号。Adjacent nested lists need distinct markers just like top-level lists.
function renderNestedBlocks(
  children: JSONContent[],
  helpers: MarkdownRendererHelpers,
  start: number,
  tight: boolean,
) {
  let previous: JSONContent | undefined;
  return children.map((child, index) => {
    let block = child;
    if (
      previous &&
      previous.type === child.type &&
      (child.type === "bulletList" || child.type === "orderedList")
    ) {
      const key = child.type === "bulletList" ? "marker" : "delimiter";
      const marker = child.attrs?.[key];
      if (previous.attrs?.[key] === marker) {
        const other = key === "marker" ? (marker === "-" ? "*" : "-") : marker === "." ? ")" : ".";
        block = { ...child, attrs: { ...child.attrs, [key]: other } };
      }
    }
    previous = block;
    // 紧凑列表中 --- 会成为标题下划线，缩进代码也需要围栏。In tight items --- underlines a heading and indented code needs a fence.
    if (tight && child.type === "horizontalRule") return "***";
    if (tight && child.type === "codeBlock") {
      block = { ...child, attrs: { ...child.attrs, fenced: true } };
    }
    return helpers.renderChild!(block, start + index);
  });
}

function renderCalloutMarkdown(
  node: MarkdownNodeJson,
  helpers: MarkdownRendererHelpers,
  budget: SpellingBudget,
): string {
  const [title, ...body] = node.content ?? [];
  const titleText = renderParagraphMarkdown(title?.content ?? [], budget).replace(/\r?\n/g, "<br>");
  const kind = String(node.attrs?.kind ?? "note");
  const fold = String(node.attrs?.fold ?? "");
  const heading = `[!${kind}]${fold}${titleText ? ` ${titleText}` : ""}`;
  const blocks = body.map((child, index) =>
    index === 0 && child.type === "codeBlock"
      ? { ...child, attrs: { ...child.attrs, fenced: true } }
      : child,
  );
  const rendered = renderNestedBlocks(blocks, helpers, 1, false).map((text, index) =>
    index === 0 && body[0]?.type === "horizontalRule" ? "***" : text,
  );
  const quoted = rendered
    .join("\n\n")
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return quoted ? `> ${heading}\n${quoted}` : `> ${heading}`;
}

const EditBlockquote = starterKitNode("blockquote").extend({
  parseMarkdown(token: MarkdownToken, helpers: MarkdownParseHelpers) {
    return recordBlock(this.parent?.(token, helpers) as JSONContent);
  },
  // 只含空白的行（例如代码块中的行）保留空白。Whitespace-only lines (such as code lines) keep their whitespace.
  renderMarkdown: (node: MarkdownNodeJson, helpers: MarkdownRendererHelpers) =>
    renderNestedBlocks(node.content ?? [], helpers, 0, false)
      .map((text) =>
        text
          .split("\n")
          .map((line) => (line ? `> ${line}` : ">"))
          .join("\n"),
      )
      .join("\n>\n"),
});

const EditCallout = Callout.extend<InlineWriterOptions>({
  addOptions() {
    return { spellingBudget: null };
  },
  addKeyboardShortcuts() {
    return {
      Enter: () => calloutEnter(this.editor),
      Backspace: () => calloutBackspace(this.editor),
    };
  },
  parseMarkdown(token: MarkdownToken, helpers: MarkdownParseHelpers) {
    return recordBlock(this.parent?.(token, helpers) as JSONContent);
  },
  renderMarkdown(node: MarkdownNodeJson, helpers: MarkdownRendererHelpers) {
    return renderCalloutMarkdown(node, helpers, budgetOf(this.options));
  },
});

const EditHorizontalRule = starterKitNode("horizontalRule").extend({
  parseMarkdown: (_token: MarkdownToken, helpers: MarkdownParseHelpers) =>
    recordBlock(helpers.createNode("horizontalRule")),
});

/**
 * 列表符号（设计 5.3）：第一项原文的第一个非空白字符（无序列表），或数字之后的字符（有序列表）。
 * The list symbol (design section 5.3): the first non-whitespace character of the first item's source (bullet
 * list), or the character after the number (ordered list).
 */
export function listSymbolOf(ordered: boolean, firstItemRaw: string): string {
  const raw = firstItemRaw.trimStart();
  return ordered ? /^\d+([.)])/.exec(raw)![1] : raw[0];
}

function firstItemRaw(token: MarkdownToken): string {
  return token.items?.[0]?.raw ?? "";
}

function renderListMarkdown(node: MarkdownNodeJson, helpers: MarkdownRendererHelpers): string {
  return (node.content ?? [])
    .map((item, index) => helpers.renderChild!(item, index))
    .join(node.attrs?.tight === false ? "\n\n" : "\n");
}

const EditBulletList = BulletList.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      ...tightAttribute,
      marker: { default: "-", rendered: false },
    };
  },
  parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) => {
    if (token.ordered) return [];
    return recordBlock(
      helpers.createNode(
        "bulletList",
        { tight: !token.loose, marker: listSymbolOf(false, firstItemRaw(token)) },
        helpers.parseChildren(token.items ?? []),
      ),
    );
  },
  renderMarkdown: renderListMarkdown,
});

const EditOrderedList = MarkdownOrderedList.extend({
  addAttributes() {
    const { start, tight }: Attributes = this.parent!();
    return { start, tight, delimiter: { default: ".", rendered: false } };
  },
  parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) => {
    if (!token.ordered) return [];
    return recordBlock(
      helpers.createNode(
        "orderedList",
        {
          start: typeof token.start === "number" ? token.start : 1,
          tight: !token.loose,
          delimiter: listSymbolOf(true, firstItemRaw(token)),
        },
        helpers.parseChildren(token.items ?? []),
      ),
    );
  },
  renderMarkdown: renderListMarkdown,
});

function renderListItemMarkdown(
  node: MarkdownNodeJson,
  helpers: MarkdownRendererHelpers,
  context: RenderContext,
  budget: SpellingBudget,
): string {
  const list = (context.meta?.parentAttrs ?? {}) as Record<string, unknown>;
  const prefix =
    context.parentType === "orderedList"
      ? `${Math.min(999_999_999, Number(list.start ?? 1) + context.index)}${String(list.delimiter ?? ".")}`
      : String(list.marker ?? "-");
  const tight = list.tight !== false;
  const [first, ...rest] = node.content ?? [];
  const firstText = renderParagraphMarkdown(first?.content ?? [], budget);
  const checkbox = node.attrs?.checked == null ? "" : node.attrs.checked ? "[x] " : "[ ] ";
  const head = firstText || checkbox ? `${prefix} ${checkbox}${firstText}` : prefix;
  const blocks = renderNestedBlocks(rest, helpers, 1, tight);
  const separator = tight ? "\n" : "\n\n";
  // 第一个 paragraph 为空时其余子块从下一行开始：列表项最多以一个空行开始。
  // With an empty first paragraph the other blocks start on the next line: an item starts with at most one blank line.
  const body = blocks.length
    ? `${head}${firstText || checkbox ? separator : "\n"}${blocks.join(separator)}`
    : head;
  const indent = " ".repeat(prefix.length + 1);
  return body
    .split("\n")
    .map((line, index) => (index === 0 || !line ? line : indent + line))
    .join("\n");
}

const EditListItem = MarkdownListItem.extend<ListItemOptions & InlineWriterOptions>({
  addOptions() {
    return { ...this.parent!(), spellingBudget: null };
  },
  renderMarkdown(node: MarkdownNodeJson, helpers: MarkdownRendererHelpers, context: RenderContext) {
    return renderListItemMarkdown(node, helpers, context, budgetOf(this.options));
  },
});

function renderCodeBlockMarkdown(node: MarkdownNodeJson): string {
  const text = textContent(node);
  const info = String(node.attrs?.info ?? "");
  const lines = text.split("\n");
  // 缩进写法不能带 info，第一行与最后一行也不能是空行。The indented form carries no info and cannot start or end
  // with a blank line.
  if (node.attrs?.fenced === false && !info && lines[0].trim() && lines.at(-1)!.trim()) {
    return lines.map((line) => (line ? `    ${line}` : line)).join("\n");
  }
  const recorded = typeof node.attrs?.fence === "string" ? node.attrs.fence : "```";
  // 反引号围栏的 info 不能含反引号。The info of a backtick fence cannot contain backticks.
  const char = recorded[0] === "~" || info.includes("`") ? "~" : "`";
  const longest = Math.max(
    0,
    ...(text.match(char === "`" ? /`+/g : /~+/g) ?? []).map((run) => run.length),
  );
  const fence = char.repeat(Math.max(3, recorded[0] === char ? recorded.length : 0, longest + 1));
  return `${fence}${info.replaceAll("\\", "\\\\")}\n${text}${text ? "\n" : ""}${fence}`;
}

const EditCodeBlock = CodeBlock.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      info: { default: "", rendered: false },
      fenced: { default: true, rendered: false },
      fence: { default: null, rendered: false },
    };
  },
  parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) => {
    const info = String(token.lang ?? "");
    const fenced = token.codeBlockStyle !== "indented";
    return recordBlock(
      helpers.createNode(
        "codeBlock",
        {
          language: info.split(/\s/, 1)[0] || null,
          info,
          fenced,
          fence: fenced ? /^ {0,3}(`{3,}|~{3,})/.exec(token.raw ?? "")![1] : null,
        },
        token.text ? [helpers.createTextNode(token.text)] : [],
      ),
    );
  },
  renderMarkdown: renderCodeBlockMarkdown,
});

const TABLE_ALIGN_DELIMITERS: Record<string, string> = {
  left: ":---",
  center: ":---:",
  right: "---:",
};

function renderTableMarkdown(node: MarkdownNodeJson, budget: SpellingBudget): string {
  const rows = node.content ?? [];
  const renderRow = (row: JSONContent) =>
    `${(row.content ?? [])
      .map((cell) => {
        const content = renderTableCellMarkdown(cell.content?.[0]?.content ?? [], budget);
        const checkbox =
          cell.type === "tableCell" && cell.attrs?.checked != null
            ? cell.attrs.checked
              ? "[x]"
              : "[ ]"
            : "";
        return `| ${checkbox}${checkbox && content ? " " : ""}${content} `;
      })
      .join("")}|`;
  const delimiter = `${(rows[0]?.content ?? [])
    .map((cell) => `| ${TABLE_ALIGN_DELIMITERS[String(cell.attrs?.align)] ?? "---"} `)
    .join("")}|`;
  const widths = tableWidths(rows[0]?.content);
  const prefix = widths ? `<!-- agw:table-widths ${JSON.stringify(widths)} -->\n` : "";
  return prefix + [renderRow(rows[0]), delimiter, ...rows.slice(1).map(renderRow)].join("\n");
}

export function isTodoColumn({ map, table }: ReturnType<typeof selectedRect>, column: number) {
  for (let row = 1; row < map.height; row++) {
    if (table.nodeAt(map.map[row * map.width + column])!.attrs.checked == null) return false;
  }
  return map.height > 1;
}

// 插入前按正文判断 Todo 列，新增行沿用表头中的宽度和对齐方式。
// Determine Todo columns before insertion and inherit the header's widths and alignment.
function insertRow(before: boolean) {
  return () =>
    ({ state, dispatch, tr }: CommandProps) => {
      if (!isInTable(state)) return false;
      if (!dispatch) return true;
      const rect = selectedRect(state);
      const row = before ? rect.top : rect.bottom;
      addRow(tr, rect, row);
      const table = tr.doc.nodeAt(rect.tableStart - 1)!;
      const map = TableMap.get(table);
      for (let column = 0; column < map.width; column++) {
        const pos = rect.tableStart + map.map[row * map.width + column];
        const { align, colwidth } = rect.table.nodeAt(rect.map.map[column])!.attrs;
        const todo = isTodoColumn(rect, column);
        tr.setNodeMarkup(pos, undefined, {
          ...tr.doc.nodeAt(pos)!.attrs,
          align,
          colwidth,
          checked: row > 0 && todo ? false : null,
        });
        if (row === 0 && todo)
          tr.setNodeAttribute(rect.tableStart + map.map[map.width + column], "checked", false);
      }
      return true;
    };
}

const EditTable = MarkdownTable.extend<TableOptions & InlineWriterOptions>({
  addOptions() {
    return { ...this.parent!(), spellingBudget: null };
  },
  addCommands() {
    return {
      ...this.parent!(),
      addRowBefore: insertRow(true),
      addRowAfter: insertRow(false),
    };
  },
  parseMarkdown(token: MarkdownToken, helpers: MarkdownParseHelpers) {
    return recordBlock(this.parent?.(token, helpers) as JSONContent);
  },
  renderMarkdown(node: MarkdownNodeJson) {
    return renderTableMarkdown(node, budgetOf(this.options));
  },
});

// 单元格的内容为一个 paragraph。A cell holds exactly one paragraph.
const EditTableCell = MarkdownTableCell.extend({ content: "paragraph" });
const EditTableHeader = MarkdownTableHeader.extend({ content: "paragraph" });

// 与链接相同：reference 与 referenceKind 是写法属性；引用式图片的 src 与 title 为 null，显示与对比时由文档中的定义解析。
// As for links: reference and referenceKind are syntax attributes; a reference image's src and title are null and
// are resolved from the document's definitions for display and comparison.
const EditImage = MarkdownImage.extend<ImageOptions & InlineWriterOptions>({
  addOptions() {
    return { ...this.parent!(), spellingBudget: null };
  },
  addAttributes() {
    // 只导入 Markdown 可以表示的属性。Import only attributes that Markdown can express.
    const { src }: Attributes = this.parent!();
    return {
      src,
      alt: { default: "" },
      title: { default: null, parseHTML: (element) => element.getAttribute("title") || null },
      width: {
        default: null,
        parseHTML: (element) => {
          const width = element.dataset.imageWidth;
          return width && /^[1-9]\d{0,5}$/.test(width) ? Number(width) : null;
        },
        renderHTML: ({ width }) => (width ? { "data-image-width": width } : {}),
      },
      reference: { default: null, rendered: false },
      referenceKind: { default: null, rendered: false },
    };
  },
  renderMarkdown(node: MarkdownNodeJson) {
    return renderParagraphMarkdown([node], budgetOf(this.options));
  },
});

function markParse(type: string) {
  return (token: MarkdownToken, helpers: MarkdownParseHelpers) =>
    applyMark(type, helpers.parseInline(token.tokens ?? []));
}

const EditBold = starterKitMark("bold").extend({ parseMarkdown: markParse("bold") });
const EditItalic = starterKitMark("italic").extend({ parseMarkdown: markParse("italic") });
const EditUnderline = starterKitMark("underline").extend({
  // 只识别编辑器写出的下划线，保留 C++ 等文字。Only recognize editor-written underlines, preserving text like C++.
  markdownTokenizer: null as unknown as undefined,
  parseMarkdown: markParse("underline"),
});
const EditStrike = starterKitMark("strike").extend({ parseMarkdown: markParse("strike") });

// 行内代码可以与 bold、链接等标记同时存在（`**`x`**`、`` [`x`](u) ``），只排除自身。
// Inline code can coexist with bold, links and other marks (`**`x`**`, `` [`x`](u) ``); it excludes only itself.
const EditCode = starterKitMark("code").extend({
  excludes: "code",
  parseMarkdown: (token: MarkdownToken) =>
    applyMark("code", [{ type: "text", text: String(token.text ?? "") }]),
});

// reference 与 referenceKind 是写法属性；引用式链接的 href 为 null，显示与对比时由文档中的定义解析。
// reference and referenceKind are syntax attributes; a reference link's href is null and is resolved from the
// document's definitions for display and comparison.
const EditLink = Link.extend({
  addAttributes() {
    const { href }: Attributes = this.parent!();
    return {
      href,
      title: { default: null, parseHTML: (element) => element.getAttribute("title") || null },
      reference: { default: null, rendered: false },
      referenceKind: { default: null, rendered: false },
    };
  },
  parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) => {
    const reference = (token.reference as string | undefined) ?? null;
    return applyMark("link", helpers.parseInline(token.tokens ?? []), {
      href: reference === null ? token.href : null,
      title: token.title || null,
      reference,
      referenceKind: reference === null ? null : token.referenceKind,
    });
  },
}).configure({ openOnClick: false, autolink: false, linkOnPaste: false });

/**
 * Mixed 的 Markdown 扩展（编辑器专用的节点在 src/editor/editor-nodes.ts）。Preview 不使用。
 * Mixed's Markdown extensions (editor-only nodes live in src/editor/editor-nodes.ts). Preview does not use them.
 */
export const editMarkdownExtensions: AnyExtension[] = [
  editStarterKitExtensions.get("text")!,
  editStarterKitExtensions.get("hardBreak")!,
  EditParagraph,
  EditHeading,
  EditBlockquote,
  CalloutTitle,
  EditCallout,
  EditHorizontalRule,
  EditBulletList,
  EditOrderedList,
  EditListItem,
  EditCodeBlock,
  Extension.create({
    name: "codeHighlight",
    addProseMirrorPlugins: () => [codeHighlight()],
  }),
  EditTable,
  TableRow,
  EditTableHeader,
  EditTableCell,
  EditImage,
  FileReference,
  EditBold,
  EditItalic,
  EditUnderline,
  EditStrike,
  MarkdownHighlight,
  EditCode,
  EditLink,
];
