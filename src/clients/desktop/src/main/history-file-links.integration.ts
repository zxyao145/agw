import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, session, type BrowserWindow } from "electron";

import {
  answerConfirmation,
  confirmationText,
  waitForConfirmationWindow,
} from "./confirmation/confirmation.integration-helper";

type IntegrationConfig = {
  userData: string;
  profileId: string;
  hostUrl: string;
  apiToken: string;
  projectId: string;
  otherProjectId: string;
  otherProfile: { id: string; name: string };
  modelProxyUrl: string;
  markdownExtensionId: string;
  fileContent: string;
};

type StoredFileTab = {
  id: string;
  kind: "file";
  path: string;
  preview: boolean;
  diffScope: string | null;
  diffFileView: boolean;
};

type StoredTabGroup = {
  tabs: (StoredFileTab | { id: string; kind: "chat" | "extension" })[];
  activeTabId: string | null;
};

const configArgument = process.argv[2];
if (!configArgument) throw new Error("The integration config path is required.");
const configPath = resolve(configArgument);
const config = JSON.parse(readFileSync(configPath, "utf8")) as IntegrationConfig;
const WORKSPACE = ".agw-main-workspace";
const FILE_ACTIONS = ".agw-workspace-toolbar .agw-file-actions";
const CHAT_PANELS = `${WORKSPACE}[data-view-id="agw.chat"] [data-workspace-tab-panel]`;
const CHAT_PANEL = `${CHAT_PANELS}:not([hidden])`;
const TAB = '[aria-label="Open tabs"] [role="tab"]';
const ACTIVE_TAB = `${TAB}[aria-selected="true"]`;
const FILE_LINK = fileLink("Project notes");
const MISSING_FILE_LINK = fileLink("Missing notes");
const MAKEFILE_LINK = fileLink("Makefile notes");
const GUIDE_LINK = fileLink("Markdown guide");
const CHAT_TEXTAREA = `${CHAT_PANEL} textarea[role="combobox"]`;
const SOURCE = `${WORKSPACE} .agw-file-source [data-code-view="source"]`;
const DIFF = `${WORKSPACE} [data-code-view="diff"]`;
const SOURCE_TEXT = `([...document.querySelectorAll('${SOURCE} .view-line')]
  .map((line) => line.textContent?.replace(/\\u00a0/g, " ") ?? "").join("\\n"))`;
const SOURCE_EDIT = "Desktop unsaved source link edit.";
const DRAFT = "Desktop draft kept while opening a history file.";
const CHAT_ROUTE = "/desktop/chat/";
const SEND = `${CHAT_PANEL} button[aria-label="Send message"]`;
const STOP = `${CHAT_PANEL} button[aria-label="Stop execution"]`;
const STREAMING_PROMPT = "Write a short paragraph about birds in English.";

app.setPath("userData", config.userData);
const { integrationTestHooks } = require(resolve("dist/main/index.js")) as typeof import("./index");
const hooks = integrationTestHooks();
let releaseHeldResponse: (() => void) | null = null;
let conversationId: string;

async function run(): Promise<void> {
  const window = await openWorkspace();
  conversationId = await createHistory();
  await openConversation();
  const chatTabId = await activeTabId();
  const fileTabId = await openHistoricalFile(window);
  await reopenEditedFileWithKeyboard(window, chatTabId, fileTabId);
  await assertCancelledRequestStaysOnSource(window, chatTabId, fileTabId);
  await discardEditedFile(chatTabId, fileTabId);
  await assertChatLinkReopensDirtyDiff(window, chatTabId);
  await assertMissingFile(window, chatTabId);
  await openFileDuringStreaming(window, chatTabId);
  await assertFilesSidebarDiff(window);
  await assertFilesSidebarPreview();
  await assertMarkdownViewer(window, chatTabId);
  await assertInvalidatedRequests(window, chatTabId);
}

