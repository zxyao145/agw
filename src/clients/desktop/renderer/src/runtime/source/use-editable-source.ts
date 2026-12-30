"use client";

import * as React from "react";
import { toast } from "sonner";
import type { FileViewerFile } from "@agw/extension-sdk";
import type { EditableSource, SourceDocumentState } from "@agw/projects";

import type { ExtensionHost } from "../extensions/extension-host";

const subscribeNothing = () => () => {};

/**
 * 文件查看器也能打开同一文档。File viewers can also open the same document.
 */
export function useEditableSource(
  host: ExtensionHost,
  tabId: string,
  file: FileViewerFile | null,
): EditableSource {
  const document = React.useSyncExternalStore(
    host.sourceDocuments.subscribe,
    () => host.sourceDocuments.get(tabId),
    () => null,
  );

  const state: SourceDocumentState | null = React.useSyncExternalStore(
    document === null ? subscribeNothing : (listener) => document.subscribe(listener),
    () => document?.state ?? null,
    () => null,
  );

  const show = React.useCallback(() => {
    if (file === null) return;
    if (document !== null) {
      document.show(file);
      return;
    }
    void host.openSourceDocument(tabId, file).then(
      (opened) => {
        if (host.sourceDocuments.get(tabId) === opened) opened.show(file);
      },
      (error: unknown) => {
        toast.error(error instanceof Error ? error.message : String(error));
      },
    );
  }, [document, file, host, tabId]);

  return React.useMemo(() => ({ document: state, show }), [state, show]);
}
