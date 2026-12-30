"use client";

import { Button } from "@agw/components";
import { Check, CodeXml, Copy, ExternalLink, FileText, Network, WrapText } from "lucide-react";
import React from "react";
import { toast } from "sonner";
import { ConversationImage } from "../conversation-image";
import { useMermaidDiagram, type Diagram } from "./mermaid-render";

// Markdown 渲染实现共用的显示部件。Display parts shared by the Markdown renderers.

const COPY_STATE_DURATION_MS = 2_000;

export type MarkdownFileLinkOpenAction = (event: React.MouseEvent<HTMLButtonElement>) => void;
export type MarkdownFileLinkGetOpenAction = (
  href: string,
) => MarkdownFileLinkOpenAction | undefined;

const MarkdownFileLinkContext = React.createContext<MarkdownFileLinkGetOpenAction | null>(null);

export function MarkdownFileLinkProvider({
  getOpenAction,
  children,
}: React.PropsWithChildren<{ getOpenAction: MarkdownFileLinkGetOpenAction }>) {
  return (
    <MarkdownFileLinkContext.Provider value={getOpenAction}>
      {children}
    </MarkdownFileLinkContext.Provider>
  );
}

export function isHttpLink(href: string | undefined): href is string {
  if (!href) return false;
  try {
    const url = new URL(href);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export const MermaidEnabledContext = React.createContext(false);

type CodeBlockProps = React.PropsWithChildren<{ code: string; language: string }>;

export function MarkdownCodeBlock({
  mermaidClosed,
  ...props
}: CodeBlockProps & { mermaidClosed?: boolean }) {
  const enabled = React.useContext(MermaidEnabledContext);
  if (enabled && mermaidClosed && props.language.toLowerCase() === "mermaid" && props.code.trim()) {
    return <MermaidBlock key={props.code} {...props} />;
  }
  return <CodeBlock {...props} />;
}

function MermaidBlock(props: CodeBlockProps) {
  const diagram = useMermaidDiagram(props.code);
  return <CodeBlock {...props} diagram={diagram} />;
}

function CodeBlock({ code, language, children, diagram }: CodeBlockProps & { diagram?: Diagram }) {
  const [showSource, setShowSource] = React.useState(false);
  const image = diagram?.image;
  const toggleLabel = showSource ? "Show diagram" : "Show source";
  const resetTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isWrapped, setIsWrapped] = React.useState(true);
  const [copied, setCopied] = React.useState(false);
  const wrapLabel = isWrapped ? "Disable word wrap" : "Enable word wrap";
  const copyLabel = copied ? "Code copied" : "Copy code";

  React.useEffect(
    () => () => {
      if (resetTimerRef.current) {
        clearTimeout(resetTimerRef.current);
      }
    },
    [],
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      if (resetTimerRef.current) {
        clearTimeout(resetTimerRef.current);
      }
      resetTimerRef.current = setTimeout(() => setCopied(false), COPY_STATE_DURATION_MS);
    } catch {
      toast.error("Unable to copy code");
    }
  };

  return (
    <div className="msg-content-md-code-block">
      <div className="msg-content-md-code-header">
        <span className="min-w-0 truncate font-medium">{language}</span>
        <div className="flex shrink-0 items-center gap-0.5">
          {diagram && !image && !diagram.error && <span role="status">Rendering diagram…</span>}
          {image && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-6"
              aria-label={toggleLabel}
              title={toggleLabel}
              onClick={() => setShowSource((current) => !current)}
            >
              {showSource ? <Network aria-hidden="true" /> : <CodeXml aria-hidden="true" />}
            </Button>
          )}
          {(!image || showSource) && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className={
                "size-6 rounded-md hover:bg-black/5 hover:text-(--agw-code-block-button-hover) dark:hover:bg-white/10" +
                (isWrapped
                  ? " bg-black/5 text-(--agw-code-block-button-hover) dark:bg-white/10"
                  : " text-(--agw-code-block-button)")
              }
              aria-label={wrapLabel}
              aria-pressed={isWrapped}
              title={wrapLabel}
              onClick={() => setIsWrapped((current) => !current)}
            >
              <WrapText className="size-3.5" aria-hidden="true" />
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="size-6 rounded-md text-(--agw-code-block-button) hover:bg-black/5 hover:text-(--agw-code-block-button-hover) dark:hover:bg-white/10"
            aria-label={copyLabel}
            title={copyLabel}
            disabled={!code}
            onClick={handleCopy}
          >
            {copied ? (
              <Check className="size-3.5" aria-hidden="true" />
            ) : (
              <Copy className="size-3.5" aria-hidden="true" />
            )}
          </Button>
        </div>
      </div>
      {diagram?.error && (
        <div role="status" className="px-3 pt-2 text-xs text-destructive">
          {diagram.error}
        </div>
      )}
      {image && !showSource ? (
        <div className="flex justify-center bg-background">
          <ConversationImage
            {...image}
            name="mermaid-diagram.svg"
            className="max-h-none rounded-none border-0 shadow-none"
          />
        </div>
      ) : (
        <pre className="msg-content-md-code-block-body agw-scrollbar" data-wrap={isWrapped}>
          {children}
        </pre>
      )}
    </div>
  );
}

export function MarkdownLink({
  href,
  title,
  children,
}: React.PropsWithChildren<{ href?: string; title?: string | null }>) {
  const getOpenAction = React.useContext(MarkdownFileLinkContext);
  if (isHttpLink(href)) {
    return (
      <a
        href={href}
        title={title ?? undefined}
        target="_blank"
        rel="noreferrer"
        className="cursor-pointer hover:underline focus-visible:underline"
      >
        {children}
        <ExternalLink
          aria-hidden="true"
          className="ml-1 inline-block size-[0.85em] align-[-0.06em]"
        />
      </a>
    );
  }

  const openAction = href ? getOpenAction?.(href) : undefined;
  const content = (
    <>
      <FileText aria-hidden="true" className="mr-1 inline-block size-[0.9em] align-[-0.08em]" />
      {children}
    </>
  );

  if (openAction) {
    return (
      <button
        type="button"
        title={title ?? href}
        className="cursor-pointer text-(color:--agw-prose-link) hover:underline focus-visible:underline"
        onClick={openAction}
      >
        {content}
      </button>
    );
  }

  return (
    <span title={title ?? href} className="text-(color:--agw-prose-link)">
      {content}
    </span>
  );
}

export function MarkdownImage({
  src,
  alt,
  title,
}: {
  src?: unknown;
  alt?: string | null;
  title?: string | null;
}) {
  return typeof src === "string" && src ? (
    <ConversationImage
      src={src}
      alt={alt || "Markdown image"}
      title={title ?? undefined}
      name={alt ?? undefined}
    />
  ) : null;
}

export function MarkdownTable({ children }: React.PropsWithChildren) {
  return (
    <div
      className="msg-content-md-table-wrap agw-scrollbar"
      role="region"
      aria-label="Scrollable table"
      tabIndex={0}
    >
      <table className="msg-content-md-table">{children}</table>
    </div>
  );
}