async function openWorkspace(): Promise<BrowserWindow> {
  await app.whenReady();
  const window = await until(() => {
    const candidate = hooks.mainWindow();
    return candidate && !candidate.isDestroyed() ? candidate : null;
  }, "the production Desktop window");
  window.webContents.on("console-message", (event) => {
    if (event.level === "error") console.error(`[renderer error] ${event.message}`);
  });
  window.setAlwaysOnTop(true);
  app.focus({ steal: true });
  window.show();
  window.focus();
  await untilHost("Boolean(window.agwDesktop)", "the production preload bridge");
  for (const id of [config.profileId, config.otherProfile.id]) {
    await evalHost(
      `window.agwDesktop.saveToken(${JSON.stringify(id)}, ${JSON.stringify(config.apiToken)})`,
    );
  }
  await navigateChat(config.projectId);
  await untilHost(
    `Boolean(document.querySelector(${JSON.stringify(CHAT_TEXTAREA)}))`,
    "the chat composer",
  );
  return window;
}

async function createHistory(): Promise<string> {
  const target = `${CHAT_PANEL} [id^="chat-target-select-"]`;
  await untilHost(
    `Boolean(document.querySelector(${JSON.stringify(target)}))`,
    "chat target picker",
  );
  await click(target);
  const option = `[...document.querySelectorAll('[role="option"]')]
    .find((item) => item.textContent.trim() === "File link integration")`;
  await untilHost(`Boolean(${option})`, "the file link integration agent");
  await evalHost(`${option}.click(); true`);
  await sendChat(
    [
      "Reply OK.",
      "[Project notes](docs/notes%231.txt:3:2)",
      "[Makefile notes](Makefile:12)",
      "[Missing notes](docs/missing.txt)",
      "[Markdown guide](guide.md)",
    ].join(" "),
  );
  const id = await untilHost<string>(
    `${activeChatPanel()}?.dataset.conversationId`,
    "the conversation ID",
  );
  await untilHost(
    `${activeChatPanel()}?.querySelector(".msg-pos-left .msg-content")?.textContent`,
    "the first model reply",
    60_000,
  );
  await untilHost(
    `Boolean(document.querySelector(${JSON.stringify(SEND)}))`,
    "the first turn to finish",
    60_000,
  );
  return id;
}

async function openConversation(): Promise<void> {
  await navigateChat(config.projectId, conversationId);
  await assertConversationOpen();
}

async function assertConversationOpen(): Promise<void> {
  await untilHost(
    `${activeChatPanel()}?.dataset.conversationId === ${JSON.stringify(conversationId)}`,
    "the saved conversation to open in the production workspace",
    60_000,
  );
  await untilHost(`Boolean(${FILE_LINK})`, "the file link in the saved Markdown reply");
}

async function openHistoricalFile(window: BrowserWindow): Promise<string> {
  await setTextarea(CHAT_TEXTAREA, DRAFT);
  await enableDiffMode();
  await clickFileLink(window);
  const fileTabId = await waitForFileTab();
  await waitForSourceContent();
  await assertFileTabState(fileTabId);
  console.log("PASS history click opens the full Source content while Diff is enabled");
  return fileTabId;
}

async function reopenEditedFileWithKeyboard(
  window: BrowserWindow,
  chatTabId: string,
  fileTabId: string,
) {
  await editSource(window, fileTabId);
  await activateTab(chatTabId);
  await assertChatTabAndDraft(chatTabId);
  console.log("PASS the source conversation remains editable while the history file stays open");

  await focusFileLink();
  window.webContents.focus();
  window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
  window.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
  window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
  assert.equal(await waitForFileTab(), fileTabId);
  await waitForSourceContent();
  await untilHost(
    `document.activeElement === document.querySelector(${JSON.stringify(ACTIVE_TAB)})`,
    "the file tab to retain focus after keyboard navigation and Source load",
  );
  await untilHost(
    `(${SOURCE_TEXT}).includes(${JSON.stringify(SOURCE_EDIT)})`,
    "the unsaved Source edit after reuse",
  );
  await untilHost(
    `${tabElement(fileTabId)}?.getAttribute("aria-description") === "Unsaved changes"`,
    "the reused file tab to retain its unsaved marker",
  );
  await assertFileTabState(fileTabId);
  console.log("PASS Enter reuses the edited file tab and keeps focus after Source loads");
}

