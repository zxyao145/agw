import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { toJsxRuntime, type Jsx } from "hast-util-to-jsx-runtime";
import type { RootContent } from "hast";
import { useMemo, type ReactNode } from "react";
import { VirtualList } from "../ui";
import { highlightLines } from "./highlight";

/** 渲染一行的 HAST 节点。Renders HAST nodes for one code line. */
export function renderHighlightedLine(nodes: readonly RootContent[]): ReactNode {
  return toJsxRuntime(
    { type: "root", children: [...nodes] },
    { Fragment, jsx: jsx as Jsx, jsxs: jsxs as Jsx },
  );
}

export function CodeLines({
  content,
  path,
  label,
  className = "code-lines",
}: {
  content: string;
  path: string;
  label: string;
  className?: string;
}) {
  const source = content.replace(/\r?\n$/u, "");
  const lines = source.split(/\r?\n/u);
  const highlighted = useMemo(() => highlightLines(source, path), [path, source]);

  return (
    <VirtualList
      items={lines}
      getItemKey={(_, index) => index}
      estimateSize={22}
      label={label}
      className={className}
      renderItem={(line, index) => (
        <div className="file-line" data-line-number={index + 1}>
          <span className="line-number" aria-hidden="true">
            {index + 1}
          </span>
          <code className="line">
            {highlighted ? renderHighlightedLine(highlighted[index] ?? []) : line || " "}
          </code>
        </div>
      )}
    />
  );
}
