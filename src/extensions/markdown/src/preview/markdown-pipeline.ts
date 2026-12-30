// Markdown 渲染管线：Tiptap 解析 GFM，GitHub 规则的标题 id 与代码高亮，原始 HTML 显示为文字。
// The Markdown pipeline: Tiptap parses GFM, with GitHub-style heading ids and code highlighting; raw HTML shows as text.
import type { JSONContent } from "@tiptap/core";
import { isAllowedUri } from "@tiptap/extension-link";
import {
  TiptapStaticRenderer,
  type JSONMarkType,
  type JSONNodeType,
  type MarkProps,
  type NodeProps,
  type TiptapStaticRendererOptions,
} from "@tiptap/static-renderer/json/react";
import GithubSlugger from "github-slugger";
import { toJsxRuntime, type Jsx } from "hast-util-to-jsx-runtime";
import { common, createLowlight } from "lowlight";
import { ChevronRight } from "lucide-react";
import type { Level } from "@tiptap/extension-heading";
import {
  createContext,
  createElement,
  Fragment,
  use,
  useEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ElementType,
  type FC,
  type ReactElement,
  type ReactNode,
} from "react";
import { jsx, jsxs } from "react/jsx-runtime";

import { fileReferenceHref, fileReferenceName } from "../markdown/file-reference";
import { previewSource } from "../markdown/front-matter";
import { calloutDefinition } from "../markdown/callout";
import { footnoteId, footnoteRefId, tableWidths } from "../markdown/markdown-extensions";
import { normalizeMarkdownDocument } from "../markdown/normalize-document";
import { parseMarkdown } from "../markdown/parse-markdown";
import { isMermaidLanguage } from "../shared/mermaid-render";
import { outlineLabel, type OutlineHeading } from "../shared/outline";

export type MarkdownImageProps = { src?: string; alt?: string; title?: string; width?: number };

/** Mermaid 代码块：`source` 为源码，`children` 为源码的代码块。A Mermaid code block: `source` is the source and
 *  `children` the source's code block. */
export type MermaidBlockProps = { source: string; children: ReactNode };

/**
 * 与 react-markdown 的 components 作用相同；不传时输出普通的 a 与 img，Mermaid 代码块输出为代码块。
 * Like react-markdown's components; plain a and img by default, and Mermaid code blocks as code blocks.
 */
export type MarkdownComponents = {
  task?: ElementType<{ checked: boolean; index: number }>;
  headingToggle?: ElementType<{ id: string }>;
  a?: ElementType<ComponentPropsWithoutRef<"a">>;
  img?: ElementType<MarkdownImageProps>;
  mermaid?: ElementType<MermaidBlockProps>;
};

type NodeComponentProps = NodeProps<JSONNodeType, ReactNode>;
type MarkComponentProps = MarkProps<JSONMarkType, ReactNode, JSONNodeType>;
type RendererOptions = TiptapStaticRendererOptions<ReactNode, JSONMarkType, JSONNodeType>;

const ComponentsContext = createContext<MarkdownComponents>({});
// 紧凑列表的列表项不输出 <p>，与 remark 相同。Items of a tight list output no <p>, as in remark.
const TightListContext = createContext(false);
const lowlight = createLowlight(common);
const FOOTNOTE_PREFIX = "user-content-";
const HEADING_TAGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;
const HEADING_ID_SELECTOR = HEADING_TAGS.map((tag) => `${tag}[id]`).join(", ");

function childList(children: ReactNode): ReactNode[] {
  if (children === undefined) return [];
  return Array.isArray(children) ? children : [children];
}

function h(
  type: ElementType,
  props: Record<string, unknown> | null,
  ...children: ReactNode[]
): ReactElement {
  return createElement(type, props, ...children);
}

// props 顺序为 type、disabled、checked，renderToStaticMarkup 的输出与 remark-gfm 相同。
// Props go in the order type, disabled, checked so renderToStaticMarkup matches remark-gfm.
function TaskCheckbox({ node }: { node: JSONNodeType }): ReactElement {
  const { task } = use(ComponentsContext);
  const { checked, taskIndex } = node.attrs!;
  if (task && taskIndex != null) return h(task, { checked, index: taskIndex });
  return h("input", { type: "checkbox", disabled: true, checked });
}

