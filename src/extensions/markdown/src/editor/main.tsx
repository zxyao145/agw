import { defineView, type FileViewerParams } from "@agw/extension-sdk";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { applyDocumentFontSize } from "../shared/apply-font-sizes";
import { notifyFailure } from "../shared/errors";
import { applyOutlineWidth } from "../shared/outline-width";
import { createSettingsGate } from "../shared/settings-gate";
import { applyHighlightTheme } from "../shared/theme";
import { applyWorkspaceBackdrop } from "../shared/workspace-backdrop";
import { EditDocument } from "./edit-document";
import { EditView, unmountEditView } from "./edit-view";
import { floatingChatContext } from "./floating-chat-context";
import { publishHeaderItems } from "./header-items";
import "../shared/document-error.css";
import "../shared/editor-chrome.css";
import "../shared/find-bar.css";
import "../shared/mermaid-diagram.css";
import "../shared/outline.css";
import "../shared/tooltip.css";
import "./edit.css";

const container = document.getElementById("root");
if (!container) throw new Error("The #root element is missing.");
const root = createRoot(container);

const gate = createSettingsGate(root, async (api, settings, params) => {
  const { file } = params as FileViewerParams;
  const floatingChat = api.chat.createFloatingChat({ context: floatingChatContext(file) });
  notifyFailure(
    api,
    floatingChat.then(() => undefined),
  );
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
    flushSync(() => root.render(<EditView api={api} editDocument={document} />));
    const font = fontSize;
    const headers = headerItems;
    return {
      canSwitchFile: () => document.session.state === "clean" && !document.editor.view.composing,
      // 每次显示都交给文档会话：同一个文件刷新，另一个文件切换。Every show goes to the session: refresh or switch.
      show(next) {
        const nextFile = (next as FileViewerParams).file;
        notifyFailure(
          api,
          floatingChat.then((chat) => chat.setContext(floatingChatContext(nextFile))),
        );
        return document.show(nextFile);
      },
      hide() {
        return floatingChat.then((chat) => chat.setContext({}));
      },
      async dispose() {
        font.dispose();
        headers.dispose();
        unmountEditView(root, document);
        await (await floatingChat).dispose();
      },
    };
  } catch (error) {
    headerItems?.dispose();
    fontSize?.dispose();
    if (editDocument) unmountEditView(root, editDocument);
    await (await floatingChat).dispose();
    throw error;
  }
});

defineView({
  canSwitchFile: gate.canSwitchFile,
  async onLoad(api, params) {
    api.documents.prepareCurrent?.((params as FileViewerParams).file.uri);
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