async function discardEditedFile(chatTabId: string, fileTabId: string): Promise<void> {
  await requestTabClose(fileTabId);
  const confirmation = await waitForConfirmationWindow();
  const prompt = await confirmationText(confirmation);
  assert.ok(prompt.includes("Discard unsaved changes?"), prompt);
  assert.ok(prompt.includes("notes#1.txt"), prompt);
  await answerConfirmation("Discard");
  await untilHost(`!${tabElement(fileTabId)}`, "the edited file tab to close after discard");
  await assertChatTabAndDraft(chatTabId);
  console.log("PASS closing the edited history file confirms discard and returns to the draft");
}

async function assertChatLinkReopensDirtyDiff(window: BrowserWindow, chatTabId: string) {
  await openTreeItem("notes#1.txt", true, '[role="tree"][aria-label="Unstaged"]');
  const fileTabId = await waitForFileTab();
  await assertStoredFile("docs/notes#1.txt", fileTabId, false, false, "unstaged");
  await untilHost(`Boolean(document.querySelector('${DIFF}'))`, "the file's Git diff");

  await click(`${FILE_ACTIONS} button[aria-label="View file"]`);
  await waitForSourceContent();
  await editSource(window, fileTabId);
  await click(`${FILE_ACTIONS} button[aria-label="View changes"]`);
  await untilHost(`Boolean(document.querySelector('${DIFF}'))`, "the Git diff after editing");
  await assertStoredFile("docs/notes#1.txt", fileTabId, false, false, "unstaged");
  await untilHost(
    `Boolean(document.querySelector('${FILE_ACTIONS} button[aria-label="View file, unsaved changes"]'))`,
    "the Diff view to retain the unsaved edit",
  );

  await activateTab(chatTabId);
  await focusFileLink();
  window.webContents.focus();
  window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Space" });
  window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Space" });
  assert.equal(await waitForFileTab(), fileTabId);
  await waitForSourceContent(SOURCE_EDIT);
  await assertFileTabState(fileTabId);
  await discardEditedFile(chatTabId, fileTabId);
  console.log("PASS Space opens the full file from an edited Diff tab and preserves its edit");
}

async function assertMissingFile(window: BrowserWindow, chatTabId: string): Promise<void> {
  await clickFileLink(window, MISSING_FILE_LINK);
  await untilHost(
    `${activeChatPanel()}?.querySelector('[role="alert"]')?.textContent.includes("File was not found.")`,
    "the missing-file reason in the source conversation",
  );
  await assertChatTabAndDraft(chatTabId);
  assert.equal(
    await evalHost<string>(`document.querySelector(".agw-main-workspace")?.dataset.viewId ?? ""`),
    "agw.chat",
  );
  console.log("PASS a real missing-file response stays in the chat and shows its Server reason");
}

async function enableDiffMode(): Promise<void> {
  await evalHost(
    "document.querySelector('.agw-ribbon [data-entry-id=\"agw.ribbon.files\"]')?.click(); true",
  );
  await setDiffMode(true);
}

async function setDiffMode(enabled: boolean): Promise<void> {
  await untilHost('Boolean(document.querySelector("#diff-mode"))', "the Files Diff switch");
  const state = 'document.querySelector("#diff-mode")?.getAttribute("aria-checked")';
  if ((await evalHost<string>(state)) !== String(enabled)) await click("#diff-mode");
  await untilHost(
    `${state} === ${JSON.stringify(String(enabled))}`,
    `Only diff to be ${enabled ? "enabled" : "disabled"}`,
  );
}

async function editSource(window: BrowserWindow, fileTabId: string): Promise<void> {
  const point = await evalHost<{ x: number; y: number }>(`(() => {
    const rect = document.querySelector('${SOURCE} .view-lines').getBoundingClientRect();
    return { x: Math.round(rect.left + 12), y: Math.round(rect.top + 12) };
  })()`);
  window.webContents.focus();
  window.webContents.sendInputEvent({ type: "mouseMove", x: point.x, y: point.y });
  window.webContents.sendInputEvent({
    type: "mouseDown",
    x: point.x,
    y: point.y,
    button: "left",
    clickCount: 1,
  });
  window.webContents.sendInputEvent({
    type: "mouseUp",
    x: point.x,
    y: point.y,
    button: "left",
    clickCount: 1,
  });
  await untilHost(
    `document.querySelector('${SOURCE} .monaco-editor')?.contains(document.activeElement) === true`,
    "the Source editor to receive focus",
  );
  const keyCode = process.platform === "darwin" ? "Down" : "End";
  const modifiers: ("meta" | "control")[] = [process.platform === "darwin" ? "meta" : "control"];
  window.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
  window.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
  await window.webContents.insertText(`\n${SOURCE_EDIT}`);
  await untilHost(
    `(${SOURCE_TEXT}).includes(${JSON.stringify(SOURCE_EDIT)})`,
    "the Source edit to appear",
  );
  await untilHost(
    `${tabElement(fileTabId)}?.getAttribute("aria-description") === "Unsaved changes"`,
    "the file tab to show unsaved Source changes",
  );
}