function isTableCell(node: JSONNodeType | undefined): boolean {
  return node?.type === "tableCell" || node?.type === "tableHeader";
}

function containsTasks(list: JSONNodeType): boolean {
  return Boolean(list.content?.some((item) => item.attrs?.checked != null));
}

function FootnoteBackReferences({ item }: { item: JSONNodeType }) {
  const { a = "a" } = use(ComponentsContext);
  const { label, number, refCount } = item.attrs as {
    label: string;
    number: string;
    refCount: number;
  };
  return h(
    Fragment,
    null,
    ...Array.from({ length: refCount }, (_, index) => [
      " ",
      h(
        a,
        {
          href: `#${FOOTNOTE_PREFIX}${footnoteRefId(label, index)}`,
          "data-footnote-backref": "",
          "aria-label": `Back to reference ${number}${index > 0 ? `-${index + 1}` : ""}`,
          className: "data-footnote-backref",
        },
        "↩",
        index > 0 ? h("sup", null, String(index + 1)) : null,
      ),
    ]).flat(),
  );
}

function DocNode({ children }: NodeComponentProps) {
  return h(Fragment, null, ...childList(children));
}

function TextNode({ node }: NodeComponentProps) {
  return node.text;
}

function ParagraphNode({ node, parent, children }: NodeComponentProps) {
  const tight = use(TightListContext);
  if (isTableCell(parent) || (parent?.type === "listItem" && tight)) {
    return h(Fragment, null, ...childList(children));
  }
  const checked =
    parent?.type === "listItem" && parent.content?.[0] === node ? parent.attrs?.checked : null;
  const backReferences =
    parent?.type === "footnoteItem" && parent.content?.at(-1) === node
      ? h(FootnoteBackReferences, { item: parent })
      : null;
  return h(
    "p",
    null,
    ...(checked == null ? [] : [h(TaskCheckbox, { node: parent }), " "]),
    ...childList(children),
    backReferences,
  );
}

function HeadingNode({ node, children }: NodeComponentProps) {
  const { headingToggle } = use(ComponentsContext);
  return h(
    HEADING_TAGS[(node.attrs?.level ?? 1) - 1],
    { id: node.attrs?.id ?? undefined },
    headingToggle && node.attrs?.foldable ? h(headingToggle, { id: node.attrs.id }) : null,
    ...childList(children),
  );
}

function BlockquoteNode({ children }: NodeComponentProps) {
  return h("blockquote", null, ...childList(children));
}

function CalloutTitleNode({ children }: NodeComponentProps) {
  return h("span", { className: "callout-title" }, ...childList(children));
}

function CalloutNode({ node, children }: NodeComponentProps) {
  const kind = String(node.attrs?.kind ?? "note");
  const fold = String(node.attrs?.fold ?? "");
  const definition = calloutDefinition(kind);
  const content = childList(children);
  const title = node.content?.[0]?.content?.length
    ? content[0]
    : h("span", { className: "callout-title" }, definition.title);
  const icon = h(definition.icon, {
    className: "callout-icon",
    size: 16,
    strokeWidth: 2,
    "aria-hidden": true,
  });
  const data = { "data-callout-kind": kind.toLowerCase(), "data-callout-color": definition.color };
  const body = content.slice(1);
  if (fold && body.length) {
    const foldIcon = h(ChevronRight, {
      className: "callout-fold",
      size: 16,
      strokeWidth: 2,
      "aria-hidden": true,
    });
    return h(
      "details",
      { className: "callout", ...data, open: fold === "+" },
      h("summary", { className: "callout-summary" }, icon, title, foldIcon),
      h("div", { className: "callout-content" }, ...body),
    );
  }
  return h(
    "div",
    { className: "callout", ...data },
    h("div", { className: "callout-heading" }, icon, title),
    body.length ? h("div", { className: "callout-content" }, ...body) : null,
  );
}

