import { Marked, Tokenizer, type TokenizerExtension, type TokenizerThis } from "marked";

const inputTokenizer = (() => {
  const marked = new Marked();
  const lexer = new marked.Lexer(marked.defaults);
  const tokenizer = lexer.options.tokenizer;
  if (!tokenizer) throw new Error("The Markdown lexer did not provide its configured tokenizer.");
  return tokenizer;
})();

function isWhitespace(character: string | undefined): boolean {
  return character !== undefined && /\s/u.test(character);
}

function validStart(source: string, index: number, previousEqualsEscaped = false): boolean {
  return (
    source.startsWith("==", index) &&
    (source[index - 1] !== "=" || previousEqualsEscaped) &&
    source[index + 2] !== "=" &&
    !isWhitespace(source[index + 2])
  );
}

// 跳过转义和行内代码，保留紧贴分隔符的转义等号。Skip escapes and code spans, including escaped equals next to a delimiter.
function findDelimiter(source: string, tokenizer: Tokenizer, from: number, opening: boolean) {
  if (!source.includes("==", from)) return -1;
  let escapedUntil = -1;
  for (let i = from; i < source.length - 1; i++) {
    if (source[i] === "\\" || source[i] === "`") {
      const rest = source.slice(i);
      const skipped = source[i] === "\\" ? tokenizer.escape(rest) : tokenizer.codespan(rest);
      if (skipped) {
        i += skipped.raw.length - 1;
        escapedUntil = i + 1;
        continue;
      }
    }
    if (!source.startsWith("==", i)) continue;
    if (
      opening
        ? validStart(source, i, i === escapedUntil)
        : (source[i - 1] !== "=" || i === escapedUntil) &&
          !isWhitespace(source[i - 1]) &&
          source[i + 2] !== "="
    )
      return i;
  }
  return -1;
}

function requiredTokenizer(this: TokenizerThis): Tokenizer {
  const tokenizer = this.lexer.options.tokenizer;
  if (!tokenizer) throw new Error("The Markdown lexer did not provide its configured tokenizer.");
  return tokenizer;
}

/** 创建 Mixed 与 Preview 共用的 `==text==` tokenizer。Creates the `==text==` tokenizer shared by Mixed and Preview. */
export function createHighlightTokenizer(): TokenizerExtension {
  return {
    name: "highlight",
    level: "inline",
    start(this: TokenizerThis, source: string) {
      return findDelimiter(source, requiredTokenizer.call(this), 0, true);
    },
    tokenizer(this: TokenizerThis, source: string) {
      if (!validStart(source, 0)) return undefined;
      const end = findDelimiter(source, requiredTokenizer.call(this), 2, false);
      if (end < 0) return undefined;
      const text = source.slice(2, end);
      return {
        type: "highlight",
        raw: source.slice(0, end + 2),
        text,
        tokens: this.lexer.inlineTokens(text),
      };
    },
  };
}

/** 查找可由输入规则转换的末尾 highlight。Find a trailing highlight for the editor input rule. */
export function findHighlightInputMatch(
  source: string,
): { index: number; text: string; replaceWith: string } | null {
  if (!source.endsWith("==")) return null;
  for (
    let start = findDelimiter(source, inputTokenizer, 0, true);
    start >= 0;
    start = findDelimiter(source, inputTokenizer, start + 2, true)
  ) {
    const end = findDelimiter(source, inputTokenizer, start + 2, false);
    if (end < 0 || end + 2 !== source.length) continue;
    const raw = source.slice(start, end + 2);
    return { index: start, text: raw, replaceWith: source.slice(start + 2, end) };
  }
  return null;
}
