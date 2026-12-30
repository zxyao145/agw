"use client";

import React from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { normalizeMathDelimiters } from "./math-markdown";
import { MarkdownCodeBlock, MarkdownImage, MarkdownLink, MarkdownTable } from "./markdown-elements";
import { remarkFence } from "./markdown-fence";

type MdCardProps = {
  markdown: string;
  enableMath?: boolean;
};

type MarkdownCodeProps = {
  children?: React.ReactNode;
  className?: string;
};

const LANGUAGE_CLASS_PATTERN = /(?:^|\s)language-([^\s]+)/;

function getTextContent(node: React.ReactNode): string {
  return React.Children.toArray(node)
    .map((child) => {
      if (typeof child === "string" || typeof child === "number") {
        return String(child);
      }
      if (React.isValidElement<MarkdownCodeProps>(child)) {
        return getTextContent(child.props.children);
      }
      return "";
    })
    .join("");
}

function getCodeBlockDetails(children: React.ReactNode) {
  const codeElement = React.Children.toArray(children).find(
    (child): child is React.ReactElement<MarkdownCodeProps> =>
      React.isValidElement<MarkdownCodeProps>(child),
  );
  const language = LANGUAGE_CLASS_PATTERN.exec(codeElement?.props.className ?? "")?.[1] ?? "plain";
  const code = getTextContent(codeElement?.props.children ?? children).replace(/\n$/, "");

  return { code, language };
}

// 保持组件类型稳定，追加文字时保留图表与源码视图。
// Stable component types preserve diagrams and the source view as text streams in.
const components: Components = {
  img: ({ src, alt, title }) => <MarkdownImage src={src} alt={alt} title={title} />,
  pre: ({ children, node }) => {
    const child = node?.children[0];
    const fence = child?.type === "element" && child.properties["data-fence"];
    return fence ? (
      <MarkdownCodeBlock {...getCodeBlockDetails(children)} mermaidClosed={fence === "closed"}>
        {children}
      </MarkdownCodeBlock>
    ) : (
      <pre className="msg-content-md-code overflow-x-auto agw-scrollbar">{children}</pre>
    );
  },
  code: ({ children, className }) => (
    <code className={"msg-content-md-code" + (className ? " " + className : "")}>{children}</code>
  ),
  ol: ({ children }) => <ol className="msg-content-md-ol">{children}</ol>,
  ul: ({ children }) => <ul className="msg-content-md-ul">{children}</ul>,
  li: ({ children }) => <li className="msg-content-md-li">{children}</li>,
  p: ({ children }) => <p className="msg-content-md-p">{children}</p>,
  a: ({ children, href, title }) => (
    <MarkdownLink href={href} title={title}>
      {children}
    </MarkdownLink>
  ),
  table: ({ children }) => <MarkdownTable>{children}</MarkdownTable>,
};

const MdCard = React.memo(function MdCard({ markdown, enableMath = true }: MdCardProps) {
  const normalizedText = React.useMemo(
    () => (enableMath ? normalizeMathDelimiters(markdown) : markdown),
    [enableMath, markdown],
  );
  return (
    <ReactMarkdown
      remarkPlugins={enableMath ? [remarkGfm, remarkMath, remarkFence] : [remarkGfm, remarkFence]}
      rehypePlugins={enableMath ? [rehypeKatex] : []}
      // ReactMarkdown  code-inspector-plugin 有冲突
      // 大概率是 code-inspector-plugin 在 dev 下改写了 JSX。
      children={normalizedText}
      components={components}
    />
  );
});

export default MdCard;
