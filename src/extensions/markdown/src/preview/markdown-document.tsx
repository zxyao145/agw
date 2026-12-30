import type { ExtensionApi, FileViewerFile } from "@agw/extension-sdk";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { ChatLocation } from "../editor/floating-chat-context";
import type { RecentMarkdown } from "../markdown/recent-markdown";
import { DocumentError } from "../shared/document-error";
import { FindBar, type FindBarMemory } from "../shared/find-bar";
import type { Platform } from "../shared/find-query";
import { OutlinePanel, useActiveHeading } from "../shared/outline-panel";
import { MarkdownContext, markdownComponents } from "./markdown-components";
import { indexRenderedHeadings, renderMarkdown } from "./markdown-pipeline";
import { trackPreviewLocation } from "./preview-chat-location";
import { PreviewSearch } from "./preview-search";

type DocumentState =
  | { status: "loading" }
  | { status: "loaded"; text: string; rendered: ReturnType<typeof renderMarkdown> }
  | { status: "error"; error: unknown };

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
  onLocation,
}: {
  api: ExtensionApi;
  file: FileViewerFile;
  fragment?: string;
  shown: number;
  findMemory: FindBarMemory;
  recent?: RecentMarkdown<ReturnType<typeof renderMarkdown>>;
  onLocation?: (location: ChatLocation) => void;
}) {
  const [state, setState] = useState<DocumentState>({ status: "loading" });
  // 用户为这个文件选择的编码，null 时识别编码；每次选择都是新的对象，再次选择同一个编码也重新读取。
  // The encoding the user chose for this file, null to detect it; each choice is a new object, so choosing the same
  // encoding again reads again.
  const [choice, setChoice] = useState<{ encoding: string } | null>(null);
  const context = useMemo(() => ({ api, fileUri: file.uri }), [api, file.uri]);
  const version = useRef<string | undefined>(undefined);
  const [revision, setRevision] = useState(0);
  // 重新显示时旧正文仍在页面中，等本次读取确认版本后再定位。
  // The previous content stays visible until this show confirms the document version.
  const [readyShow, setReadyShow] = useState<number>();
  useEffect(() => {
    const subscription = api.documents?.onDidChangeCurrent?.(() =>
      setRevision((value) => value + 1),
    );
    return () => subscription?.dispose();
  }, [api]);

  useEffect(() => {
    const controller = new AbortController();
    const read = async () => {
      if (api.documents?.draft) {
        const result = await api.documents.draft(
          file.uri,
          choice && !version.current
            ? { type: "reopen", encoding: choice.encoding }
            : { type: "read", version: version.current ? Number(version.current) : undefined },
        );
        if (result.error) throw Object.assign(new Error(result.error.message), result.error);
        if (result.text === undefined) return null;
        return {
          text: result.text,
          key: String(result.version),
          encoding: result.format?.encoding,
        };
      }
      const document = await (api.documents?.readCurrent
        ? api.documents.readCurrent(file.uri, {
            encoding: choice?.encoding,
            signal: controller.signal,
            knownSha256: version.current,
            reload: !!choice && !version.current,
          })
        : api.fs.readTextDocument(file.uri, {
            encoding: choice?.encoding,
            signal: controller.signal,
          }));
      return document && { text: document.text, key: document.sha256, encoding: document.encoding };
    };
    read().then(
      (textDocument) => {
        if (controller.signal.aborted) return;
        if (textDocument) {
          const { text, key, encoding } = textDocument;
          version.current = key;
          const render = () => renderMarkdown(text, markdownComponents);
          const rendered = recent
            ? recent.read(file.uri, text, `${key}:${encoding}`, render, () => text.length * 10)
            : render();
          setState({ status: "loaded", text, rendered });
        }
        setReadyShow(shown);
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          if (version.current && (error as { code?: string })?.code === "ERR_NETWORK") {
            setReadyShow(shown);
            return;
          }
          version.current = undefined;
          setState({ status: "error", error });
        }
      },
    );
    return () => controller.abort();
  }, [api, file.uri, choice, shown, revision, recent]);

  if (state.status === "loading") return <p className="status">Loading {file.name}…</p>;
  if (state.status === "error") {
    return (
      <DocumentError
        fileName={file.name}
        error={state.error}
        listEncodings={() => api.fs.listTextEncodings()}
        onReopenWithEncoding={(encoding) => {
          version.current = undefined;
          setState({ status: "loading" });
          setChoice({ encoding });
        }}
      />
    );
  }
  return (
    <MarkdownContext value={context}>
      <MarkdownDocumentLayout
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
  source,
  fragment,
  shown,
  onLocation,
  rendered,
  findMemory,
  platform,
}: {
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
    const created = new PreviewSearch(documentColumn);
    setSearch(created);
    return () => created.dispose();
  }, [documentColumn]);
  const headingElementsById = useRef<ReadonlyMap<string, HTMLElement>>(new Map());
  useLayoutEffect(() => {
    if (documentColumn) headingElementsById.current = indexRenderedHeadings(documentColumn);
  }, [documentColumn, headings]);
  useLayoutEffect(() => {
    if (documentColumn && fragment)
      headingElementsById.current.get(fragment)?.scrollIntoView({ block: "start" });
  }, [documentColumn, fragment, shown]);
  const { listRef, pin } = useActiveHeading({
    scroller: window,
    documentColumn,
    headingElement: (index) => headingElementsById.current.get(headings[index]!.id) ?? null,
    headings,
  });

  function selectHeading(index: number): void {
    headingElementsById.current.get(headings[index]!.id)!.scrollIntoView({ block: "start" });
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