function BulletListNode({ node, children }: NodeComponentProps) {
  return h(
    TightListContext,
    { value: Boolean(node.attrs?.tight) },
    h(
      "ul",
      containsTasks(node) ? { className: "contains-task-list" } : null,
      ...childList(children),
    ),
  );
}

function OrderedListNode({ node, children }: NodeComponentProps) {
  const start = node.attrs?.start ?? 1;
  return h(
    TightListContext,
    { value: Boolean(node.attrs?.tight) },
    h(
      "ol",
      {
        start: start === 1 ? undefined : start,
        className: containsTasks(node) ? "contains-task-list" : undefined,
      },
      ...childList(children),
    ),
  );
}

function ListItemNode({ node, children }: NodeComponentProps) {
  const tight = use(TightListContext);
  const checked = node.attrs?.checked;
  if (checked == null) return h("li", null, ...childList(children));
  // 紧凑列表中复选框直接放在列表项开头；非紧凑列表中由第一个 paragraph 输出。
  // In a tight list the checkbox starts the item; in a loose list the first paragraph outputs it.
  return h(
    "li",
    { className: "task-list-item" },
    ...(tight ? [h(TaskCheckbox, { node }), " "] : []),
    ...childList(children),
  );
}

function CodeBlockNode({ node }: NodeComponentProps) {
  const { mermaid } = use(ComponentsContext);
  const source = (node.content ?? []).map((child) => child.text ?? "").join("");
  const language: string | null = node.attrs?.language ?? null;
  // 与 mdast-util-to-hast 相同，代码末尾多一个换行。As in mdast-util-to-hast, the code ends with a newline.
  const block = codeBlock(`${source}\n`, language);
  return mermaid && isMermaidLanguage(language) ? h(mermaid, { source }, block) : block;
}

/** 不做语言自动识别，与 rehype-highlight 的默认行为一致。No language detection, as rehype-highlight's default. */
function codeBlock(text: string, language: string | null): ReactElement {
  if (language === null) return h("pre", null, h("code", null, text));
  if (!lowlight.registered(language)) {
    return h("pre", null, h("code", { className: `language-${language}` }, text));
  }
  return h(HighlightedCode, { text, language });
}

function HighlightedCode({ text, language }: { text: string; language: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const [visible, setVisible] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (visible || !ref.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setVisible(true);
      },
      { rootMargin: "100% 0px" },
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [visible]);
  return h(
    "pre",
    { ref },
    h(
      "code",
      { className: `hljs language-${language}` },
      visible
        ? toJsxRuntime(lowlight.highlight(language, text), {
            Fragment,
            jsx: jsx as Jsx,
            jsxs: jsxs as Jsx,
          })
        : text,
    ),
  );
}

function HorizontalRuleNode() {
  return h("hr", null);
}

function HardBreakNode() {
  return h("br", null);
}

function ImageNode({ node }: NodeComponentProps) {
  const { img = "img" } = use(ComponentsContext);
  return h(img, {
    src: node.attrs?.src ?? undefined,
    alt: node.attrs?.alt ?? undefined,
    title: node.attrs?.title ?? undefined,
    width: node.attrs?.width ?? undefined,
  });
}

function TableNode({ node, children }: NodeComponentProps) {
  const rows = childList(children);
  const hasHead = Boolean(node.content?.[0]?.content?.every((cell) => cell.type === "tableHeader"));
  const body = hasHead ? rows.slice(1) : rows;
  const widths = tableWidths(node.content?.[0]?.content);
  const table = h(
    "table",
    widths ? { style: { width: widths.reduce((sum, width) => sum + width, 0) } } : null,
    widths ? h("colgroup", null, ...widths.map((width) => h("col", { style: { width } }))) : null,
    hasHead ? h("thead", null, rows[0]) : null,
    body.length > 0 ? h("tbody", null, ...body) : null,
  );
  return widths ? h("div", { className: "table-scroll" }, table) : table;
}

function TableRowNode({ children }: NodeComponentProps) {
  return h("tr", null, ...childList(children));
}

