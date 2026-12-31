import { Node, type MarkdownParseHelpers } from "@tiptap/core";
import {
  Bug,
  Check,
  CircleCheck,
  CircleQuestionMark,
  ClipboardList,
  Info,
  Lightbulb,
  List,
  MessageSquareWarning,
  OctagonAlert,
  Quote,
  TriangleAlert,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { Lexer, type Token, type TokenizerExtension, type TokenizerThis } from "marked";

export type CalloutToken = Token & {
  type: "callout";
  raw: string;
  text: string;
  kind: string;
  fold: "" | "+" | "-";
  titleTokens: Token[];
  tokens: Token[];
};

type CalloutDefinition = {
  readonly title: string;
  readonly icon: LucideIcon;
  readonly color: "blue" | "green" | "default" | "amber" | "red" | "muted";
};

const DEFINITIONS: Readonly<Record<string, CalloutDefinition>> = {
  note: { title: "Note", icon: Info, color: "blue" },
  info: { title: "Info", icon: Info, color: "blue" },
  todo: { title: "Todo", icon: CircleCheck, color: "blue" },
  abstract: { title: "Abstract", icon: ClipboardList, color: "blue" },
  summary: { title: "Summary", icon: ClipboardList, color: "blue" },
  tldr: { title: "Tldr", icon: ClipboardList, color: "blue" },
  tip: { title: "Tip", icon: Lightbulb, color: "green" },
  hint: { title: "Hint", icon: Lightbulb, color: "green" },
  success: { title: "Success", icon: Check, color: "green" },
  check: { title: "Check", icon: Check, color: "green" },
  done: { title: "Done", icon: Check, color: "green" },
  important: { title: "Important", icon: MessageSquareWarning, color: "default" },
  question: { title: "Question", icon: CircleQuestionMark, color: "amber" },
  help: { title: "Help", icon: CircleQuestionMark, color: "amber" },
  faq: { title: "Faq", icon: CircleQuestionMark, color: "amber" },
  warning: { title: "Warning", icon: TriangleAlert, color: "amber" },
  attention: { title: "Attention", icon: TriangleAlert, color: "amber" },
  caution: { title: "Caution", icon: OctagonAlert, color: "red" },
  failure: { title: "Failure", icon: X, color: "red" },
  fail: { title: "Fail", icon: X, color: "red" },
  missing: { title: "Missing", icon: X, color: "red" },
  danger: { title: "Danger", icon: Zap, color: "red" },
  error: { title: "Error", icon: Zap, color: "red" },
  bug: { title: "Bug", icon: Bug, color: "red" },
  example: { title: "Example", icon: List, color: "muted" },
  quote: { title: "Quote", icon: Quote, color: "muted" },
  cite: { title: "Cite", icon: Quote, color: "muted" },
};

const UNKNOWN_DEFINITION: CalloutDefinition = { title: "Note", icon: Info, color: "blue" };

export const CALLOUT_OPTIONS = Object.keys(DEFINITIONS);

export function calloutDefinition(kind: string): CalloutDefinition {
  const normalized = kind.toLowerCase();
  const known = Object.hasOwn(DEFINITIONS, normalized) ? DEFINITIONS[normalized] : undefined;
  if (known) return known;
  const title = kind ? `${kind[0].toUpperCase()}${kind.slice(1)}` : UNKNOWN_DEFINITION.title;
  return { ...UNKNOWN_DEFINITION, title };
}

const PREFIX = /^ {0,3}>[ \t]*\[!/;
const HEADER = /^ {0,3}\[!([a-z][a-z0-9_-]*)\]([+-]?)(?:[ \t]+(.*))?$/i;

/** 每次解析使用独立的分词器。Create a fresh tokenizer for each parse. */
export function createCalloutTokenizer(): TokenizerExtension {
  const tokenizer = new Lexer().options.tokenizer!;
  return {
    name: "callout",
    level: "block",
    tokenizer(this: TokenizerThis, src: string) {
      if (!PREFIX.test(src)) return undefined;
      const quote = tokenizer.blockquote(src);
      if (!quote) return undefined;
      const firstLineEnd = quote.text.indexOf("\n");
      const firstLine = firstLineEnd < 0 ? quote.text : quote.text.slice(0, firstLineEnd);
      const match = HEADER.exec(firstLine);
      if (!match) return undefined;

      const lexer = this.lexer;
      const titleTokens = match[3] ? lexer.inline(match[3]) : [];
      const body = firstLineEnd < 0 ? "" : quote.text.slice(firstLineEnd + 1);
      const top = lexer.state.top;
      let tokens: Token[];
      try {
        lexer.state.top = true;
        tokens = body ? lexer.blockTokens(body) : [];
      } finally {
        lexer.state.top = top;
      }
      return {
        type: "callout",
        raw: quote.raw,
        text: quote.text,
        kind: match[1],
        fold: (match[2] ?? "") as CalloutToken["fold"],
        titleTokens,
        tokens,
      } satisfies CalloutToken;
    },
    childTokens: ["titleTokens", "tokens"],
  };
}

export const CalloutTitle = Node.create({
  name: "calloutTitle",
  content: "inline*",
  defining: true,
  renderHTML: () => ["div", { class: "callout-title" }, 0],
});

export const Callout = Node.create({
  name: "callout",
  group: "block",
  content: "calloutTitle block*",
  defining: true,
  isolating: true,
  addAttributes: () => ({
    kind: { default: "note", rendered: false },
    fold: { default: "", rendered: false },
  }),
  renderHTML: ({ node }) => ["div", { class: "callout", "data-callout-kind": node.attrs.kind }, 0],
  markdownTokenName: "callout",
  parseMarkdown: (token, helpers: MarkdownParseHelpers) => {
    const callout = token as CalloutToken;
    return helpers.createNode("callout", { kind: callout.kind, fold: callout.fold }, [
      helpers.createNode("calloutTitle", undefined, helpers.parseInline(callout.titleTokens)),
      ...helpers.parseChildren(callout.tokens),
    ]);
  },
});
