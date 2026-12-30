import { defineView, type FileViewerParams } from "@agw/extension-sdk";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { applyDocumentFontSize } from "../shared/apply-font-sizes";
import { applyOutlineWidth } from "../shared/outline-width";
import { createSettingsGate } from "../shared/settings-gate";
import { applyHighlightTheme } from "../shared/theme";
import { applyWorkspaceBackdrop } from "../shared/workspace-backdrop";
import { trackEditLocation } from "./edit-chat-location";
import { EditDocument } from "./edit-document";
import { EditView, unmountEditView } from "./edit-view";
import { createMarkdownChat } from "./floating-chat-context";
import { publishHeaderItems } from "./header-items";
import "../shared/document-error.css";
import "../shared/editor-chrome.css";
import "../shared/find-bar.css";
import "../shared/callout.css";
import "../shared/todo.css";
import "../shared/media-embed.css";
import "../shared/mermaid-diagram.css";
import "../shared/outline.css";
import "../shared/text-highlight.css";
import "../shared/tooltip.css";
import "./edit.css";
import "./todo-cells.css";

const container = document.getElementById("root");
if (!container) throw new Error("The #root element is missing.");
const root = createRoot(container);

const gate = createSettingsGate(root, async (api, settings, params) => {
  const { file } = params as FileViewerParams;
  const floatingChat = createMarkdownChat(api, file);
  let fontSize: ReturnType<typeof applyDocumentFontSize> | null = null;
  let editDocument: EditDocument | null = null;
  let headerItems: ReturnType<typeof publishHeaderItems> | null = null;
  try {
    fontSize = applyDocumentFontSize(api, settings);
    editDocument = new EditDocument(api, file);
    headerItems = publishHeaderItems(api, editDocument.session);
    const document = editDocument;
    // 预读可能已经完成。让 EditorContent 在空文档上安装节点视图，随后只渲染一次正文。
    // Install node views on the empty document before a prefetched read can populate it.
    let pendingShow: FileViewerParams | null = null;
    const render = (target: FileViewerParams) =>
      root.render(<EditView api={api} editDocument={document} target={target} />);
    flushSync(() => render(params as FileViewerParams));
    const location = trackEditLocation(document, floatingChat.update);
    const font = fontSize;
    const headers = headerItems;
    return {
      async flushDraft() {
        if (document.editor.view.composing) {
          document.editor.view.dom.blur();
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }
        await document.session.flushDraft?.();
      },
      canSwitchFile: () => document.session.state === "clean" && !document.editor.view.composing,
      // 每次显示都交给文档会话：同一个文件刷新，另一个文件切换。Every show goes to the session: refresh or switch.
      async show(next) {
        const target = next as FileViewerParams;
        pendingShow = target;
        floatingChat.show(target.file);
        await document.show(target.file);
        if (pendingShow !== target) return;
        render(target);
        location.onSelection();
      },
      hide() {
        pendingShow = null;
        return floatingChat.hide();
      },
      async dispose() {
        pendingShow = null;
        location.dispose();
        font.dispose();
        headers.dispose();
        unmountEditView(root, document);
        await floatingChat.dispose();
      },
    };
  } catch (error) {
    headerItems?.dispose();
    fontSize?.dispose();
    if (editDocument) unmountEditView(root, editDocument);
    await floatingChat.dispose();
    throw error;
  }
});

defineView({
  flushDraft: gate.flushDraft,
  canSwitchFile: gate.canSwitchFile,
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