function cellStyle(node: JSONNodeType) {
  return node.attrs?.align ? { textAlign: node.attrs.align } : undefined;
}

function TableHeaderNode({ node, children }: NodeComponentProps) {
  return h("th", { style: cellStyle(node) }, ...childList(children));
}

function TableCellNode({ node, children }: NodeComponentProps) {
  return h(
    "td",
    { style: cellStyle(node) },
    ...(node.attrs?.checked == null ? [] : [h(TaskCheckbox, { node }), " "]),
    ...childList(children),
  );
}

function FootnoteReferenceNode({ node }: NodeComponentProps) {
  const { a = "a" } = use(ComponentsContext);
  const { label, number, index } = node.attrs as { label: string; number: string; index: number };
  return h(
    "sup",
    null,
    h(
      a,
      {
        href: `#${FOOTNOTE_PREFIX}fn-${footnoteId(label)}`,
        id: `${FOOTNOTE_PREFIX}${footnoteRefId(label, index)}`,
        "data-footnote-ref": true,
        "aria-describedby": "footnote-label",
      },
      String(number),
    ),
  );
}

function FootnotesNode({ children }: NodeComponentProps) {
  return h(
    "section",
    { "data-footnotes": true, className: "footnotes" },
    h("h2", { className: "sr-only", id: "footnote-label" }, "Footnotes"),
    h("ol", null, ...childList(children)),
  );
}

function FootnoteItemNode({ node, children }: NodeComponentProps) {
  // 最后一个子节点不是 paragraph 时，返回链接放在列表项末尾，与 remark 相同。
  // When the last child is not a paragraph, the back references end the item, as in remark.
  const endsWithParagraph = node.content?.at(-1)?.type === "paragraph";
  return h(
    "li",
    { id: `${FOOTNOTE_PREFIX}fn-${footnoteId(node.attrs?.label ?? "")}` },
    ...childList(children),
    endsWithParagraph ? null : h(FootnoteBackReferences, { item: node }),
  );
}

function FileReferenceNode({ node }: NodeComponentProps) {
  const { a = "a" } = use(ComponentsContext);
  const { path, heading } = node.attrs!;
  const title = path + (heading ? "#" + heading : "");
  return h(a, { href: fileReferenceHref(path, heading), title }, fileReferenceName(path, heading));
}

const nodeMapping: RendererOptions["nodeMapping"] = {
  doc: DocNode,
  text: TextNode,
  paragraph: ParagraphNode,
  heading: HeadingNode,
  blockquote: BlockquoteNode,
  callout: CalloutNode,
  calloutTitle: CalloutTitleNode,
  bulletList: BulletListNode,
  orderedList: OrderedListNode,
  listItem: ListItemNode,
  codeBlock: CodeBlockNode,
  horizontalRule: HorizontalRuleNode,
  hardBreak: HardBreakNode,
  image: ImageNode,
  fileReference: FileReferenceNode,
  table: TableNode,
  tableRow: TableRowNode,
  tableHeader: TableHeaderNode,
  tableCell: TableCellNode,
  footnoteReference: FootnoteReferenceNode,
  footnotes: FootnotesNode,
  footnoteItem: FootnoteItemNode,
};

function LinkMark({ mark, children }: MarkComponentProps) {
  const { a = "a" } = use(ComponentsContext);
  const href = typeof mark.attrs?.href === "string" ? mark.attrs.href : "";
  return h(
    a,
    { href: isAllowedUri(href) ? href : "", title: mark.attrs?.title ?? undefined },
    ...childList(children),
  );
}

const markMapping: RendererOptions["markMapping"] = {
  bold: ({ children }) => h("strong", null, ...childList(children)),
  italic: ({ children }) => h("em", null, ...childList(children)),
  underline: ({ children }) => h("u", null, ...childList(children)),
  strike: ({ children }) => h("del", null, ...childList(children)),
  highlight: ({ children }) => h("mark", null, ...childList(children)),
  code: ({ children }) => h("code", null, ...childList(children)),
  link: LinkMark,
};

