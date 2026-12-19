"use client";

import * as React from "react";
import type { CodeTextDisposable } from "./text-model";

export const SourceEditorContext =
  React.createContext<React.RefObject<CodeTextDisposable | null> | null>(null);

/** 编辑器跟随工作区，模型跟随文件。The workspace owns the editor, each file owns its model. */
export function SourceEditorScope({
  children,
  hasFiles,
}: React.PropsWithChildren<{ hasFiles: boolean }>) {
  const shared = React.useRef<CodeTextDisposable | null>(null);
  React.useEffect(() => {
    if (!hasFiles) return;
    return () => {
      shared.current?.dispose();
      shared.current = null;
    };
  }, [hasFiles]);
  return <SourceEditorContext value={shared}>{children}</SourceEditorContext>;
}
