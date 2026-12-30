import type { ExtensionApi } from "@agw/extension-sdk";
import { Button, Input } from "@agw/extension-sdk/ui";
import { ChevronDown } from "lucide-react";
import {
  createContext,
  use,
  useEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type MouseEvent,
} from "react";
import { classifyLink } from "../markdown/markdown-links";
import { MediaEmbed } from "../shared/media-embed";
import { notifyFailure } from "../shared/errors";
import { MermaidDiagram, type MermaidDiagramState } from "../shared/mermaid-diagram";
import type { HeadingFolds } from "./heading-folds";
import type {
  MarkdownComponents,
  MarkdownImageProps,
  MermaidBlockProps,
} from "./markdown-pipeline";

/** 当前渲染的文件与 API。The file being rendered and the API. */
export type MarkdownContextValue = {
  api: ExtensionApi;
  fileUri: string;
  folds: HeadingFolds;
  toggleTask(index: number): void;
};

export const MarkdownContext = createContext<MarkdownContextValue | null>(null);

function useMarkdownContext(): MarkdownContextValue {
  const value = use(MarkdownContext);
  if (!value) throw new Error("MarkdownContext is missing.");
  return value;
}

function MarkdownLink({ href, ...props }: ComponentPropsWithoutRef<"a">) {
  const { api, fileUri, folds } = useMarkdownContext();
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    const target = classifyLink(fileUri, href ?? "");
    if (target.kind === "anchor") {
      if (target.id === "") document.documentElement.scrollTop = 0;
      else {
        const element = document.getElementById(target.id);
        if (element) {
          folds.revealElement(element);
          element.scrollIntoView();
        }
      }
    } else if (target.kind === "file") notifyFailure(api, api.workspace.openFile(target.uri));
    else if (target.kind === "external") notifyFailure(api, api.ui.openExternal(target.url));
  };
  return <a {...props} href={href} onClick={open} />;
}

function MarkdownImage({ src, alt, title, width }: MarkdownImageProps) {
  const { api, fileUri } = useMarkdownContext();
  const host = useRef<HTMLSpanElement>(null);
  const embed = useRef<MediaEmbed | null>(null);
  const options = { api, fileUri, src: src ?? null, alt, title, width };
  const latest = useRef(options);
  latest.current = options;

  useEffect(() => {
    const created = new MediaEmbed(latest.current);
    embed.current = created;
    host.current!.replaceChildren(created.dom);
    return () => {
      created.destroy();
      if (embed.current === created) embed.current = null;
    };
  }, [api, fileUri]);

  useEffect(() => {
    embed.current?.update(options);
  }, [api, fileUri, src, alt, title, width]);

  return <span ref={host} className="markdown-media" />;
}

/**
 * Mermaid 代码块（Mermaid 设计第 5 节）：图表渲染出来后隐藏源码，点击图表由宿主在 Desktop 窗口上预览；源码有错误时同时
 * 显示源码与错误信息。源码变化时保留当前图表直到新的结果出来。
 * A Mermaid code block (Mermaid design section 5): the source hides once the diagram renders, and clicking the diagram
 * has the host preview it over the Desktop window; a source error shows the source with the error. When the source
 * changes, the current diagram stays until the new result arrives.
 */
function MermaidBlock({ source, children }: MermaidBlockProps) {
  const { api } = useMarkdownContext();
  const container = useRef<HTMLDivElement>(null);
  const diagram = useRef<MermaidDiagram | null>(null);
  const [state, setState] = useState<MermaidDiagramState>(source.trim() ? "pending" : "empty");

  useEffect(() => {
    const created = new MermaidDiagram(
      api,
      () => setState(created.state),
      container.current!.parentElement!,
    );
    container.current!.append(created.dom);
    diagram.current = created;
    return () => {
      created.destroy();
      created.dom.remove();
      diagram.current = null;
    };
  }, [api]);

  useEffect(() => {
    diagram.current!.update(source);
    setState(diagram.current!.state);
  }, [api, source]);

  const open = () => {
    if (diagram.current?.state === "rendered") notifyFailure(api, diagram.current.openPreview());
  };

  return (
    <div className="mermaid-block" data-diagram={state}>
      {children}
      <div ref={container} onClick={open} />
    </div>
  );
}

export const markdownComponents: MarkdownComponents = {
  task: function Task({ checked, index }) {
    const { toggleTask } = useMarkdownContext();
    return (
      <Input
        type="checkbox"
        className="todo-checkbox"
        aria-label={`Task ${index + 1}`}
        checked={checked}
        onChange={() => toggleTask(index)}
      />
    );
  },
  headingToggle: function HeadingToggle({ id }) {
    const { folds } = useMarkdownContext();
    return (
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-heading-toggle=""
        aria-label="Toggle section"
        aria-expanded
        onClick={() => folds.toggle(id)}
      >
        <ChevronDown size={16} aria-hidden />
      </Button>
    );
  },
  a: MarkdownLink,
  img: MarkdownImage,
  mermaid: MermaidBlock,
};