// 映射函数会被当作组件类型使用，必须是模块级常量。The mapping functions serve as component types, so they are module-level constants.
const renderMarkdownJson = TiptapStaticRenderer<ReactNode, JSONMarkType, JSONNodeType>(
  ({ component, props: { children, ...props } }) =>
    createElement(component as FC<typeof props>, props, ...childList(children)),
  { nodeMapping, markMapping },
);

function headingText(node: JSONContent): string {
  if (node.type === "text") return node.text ?? "";
  if (node.type === "fileReference")
    return fileReferenceName(node.attrs!.path, node.attrs!.heading);
  if (node.type === "footnoteReference") return String(node.attrs?.number ?? "");
  return (node.content ?? []).map(headingText).join("");
}

/** 每个文档使用一个 GithubSlugger，规则与 rehype-slug 相同。One GithubSlugger per document, as rehype-slug does. */
function assignHeadingIds(document: JSONContent, tasks: JSONContent[]): JSONContent {
  const slugger = new GithubSlugger();
  const visit = (node: JSONContent, inFootnotes: boolean, next?: JSONContent): JSONContent => {
    if (node.type === "heading") {
      const foldable =
        next &&
        next.type !== "footnotes" &&
        (next.type !== "heading" || next.attrs!.level > node.attrs!.level);
      return { ...node, attrs: { ...node.attrs, id: slugger.slug(headingText(node)), foldable } };
    }
    const result = { ...node };
    if (
      !inFootnotes &&
      node.attrs?.checked != null &&
      (node.type === "listItem" || node.type === "tableCell")
    ) {
      result.attrs = { ...node.attrs, taskIndex: tasks.length };
      tasks.push(result);
    }
    if (node.content) {
      result.content = node.content.map((child, index, siblings) =>
        visit(
          child,
          inFootnotes || node.type === "footnotes",
          node.type === "doc" ? siblings[index + 1] : undefined,
        ),
      );
    }
    return result;
  };
  return visit(document, false);
}

export type PreviewOutlineHeading = OutlineHeading & { id: string };

function outlineText(node: JSONContent): string {
  if (node.type === "text") return node.text ?? "";
  if (node.type === "fileReference")
    return fileReferenceName(node.attrs!.path, node.attrs!.heading);
  return node.content ? node.content.map(outlineText).join("") : " ";
}

/** 从已分配标题 id 的文档收集大纲。Collects the outline from a document with assigned heading ids. */
function collectOutline(document: JSONContent): PreviewOutlineHeading[] {
  const outline: PreviewOutlineHeading[] = [];
  function visit(node: JSONContent): void {
    if (node.type === "footnotes") return;
    if (node.type === "heading") {
      const { level, id } = node.attrs as { level: Level; id: string };
      const label = outlineLabel(outlineText(node));
      if (label) outline.push({ level, label, id });
      return;
    }
    node.content?.forEach(visit);
  }
  visit(document);
  return outline;
}

/** 解析一次并返回渲染元素与大纲。Parses once and returns the rendered element and outline. */
export function renderMarkdown(text: string, components: MarkdownComponents = {}) {
  const tasks: JSONContent[] = [];
  const { body } = previewSource(text);
  const document = assignHeadingIds(normalizeMarkdownDocument(parseMarkdown(body)), tasks);
  return {
    document,
    tasks,
    element: h(ComponentsContext, { value: components }, renderMarkdownJson({ content: document })),
    outline: collectOutline(document),
  };
}

/** 按 ID 查找渲染后的标题，支持空 ID。Indexes rendered headings by ID, including empty IDs. */
export function indexRenderedHeadings(article: HTMLElement): ReadonlyMap<string, HTMLElement> {
  const headingElementsById = new Map<string, HTMLElement>();
  for (const headingElement of article.querySelectorAll<HTMLElement>(HEADING_ID_SELECTOR)) {
    // 脚注区位于文末，重复 ID 使用先出现的标题。
    // The footnotes follow the body, so the first heading wins if it shares their label ID.
    if (!headingElementsById.has(headingElement.id)) {
      headingElementsById.set(headingElement.id, headingElement);
    }
  }
  return headingElementsById;
}