async function clickFileLink(window: BrowserWindow, buttonExpression = FILE_LINK): Promise<void> {
  const point = await evalHost<{ x: number; y: number }>(`(() => {
    const button = ${buttonExpression};
    button.scrollIntoView({ block: "nearest", inline: "nearest" });
    const rect = button.getBoundingClientRect();
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
  })()`);
  window.webContents.sendInputEvent({ type: "mouseMove", x: point.x, y: point.y });
  window.webContents.sendInputEvent({
    type: "mouseDown",
    x: point.x,
    y: point.y,
    button: "left",
    clickCount: 1,
  });
  window.webContents.sendInputEvent({
    type: "mouseUp",
    x: point.x,
    y: point.y,
    button: "left",
    clickCount: 1,
  });
}

async function focusFileLink(): Promise<void> {
  await evalHost(`(${FILE_LINK})?.focus(); true`);
  await untilHost(`document.activeElement === ${FILE_LINK}`, "keyboard focus on the history link");
}

async function waitForFileTab(name = "notes#1.txt"): Promise<string> {
  await untilHost(
    'document.querySelector(".agw-main-workspace")?.dataset.viewId === "agw.file"',
    `the ${name} file workspace tab to activate`,
  );
  return untilHost<string>(
    `(() => {
      const active = document.querySelector(${JSON.stringify(ACTIVE_TAB)});
      const title = active?.querySelector(".agw-workspace-tab-title")?.textContent;
      return title === ${JSON.stringify(name)} ? active.dataset.tabId ?? null : null;
    })()`,
    `the active ${name} tab`,
  );
}

async function waitForSourceContent(expected = config.fileContent): Promise<void> {
  await untilHost(
    `document.querySelector('${SOURCE} .monaco-editor') !== null`,
    "the Source editor to render",
  );
  const deadline = Date.now() + 20_000;
  let lastState = { text: "", error: null as string | null };
  while (Date.now() < deadline) {
    lastState = await evalHost<{ text: string; error: string | null }>(`({
      text: ${SOURCE_TEXT},
      error: document.querySelector('.agw-main-workspace .agw-file-source [data-source-error]')?.textContent ?? null,
    })`);
    if (lastState.text.includes(expected)) return;
    await delay(50);
  }
  throw new Error(`The file text did not render in Source: ${JSON.stringify(lastState)}`);
}

async function assertFileTabState(fileTabId: string): Promise<void> {
  await assertStoredFile("docs/notes#1.txt", fileTabId, false, true);
}

async function assertStoredFile(
  path: string,
  id: string,
  preview: boolean,
  diffFileView: boolean,
  diffScope: string | null = null,
): Promise<void> {
  const matching = await until(async () => {
    const group = await savedTabs();
    const files = group?.tabs.filter(
      (tab): tab is StoredFileTab => tab.kind === "file" && tab.path === path,
    );
    const file = files?.[0];
    return group?.activeTabId === id &&
      file?.preview === preview &&
      file.diffFileView === diffFileView
      ? files
      : null;
  }, `the ${path} tab to persist with the requested view and preview state`);
  assert.equal(matching.length, 1);
  assert.equal(matching[0]?.id, id);
  assert.equal(matching[0]?.diffScope, diffScope);
}

async function closeFileTab(fileTabId: string): Promise<void> {
  await requestTabClose(fileTabId);
  await untilHost(`!${tabElement(fileTabId)}`, "the closed workspace tab to disappear");
}

