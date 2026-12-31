"use client";

import React from "react";
import DefaultMarkdownRenderer from "#default-markdown-renderer";
import { MermaidEnabledContext } from "./markdown-elements";

export type MarkdownRendererProps = { markdown: string };

/** 渲染一段 Markdown 的组件。A component that renders one Markdown text. */
export type MarkdownRenderer = React.ComponentType<MarkdownRendererProps>;

const MarkdownRendererContext = React.createContext<MarkdownRenderer>(DefaultMarkdownRenderer);

export function MarkdownRendererProvider({
  renderer,
  children,
}: React.PropsWithChildren<{ renderer: MarkdownRenderer }>) {
  return (
    <MarkdownRendererContext.Provider value={renderer}>{children}</MarkdownRendererContext.Provider>
  );
}

export function MarkdownView({
  markdown,
  mermaid = false,
}: MarkdownRendererProps & { mermaid?: boolean }) {
  const Renderer = React.useContext(MarkdownRendererContext);
  return (
    <div className="agw-prose" data-density="compact">
      <MermaidEnabledContext.Provider value={mermaid}>
        <Renderer markdown={markdown} />
      </MermaidEnabledContext.Provider>
    </div>
  );
}
