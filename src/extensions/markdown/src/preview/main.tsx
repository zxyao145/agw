import { defineView, type FileViewerParams } from "@agw/extension-sdk";
import { createRoot } from "react-dom/client";

import { createMarkdownChat } from "../editor/floating-chat-context";
import { RecentMarkdown } from "../markdown/recent-markdown";
import { applyDocumentFontSize } from "../shared/apply-font-sizes";
import { createFindBarMemory } from "../shared/find-bar";
import { applyOutlineWidth } from "../shared/outline-width";
import { createSettingsGate } from "../shared/settings-gate";
import { applyHighlightTheme } from "../shared/theme";
import { applyWorkspaceBackdrop } from "../shared/workspace-backdrop";
import { MarkdownDocument } from "./markdown-document";
import type { PreviewDocument } from "./preview-document";
import type { renderMarkdown } from "./markdown-pipeline";
import "../shared/document-error.css";
import "../shared/find-bar.css";
import "../shared/callout.css";
import "../shared/todo.css";
import "../shared/media-embed.css";
import "../shared/mermaid-diagram.css";
import "../shared/outline.css";
import "../shared/text-highlight.css";
import "../shared/tooltip.css";
import "./markdown.css";

const container = document.getElementById("root");
if (!container) throw new Error("The #root element is missing.");
const root = createRoot(container);

const gate = createSettingsGate(root, (api, settings, params) => {
  const fontSize = applyDocumentFontSize(api, settings);
  const floatingChat = createMarkdownChat(api, (params as FileViewerParams).file);
  // 打开与每次 show 都加 1，文档随之重新读取。Incremented by the open and every show, so the document reads again.
  let shown = 0;
  // 切换文件后搜索栏由此恢复。The find bar restores from this after a file switch.
  const findMemory = createFindBarMemory();
  const recent = new RecentMarkdown<ReturnType<typeof renderMarkdown>>();
  const folded = new Map<string, Set<string>>();
  const viewer = { current: null as PreviewDocument | null };
  /**
   * 显示宿主提供的文件并重新读取，同一个文件也读取；URI 不同时重新挂载。
   * Shows the file from the host and reads it again, same file included; a new URI remounts.
   */
  const render = (next: unknown) => {
    const { file, fragment } = next as FileViewerParams;
    if (!folded.has(file.uri)) folded.set(file.uri, new Set());
    shown += 1;
    root.render(
      <MarkdownDocument
        key={file.uri}
        api={api}
        file={file}
        fragment={fragment}
        shown={shown}
        findMemory={findMemory}
        recent={recent}
        viewer={viewer}
        folded={folded.get(file.uri)}
        onLocation={floatingChat.update}
      />,
    );
  };
  render(params);
  return {
    canSwitchFile: () => viewer.current?.canSwitchFile ?? false,
    async flushDraft() {
      await viewer.current?.flushDraft();
    },
    show(next) {
      floatingChat.show((next as FileViewerParams).file);
      render(next);
    },
    hide: floatingChat.hide,
    async dispose() {
      fontSize.dispose();
      root.unmount();
      await floatingChat.dispose();
    },
  };
});

defineView({
  canSwitchFile: gate.canSwitchFile,
  flushDraft: gate.flushDraft,
  async onLoad(api, params) {
    if (!api.documents.draft) api.documents.prepareCurrent?.((params as FileViewerParams).file.uri);
    api.theme.apply();
    applyHighlightTheme(api);
    applyWorkspaceBackdrop(api);
    applyOutlineWidth();
    await gate.onLoad(api, params);
  },
  onShow: gate.onShow,
  onHide: gate.onHide,
  onUnload: gate.onUnload,
});