async function requestTabClose(tabId: string): Promise<void> {
  await evalHost(
    `${tabElement(tabId)}?.parentElement?.querySelector('button[aria-label^="Close"]')?.click(); true`,
  );
}

async function assertChatTabAndDraft(chatTabId: string): Promise<void> {
  await untilHost(
    `document.querySelector("${WORKSPACE}")?.dataset.tabId === ${JSON.stringify(chatTabId)} &&
       ${activeChatPanel()}?.dataset.conversationId === ${JSON.stringify(conversationId)}`,
    "the source conversation tab to become active",
  );
  await untilHost(
    `document.querySelector(${JSON.stringify(CHAT_TEXTAREA)})?.value === ${JSON.stringify(DRAFT)}`,
    "the unsent conversation draft to remain editable",
  );
}

async function assertCancelledRequestStaysOnSource(
  window: BrowserWindow,
  chatTabId: string,
  fileTabId: string,
): Promise<void> {
  await activateTab(chatTabId);
  await assertChatTabAndDraft(chatTabId);
  await withHeldFileResponse(window, async () => {
    await activateTab(fileTabId);
    assert.equal(await waitForFileTab(), fileTabId);
    await activateTab(chatTabId);
    await assertChatTabAndDraft(chatTabId);
  });
  assert.equal(await activeTabId(), chatTabId);
  await activateTab(fileTabId);
  console.log("PASS an earlier resolve response is discarded after switching away and back");
}

async function openFileDuringStreaming(window: BrowserWindow, chatTabId: string): Promise<void> {
  await modelControl("hold");
  await sendChat(STREAMING_PROMPT);
  await untilHost(`Boolean(document.querySelector(${JSON.stringify(STOP)}))`, "the live turn");
  await until(
    async () => (await modelControl("waiting")).json(),
    "the real model's pending response",
    60_000,
  );
  const assistantText = `[...${activeChatPanel()}.querySelectorAll(".msg-pos-left .msg-content")]
    .map((message) => message.textContent).join("\\n")`;
  const before = await evalHost<string>(assistantText);
  await clickFileLink(window);
  const fileTabId = await waitForFileTab();
  await waitForSourceContent();
  await modelControl("release");
  await until(
    streamingTurnCompleted,
    "the model reply to complete with the file tab active",
    60_000,
  );
  assert.equal(await activeTabId(), fileTabId);
  await closeFileTab(fileTabId);
  await untilHost(
    `Boolean(${activeChatPanel()}) && (${assistantText}).length > ${before.length}`,
    "the live reply after returning to Chat",
  );
  assert.equal(await activeTabId(), chatTabId);
  await untilHost(
    `Boolean(document.querySelector(${JSON.stringify(SEND)}))`,
    "the streaming turn to finish",
  );
  console.log(
    "PASS streaming chat receives and displays the live reply while the file tab is active",
  );
}

async function streamingTurnCompleted(): Promise<boolean> {
  const url = new URL("/api/projects/conversation-turns", config.hostUrl);
  url.searchParams.set("conversationId", conversationId);
  url.searchParams.set("limit", "1");
  const response = await fetch(url, { headers: { authorization: `Bearer ${config.apiToken}` } });
  assert.equal(response.status, 200, "The Server should return the conversation turns.");
  const { data } = (await response.json()) as {
    data: { items: { inputSummary: string; status: string }[] };
  };
  const turn = data.items[0];
  return turn?.inputSummary === STREAMING_PROMPT && turn.status === "completed";
}

async function assertFilesSidebarPreview(): Promise<void> {
  await setDiffMode(false);
  const folder = treeRow("docs", '[role="tree"]:not([aria-label])');
  await untilHost(`Boolean(${folder})`, "the docs folder in the regular Files tree");
  await evalHost(`(() => {
    const row = ${folder};
    if (row.getAttribute("aria-expanded") === "false") row.firstElementChild.click();
    return true;
  })()`);
  await openTreeItem("notes#1.txt", false, '[role="tree"]:not([aria-label])');
  const previewId = await waitForFileTab();
  await assertStoredFile("docs/notes#1.txt", previewId, true, false);
  await openTreeItem("notes#1.txt", true);
  await assertStoredFile("docs/notes#1.txt", previewId, false, false);
  await closeFileTab(previewId);
  console.log("PASS Files sidebar single-click previews and double-click pins the same tab");
}

