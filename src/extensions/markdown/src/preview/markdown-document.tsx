import type { ExtensionApi, FileViewerFile } from "@agw/extension-sdk";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";

import type { ChatLocation } from "../editor/floating-chat-context";
import type { RecentMarkdown } from "../markdown/recent-markdown";
import { DocumentError } from "../shared/document-error";
import { FindBar, type FindBarMemory } from "../shared/find-bar";
import type { Platform } from "../shared/find-query";
import { OutlinePanel, useActiveHeading } from "../shared/outline-panel";
import { notifyFailure } from "../shared/errors";
import { HeadingFolds } from "./heading-folds";
import { MarkdownContext } from "./markdown-components";
import { PreviewDocument, type DocumentState } from "./preview-document";
import { indexRenderedHeadings, renderMarkdown } from "./markdown-pipeline";
import { trackPreviewLocation } from "./preview-chat-location";
import { PreviewSearch } from "./preview-search";

/**
 * 读取并渲染一个 Markdown 文件；`shown` 每次变化都重新读取（同一个文件也读取），读到之前保留当前内容。
 * 文件变化时由调用方按 URI 重新挂载，搜索栏的状态由页面持有的 `findMemory` 恢复。
 * Reads and renders one Markdown file, reading it again whenever `shown` changes (same file included) while the
 * current content stays. Callers remount it per URI, and the page-owned `findMemory` restores the find bar.
 */
export function MarkdownDocument({
  api,
  file,
  fragment,
  shown,
  findMemory,
  recent,
  folded,
  viewer,
  onLocation,
}: {
  api: ExtensionApi;
  file: FileViewerFile;
  fragment?: string;
  shown: number;
  findMemory: FindBarMemory;
  recent?: RecentMarkdown<ReturnType<typeof renderMarkdown>>;
  folded?: Set<string>;
  viewer?: RefObject<PreviewDocument | null>;
  onLocation?: (location: ChatLocation) => void;
}) {
  const [state, setState] = useState<DocumentState>({ status: "loading" });
  const current = useRef<PreviewDocument | null>(null);
  const [folds] = useState(() => new HeadingFolds(folded ?? new Set()));
  const context = useMemo(
    () => ({
      api,
      fileUri: file.uri,
      folds,
      toggleTask: (index: number) => current.current!.toggle(index),
    }),
    [api, file.uri, folds],
  );
  const [readyShow, setReadyShow] = useState(shown);
  const initial = useRef({ file, shown });
  useLayoutEffect(() => {
    const preview = new PreviewDocument(api, initial.current.file, setState, recent);
    current.current = preview;
    if (viewer) viewer.current = preview;
    return () => {
      if (viewer) viewer.current = null;
      current.current = null;
      preview.dispose();
    };
  }, [api, recent, viewer]);

  useEffect(() => {
    if (shown === initial.current.shown) return;
    let active = true;
    notifyFailure(
      api,
      current.current!.session.show(file).then(() => {
        if (active) setReadyShow(shown);
      }),
    );
    return () => {
      active = false;
    };
  }, [api, file, shown]);

  if (state.status === "loading") return <p className="status">Loading {file.name}…</p>;
  if (state.status === "error") {
    return (
      <DocumentError
        fileName={file.name}
        error={state.error}
        listEncodings={() => api.fs.listTextEncodings()}
        onReopenWithEncoding={(encoding) => {
          setState({ status: "loading" });
          notifyFailure(api, current.current!.session.reopenWithEncoding(encoding));
        }}
      />
    );
  }
  return (
    <MarkdownContext value={context}>
      <MarkdownDocumentLayout
        folds={folds}
        source={state.text}
        fragment={readyShow === shown ? fragment : undefined}
        shown={shown}
        onLocation={onLocation}
        rendered={state.rendered}
        findMemory={findMemory}
        platform={api.context.get().app.platform}
      />
    </MarkdownContext>
  );
}

function MarkdownDocumentLayout({
  folds,
  source,
  fragment,
  shown,
  onLocation,
  rendered,
  findMemory,
  platform,
}: {
  folds: HeadingFolds;
  source: string;
  fragment?: string;
  shown: number;
  onLocation?: (location: ChatLocation) => void;
  rendered: ReturnType<typeof renderMarkdown>;
  findMemory: FindBarMemory;
  platform: Platform;
}) {
  const { element, outline: headings } = rendered;
  const [documentColumn, setDocumentColumn] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (documentColumn && onLocation)
      return trackPreviewLocation(documentColumn, source, onLocation);
  }, [documentColumn, source, shown, onLocation]);
  const [search, setSearch] = useState<PreviewSearch | null>(null);
  useEffect(() => {
    if (!documentColumn) return;
    const created = new PreviewSearch(documentColumn, folds.revealElement);
    setSearch(created);
    return () => created.dispose();
  }, [documentColumn, folds]);
  const headingElementsById = useRef<ReadonlyMap<string, HTMLElement>>(new Map());
  const [visible, setVisible] = useState({ headings, indices: [] as number[] });
  useLayoutEffect(() => {
    if (!documentColumn) return;
    headingElementsById.current = indexRenderedHeadings(documentColumn);
    folds.apply(documentColumn);
    const update = () => {
      const indices: number[] = [];
      headings.forEach(({ id }, index) => {
        const heading = headingElementsById.current.get(id);
        if (heading && !heading.closest("[hidden],details:not([open])")) indices.push(index);
      });
      setVisible({ headings, indices });
    };
    update();
    documentColumn.addEventListener("foldchange", update);
    documentColumn.addEventListener("toggle", update, true);
    return () => {
      documentColumn.removeEventListener("foldchange", update);
      documentColumn.removeEventListener("toggle", update, true);
    };
  }, [documentColumn, folds, headings]);
  useLayoutEffect(() => {
    if (!documentColumn || !fragment) return;
    const target = headingElementsById.current.get(fragment);
    if (target) {
      folds.revealElement(target);
      target.scrollIntoView({ block: "start" });
    }
  }, [documentColumn, fragment, shown, folds]);
  const { listRef, pin } = useActiveHeading({
    scroller: window,
    documentColumn,
    headingElement: (index) => headingElementsById.current.get(headings[index]!.id) ?? null,
    headings,
    visible: visible.headings === headings ? visible.indices : undefined,
  });

  function selectHeading(index: number): void {
    const target = headingElementsById.current.get(headings[index]!.id)!;
    folds.revealElement(target);
    target.scrollIntoView({ block: "start" });
    pin(index);
  }

  return (
    <div
      className="preview-layout outline-layout"
      data-outline={headings.length > 0 ? "" : undefined}
    >
      {search ? <FindBar target={search} memory={findMemory} platform={platform} enabled /> : null}
      <article
        ref={setDocumentColumn}
        className="markdown-body agw-prose document-column"
        data-density="document"
      >
        {element}
      </article>
      {headings.length > 0 ? (
        <OutlinePanel headings={headings} listRef={listRef} onSelect={selectHeading} />
      ) : null}
    </div>
  );
}
