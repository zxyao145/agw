import type { ExtensionApi, FileViewerFile } from "@agw/extension-sdk";

import { notifyFailure } from "../shared/errors";

/** 生成当前文件的 Chat 上下文。Builds Chat context for the current file. */
export function floatingChatContext(file: FileViewerFile): Record<string, string> {
  const url = new URL(file.uri);
  const segments = url.pathname.split("/").slice(1);
  const [uriProjectId, directoryKey, ...pathSegments] = segments;
  if (
    url.protocol !== "agw-cloud:" ||
    !url.host ||
    !uriProjectId ||
    !directoryKey ||
    pathSegments.length === 0
  ) {
    throw new Error(`Invalid Project file URI: ${file.uri}`);
  }

  const projectId = decodeURIComponent(uriProjectId);
  const decodedDirectoryKey = decodeURIComponent(directoryKey);
  if (projectId !== file.projectId) {
    throw new Error(`The file URI Project does not match the file Project: ${file.uri}`);
  }

  const projectRelativePath = pathSegments
    .map((segment) => decodeURIComponent(segment))
    .filter(Boolean)
    .join("/");
  if (projectRelativePath === "") throw new Error(`Invalid Project file URI: ${file.uri}`);

  return {
    projectId,
    ...(decodedDirectoryKey === "workspace" ? {} : { directoryId: decodedDirectoryKey }),
    projectRelativePath,
  };
}

export type ChatLocation = Record<string, string>;

export function createMarkdownChat(api: ExtensionApi, file: FileViewerFile) {
  let context: ChatLocation | null = floatingChatContext(file);
  let previous: ChatLocation = {};
  const handle = api.chat.createFloatingChat({ context });
  notifyFailure(
    api,
    handle.then(() => undefined),
  );

  function send(fields: ChatLocation) {
    return handle.then((chat) => chat.setContext(fields));
  }

  return {
    update(location: ChatLocation) {
      if (!context) return;
      const keys = Object.keys(location);
      if (
        keys.length === Object.keys(previous).length &&
        keys.every((key) => previous[key] === location[key])
      )
        return;
      previous = location;
      notifyFailure(api, send({ ...context, ...location }));
    },
    show(next: FileViewerFile) {
      context = floatingChatContext(next);
      previous = {};
      notifyFailure(api, send(context));
    },
    hide() {
      context = null;
      return send({});
    },
    async dispose() {
      context = null;
      await (await handle).dispose();
    },
  };
}

export class MarkdownLines {
  readonly lines: string[];
  private readonly starts = [0];

  constructor(source: string) {
    this.lines = source.split(/\r\n?|\n/u);
    for (const match of source.matchAll(/\r\n?|\n/gu)) {
      this.starts.push(match.index + match[0].length);
    }
  }

  lineAt(offset: number): number {
    let low = 0;
    let high = this.starts.length;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      if (this.starts[mid] <= offset) low = mid;
      else high = mid;
    }
    return low + 1;
  }

  context(line: number): ChatLocation {
    const lineText = this.lines[line - 1];
    return lineText === undefined ? {} : { lineNumber: String(line), lineText };
  }
}

export function selectionContext(selectedText: string, start: number, end: number): ChatLocation {
  return {
    selectionStartLine: String(start),
    selectionEndLine: String(end),
    selectedText,
  };
}