async function assertMarkdownViewer(window: BrowserWindow, chatTabId: string): Promise<void> {
  await openTreeItem("guide.md");
  const guideId = await waitForFileTab("guide.md");
  await followMarkdownPreviewLink();
  const fromMarkdown = await waitForFileTab();
  await assertStoredFile("docs/notes#1.txt", fromMarkdown, false, false);
  await closeFileTab(fromMarkdown);
  await closeFileTab(guideId);
  await activateTab(chatTabId);

  await setDiffMode(true);
  await clickFileLink(window);
  const existingFile = await waitForFileTab();
  await assertFileTabState(existingFile);
  await activateTab(chatTabId);
  await activateFileLink(GUIDE_LINK);
  const fullGuide = await waitForFileTab("guide.md");
  await followMarkdownPreviewLink();
  assert.equal(await waitForFileTab(), existingFile);
  await assertFileTabState(existingFile);
  await closeFileTab(existingFile);
  await closeFileTab(fullGuide);
  console.log(
    "PASS Markdown viewer opens a pinned file and preserves an existing file view in Only diff",
  );
}

async function assertFilesSidebarDiff(window: BrowserWindow): Promise<void> {
  await clickFileLink(window);
  const fileId = await waitForFileTab();
  await assertFileTabState(fileId);
  await openTreeItem("notes#1.txt", false, '[role="tree"][aria-label="Unstaged"]');
  await assertStoredFile("docs/notes#1.txt", fileId, false, false, "unstaged");
  await untilHost(
    `Boolean(document.querySelector('${DIFF}'))`,
    "the Files sidebar to restore the Git diff on the existing tab",
  );
  await closeFileTab(fileId);
  console.log("PASS selecting a changed file in Files restores the Diff view on the existing tab");
}

async function followMarkdownPreviewLink(): Promise<void> {
  const preview = `[data-file-viewer-tab="${config.markdownExtensionId}:preview"]`;
  await untilHost(
    `Boolean(document.querySelector(${JSON.stringify(preview)}))`,
    "the Markdown Preview tab",
  );
  await click(preview);
  const frame = await until(() => {
    const runtime = hooks.extensionRuntime();
    return runtime.views
      .list()
      .find(
        (view) =>
          view.extensionId === config.markdownExtensionId &&
          runtime.registry.get(view.frameId)?.viewId === "preview" &&
          view.view.getVisible(),
      );
  }, "the visible Markdown Preview frame");
  const contents = frame.view.webContents;
  const link = "document.querySelector('a[href=\"docs/notes%231.txt\"]')";
  await until(() => contents.executeJavaScript(`Boolean(${link})`), "the Markdown link");
  await contents.executeJavaScript(`${link}.click(); true`, true);
}

async function assertInvalidatedRequests(window: BrowserWindow, chatTabId: string): Promise<void> {
  await activateTab(chatTabId);
  await withHeldFileResponse(window, async () => {
    await activateFileLink(MAKEFILE_LINK);
    await waitForFileTab("Makefile");
    await waitForSourceContent("all:");
  });
  await assertNotesTabAbsent();
  await closeFileTab(await activeTabId());

  await withHeldFileResponse(window, async () => {
    await closeFileTab(chatTabId);
    await untilHost(`!${tabElement(chatTabId)}`, "the source chat to close");
  });
  await assertNotesTabAbsent();
  const sidebar = '.agw-left-sidebar[data-view-id="agw.conversations"]';
  if (!(await evalHost<boolean>(`Boolean(document.querySelector('${sidebar}'))`))) {
    await click('.agw-ribbon [data-entry-id="agw.ribbon.conversations"]');
  }
  const item = `${sidebar} button[data-conversation-row]`;
  await untilHost(
    `document.querySelectorAll('${item}').length === 1`,
    "the saved conversation in the sidebar",
  );
  await click(item);
  await assertConversationOpen();
  await assertScopeChangesDiscardRequests(window);
  console.log(
    "PASS newer links, closing Chat, changing Project, and changing Server cancel pending requests",
  );
}

