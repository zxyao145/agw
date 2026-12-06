import type { editor, IEvent } from "monaco-editor/editor/editor.api";

export function getDocumentFormattingProviders(): {
  readonly onDidChange: IEvent<number>;
  has(model: editor.ITextModel): boolean;
};