async function activateFileLink(link: string): Promise<void> {
  await untilHost(`Boolean(${link})`, "the chat file link");
  await evalHost(
    `${link}.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); true`,
  );
}

async function assertScopeChangesDiscardRequests(window: BrowserWindow): Promise<void> {
  await withHeldFileResponse(window, async () => {
    await switchProject(config.otherProjectId);
  });
  await assertNotesTabAbsent(config.profileId, config.otherProjectId);
  await switchProject(config.projectId);
  await untilHost(`Boolean(${FILE_LINK})`, "the original conversation after switching Project");
  await assertNotesTabAbsent();

  await withHeldFileResponse(window, async () => {
    await switchServer(config.otherProfile.name);
  });
  const serverProject = await evalHost<string | null>(
    `new URLSearchParams(location.search).get("projectId")`,
  );
  assert.ok(serverProject);
  await assertNotesTabAbsent(config.otherProfile.id, serverProject);
  await switchServer("History file links");
  await switchProject(config.projectId);
  await untilHost(`Boolean(${FILE_LINK})`, "the original conversation after switching Server");
  await assertNotesTabAbsent();
}

async function withHeldFileResponse(
  window: BrowserWindow,
  invalidate: () => Promise<void>,
): Promise<void> {
  const requests = session.defaultSession.webRequest;
  const filter = { urls: [`${config.hostUrl}/api/files/resolve-link*`] };
  let heldId: number | undefined;
  let resolveOutcome!: (result: string) => void;
  const outcome = new Promise<string>((resolve) => {
    resolveOutcome = resolve;
  });
  requests.onHeadersReceived(filter, (details, callback) => {
    if (heldId !== undefined || details.method !== "GET") return callback({});
    heldId = details.id;
    releaseHeldResponse = () => callback({ responseHeaders: details.responseHeaders });
  });
  requests.onErrorOccurred(filter, (details) => {
    if (details.id === heldId) resolveOutcome(details.error);
  });
  requests.onCompleted(filter, (details) => {
    if (details.id === heldId) resolveOutcome("completed");
  });
  try {
    await untilHost(`Boolean(${FILE_LINK})`, "the file link before the delayed resolve");
    await clickFileLink(window);
    await until(() => releaseHeldResponse, "the real resolve-link HTTP response");
    await invalidate();
    releaseHeldResponse?.();
    const result = await until(
      () => Promise.race([outcome, delay(50).then(() => null)]),
      "the resolve outcome",
    );
    assert.equal(result, "net::ERR_ABORTED");
  } finally {
    requests.onHeadersReceived(null);
    requests.onErrorOccurred(null);
    requests.onCompleted(null);
    releaseHeldResponse = null;
  }
}

async function activateTab(tabId: string): Promise<void> {
  await evalHost(`${tabElement(tabId)}?.click(); true`);
  await untilHost(
    `document.querySelector("${WORKSPACE}")?.dataset.tabId === ${JSON.stringify(tabId)}`,
    "the tab",
  );
}

async function switchProject(projectId: string): Promise<void> {
  const previousTabId = await activeTabId();
  const link = `[...document.querySelectorAll('[aria-label="Open projects"] .agw-project-tab a')]
    .find((item) => new URL(item.href).searchParams.get("projectId") === ${JSON.stringify(projectId)})`;
  await untilHost(`Boolean(${link})`, "the Project tab");
  await evalHost(`(${link}).click(); true`);
  await untilHost(
    `Boolean((${link})?.closest(".agw-project-tab.is-active"))`,
    "the active Project",
  );
  await waitForNewWorkspace(previousTabId);
}

async function switchServer(name: string): Promise<void> {
  const previousTabId = await activeTabId();
  const trigger = 'button[aria-label="Switch server"]';
  await click(trigger);
  const option = `[...document.querySelectorAll('[aria-label="Servers"] button[role="option"]')]
    .find((item) => item.textContent?.includes(${JSON.stringify(name)}))`;
  await untilHost(`Boolean(${option})`, "the Server profile option");
  await evalHost(`(${option}).click(); true`);
  await untilHost(
    `document.querySelector(${JSON.stringify(trigger)})?.textContent?.includes(${JSON.stringify(name)})`,
    "the active Server profile",
  );
  await waitForNewWorkspace(previousTabId);
}

async function waitForNewWorkspace(previousTabId: string): Promise<void> {
  await untilHost(
    `Boolean(${activeChatPanel()}) &&
      ${activeChatPanel()}?.dataset.workspaceTabPanel !== ${JSON.stringify(previousTabId)}`,
    "the new workspace's active conversation panel",
  );
}

async function assertNotesTabAbsent(profileId?: string, projectId?: string): Promise<void> {
  const group = await savedTabs(profileId, projectId);
  assert.equal(
    group?.tabs.some((tab) => tab.kind === "file" && tab.path === "docs/notes#1.txt") ?? false,
    false,
  );
}

async function savedTabs(profileId = config.profileId, projectId = config.projectId) {
  return evalHost<StoredTabGroup | null>(
    `window.agwDesktop.getWorkspaceTabs(${JSON.stringify(profileId)}, ${JSON.stringify(projectId)})`,
  );
}

async function openTreeItem(name: string, pinned = false, tree = ""): Promise<void> {
  const item = `${treeRow(name, tree)}?.firstElementChild`;
  await untilHost(`Boolean(${item})`, `${name} in the Files tree`);
  await evalHost(`(() => {
    const row = ${item};
    row.click();
    if (${pinned}) row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    return true;
  })()`);
}

function treeRow(name: string, tree: string): string {
  return `[...document.querySelectorAll('.agw-left-sidebar ${tree} [role="treeitem"]')]
    .find((row) => row.getAttribute("aria-label") === ${JSON.stringify(name)})`;
}

async function modelControl(command: string): Promise<Response> {
  const response = await fetch(`${config.modelProxyUrl}/test/${command}`);
  assert.ok(response.ok, `The Ollama proxy rejected ${command}.`);
  return response;
}

async function sendChat(text: string): Promise<void> {
  await setTextarea(CHAT_TEXTAREA, text);
  await untilHost(
    `document.querySelector(${JSON.stringify(SEND)})?.disabled === false`,
    "the enabled Send button",
  );
  await click(SEND);
}

async function navigateChat(projectId: string, conversation?: string): Promise<void> {
  const query = new URLSearchParams({ projectId });
  if (conversation) query.set("conversationId", conversation);
  await evalHost(`location.assign(${JSON.stringify(`${CHAT_ROUTE}?${query}`)}); true`);
}

function activeChatPanel(): string {
  return `document.querySelector(${JSON.stringify(CHAT_PANEL)})`;
}

function tabElement(tabId: string): string {
  return `document.querySelector(${JSON.stringify(`${TAB}[data-tab-id="${tabId}"]`)})`;
}

function fileLink(title: string): string {
  return `([...document.querySelectorAll('${CHAT_PANEL} button')]
    .find((button) => button.textContent?.trim() === ${JSON.stringify(title)}))`;
}

async function click(selector: string): Promise<void> {
  await evalHost(`document.querySelector(${JSON.stringify(selector)}).click(); true`);
}

async function setTextarea(selector: string, value: string): Promise<void> {
  await evalHost(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await untilHost(
    `document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(value)}`,
    "the conversation draft to update",
  );
}

async function activeTabId(): Promise<string> {
  return untilHost<string>(
    `document.querySelector("${WORKSPACE}")?.dataset.tabId ?? null`,
    "the active workspace tab id",
  );
}

async function evalHost<T>(code: string): Promise<T> {
  return (await host().webContents.executeJavaScript(code, true)) as T;
}

function host(): BrowserWindow {
  const window = hooks.mainWindow();
  if (!window || window.isDestroyed())
    throw new Error("The production Desktop window is unavailable.");
  return window;
}

async function untilHost<T>(code: string, label: string, timeoutMs = 20_000): Promise<T> {
  return until(() => evalHost<T | null>(code), label, timeoutMs);
}

async function until<T>(
  check: () => T | null | undefined | Promise<T | null | undefined>,
  label: string,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

void run().then(
  () => app.exit(0),
  (error: unknown) => {
    releaseHeldResponse?.();
    console.error(error);
    app.exit(1);
  },
);
