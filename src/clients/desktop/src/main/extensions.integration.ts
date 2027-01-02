// extension 完整流程的集成测试：运行生产主进程与 renderer，通过 DOM 操作宿主页面，并读取主进程的 frame 登记。
// Full-flow extension integration test: runs the production main process and renderer, drives the host page through
// the DOM, and reads the main-process frame registry.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  nativeImage,
  session,
  webContents,
  type WebContents,
  type WebFrameMain,
  WebContentsView,
} from "electron";
import iconv from "iconv-lite";

import { formatTokenCount } from "@agw/api";
import EXTENSION_IDS from "../../test-fixtures/extension-ids.json" with { type: "json" };
import { DEFAULT_APPEARANCE } from "../shared/appearance";
import type {
  AppearanceSettings,
  LocalSkillPackage,
  LocalSkillScan,
  WorkspaceTabsFileContent,
} from "../shared/contracts";
import { THEME_TOKEN_KINDS, THEME_TOKEN_NAMES } from "../shared/theme-tokens";
import {
  answerConfirmation,
  visibleConfirmationWindow,
} from "./confirmation/confirmation.integration-helper";
import { config } from "./extensions-integration-setup";
import { ExtensionMarketplace } from "./extensions/extension-marketplace";
import { extensionPartition } from "./extensions/extension-session";
import { FLOATING_CHAT_BUTTON_VIEW_SIZE } from "./floating-chat/floating-chat-geometry";

// 运行 dist/main 中的生产主进程，使 preload 与资源路径与正式运行相同。
// Runs the production main bundle in dist/main so preload and resource paths match a normal launch.
const { integrationTestHooks } = require(resolve("dist/main/index.js")) as typeof import("./index");
const hooks = integrationTestHooks();
const runtime = () => hooks.extensionRuntime();
const host = (): WebContents => {
  const window = hooks.mainWindow();
  if (!window || window.isDestroyed()) throw new Error("The main window is not available.");
  return window.webContents;
};
const storage = (extensionId: string) => join(config.userData, "extensions", "data", extensionId);
// 保存与撤销等快捷键的修饰键。The modifier of shortcuts such as save and undo.
const MOD = process.platform === "darwin" ? "meta" : "control";

// 每个 WebContents 的控制台输出与创建次数，用于检查 CSP 报错与页面创建。
// Console output and creation count of every WebContents, for checking CSP errors and page creation.
const consoleMessages: { url: string; level: string; message: string }[] = [];
let createdWebContents = 0;
app.on("web-contents-created", (_event, contents) => {
  createdWebContents += 1;
  contents.on("console-message", (event) => {
    consoleMessages.push({
      url: event.frame?.url ?? contents.getURL(),
      level: event.level,
      message: event.message,
    });
  });
  contents.on("render-process-gone", (_goneEvent, details) => {
    console.log(`[render-process-gone] ${contents.getURL()} ${JSON.stringify(details)}`);
  });
});

/* ---------- 通用辅助 Helpers ---------- */

function pass(message: string): void {
  console.log(`PASS ${message}`);
}

/** 小尺寸虚拟屏幕可能已达到窗口最小高度。A small virtual display can start at the window's minimum height. */
function shortenWindow(window: BrowserWindow, pixels: number): () => void {
  const [width, height] = window.getSize();
  const [minimumWidth, minimumHeight] = window.getMinimumSize();
  const shorter = height - pixels;
  if (shorter < minimumHeight) window.setMinimumSize(minimumWidth, shorter);
  window.setSize(width, shorter);
  return () => {
    if (shorter < minimumHeight) window.setMinimumSize(minimumWidth, minimumHeight);
    window.setSize(width, height);
  };
}

async function until<T>(
  check: () => T | Promise<T>,
  label: string,
  timeoutMs = 20_000,
  describe?: () => Promise<string>,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value as NonNullable<T>;
    } catch (error) {
      last = error;
    }
    await delay(100);
  }
  const details = describe ? ` (${await describe()})` : "";
  throw new Error(`Timed out waiting for ${label}${last ? `: ${String(last)}` : ""}${details}`);
}

/** 弹出层与视图状态，供超时信息使用。Overlay and view state for timeout messages. */
async function overlayState(frame: FrameHandle): Promise<string> {
  const overlays = await evalHost<string>(
    `JSON.stringify([...document.querySelectorAll('[data-slot$="-content"], [data-slot$="-overlay"], [data-sonner-toast]')].map((element) => ({ slot: element.dataset.slot ?? "toast", state: element.dataset.state, rect: element.getBoundingClientRect(), visibility: getComputedStyle(element).visibility })))`,
  );
  const slot = await evalHost<string>(
    `JSON.stringify(document.querySelector('[data-frame-id="${frame.frameId}"]')?.getBoundingClientRect() ?? null)`,
  );
  const visibility = runtime().views.get(frame.frameId)?.visibility;
  const documentState = await evalHost<string>("document.visibilityState");
  const frameDocumentState = await evalFrame<string>(frame, "document.visibilityState");
  const window = hooks.mainWindow();
  const windowState = window
    ? {
        visible: window.isVisible(),
        focused: window.isFocused(),
        minimized: window.isMinimized(),
        bounds: window.getBounds(),
        views: window.contentView.children.map((view) => ({
          bounds: view.getBounds(),
          visible: view.getVisible(),
          target: !frame.embedded && view === frame.view,
        })),
      }
    : null;
  return `overlays ${overlays}; slot ${slot}; visible ${await frame.visible()}; visibility ${JSON.stringify(visibility)}; document ${documentState}; frameDocument ${frameDocumentState}; window ${JSON.stringify(windowState)}`;
}

/** 占位组件中的截图已加载。The snapshot in the frame's slot has loaded. */
function snapshotLoaded(frameId: string): string {
  return `(() => {
    const image = document.querySelector('[data-frame-id="${frameId}"] img');
    return Boolean(image?.complete && image.naturalWidth > 0);
  })()`;
}

async function evalHost<T>(code: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("The host script did not finish within 60 seconds.")),
      60_000,
    );
  });
  try {
    return await Promise.race([host().executeJavaScript(code, true) as Promise<T>, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

function untilHost(code: string, label: string, timeoutMs?: number) {
  return until(() => evalHost<boolean>(code), label, timeoutMs, hostDialogs);
}

/** 宿主页面中打开的对话框与通知的文字，供超时信息使用。Open dialogs and toasts of the host page, for timeout messages. */
function hostDialogs(): Promise<string> {
  return evalHost<string>(
    `JSON.stringify([...document.querySelectorAll('[data-slot="dialog-content"][data-state="open"], [data-sonner-toast]')].map((element) => element.textContent))`,
  );
}

async function clickHost(selector: string): Promise<void> {
  await untilHost(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, selector);
  await evalHost(`document.querySelector(${JSON.stringify(selector)}).click(); true`);
}

/** 等待表达式 element 得到的元素出现并点击它。Waits for the element an expression yields, then clicks it. */
async function clickHostElement(element: string): Promise<void> {
  await untilHost(`Boolean(${element})`, element);
  await evalHost(`(${element}).click(); true`);
}

/** 按可见文字点击按钮或菜单项。Clicks a button or menu item by its visible text. */
async function clickText(text: string, scope = "document"): Promise<void> {
  const code = `(() => {
    const root = ${scope};
    const items = [...root.querySelectorAll('button, [role="menuitem"], [role="menuitemcheckbox"], a')];
    const item = items.find((element) => element.textContent.replace(/\\s+/g, " ").trim().includes(${JSON.stringify(text)}));
    if (!item) return false;
    item.click();
    return true;
  })()`;
  await untilHost(code, `clickable "${text}"`);
}

// 关闭动画期间旧菜单仍在 DOM 中，只在打开的菜单内查找。A closing menu stays in the DOM, so search only the open one.
const OPEN_MENU = `document.querySelector('[data-slot="dropdown-menu-content"][data-state="open"]')`;
const OPEN_CONTEXT_MENU = `document.querySelector('[data-slot="context-menu-content"][data-state="open"]')`;
const OPEN_WORKSPACE_MENU = `document.querySelector('[data-workspace-action-menu]')`;
const OPEN_DIALOG = `document.querySelector('[data-slot="dialog-content"][data-state="open"]')`;

function workspaceMenuAction(label: string): string {
  return `[...(${OPEN_WORKSPACE_MENU}?.querySelectorAll('[role="menuitem"]') ?? [])].find((item) => item.textContent.trim() === ${JSON.stringify(label)})`;
}

/**
 * Radix 菜单按 pointerdown 打开。关闭动画期间旧内容仍在监听 pointerdown，会把刚打开的菜单当作外部点击关闭，所以先等它卸载。
 * Radix menus open on pointerdown. During the close animation the old content still listens for pointerdown and would
 * dismiss the newly opened menu as an outside press, so wait for it to unmount first.
 */
async function openMenu(selector: string): Promise<void> {
  await untilHost(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, selector);
  await untilHost(
    `!document.querySelector('[data-slot="dropdown-menu-content"][data-state="closed"], [data-slot="select-content"][data-state="closed"]')`,
    "closing menus to unmount",
  );
  await evalHost(`(() => {
    const trigger = document.querySelector(${JSON.stringify(selector)});
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false, pointerType: "mouse" }));
    return true;
  })()`);
}

/** 打开菜单并等待它显示。Opens a menu and waits for it to show. */
async function openMenuAndWait(selector: string): Promise<void> {
  await openMenu(selector);
  await until(
    () => evalHost<boolean>(`Boolean(${OPEN_MENU})`),
    `the menu of ${selector}`,
    20_000,
    () =>
      evalHost<string>(
        `JSON.stringify({ triggers: [...document.querySelectorAll(${JSON.stringify(selector)})].map((button) => button.getAttribute("aria-expanded")), menus: [...document.querySelectorAll('[data-slot="dropdown-menu-content"]')].map((menu) => menu.dataset.state), focus: document.hasFocus(), active: document.activeElement?.outerHTML.slice(0, 160) ?? null })`,
      ),
  );
}

async function pressEscape(): Promise<void> {
  await evalHost(
    `document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })) ?? true`,
  );
}

/** 设置 React 受控输入框的值。Sets a React-controlled input value. */
async function setInput(selector: string, value: string): Promise<void> {
  await untilHost(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, selector);
  await evalHost(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
}

function frames(extensionId?: string) {
  return runtime()
    .registry.all()
    .filter((frame) => extensionId === undefined || frame.extensionId === extensionId)
    .map((frame) => new FrameHandle(frame, runtime().views.get(frame.frameId)?.view));
}

function frameOf(extensionId: string, kind: string) {
  return frames(extensionId).find((frame) => frame.kind === kind);
}

async function untilFrame(extensionId: string, kind: string) {
  const frame = await until(async () => {
    const sidebarId =
      kind === "sidebarView"
        ? await evalHost<string | undefined>(
            "document.querySelector('.agw-left-sidebar [data-frame-id]')?.dataset.frameId",
          )
        : undefined;
    const found =
      kind === "sidebarView"
        ? frames(extensionId).find((item) => item.frameId === sidebarId)
        : frameOf(extensionId, kind);
    return found && runtime().registry.get(found.frameId)?.pageId ? found : null;
  }, `${extensionId} ${kind} frame`);
  return frame;
}

async function untilViewerFrame(extensionId: string, viewerId: string) {
  return until(async () => {
    const frameIds = await evalHost<string[]>(
      `[...document.querySelectorAll('${ACTIVE_WORKSPACE} [data-frame-id]')].map((slot) => slot.dataset.frameId)`,
    );
    const found = frames(extensionId).find(
      (frame) =>
        frameIds.includes(frame.frameId) &&
        runtime().registry.get(frame.frameId)?.viewId === viewerId,
    );
    return found && runtime().registry.get(found.frameId)?.pageId ? found : null;
  }, `${extensionId} ${viewerId} frame`);
}

type FrameMouseInput = {
  type: "mouseMove" | "mouseDown" | "mouseUp" | "mouseWheel";
  x: number;
  y: number;
  button?: "left" | "right";
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  modifiers?: ("meta" | "control" | "shift" | "alt" | "leftbuttondown")[];
};

const BROWSER_MOUSE_TYPE = {
  mouseMove: "mouseMoved",
  mouseDown: "mousePressed",
  mouseUp: "mouseReleased",
  mouseWheel: "mouseWheel",
} as const;

function browserModifiers(modifiers: readonly string[] = []): number {
  return (
    (modifiers.includes("alt") ? 1 : 0) |
    (modifiers.includes("control") ? 2 : 0) |
    (modifiers.includes("meta") ? 4 : 0) |
    (modifiers.includes("shift") ? 8 : 0)
  );
}

function browserDebugger(contents: WebContents): Electron.Debugger {
  const debuggerApi = contents.debugger;
  if (!debuggerApi.isAttached()) debuggerApi.attach("1.3");
  return debuggerApi;
}

class FrameHandle {
  public readonly frameId: string;
  public readonly kind: import("@agw/extension-sdk").ExtensionFrameKind;
  public readonly embedded: boolean;
  private readonly selector: string;

  public constructor(
    private readonly registration: import("./extensions/extension-frame-registry").RegisteredFrame,
    private readonly nativeView?: WebContentsView,
  ) {
    this.frameId = registration.frameId;
    this.kind = registration.kind;
    this.embedded = !nativeView;
    this.selector = `iframe[data-extension-iframe="${registration.frameId}"]`;
  }

  public get view(): WebContentsView {
    assert.ok(this.nativeView, `Frame ${this.frameId} is embedded in the workbench DOM.`);
    return this.nativeView;
  }

  public get contents(): WebContents {
    const contents = webContents.fromId(this.registration.webContentsId);
    assert.ok(contents, `The owner of frame ${this.frameId} is closed.`);
    return contents;
  }

  public get page(): WebFrameMain {
    const root = this.contents.mainFrame;
    if (!this.embedded) return root;
    const child = root.frames.find(
      (frame) => frame.frameTreeNodeId === this.registration.frameTreeNodeId,
    );
    assert.ok(
      child && this.registration.pageId,
      `Frame ${this.frameId} has no committed document.`,
    );
    return child;
  }

  public async focused(): Promise<boolean> {
    if (!this.embedded) return this.contents.isFocused();
    return this.contents.executeJavaScript(
      `document.activeElement?.matches(${JSON.stringify(this.selector)}) === true`,
    );
  }

  public async focus(): Promise<void> {
    this.contents.focus();
    if (!this.embedded) return;
    // 握手期间 iframe 仍不可交互。The iframe stays inert until its view has loaded.
    await until(
      () =>
        this.contents.executeJavaScript(`(() => {
        const frame = document.querySelector(${JSON.stringify(this.selector)});
        if (!frame || frame.closest("[inert]")) return false;
        if (document.activeElement !== frame) frame.focus();
        return document.activeElement === frame;
      })()`),
      `focus on iframe ${this.frameId}`,
      undefined,
      () => overlayState(this),
    );
  }

  public async visible(): Promise<boolean> {
    if (!this.embedded) return this.view.getVisible();
    const owner = webContents.fromId(this.registration.webContentsId);
    return (
      !!owner &&
      (await owner.executeJavaScript(`
      document.querySelector(${JSON.stringify(this.selector)})?.checkVisibility({
        visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true
      }) === true`))
    );
  }

  public async bounds(): Promise<Electron.Rectangle> {
    if (!this.embedded) return this.view.getBounds();
    const scale = this.contents.getZoomFactor();
    const rect = (await this.contents.executeJavaScript(
      `document.querySelector(${JSON.stringify(this.selector)}).getBoundingClientRect().toJSON()`,
    )) as Electron.Rectangle;
    return {
      x: rect.x * scale,
      y: rect.y * scale,
      width: rect.width * scale,
      height: rect.height * scale,
    };
  }

  public async point(point: { x: number; y: number }, css = false) {
    if (!this.embedded) return point;
    const bounds = await this.bounds();
    const zoom = this.contents.getZoomFactor();
    const x = bounds.x / (css ? zoom : 1) + point.x * (css ? 1 : zoom);
    const y = bounds.y / (css ? zoom : 1) + point.y * (css ? 1 : zoom);
    return css ? { x, y } : { x: Math.round(x), y: Math.round(y) };
  }

  public async mouse(input: FrameMouseInput): Promise<void> {
    if (!this.embedded) {
      this.contents.sendInputEvent(input);
      return;
    }
    // CDP 通过 Chromium 的命中测试把输入路由给跨进程 iframe。CDP routes input to out-of-process iframes through Chromium hit testing.
    let buttons = 0;
    if (input.type === "mouseDown") buttons = input.button === "right" ? 2 : 1;
    if (input.modifiers?.includes("leftbuttondown")) buttons |= 1;
    await browserDebugger(this.contents).sendCommand("Input.dispatchMouseEvent", {
      ...(await this.point(input, true)),
      type: BROWSER_MOUSE_TYPE[input.type],
      button: input.button ?? "none",
      buttons,
      clickCount: input.clickCount ?? 0,
      // Electron 滚轮事件与 CDP 的滚动方向相反。Electron and CDP use opposite wheel delta signs.
      deltaX: -(input.deltaX ?? 0),
      deltaY: -(input.deltaY ?? 0),
      modifiers: browserModifiers(input.modifiers),
    });
  }
}

async function evalFrame<T>(frame: FrameHandle, code: string): Promise<T> {
  // 页面所在进程结束时 executeJavaScript 不会返回，所以限定等待时间；返回后清除计时器。executeJavaScript never settles
  // when the page's process ends, so the wait is bounded; the timer is cleared once it settles.
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(`The frame ${frame.frameId} did not answer within 60 s: ${code.slice(0, 120)}`),
        ),
      60_000,
    );
  });
  try {
    return await Promise.race([frame.page.executeJavaScript(code, true) as Promise<T>, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** 在 frame 中等待 `window.api` 可用后执行。Runs code in a frame once `window.api` is available. */
async function api<T>(frame: FrameHandle, code: string): Promise<T> {
  await until(() => evalFrame<boolean>(frame, "Boolean(window.api)"), "window.api");
  return evalFrame<T>(frame, `(async () => { const api = window.api; ${code} })()`);
}

async function errorCode(frame: FrameHandle, code: string): Promise<string> {
  return api<string>(
    frame,
    `try { ${code}; return "ok"; } catch (error) { return error.code ?? error.message; }`,
  );
}

async function serviceState(): Promise<{
  requests: string[];
  neverClosed: number;
  hub: {
    files: { downloads: number; bytes: number; lists: number; writes: number; unchanged: number };
    held: number;
    heldClosed: number;
    hubOpen: number;
    delayHub: boolean;
    delayCatalog: boolean;
    catalogHeld: number;
    pendingCatalog: number;
    catalogRequests: string[];
  };
  echoInputs: string[];
}> {
  return (await fetch(`${config.testServiceUrl}/__test/state`)).json();
}

async function serverPackageCacheHas(releaseHash: string): Promise<boolean> {
  return evalHost<boolean>(
    `window.agwDesktop.hasServerExtensionRelease(${JSON.stringify(config.serverOrigin)}, ${JSON.stringify(config.serverExtension.id)}, ${JSON.stringify(releaseHash)})`,
  );
}

async function serverPackageStagingEntries(): Promise<string[]> {
  try {
    return await readdir(join(config.userData, "extensions", "server-packages", ".staging"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function setServerCatalogDelay(enabled: boolean): Promise<void> {
  const response = await fetch(
    `${config.testServiceUrl}/__test/delay-catalog?enabled=${String(enabled)}`,
    { method: "POST" },
  );
  assert.equal(response.status, 204);
}

async function switchServerProfile(name: string, discardFileName?: string): Promise<void> {
  await clickHost('button[aria-label="Switch server"]');
  const option = `[...document.querySelectorAll('[role="listbox"][aria-label="Servers"] button[role="option"]')].find((item) => item.textContent?.includes(${JSON.stringify(name)}))`;
  await untilHost(`Boolean(${option})`, `the ${name} profile option`);
  await evalHost(`(${option}).click(); true`);
  if (discardFileName) {
    await expectConfirmation(
      "discard-unsaved",
      ["Discard unsaved changes?", discardFileName],
      `the discard confirmation before switching to ${name}`,
    );
    await answerConfirmation("Discard");
  }
  await untilHost(
    `document.querySelector('button[aria-label="Switch server"]')?.textContent?.includes(${JSON.stringify(name)}) ?? false`,
    `${name} to become the active profile`,
  );
}

/** 用第一个 token 直接读取 Host 数据。Reads Host data directly with the first token. */
async function hostApi<T>(path: string): Promise<T> {
  const response = await fetch(`${config.hostUrl}${path}`, {
    headers: { accept: "application/json", authorization: `Bearer ${config.firstToken}` },
  });
  assert.equal(response.ok, true, `${path} -> ${response.status}`);
  const body = (await response.json()) as { data: T };
  return body.data;
}

/** 用第一个 token 向 Host 发送请求。Sends a request to the Host with the first token. */
async function hostSend<T>(method: "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
  const multipart = body instanceof FormData;
  const response = await fetch(`${config.hostUrl}${path}`, {
    method,
    headers: {
      accept: "application/json",
      ...(multipart ? {} : { "content-type": "application/json" }),
      authorization: `Bearer ${config.firstToken}`,
    },
    body: multipart ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.ok, true, `${method} ${path} -> ${response.status} ${text}`);
  return (JSON.parse(text) as { data: T }).data;
}

async function serverExtensionRequest<T>(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`${config.remoteProfile.baseUrl}${path}`, {
    method,
    headers: {
      accept: "application/json",
      authorization: `Bearer ${config.firstToken}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const result = text ? (JSON.parse(text) as { code?: number; data?: T; title?: string }) : null;
  assert.equal(response.ok, true, `${method} ${path} -> ${response.status}: ${text.slice(0, 300)}`);
  assert.equal(result?.code, 0, `${method} ${path} -> ${text.slice(0, 300)}`);
  return result!.data as T;
}

async function serverExtensionStatus(): Promise<{ id: string; isEnabled: boolean; state: string }> {
  const extensions = await serverExtensionRequest<
    { id: string; isEnabled: boolean; state: string }[]
  >("GET", "/api/extensions");
  const status = extensions.find((extension) => extension.id === config.serverExtension.id);
  if (!status) throw new Error("The Server extension is missing from the management list.");
  return status;
}

async function setServerExtensionEnabled(enabled: boolean): Promise<void> {
  const status = await serverExtensionRequest<{ id: string; isEnabled: boolean }>(
    "POST",
    `/api/extensions/${enabled ? "enable" : "disable"}`,
    { extensionId: config.serverExtension.id },
  );
  assert.equal(status.id, config.serverExtension.id);
  assert.equal(status.isEnabled, enabled);
  await until(
    async () => {
      const current = await serverExtensionStatus();
      return current.isEnabled === enabled && current.state === (enabled ? "Active" : "Disabled");
    },
    `the Server extension to be ${enabled ? "Active" : "Disabled"}`,
    undefined,
    async () => JSON.stringify(await serverExtensionStatus()),
  );
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

/* ---------- 导航 Navigation ---------- */

const WORKSPACE_TABS = '[aria-label="Open tabs"]';
const FILE_ACTIONS = ".agw-workspace-toolbar .agw-file-actions";
const ACTIVE_TAB = `${WORKSPACE_TABS} [role="tab"][aria-selected="true"]`;
const ACTIVE_PANEL = "[data-workspace-tab-panel]:not([hidden])";
const ACTIVE_WORKSPACE = `.agw-main-workspace ${ACTIVE_PANEL}`;
const ACTIVE_DRAFT = `.agw-main-workspace[data-view-id="agw.chat"] ${ACTIVE_PANEL}:not([data-conversation-id])`;
const ACTIVE_CONVERSATION_ID = `document.querySelector('${ACTIVE_WORKSPACE}')?.dataset.conversationId ?? null`;
const NEW_CONVERSATION =
  '.agw-left-sidebar[data-view-id="agw.conversations"] .tools button:has(svg.lucide-plus)';

function workspaceTab(id: string): string {
  return `${WORKSPACE_TABS} [role="tab"][data-tab-id="${id}"]`;
}

function workspaceTabWithTitle(title: string): string {
  return `[...document.querySelectorAll('${WORKSPACE_TABS} [role="tab"]')].find((tab) => tab.querySelector('.agw-workspace-tab-title')?.textContent === ${JSON.stringify(title)})`;
}

async function selectedWorkspaceTab(viewId: string, tab?: string): Promise<string> {
  const readActiveTab = `(() => {
    const tab = ${tab ?? `document.querySelector('${ACTIVE_TAB}')`};
    const workspace = document.querySelector('.agw-main-workspace');
    if (!tab || tab.getAttribute('aria-selected') !== 'true' || workspace?.dataset.viewId !== ${JSON.stringify(viewId)}) return null;
    return workspace.dataset.tabId === tab.dataset.tabId ? tab.dataset.tabId : null;
  })()`;
  return until(() => evalHost<string | null>(readActiveTab), `the active ${viewId} workspace tab`);
}

async function activateWorkspaceTab(id: string, viewId: string): Promise<void> {
  await clickHost(workspaceTab(id));
  await selectedWorkspaceTab(viewId, `document.querySelector('${workspaceTab(id)}')`);
}

async function closeWorkspaceTab(id: string): Promise<void> {
  const close = `document.querySelector('${workspaceTab(id)}')?.parentElement?.querySelector('button[aria-label^="Close"]')`;
  await clickHostElement(close);
}

async function reopenFileInTree(path: string): Promise<void> {
  const id = await evalHost<string | null>(
    `${workspaceTabWithTitle(basename(path))}?.dataset.tabId ?? null`,
  );
  if (id) {
    await closeWorkspaceTab(id);
    await untilHost(`!document.querySelector('${workspaceTab(id)}')`, `${path} to close`);
  }
  await openFileInTree(path);
}

async function openNewConversation(): Promise<string> {
  await showSidebarView("agw.conversations", "agw.ribbon.conversations");
  const activePanelId = `document.querySelector('${ACTIVE_WORKSPACE}')?.dataset.workspaceTabPanel ?? null`;
  const previous = await evalHost<string | null>(activePanelId);
  await clickHost(NEW_CONVERSATION);
  return until(async () => {
    const current = await evalHost<string | null>(
      `document.querySelector('${ACTIVE_DRAFT}')?.dataset.workspaceTabPanel ?? null`,
    );
    return current !== previous ? current : null;
  }, "the new conversation panel");
}

async function showChatTab(): Promise<void> {
  await goToChat();
  const workspace = `document.querySelector('${WORKSPACE_TABS}, ${ACTIVE_DRAFT}')`;
  if (!(await evalHost<boolean>(`Boolean(${workspace})`))) {
    await showSidebarView("agw.conversations", "agw.ribbon.conversations");
  }
  await untilHost(
    `Boolean(${workspace} ?? document.querySelector('.agw-main-workspace[data-view-id="agw.empty"] button'))`,
    "the workspace panels",
  );
  if (await evalHost<boolean>(`Boolean(document.querySelector('${ACTIVE_DRAFT}'))`)) return;
  const lastChat = await evalHost<string | null>(
    `document.querySelector('${WORKSPACE_TABS} [role="tab"][data-tab-kind="chat"][aria-selected="true"]')?.dataset.tabId ?? [...document.querySelectorAll('${WORKSPACE_TABS} [role="tab"][data-tab-kind="chat"]')].at(-1)?.dataset.tabId ?? null`,
  );
  if (lastChat) await activateWorkspaceTab(lastChat, "agw.chat");
  else await openNewConversation();
}

async function waitForConversation(id: string): Promise<void> {
  await selectedWorkspaceTab("agw.chat");
  await untilHost(
    `(${ACTIVE_CONVERSATION_ID}) === ${JSON.stringify(id)}`,
    "the selected conversation",
  );
}

async function openSettingsPage(href: string): Promise<void> {
  const onSettings = await evalHost<boolean>(
    "Boolean(document.querySelector('.agw-settings-nav'))",
  );
  if (!onSettings) await clickHost('a[aria-label="Settings"]');
  await clickHost(`.agw-settings-nav a[href^="${href}?"]`);
  await untilHost(`location.pathname.startsWith(${JSON.stringify(href)})`, href);
}

async function goToExtensions(): Promise<void> {
  await openSettingsPage("/extensions/");
}

const EXTENSION_TYPE_SELECT = `button[aria-label="Extension type"]`;

/**
 * 在 Extensions 页面的类型 Select 中选择 `label`：Radix Select 按 pointerdown 打开，选项响应 Enter。
 * Chooses `label` in the Extensions page type Select: Radix Select opens on pointerdown and its options respond to
 * Enter.
 */
async function chooseExtensionType(label: string): Promise<void> {
  await openMenu(EXTENSION_TYPE_SELECT);
  const option = `[...document.querySelectorAll('[data-slot="select-content"][data-state="open"] [role="option"]')].find((option) => option.textContent === ${JSON.stringify(label)})`;
  await untilHost(`Boolean(${option})`, `the "${label}" type option`);
  await evalHost(`(() => {
    const option = ${option};
    option.focus();
    option.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    return true;
  })()`);
}

async function goToChat(): Promise<void> {
  if (await evalHost<boolean>("location.pathname.startsWith('/desktop/chat')")) return;
  await clickHost("a.agw-back-button");
  await untilHost("Boolean(document.querySelector('.agw-ribbon'))", "the chat workspace");
}

/**
 * 通过 "Back to chat" 回到聊天页，并断言地址是测试 Project 的 Chat。
 * Goes back through "Back to chat" and asserts the URL is the test Project's Chat.
 */
async function backToTestProjectChat(): Promise<void> {
  await goToChat();
  assert.deepEqual(
    await evalHost<{ path: string; projectId: string | null }>(
      `({ path: location.pathname, projectId: new URLSearchParams(location.search).get("projectId") })`,
    ),
    { path: "/desktop/chat/", projectId: config.projectId },
  );
}

async function extensionStatus(id: string): Promise<string | null> {
  return evalHost<string | null>(
    `document.querySelector('[data-extension-id="${id}"] [data-slot="badge"]')?.textContent ?? null`,
  );
}

async function untilStatus(id: string, status: string, timeoutMs = 20_000): Promise<void> {
  await until(
    async () => (await extensionStatus(id)) === status,
    `${id} to be ${status}`,
    timeoutMs,
    () =>
      evalHost<string>(
        `document.querySelector('[data-extension-id="${id}"]')?.innerText ?? "The extension card is missing."`,
      ),
  );
}

/**
 * 在 Extensions 页面打开启用开关，并在主进程的独立确认窗口中批准；返回批准窗口的文字。
 * Turns on the enable switch on the Extensions page and approves in the main process's separate confirmation window;
 * returns the approval window's text.
 */
async function enable(id: string, name: string, confirmationId = id): Promise<string> {
  await goToExtensions();
  await untilHost(`!${OPEN_DIALOG}`, "earlier dialogs to close");
  await clickHost(`[data-extension-id="${id}"] button[role="switch"]`);
  await expectConfirmation(
    "enable",
    [`Enable ${name}?`, `(${confirmationId})`],
    `the ${name} approval`,
  );
  return answerConfirmation("Enable");
}

async function disable(id: string): Promise<void> {
  await goToExtensions();
  await clickHost(`[data-extension-id="${id}"] button[role="switch"]`);
  await untilHost(
    `document.querySelector('[data-extension-id="${id}"] button[role="switch"]')?.getAttribute("aria-checked") === "false"`,
    `${id} enable switch to finish turning off`,
  );
}

async function reloadExtension(id: string): Promise<void> {
  await goToExtensions();
  await clickHost(`[data-extension-id="${id}"] button[aria-label="Reload"]`);
}

/** 通过 sample 的 workspace API 打开任意主区视图。Opens any main view through sample's workspace API. */
async function openMainView(viewId: string, params: unknown = {}): Promise<void> {
  const background = await untilFrame(EXTENSION_IDS.sample, "background");
  await api(
    background,
    `await api.workspace.openMainView(${JSON.stringify(viewId)}, ${JSON.stringify(params)});`,
  );
}

/* ---------- 测试步骤 Steps ---------- */

async function boot(): Promise<void> {
  await app.whenReady();
  await until(() => hooks.mainWindow() && !host().isLoading(), "the main window");
  // 宿主页面的错误输出到测试日志。Host page errors go to the test log.
  host().on("console-message", (event) => {
    if (event.level === "error" || event.level === "warning")
      console.log(`[host ${event.level}] ${event.message}`);
  });
  // 窗口被其他窗口遮住时页面处于 hidden 状态，动画帧与计时器会暂停。An occluded window pauses frames and timers.
  hooks.mainWindow()!.setAlwaysOnTop(true);
  app.focus({ steal: true });
  hooks.mainWindow()!.show();
  hooks.mainWindow()!.focus();
  await untilHost("Boolean(window.agwDesktop)", "the Desktop bridge");
  if (
    config.phase === "first" ||
    config.phase === "isolation" ||
    config.phase === "performance" ||
    config.phase === "long-code" ||
    config.phase === "documents" ||
    config.phase === "documents-peer" ||
    config.phase === "frame-visibility" ||
    config.phase === "iframe-editors" ||
    config.phase === "themes" ||
    config.phase === "marketplace" ||
    config.phase === "workspace-menu" ||
    config.phase === "server-extension" ||
    config.phase === "local-skills"
  ) {
    await evalHost(
      `window.agwDesktop.saveToken(${JSON.stringify(config.remoteProfile.id)}, ${JSON.stringify(config.firstToken)}).then(() => true)`,
    );
  }
  await evalHost(
    `location.assign(${JSON.stringify(`/desktop/chat/?projectId=${config.projectId}`)}); true`,
  );
  await delay(500);
  await untilHost("Boolean(document.querySelector('.agw-ribbon'))", "the chat workspace", 60_000);
  await untilHost(
    `Boolean(document.querySelector('.agw-left-sidebar[data-view-id="agw.conversations"]'))`,
    "the conversation list",
  );
  pass("Desktop boots into the three-region layout");
}

async function beforeEnabling(): Promise<void> {
  await untilHost(
    `Boolean(document.querySelector('.agw-ribbon [data-entry-id="${EXTENSION_IDS.bareRepository}:repositories"]'))`,
    "the bundled repository extension ribbon entry",
  );
  assert.equal(
    await evalHost<string | null>(
      `document.querySelector('.agw-ribbon [data-entry-id="${EXTENSION_IDS.bareRepository}:repositories"]')?.getAttribute("aria-label") ?? null`,
    ),
    "Git",
  );
  const entries = await evalHost<string[]>(
    `[...document.querySelectorAll('.agw-ribbon [data-entry-id]')].map((item) => item.dataset.entryId)`,
  );
  assert.deepEqual(entries, [
    "agw.ribbon.conversations",
    "agw.ribbon.files",
    "agw.ribbon.jobs",
    "agw.ribbon.events",
    "agw.ribbon.notifications",
    `${EXTENSION_IDS.bareRepository}:repositories`,
  ]);
  const hostInstanceId = runtime().registry.hostInstanceId;
  assert.ok(hostInstanceId);
  const result = await evalHost<{ ok: boolean; error?: { code: string } }>(
    `window.agwDesktop.extensionFileSystem({ hostInstanceId: ${JSON.stringify(hostInstanceId)}, extensionId: "${EXTENSION_IDS.sample}", frameId: "test", pageId: "test" }, { operation: "readFile", uri: "file:///etc/hosts" })`,
  );
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "ERR_EXTENSION_DISABLED");
  pass("before enabling, the Ribbon has only built-in items and capability calls are refused");
}

async function textCodecBridge(): Promise<void> {
  const textBytes = [0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a, 0x62];
  const binaryBytes = [0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x14, 0x00];
  const result = await evalHost<{
    decoded: unknown;
    binary: { ok: boolean; error?: { code: string | null } };
    encodedIsBytes: boolean;
    encodedBytes: number[];
    encodedSha256: string | null;
    encodingCount: number;
    gb18030Label: string | null;
  }>(`(async () => {
    const bridge = window.agwDesktop;
    const decoded = await bridge.decodeText(new Uint8Array(${JSON.stringify(textBytes)}));
    const binary = await bridge.decodeText(new Uint8Array(${JSON.stringify(binaryBytes)}));
    const encoded = await bridge.encodeText("a\\nb", { encoding: "utf-16le", bom: true, eol: "\\r\\n" });
    const encodings = await bridge.listTextEncodings();
    return {
      decoded,
      binary,
      encodedIsBytes: encoded.ok && encoded.value.bytes instanceof Uint8Array,
      encodedBytes: encoded.ok ? [...encoded.value.bytes] : [],
      encodedSha256: encoded.ok ? encoded.value.sha256 : null,
      encodingCount: encodings.length,
      gb18030Label: encodings.find((item) => item.id === "gb18030")?.label ?? null,
    };
  })()`);
  const sha256 = (bytes: number[]) =>
    createHash("sha256").update(Uint8Array.from(bytes)).digest("hex");
  assert.deepEqual(result.decoded, {
    ok: true,
    value: { text: "a\r\nb", encoding: "utf-8", bom: true, eol: "\r\n", sha256: sha256(textBytes) },
  });
  assert.equal(result.binary.ok, false);
  assert.equal(result.binary.error?.code, "ERR_NOT_TEXT");
  const expectedBytes = [0xff, 0xfe, 0x61, 0x00, 0x0d, 0x00, 0x0a, 0x00, 0x62, 0x00];
  assert.equal(result.encodedIsBytes, true);
  assert.deepEqual(result.encodedBytes, expectedBytes);
  assert.equal(result.encodedSha256, sha256(expectedBytes));
  assert.equal(result.encodingCount, 38);
  assert.equal(result.gb18030Label, "Chinese Simplified (GB18030)");
  pass("the host page decodes, encodes and lists text encodings through the Desktop bridge");
}

async function bareRepositoryWorkflow(): Promise<void> {
  await goToChat();
  await showSidebarView(
    `${EXTENSION_IDS.bareRepository}:explorer`,
    `${EXTENSION_IDS.bareRepository}:repositories`,
  );
  let sidebar = await untilFrame(EXTENSION_IDS.bareRepository, "sidebarView");
  await until(
    () => evalFrame<boolean>(sidebar, 'Boolean(document.querySelector(".sidebar-empty button"))'),
    "the empty repository sidebar",
  );
  assert.equal(
    await evalHost<string | null>(
      `document.querySelector('.agw-left-sidebar[data-view-id="${EXTENSION_IDS.bareRepository}:explorer"]')?.getAttribute("aria-label") ?? null`,
    ),
    "Repositories",
  );
  let frame!: FrameHandle;
  const seed = resolve(".scratch/extension-tests/repository-seed");
  await mkdir(seed, { recursive: true });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Agw Tests",
        "-c",
        "user.email=tests@agw.local",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    ).trim();
  git(seed, "init", "-b", "trunk");
  await writeFile(join(seed, ".gitattributes"), "* text eol=lf\n");
  await writeFile(join(seed, "README.md"), "base\n");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "Initial");
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((done) => probe.close(() => done()));
  const daemon = spawn(
    "git",
    [
      "daemon",
      "--reuseaddr",
      "--export-all",
      "--listen=127.0.0.1",
      `--port=${port}`,
      `--base-path=${resolve(".scratch/extension-tests")}`,
    ],
    { stdio: "ignore" },
  );
  try {
    await until(
      () =>
        new Promise<boolean>((done) => {
          const socket = connect(port, "127.0.0.1");
          socket.once("connect", () => {
            socket.destroy();
            done(true);
          });
          socket.once("error", () => done(false));
        }),
      "the Git test remote",
    );
    const button = (label: string) =>
      `[...document.querySelectorAll('button')].find((button) => (button.getAttribute('aria-label') ?? button.textContent.trim()) === ${JSON.stringify(label)})`;
    const sidebarMenu = async (trigger: string, label: string) => {
      await clickInFrame(sidebar, button(trigger));
      await clickHostElement(workspaceMenuAction(label));
    };
    const managerView = `${EXTENSION_IDS.bareRepository}:repositories`;
    const openManager = async () => {
      await sidebarMenu("More", "Manage repositories");
      const tabId = await selectedWorkspaceTab(managerView);
      frame = await untilViewerFrame(EXTENSION_IDS.bareRepository, "repositories");
      return tabId;
    };
    const gitDialog = () => untilFrame(EXTENSION_IDS.bareRepository, "workspaceDialog");
    // 等待弹窗输入框出现，再用原生 setter 加 input 事件填写。Wait for the dialog inputs, then fill them with the native setter and input events.
    const fill = async (fields: Record<string, string>) => {
      const dialogFrame = await gitDialog();
      await until(
        () =>
          evalFrame<boolean>(
            dialogFrame,
            `${JSON.stringify(Object.keys(fields))}.every((name) => document.querySelector(\`[role="dialog"] input[name="\${name}"]\`) instanceof HTMLInputElement)`,
          ),
        `the repository dialog inputs: ${Object.keys(fields).join(", ")}`,
      );
      await evalFrame(
        dialogFrame,
        `(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        for (const [name, value] of Object.entries(${JSON.stringify(fields)})) {
          const input = document.querySelector(\`[role="dialog"] input[name="\${name}"]\`);
          setter.call(input, value);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
      })()`,
      );
      return dialogFrame;
    };
    const submitDialog = async (label: string) => {
      const dialogFrame = await gitDialog();
      const submit = `document.querySelector('[role="dialog"] .ui-dialog-footer button.ui-button-primary:not(:disabled)')`;
      await until(
        () => evalFrame<boolean>(dialogFrame, `Boolean(${submit})`),
        `${label}: the dialog is ready to submit`,
      );
      await clickInFrame(dialogFrame, submit);
      // 文件操作在虚拟机中可能超过普通界面等待时间。Git mutations can outlast the default UI wait in the VM.
      await until(
        () => !runtime().registry.get(dialogFrame.frameId),
        label,
        45_000,
        () =>
          evalFrame<string>(
            dialogFrame,
            `JSON.stringify({
              dialog: document.querySelector('[role="dialog"]')?.textContent?.trim() ?? null,
              error: document.querySelector('[role="dialog"] [role="alert"]')?.textContent?.trim() ?? null,
            })`,
          ),
      );
    };
    const url = `git://127.0.0.1:${port}/repository-seed`;
    await clickInFrame(sidebar, 'document.querySelector(".sidebar-empty button")');
    await fill({ url, name: "module-alpha" });
    await submitDialog("module-alpha cloned from the Git sidebar");
    const managerTab = await openManager();
    assert.equal(
      await evalHost<string | null>(
        `document.querySelector('${workspaceTab(managerTab)} .agw-workspace-tab-title')?.textContent ?? null`,
      ),
      "Git",
    );
    assert.equal(
      await evalHost<string | null>(
        `document.querySelector('.agw-main-workspace')?.getAttribute("aria-label") ?? null`,
      ),
      "Git",
    );
    assert.equal(await evalFrame<string>(frame, "document.title"), "Git");
    await until(
      () => evalFrame<boolean>(frame, 'document.querySelector("h1")?.textContent.trim() === "Git"'),
      "the Git management heading",
    );
    pass("the Git sidebar clones a repository and opens Manage repositories");
    if (config.phase === "workspace-menu") {
      await bareRepositoryWorkspaceMenus(sidebar, frame);
      return;
    }
    await clickInFrame(frame, button("Clone"));
    await fill({ url, name: "module-beta" });
    await submitDialog("module-beta cloned through the extension");
    await until(
      async () =>
        isDeepStrictEqual(
          await evalFrame<string[]>(
            frame,
            '[...document.querySelectorAll("li[data-repository]")].map((item) => item.dataset.repository)',
          ),
          ["module-alpha", "module-beta"],
        ),
      "both cloned repositories in the Git management view",
    );
    for (const name of ["module-alpha", "module-beta"]) {
      git(join(config.projectDirectory, name), "config", "user.name", "Agw Tests");
      git(join(config.projectDirectory, name), "config", "user.email", "tests@agw.local");
    }
    await clickInFrame(frame, "document.querySelector('button[aria-label=\"New feature\"]')");
    const featureDialog = await fill({ name: "add-extensions" });
    const repositoryCheckboxes = `[...document.querySelectorAll('[role="dialog"] .choice:not(.all) [role="checkbox"]')]
      .map((checkbox) => ({ value: checkbox.getAttribute("aria-label").split(" ")[0], checked: checkbox.getAttribute("aria-checked") === "true", disabled: checkbox.matches(":disabled"), ariaChecked: checkbox.getAttribute("aria-checked") }))
      .sort((left, right) => left.value.localeCompare(right.value))`;
    const repositoryChoices = await until(
      async () => {
        const choices = await evalFrame<
          { value: string; checked: boolean; disabled: boolean; ariaChecked: string | null }[]
        >(featureDialog, repositoryCheckboxes);
        return choices.length === 2 && choices.every((choice) => !choice.disabled) ? choices : null;
      },
      "both enabled repository choices in the feature dialog",
      undefined,
      () =>
        evalFrame<string>(
          featureDialog,
          `JSON.stringify({
            choices: ${repositoryCheckboxes},
            selectAllDisabled: document.querySelector('[role="dialog"] .choice.all [role="checkbox"]')?.disabled ?? null,
          })`,
        ),
    );
    assert.deepEqual(
      repositoryChoices.map((choice) => choice.value),
      ["module-alpha", "module-beta"],
    );
    await clickInFrame(
      featureDialog,
      `document.querySelector('[role="dialog"] .choice.all [role="checkbox"]')`,
    );
    const selectedRepositories = await until(
      async () => {
        const choices = await evalFrame<
          { value: string; checked: boolean; disabled: boolean; ariaChecked: string | null }[]
        >(featureDialog, repositoryCheckboxes);
        return choices.length === 2 && choices.every((choice) => choice.checked) ? choices : null;
      },
      "both feature repository checkboxes to be checked",
      undefined,
      () => evalFrame<string>(featureDialog, `JSON.stringify(${repositoryCheckboxes})`),
    );
    assert.deepEqual(
      selectedRepositories.map(({ value, checked }) => ({ value, checked })),
      [
        { value: "module-alpha", checked: true },
        { value: "module-beta", checked: true },
      ],
    );
    await submitDialog("two feature worktrees");
    const feature = await until(
      () =>
        evalFrame<string>(
          frame,
          'document.querySelector(".nav-item[data-feature][aria-current=page]")?.dataset.feature',
        ),
      "the newly selected feature",
    );
    assert.match(feature, /^\d{6}-add-extensions$/u);
    assert.equal(
      await evalFrame<number>(frame, 'document.querySelectorAll("li[data-repository]").length'),
      2,
    );
    const tree = join(config.projectDirectory, ".worktrees", feature, "module-alpha");
    await writeFile(join(tree, "feature.txt"), "feature content\n");
    git(tree, "add", ".");
    git(tree, "commit", "-m", "Add feature");
    const row = `document.querySelector('section[aria-label=${JSON.stringify(feature)}] li[data-repository="module-alpha"]')`;
    const worktreeAction = (label: string) =>
      `[...(${row}?.querySelectorAll('.actions button') ?? [])].find((button) => button.textContent.trim() === ${JSON.stringify(label)})`;
    const switchWorktree = worktreeAction("Switch");
    const mergeFeature = worktreeAction("Merge");
    await clickInFrame(frame, switchWorktree);
    await fill({ branch: "alternate-feature" });
    await submitDialog("the worktree branch switched");
    await until(
      () =>
        evalFrame<boolean>(
          frame,
          `${row}.querySelector(".badges").textContent.includes("alternate-feature") && (${mergeFeature})?.disabled === false`,
        ),
      "the switched branch ready to merge",
    );
    await clickInFrame(frame, mergeFeature);
    await submitDialog("the feature branch merged into trunk");
    const main = join(config.projectDirectory, "module-alpha");
    assert.equal(await readFile(join(main, "feature.txt"), "utf8"), "feature content\n");
    assert.equal(git(main, "show", "-s", "--format=%P", "HEAD").split(" ").length, 2);
    assert.equal(git(main, "branch", "--show-current"), "trunk");
    pass(
      "Bare Repository clones two default branches, creates feature worktrees, switches a worktree branch and merges with two parents through the extension UI",
    );

    const chooseRepository = async (value: string) => {
      const trigger = `document.querySelector('button[aria-label="Repository"]')`;
      await until(
        () =>
          evalFrame<boolean>(
            sidebar,
            `Boolean(${trigger}) && ${trigger}.getAttribute("aria-expanded") !== "true" && document.querySelector(".sidebar").getAttribute("aria-busy") !== "true"`,
          ),
        "the repository picker",
      );
      await focusHostWindow();
      await sidebar.focus();
      await evalFrame(sidebar, `${trigger}.focus(); true`);
      await pressKey(sidebar, "Enter");
      const option = `[...document.querySelectorAll('[role="option"]')].find((item) => item.textContent.trim().startsWith(${JSON.stringify(value)}))`;
      await until(
        () =>
          evalFrame<boolean>(
            sidebar,
            `${trigger}.getAttribute("aria-expanded") === "true" && Boolean(${option})`,
          ),
        `the ${value} option`,
        undefined,
        () => overlayState(sidebar),
      );
      await evalFrame(sidebar, `(${option}).focus(); true`);
      await pressKey(sidebar, "Enter");
      await until(
        () =>
          evalFrame<boolean>(
            sidebar,
            `${trigger}.textContent.startsWith(${JSON.stringify(value)}) && ${trigger}.getAttribute("aria-expanded") === "false"`,
          ),
        `${value} selected`,
      );
    };
    const tab = (label: string) =>
      `[...document.querySelectorAll('[role="tab"]')].find((tab) => (tab.getAttribute('aria-label') ?? tab.textContent.trim()) === ${JSON.stringify(label)})`;
    const chooseBranch = async (branch: string) => {
      await clickInFrame(sidebar, tab("Branches"));
      await clickInFrame(sidebar, `document.querySelector('button[data-branch="${branch}"]')`);
      await clickInFrame(sidebar, tab("Files"));
    };
    await chooseRepository("module-beta");
    await chooseRepository("module-alpha");
    await chooseBranch("alternate-feature");
    await until(
      () =>
        evalFrame<boolean>(
          sidebar,
          'document.querySelector(".location")?.textContent.includes("On disk") && Boolean(document.querySelector(\'.tree-item[data-path="feature.txt"]\'))',
        ),
      "the selected worktree before switching its branch",
    );
    const history = await untilViewerFrame(EXTENSION_IDS.bareRepository, "history");
    const featureCommit = git(tree, "rev-parse", "HEAD");
    await clickInFrame(history, `document.querySelector('[data-commit-id="${featureCommit}"]')`);
    await clickInFrame(
      history,
      `document.querySelector('[data-testid="history-file"][data-path="feature.txt"]')`,
    );
    await until(
      () => evalFrame<boolean>(history, 'document.body.textContent.includes("feature content")'),
      "the selected commit diff",
    );
    await clickInFrame(history, tab("File tree"));
    await clickInFrame(
      history,
      `document.querySelector('[data-testid="history-tree-file"][data-path="feature.txt"]')`,
    );
    await until(
      () => evalFrame<boolean>(history, 'document.body.textContent.includes("feature content")'),
      "the selected commit file tree and contents",
    );
    pass("the sidebar opens History, and the selected commit shows its diff and file tree");
    await activateWorkspaceTab(managerTab, managerView);
    frame = await untilViewerFrame(EXTENSION_IDS.bareRepository, "repositories");
    await clickInFrame(
      frame,
      `document.querySelector('.nav-item[data-feature=${JSON.stringify(feature)}]')`,
    );
    await clickInFrame(frame, switchWorktree);
    await fill({ branch: "sidebar-other" });
    await submitDialog("the selected worktree switched from the management view");
    assert.equal(git(tree, "branch", "--show-current"), "sidebar-other");
    pass("the feature worktree switches branch after returning from History");
    await writeFile(join(tree, "feature.txt"), "other branch content\n");
    git(tree, "commit", "-am", "Change the other branch");
    await clickInFrame(sidebar, "document.querySelector('.tree-item[data-path=\"feature.txt\"]')");
    const switchedFile = await untilViewerFrame(EXTENSION_IDS.bareRepository, "file");
    await until(
      () =>
        evalFrame<boolean>(
          switchedFile,
          'document.body.textContent.includes("alternate-feature") && [...document.querySelectorAll(".file-line")].some((line) => line.textContent.includes("feature content"))',
        ),
      "the original branch opened read-only after its worktree switched",
    );
    await until(
      () =>
        evalFrame<boolean>(
          sidebar,
          'document.querySelector(".location")?.textContent.includes("Committed tree")',
        ),
      "the sidebar refreshed after the branch left its worktree",
    );
    await hostSend("POST", "/api/files/repositories/switch", {
      projectId: config.projectId,
      feature,
      repository: "module-alpha",
      branch: "alternate-feature",
    });
    await until(
      () =>
        evalFrame<boolean>(
          sidebar,
          'document.querySelector(".location")?.textContent.includes("On disk")',
        ),
      "the sidebar refreshed after its branch was checked out again",
    );
    pass(
      "the sidebar opens the selected branch read-only after a management switch and refreshes when its checkout changes",
    );
    await chooseBranch(feature);
    await until(
      () =>
        evalFrame<boolean>(
          sidebar,
          'document.querySelector(".location")?.textContent.includes("Committed tree") && Boolean(document.querySelector(\'.tree-item[data-path="feature.txt"]\'))',
        ),
      "the committed tree of a branch that is not checked out",
    );
    await clickInFrame(sidebar, "document.querySelector('.tree-item[data-path=\"feature.txt\"]')");
    const fileFrame = await untilViewerFrame(EXTENSION_IDS.bareRepository, "file");
    await until(
      () =>
        evalFrame<boolean>(
          fileFrame,
          '[...document.querySelectorAll(".file-line")].some((line) => line.textContent.includes("feature content"))',
        ),
      "the read-only file view",
    );
    await chooseBranch("alternate-feature");
    await until(
      () =>
        evalFrame<boolean>(
          sidebar,
          'document.querySelector(".location")?.textContent.includes("On disk")',
        ),
      "the checked-out worktree in the sidebar",
    );
    await writeFile(join(tree, "draft.md"), "draft\n");
    await clickInFrame(sidebar, tab("Changes"));
    const draftChange = `document.querySelector('[role="tree"][aria-label="Uncommitted changes"] [data-path="draft.md"] .name')`;
    await until(
      () => evalFrame<boolean>(sidebar, `${draftChange}?.textContent === "draft.md"`),
      "one uncommitted change",
    );
    pass(
      "the Bare Repository sidebar browses a branch that is not checked out read-only and lists a worktree's uncommitted changes",
    );

    git(main, "branch", "A");
    git(main, "switch", "-c", "B");
    await writeFile(join(main, "only-on-B.txt"), "B branch content\n");
    git(main, "add", "only-on-B.txt");
    git(main, "commit", "-m", "Add a file on B");
    const branchB = git(main, "rev-parse", "B");
    git(main, "switch", "trunk");
    const trunk = git(main, "rev-parse", "HEAD");
    const trunkStatus = git(main, "status", "--porcelain");
    await clickInFrame(sidebar, tab("Branches"));
    await until(
      () => evalFrame<boolean>(sidebar, "Boolean(document.querySelector('[data-branch=\"B\"]'))"),
      "the sidebar received the externally created branch",
    );
    await sidebarMenu("Actions for A", "Merge into");
    const mergeDialog = await gitDialog();
    await clickInFrame(mergeDialog, button("From"));
    await clickInFrame(
      mergeDialog,
      `[...document.querySelectorAll('[role="option"]')].find((option) => option.querySelector('span')?.textContent.trim() === "B")`,
    );
    await submitDialog("B merged into the unchecked-out A branch");
    assert.deepEqual(git(main, "show", "-s", "--format=%P", "A").split(" "), [trunk, branchB]);
    assert.equal(git(main, "show", "A:only-on-B.txt"), "B branch content");
    assert.equal(git(main, "branch", "--show-current"), "trunk");
    assert.equal(git(main, "rev-parse", "HEAD"), trunk);
    assert.equal(git(main, "status", "--porcelain"), trunkStatus);
    assert.equal(existsSync(join(main, "only-on-B.txt")), false);
    pass("merging B into A leaves the main checkout on trunk and preserves its files");

    const rootDirectory = resolve(".scratch/extension-tests/root-repository");
    await mkdir(rootDirectory);
    const rootText = "root content\n";
    await writeFile(join(seed, "root.txt"), rootText);
    git(seed, "add", "root.txt");
    git(seed, "commit", "-m", "Add root file");
    const rootProject = await hostSend<{ id: string }>("POST", "/api/projects", {
      name: "Root repository tests",
      workspace: rootDirectory,
    });
    await evalHost(
      `location.assign(${JSON.stringify(`/desktop/chat/?projectId=${rootProject.id}`)}); true`,
    );
    await delay(500);
    await untilHost("Boolean(document.querySelector('.agw-ribbon'))", "the root project workspace");
    await clickHost(`.agw-ribbon [data-entry-id="${EXTENSION_IDS.bareRepository}:repositories"]`);
    sidebar = await untilFrame(EXTENSION_IDS.bareRepository, "sidebarView");
    await until(
      () => evalFrame<boolean>(sidebar, 'Boolean(document.querySelector(".sidebar-empty button"))'),
      "the empty root project",
    );
    await clickInFrame(sidebar, 'document.querySelector(".sidebar-empty button")');
    const rootCloneDialog = await fill({ url });
    await clickInFrame(rootCloneDialog, button("Destination"));
    await clickInFrame(
      rootCloneDialog,
      `[...document.querySelectorAll('[role="option"]')].find((item) => item.textContent.trim() === "Project root")`,
    );
    await until(
      () =>
        evalFrame<boolean>(
          rootCloneDialog,
          `${button("Destination")}?.textContent.trim() === "Project root" && !document.querySelector('[role="dialog"] input[name=name]')`,
        ),
      "the root clone destination",
    );
    await submitDialog("the repository cloned from the Git sidebar into the project root");
    assert.equal(existsSync(join(rootDirectory, ".git")), true);
    git(rootDirectory, "config", "user.name", "Agw Tests");
    git(rootDirectory, "config", "user.email", "tests@agw.local");
    const rootManagerTab = await openManager();
    await clickInFrame(sidebar, tab("Files"));
    await until(
      () =>
        evalFrame<boolean>(
          sidebar,
          `
        document.querySelector('button[aria-label="Repository"]')?.textContent.includes("root-repository")
        && document.querySelector('.location')?.textContent.includes("On disk")
        && Boolean(document.querySelector('.tree-item[data-path="root.txt"]'))
      `,
        ),
      "the editable root checkout",
    );
    await clickInFrame(sidebar, "document.querySelector('.tree-item[data-path=\"root.txt\"]')");
    await untilHost(sourceIncludes("root content"), "the root file in the Source editor");
    await focusSourceEditor();
    pressHostKey("a", [MOD]);
    await untilHost(
      `${SOURCE_FOCUSED} && ${SOURCE_STATUS}.includes("(${rootText.length} selected)")`,
      "the whole root file selected in Source",
    );
    const editedRootText = "root edited\n";
    await typeInSource(editedRootText);
    await untilHost(
      `${SOURCE_UNSAVED} && (${SOURCE_TEXT}).trimEnd() === ${JSON.stringify(editedRootText.trimEnd())}`,
      "the edited root file in Source",
    );
    saveInSource();
    await untilFileText(
      join(rootDirectory, "root.txt"),
      editedRootText,
      "the root file saved through Desktop",
    );
    await clickInFrame(sidebar, tab("Changes"));
    await until(
      () =>
        evalFrame<boolean>(
          sidebar,
          `Boolean(document.querySelector('[role="tree"][aria-label="Uncommitted changes"] [data-path="root.txt"]'))`,
        ),
      "the root file in Changes",
    );
    const beforeCommit = git(rootDirectory, "rev-parse", "HEAD");
    git(rootDirectory, "add", "root.txt");
    const hook = join(rootDirectory, ".git/hooks/pre-commit");
    git(rootDirectory, "config", "core.hooksPath", ".git/hooks");
    const started = join(rootDirectory, ".git/commit-started");
    const resume = join(rootDirectory, ".git/commit-resume");
    const message = "document.querySelector('textarea[aria-label=\"Commit message\"]')";
    await evalFrame(
      sidebar,
      `(() => {
      const input = ${message};
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, "Edit root file");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`,
    );
    const commit = button("Commit");
    await until(
      () => evalFrame<boolean>(sidebar, `${commit}?.disabled === false`),
      "Commit enabled",
    );
    // 用真实 Git hook 暂停提交，直到项目标签关闭。Hold the real commit until the project tab closes.
    await writeFile(
      hook,
      [
        "#!/bin/sh",
        "touch .git/commit-started",
        "i=0",
        "while test $i -lt 300; do",
        "  if test -f .git/commit-resume; then exit 0; fi",
        "  i=$((i+1))",
        "  sleep 0.1",
        "done",
        "exit 1",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    try {
      await clickInFrame(sidebar, commit);
      await until(() => existsSync(started), "the Git hook to start");
      await showSidebarView("agw.conversations", "agw.ribbon.conversations");
      await until(async () => !(await sidebar.visible()), "the Git sidebar to hide");
      await clickHostElement(projectTabLink(config.projectId));
      await untilWorkspaceProject(config.projectId);
      await clickHost(`button[aria-label="Close ${rootProject.id}"]`);
      await untilHost(`!${projectTabLink(rootProject.id)}`, "the root project tab to close");
      assert.ok(runtime().registry.get(sidebar.frameId));
      await writeFile(resume, "");
      await until(
        () => git(rootDirectory, "rev-parse", "HEAD") !== beforeCommit,
        "the background commit",
      );
      assert.equal(git(rootDirectory, "show", "-s", "--format=%P", "HEAD"), beforeCommit);
      assert.equal(git(rootDirectory, "log", "-1", "--format=%s"), "Edit root file");
      await clickHost('button[aria-label="Open project"]');
      await clickText(
        "Root repository tests",
        "document.querySelector('[aria-label=\"Projects\"]')",
      );
      await untilWorkspaceProject(rootProject.id);
      await showSidebarView(
        `${EXTENSION_IDS.bareRepository}:explorer`,
        `${EXTENSION_IDS.bareRepository}:repositories`,
      );
      assert.equal(
        (await untilFrame(EXTENSION_IDS.bareRepository, "sidebarView")).frameId,
        sidebar.frameId,
      );
      await until(
        () => evalFrame<boolean>(sidebar, `${message}?.value === ""`),
        "the committed message to clear",
      );
    } finally {
      await rm(hook, { force: true });
    }
    pass("Commit finishes once after switching views and closing the project tab");
    git(rootDirectory, "switch", "-c", "root-alternate");
    await activateWorkspaceTab(rootManagerTab, managerView);
    frame = await untilViewerFrame(EXTENSION_IDS.bareRepository, "repositories");
    await clickInFrame(frame, button("Refresh"));
    await clickInFrame(frame, button("Restore trunk"));
    await until(() => git(rootDirectory, "branch", "--show-current") === "trunk", "trunk restored");
    await clickInFrame(frame, button("Sync"));
    await until(
      () =>
        evalFrame<boolean>(
          frame,
          `Boolean(${button("Sync")}) && !document.querySelector("[role=alert]")`,
        ),
      "the root default branch synced",
    );
    await clickInFrame(frame, button("New feature"));
    const rootFeatureDialog = await fill({ name: "root-feature" });
    assert.equal(
      await evalFrame<boolean>(
        rootFeatureDialog,
        `document.querySelector('[role="dialog"] .choice:not(.all) [role="checkbox"]')?.getAttribute('aria-checked') === 'true'`,
      ),
      true,
    );
    await submitDialog("the root feature created with the repository selected");
    const rootFeature = await until(
      () =>
        evalFrame<string>(
          frame,
          'document.querySelector(".nav-item[data-feature][aria-current=page]")?.dataset.feature',
        ),
      "the newly selected root feature",
    );
    const rootWorktree = join(rootDirectory, ".worktrees", rootFeature);
    assert.equal(existsSync(join(rootWorktree, ".git")), true);
    assert.equal(
      await evalFrame<string>(frame, 'document.querySelector(".row-dir code").textContent'),
      `.worktrees/${rootFeature}`,
    );
    git(rootDirectory, "add", ".gitignore");
    git(rootDirectory, "commit", "-m", "Ignore root worktrees");
    await writeFile(join(rootWorktree, "feature.txt"), "root feature content\n");
    git(rootWorktree, "add", "feature.txt");
    git(rootWorktree, "commit", "-m", "Add root feature");
    await clickInFrame(frame, button("Refresh"));
    const mergeRootFeature = `[...document.querySelectorAll('section[aria-label=${JSON.stringify(rootFeature)}] li[data-repository="root-repository"] .actions button:enabled')].find((button) => button.textContent.trim() === "Merge")`;
    await clickInFrame(frame, mergeRootFeature);
    await submitDialog("the root feature merged into trunk");
    await untilFileText(
      join(rootDirectory, "feature.txt"),
      "root feature content\n",
      "the root feature merged",
    );
    assert.equal(git(rootDirectory, "show", "-s", "--format=%P", "HEAD").split(" ").length, 2);
    pass(
      "Bare Repository clones into the project root, edits root files, restores and syncs the main branch, and merges a flat feature worktree",
    );
    await evalHost(
      `location.assign(${JSON.stringify(`/desktop/chat/?projectId=${config.projectId}`)}); true`,
    );
    await delay(500);
    await untilHost(
      "Boolean(document.querySelector('.agw-ribbon'))",
      "the original project workspace",
    );
  } finally {
    daemon.kill();
  }
  await disable(EXTENSION_IDS.bareRepository);
  await untilStatus(EXTENSION_IDS.bareRepository, "Disabled");
}

async function bareRepositoryWorkspaceMenus(
  sidebar: FrameHandle,
  main: FrameHandle,
): Promise<void> {
  const contents = host();
  const branch = `document.querySelector('button[data-branch="trunk"]')`;
  const filter = `document.querySelector('input[aria-label="Filter branches"]')`;
  const menuClosed = () => untilHost(`!${OPEN_WORKSPACE_MENU}`, "the workspace menu to close");
  const sendClick = (
    target: WebContents,
    point: { x: number; y: number },
    button: "left" | "right",
  ) => {
    target.sendInputEvent({ type: "mouseMove", ...point });
    target.sendInputEvent({ type: "mouseDown", ...point, button, clickCount: 1 });
    target.sendInputEvent({ type: "mouseUp", ...point, button, clickCount: 1 });
  };
  const rightClick = async (frame: FrameHandle, element: string) => {
    await until(() => frame.visible(), "the menu source to be visible");
    const point = await until(
      () =>
        evalFrame<{ x: number; y: number } | null>(
          frame,
          `(() => {
            const target = ${element};
            if (!target) return null;
            const bounds = target.getBoundingClientRect();
            const x = Math.floor(Math.min(bounds.right, innerWidth) - 8);
            const y = Math.floor(bounds.top + bounds.height / 2);
            return target.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
          })()`,
        ),
      "a right-click point near the edge of the source view",
    );
    await frame.focus();
    await clickFrameAt(frame, point, "right");
  };

  await focusHostWindow();
  const splitter = await hostCenter(
    `document.querySelector('[data-testid="split-resize-handle"]')`,
  );
  const initialWidth = (await sidebar.bounds()).width;
  const narrower = { x: splitter.x - 110, y: splitter.y };
  contents.sendInputEvent({ type: "mouseMove", ...splitter });
  contents.sendInputEvent({ type: "mouseDown", ...splitter, button: "left", clickCount: 1 });
  contents.sendInputEvent({ type: "mouseMove", ...narrower, modifiers: ["leftbuttondown"] });
  contents.sendInputEvent({ type: "mouseUp", ...narrower, button: "left", clickCount: 1 });
  await until(
    async () => (await sidebar.bounds()).width < initialWidth,
    "the narrower Git sidebar",
  );

  const zoom = contents.getZoomFactor();
  const originalScale = await evalHost<number>("window.devicePixelRatio");
  const setWorkbenchZoom = async (factor: number) => {
    contents.setZoomFactor(factor);
    const scale = (originalScale * factor) / zoom;
    await untilHost(`Math.abs(window.devicePixelRatio - ${scale}) < 0.01`, "the workbench zoom");
    await until(async () => {
      const width = await evalHost<number>(
        `document.querySelector('[data-frame-id="${sidebar.frameId}"]').getBoundingClientRect().width`,
      );
      return Math.abs((await sidebar.bounds()).width - width * factor) <= 1;
    }, "the zoomed sidebar bounds");
    // 等待缩放后的 iframe 位置提交给合成器。Wait for the compositor to receive the zoomed iframe position.
    await evalHost(
      "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))",
    );
  };
  await setWorkbenchZoom(1.2);
  await rightClick(sidebar, branch);
  await untilHost(
    `Boolean(${workspaceMenuAction("Show history")})`,
    "the workspace branch context menu",
  );
  pressHostKey("Escape");
  await menuClosed();
  await until(
    async () =>
      (await sidebar.focused()) &&
      (await evalFrame(sidebar, `document.activeElement === ${branch}`)),
    "focus to return to the Git branch",
    undefined,
    () =>
      evalFrame(
        sidebar,
        `JSON.stringify({ tag: document.activeElement?.tagName, branch: document.activeElement?.dataset?.branch })`,
      ),
  );
  await setWorkbenchZoom(zoom);

  await rightClick(sidebar, branch);
  await until(
    async () => (await main.visible()) && !(await evalHost<boolean>(snapshotLoaded(main.frameId))),
    "the menu to cover the main Git view",
    undefined,
    () => overlayState(main),
  );
  const historyItem = workspaceMenuAction("Show history");
  const historyPoint = await hostCenter(historyItem);
  const sidebarBounds = await sidebar.bounds();
  assert.ok(historyPoint.x > (sidebarBounds.x + sidebarBounds.width) / contents.getZoomFactor());
  assert.equal(
    await evalHost(`(() => {
      const range = document.createRange();
      range.selectNodeContents((${historyItem}).lastElementChild);
      return range.getClientRects().length;
    })()`),
    1,
  );
  sendClick(contents, historyPoint, "left");
  const history = await untilViewerFrame(EXTENSION_IDS.bareRepository, "history");
  const commit = `document.querySelector('[data-testid="history-commit"]')`;
  await rightClick(history, commit);
  await untilHost(
    `Boolean(${workspaceMenuAction("Copy commit hash")})`,
    "the workspace commit context menu",
  );
  assert.equal(
    await evalHost(`(() => {
      const menu = ${OPEN_WORKSPACE_MENU};
      const rect = menu.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
    })()`),
    true,
  );
  await clickInFrame(sidebar, filter);
  await menuClosed();
  assert.equal(await evalFrame(sidebar, `document.activeElement === ${filter}`), true);

  await clickInFrame(sidebar, `document.querySelector('button[aria-label="New"]')`);
  await untilHost(`Boolean(${workspaceMenuAction("New branch…")})`, "the workspace toolbar menu");
  pressHostKey("Down");
  pressHostKey("Escape");
  await menuClosed();
  await clickInFrame(sidebar, `document.querySelector('button[aria-label="Actions for trunk"]')`);
  await untilHost(
    `Boolean(${workspaceMenuAction("Copy branch name")})`,
    "the workspace branch button menu",
  );
  await untilHost(
    `Boolean(${OPEN_WORKSPACE_MENU}?.contains(document.activeElement))`,
    "focus inside the workspace branch button menu",
  );
  for (const key of "cop") await pressBrowserKey(contents, key);
  await untilHost(
    `document.activeElement === ${workspaceMenuAction("Copy branch name")}`,
    "the highlighted Copy branch name action",
  );
  await pressBrowserKey(contents, "Enter");
  await menuClosed();
  await until(
    async () => (await clipboard.readText()) === "trunk",
    "the branch name copied by keyboard",
  );

  const cancellations = evalFrame<(string | null)[]>(
    sidebar,
    `(async () => {
      const api = await (await import("/__agw/sdk.js")).connect();
      const anchor = { kind: "point", x: 20, y: 150 };
      return Promise.all(["First menu", "Replacement menu"].map((label) =>
        api.ui.showWorkspaceMenu({ anchor, items: [{ kind: "action", id: label, label }] })));
    })()`,
  );
  const [menuResults] = await Promise.all([
    cancellations,
    (async () => {
      await untilHost(
        `Boolean(${workspaceMenuAction("Replacement menu")}) && !${workspaceMenuAction("First menu")}`,
        "only the replacement menu",
      );
      pressHostKey("Escape");
    })(),
  ]);
  assert.deepEqual(menuResults, [null, null]);
  pass(
    "Git extension menus use the workbench bounds, layer over other views, and restore keyboard focus",
  );

  const verifyDialog = async (title: string) => {
    const frame = await untilFrame(EXTENSION_IDS.bareRepository, "workspaceDialog");
    await until(() => frame.visible(), "the visible workbench dialog");
    const panel = await until(
      () =>
        evalFrame<{ right: number } | null>(
          frame,
          `(() => {
        const dialog = document.querySelector('[role="dialog"]');
        if (!dialog || dialog.querySelector('h2')?.textContent !== ${JSON.stringify(title)}) return null;
        const rect = dialog.getBoundingClientRect();
        return { right: rect.right };
      })()`,
        ),
      title,
    );
    const bounds = await frame.bounds();
    const side = await sidebar.bounds();
    assert.equal(await evalHost(`document.querySelector("#agw-extension-frames").inert`), true);
    const overlayWidth = await evalHost<number>(
      `document.querySelector('[data-workspace-dialog]').getBoundingClientRect().width`,
    );
    assert.ok(Math.abs(bounds.width - overlayWidth * contents.getZoomFactor()) <= 1);
    assert.ok(bounds.x + panel.right * frame.contents.getZoomFactor() > side.x + side.width);
    assert.equal(
      await evalFrame(frame, `getComputedStyle(document.body).backgroundColor`),
      "rgba(0, 0, 0, 0)",
    );
    assert.equal(
      await evalHost(
        `getComputedStyle(document.querySelector('[data-extension-iframe="${frame.frameId}"]')).backgroundColor`,
      ),
      "rgba(0, 0, 0, 0)",
    );
    await until(() => frame.focused(), "keyboard focus in the workbench dialog");
    return frame;
  };
  const dialogClosed = () =>
    until(
      () => !frameOf(EXTENSION_IDS.bareRepository, "workspaceDialog"),
      "the Git workbench dialog to close",
    );

  await rightClick(sidebar, branch);
  sendClick(contents, await hostCenter(workspaceMenuAction("Rebase")), "left");
  const rebase = await verifyDialog("Rebase trunk");
  await pressKey(rebase, "Escape");
  await dialogClosed();
  await until(() => sidebar.focused(), "focus to return to the sidebar after Rebase");

  await rightClick(history, commit);
  sendClick(
    contents,
    await hostCenter(workspaceMenuAction("New branch from this commit…")),
    "left",
  );
  const newBranch = await verifyDialog("New branch");
  await clickInFrame(
    newBranch,
    `[...document.querySelectorAll('button')].find((button) => button.textContent === 'Cancel')`,
  );
  await dialogClosed();
  pass("Git forms from the sidebar and Main Workspace share the same workbench dialog");

  const repository = join(config.projectDirectory, "module-alpha");
  const readme = join(repository, "README.md");
  await mkdir(join(repository, "src", "nested"), { recursive: true });
  await writeFile(join(repository, "src/nested/menu-draft.txt"), "draft\n");
  await writeFile(readme, "staged\n");
  execFileSync("git", ["add", "README.md"], { cwd: repository });
  await writeFile(readme, "unstaged\n");
  const changesTab = `document.querySelector('[role="tab"][aria-label="Changes"]')`;
  const row = (path: string) =>
    `document.querySelector('.changes-tree [data-path="${path}"] .name')`;
  const chooseChange = async (path: string, label: string) => {
    await rightClick(sidebar, row(path));
    await clickHostElement(workspaceMenuAction(label));
    await menuClosed();
  };
  await clickInFrame(sidebar, changesTab);
  await rightClick(sidebar, row("src"));
  await untilHost(`Boolean(${workspaceMenuAction("Copy Relative Path")})`, "the directory menu");
  assert.equal(
    await evalHost(`${OPEN_WORKSPACE_MENU}.querySelectorAll('[role="menuitem"]').length`),
    2,
  );
  await clickHostElement(workspaceMenuAction("Copy Relative Path"));
  await until(
    async () => (await clipboard.readText()) === "module-alpha/src/nested",
    "the full compacted directory path",
  );
  await chooseChange("README.md", "Reset to HEAD");
  await untilFileText(readme, "base\n", "both versions of the changed file reset");
  assert.equal(
    execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: repository, encoding: "utf8" }),
    "",
  );
  await rm(readme);
  await chooseChange("README.md", "Reset to HEAD");
  await untilFileText(readme, "base\n", "the deleted file restored from HEAD");

  await chooseChange("src/nested/menu-draft.txt", "Copy");
  await showSidebarView("agw.files", "agw.ribbon.files");
  const fileAction = async (name: string, label: string) => {
    await untilHost(`Boolean(${treeItem(name)})`, name);
    await evalHost(
      `(${treeItem(name)}).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 150, clientY: 150 }))`,
    );
    await clickText(label, OPEN_CONTEXT_MENU);
    await untilHost(`!${OPEN_CONTEXT_MENU}`, "the Files menu to close");
  };
  await fileAction("module-alpha", "Paste");
  await untilFileText(join(repository, "menu-draft.txt"), "draft\n", "Changes to Files paste");
  await fileAction("menu-draft.txt", "Copy");
  await showSidebarView(
    `${EXTENSION_IDS.bareRepository}:explorer`,
    `${EXTENSION_IDS.bareRepository}:repositories`,
  );
  sidebar = await untilFrame(EXTENSION_IDS.bareRepository, "sidebarView");
  await clickInFrame(sidebar, changesTab);
  await chooseChange("src/nested/menu-draft.txt", "Paste");
  await untilFileText(
    join(repository, "src/nested/menu-draft copy.txt"),
    "draft\n",
    "Files to Changes paste",
  );
  pass(
    "Changes menus copy directory paths, restore staged and deleted files, and share the primary Files clipboard",
  );
}

/**
 * 焦点返回宿主时 Ribbon 提示保持关闭。悬停打开提示后，侧栏 iframe 继续显示并随挂载区域调整尺寸。
 * The Ribbon tooltip stays closed when focus returns to the host. Hovering opens the tooltip over the live, resizing sidebar iframe.
 */
async function sidebarFocusAndLayout(): Promise<void> {
  await goToChat();
  const entry = `${EXTENSION_IDS.bareRepository}:repositories`;
  const item = `document.querySelector('.agw-ribbon [data-entry-id="${entry}"]')`;
  const slot = `document.querySelector('.agw-left-sidebar[data-view-id="${EXTENSION_IDS.bareRepository}:explorer"] .agw-extension-view-slot')`;
  const tooltip = `document.querySelector('[data-slot="tooltip-content"]')`;
  const tooltipOpen = `Boolean(${tooltip})`;
  if (await evalHost<boolean>(`Boolean(${slot})`)) {
    await clickHostElement(item);
    await untilHost(`!${slot}`, "the Bare Repository sidebar to close");
  }
  // 真实点击让 Ribbon 项获得焦点。A real click focuses the Ribbon item.
  await focusHostWindow();
  const point = await hostCenter(item);
  host().sendInputEvent({ type: "mouseMove", ...point });
  host().sendInputEvent({ type: "mouseDown", ...point, button: "left", clickCount: 1 });
  host().sendInputEvent({ type: "mouseUp", ...point, button: "left", clickCount: 1 });
  await untilHost(
    `Boolean(${slot}) && document.activeElement === ${item}`,
    "the focused Ribbon item",
  );
  const sidebar = await untilFrame(EXTENSION_IDS.bareRepository, "sidebarView");
  // 鼠标移到侧栏右侧的拖拽手柄上（宿主页面），提示只能由焦点打开。Move the pointer onto the resize handle right of
  // the sidebar (host page), so only focus could open the tooltip.
  const away = await evalHost<{ x: number; y: number }>(
    `(() => { const rect = document.querySelector('.agw-left-sidebar').getBoundingClientRect(); return { x: Math.round(rect.right + 2), y: Math.round(rect.top + rect.height / 2) }; })()`,
  );
  host().sendInputEvent({ type: "mouseMove", ...away });
  await untilHost(`!${tooltipOpen}`, "the hover tooltip to close");

  await sidebar.focus();
  await evalHost(`${item}.focus(); true`);
  await delay(600);
  assert.equal(await evalHost<boolean>(tooltipOpen), false);
  assert.equal(await evalHost<boolean>(`${slot}.classList.contains("is-snapshot")`), false);
  pass(
    "focus returning to the host page reaches the Ribbon item without opening its tooltip over the sidebar",
  );

  host().sendInputEvent({ type: "mouseMove", ...point });
  await until(
    async () =>
      (await sidebar.visible()) &&
      (await evalHost<boolean>(`${tooltipOpen} && !${snapshotLoaded(sidebar.frameId)}`)),
    "the hover tooltip above the sidebar iframe",
    undefined,
    () => overlayState(sidebar),
  );
  const ribbonTooltip = `document.getElementById(${item}?.getAttribute("aria-describedby") ?? "")`;
  // Tooltip 完成定位前已经有尺寸。等待动画结束并确认坐标能命中提示框。
  // Tooltip content has bounds before positioning completes. Wait for the animation and a hit-tested point.
  const tooltipPoint = await until(
    async () => {
      if (!(await sidebar.visible())) return null;
      return evalHost<{ x: number; y: number } | null>(`(() => {
        const content = ${ribbonTooltip};
        if (!content?.matches('[data-slot="tooltip-content"]:not([data-state="closed"])')) return null;
        if (content.getAnimations().some((animation) => animation.pending || animation.playState === "running")) return null;
        const rect = content.getBoundingClientRect();
        const x = Math.round(rect.left + rect.width / 2);
        const y = Math.round(rect.top + rect.height / 2);
        return content.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
      })()`);
    },
    "the open Ribbon tooltip to be ready for pointer input",
    undefined,
    () => overlayState(sidebar),
  );
  host().sendInputEvent({ type: "mouseMove", ...tooltipPoint });
  await until(
    () => evalHost<boolean>(`${ribbonTooltip}?.matches(":hover")`),
    "the hovered Ribbon tooltip",
    undefined,
    () => overlayState(sidebar),
  );
  host().sendInputEvent({ type: "mouseMove", ...point });
  await untilHost(`${item}.matches(":hover") && ${tooltipOpen}`, "the hovered Ribbon item");
  const sizes = () =>
    evalHost<{ slot: { width: number; height: number }; image: { width: number; height: number } }>(
      `(() => {
        const area = ${slot};
        const box = (element) => {
          const rect = element.getBoundingClientRect();
          return { width: Math.round(rect.width), height: Math.round(rect.height) };
        };
        return { slot: box(area), image: box(document.querySelector('[data-extension-iframe="${sidebar.frameId}"]')) };
      })()`,
    );
  const captured = await sizes();
  assert.deepEqual(captured.image, captured.slot);
  const window = hooks.mainWindow()!;
  const restoreSize = shortenWindow(window, 80);
  try {
    await until(
      async () => {
        const current = await sizes();
        return (
          current.slot.height < captured.slot.height &&
          isDeepStrictEqual(current.image, current.slot)
        );
      },
      "the sidebar to get shorter",
      undefined,
      async () =>
        JSON.stringify({ before: captured, after: await sizes(), window: window.getSize() }),
    );
  } finally {
    restoreSize();
  }
  host().sendInputEvent({ type: "mouseMove", ...away });
  await until(
    async () =>
      (await sidebar.visible()) &&
      (await evalHost<boolean>(
        `!${tooltipOpen} && ${slot}?.classList.contains("is-snapshot") === false`,
      )),
    "the live sidebar",
    undefined,
    () => overlayState(sidebar),
  );
  pass("the sidebar iframe follows its slot while the workbench draws a tooltip above it");
  await showSidebarView("agw.conversations", "agw.ribbon.conversations");
}

type SettingsFile = {
  extensions: Record<string, { enabled: boolean; grantedPermissions: string[] }>;
  removedBundledExtensions: string[];
};

/**
 * Extensions 页面中内置 extension 卡片的 SVG 图标作为 mask 显示，用卡片标题的文字颜色填充。
 * The bundled extension cards on the Extensions page draw their SVG icons as masks filled with the card title color.
 */
async function assertBundledIconsUseTextColor(): Promise<void> {
  for (const id of [EXTENSION_IDS.markdown, EXTENSION_IDS.imageViewer]) {
    await untilHost(
      `Boolean(document.querySelector('[data-extension-id="${id}"] .bg-current'))`,
      `the ${id} card icon`,
    );
    const icon = await evalHost<{ images: number; mask: string; fill: string; text: string }>(
      `(() => {
        const card = document.querySelector('[data-extension-id="${id}"]');
        const style = getComputedStyle(card.querySelector(".bg-current"));
        return {
          images: card.querySelectorAll("img").length,
          mask: style.maskImage,
          fill: style.backgroundColor,
          text: getComputedStyle(card.querySelector("h2")).color,
        };
      })()`,
    );
    assert.equal(icon.images, 0, id);
    assert.ok(icon.mask.startsWith('url("data:image/svg+xml;base64,'), `${id}: ${icon.mask}`);
    assert.equal(icon.fill, icon.text, id);
  }
}

async function bundledDefaults(): Promise<void> {
  await goToExtensions();
  await untilStatus(EXTENSION_IDS.markdown, "Active");
  assert.deepEqual(
    (await runtime().listExtensions())
      .filter((item) => item.source === "bundled")
      .map((item) => item.id)
      .sort(),
    [
      EXTENSION_IDS.bareRepository,
      EXTENSION_IDS.markdown,
      EXTENSION_IDS.imageViewer,
      EXTENSION_IDS.softTheme,
      EXTENSION_IDS.mountainPaperTheme,
    ].sort(),
  );
  await untilStatus(EXTENSION_IDS.imageViewer, "Active");
  await untilStatus(EXTENSION_IDS.bareRepository, "Active");
  assert.deepEqual(
    await evalHost<(string | null)[]>(
      `[...document.querySelectorAll('[data-extension-id="${EXTENSION_IDS.bareRepository}"]')].map((card) => card.querySelector("h2")?.textContent ?? null)`,
    ),
    ["Git"],
  );
  await assertBundledIconsUseTextColor();
  assert.equal(await evalHost<boolean>(`Boolean(${OPEN_DIALOG})`), false);
  const settings = await readJson<SettingsFile>(join(config.userData, "settings.json"));
  assert.equal(settings.extensions[EXTENSION_IDS.markdown].enabled, true);
  assert.deepEqual([...settings.extensions[EXTENSION_IDS.markdown].grantedPermissions].sort(), [
    "chat.composer",
    "fs.cloud.read",
    "fs.cloud.write",
  ]);
  assert.equal(settings.extensions[EXTENSION_IDS.excalidraw], undefined);
  assert.equal(settings.extensions[EXTENSION_IDS.warmMinimalismTheme], undefined);
  assert.equal(settings.extensions[EXTENSION_IDS.svalbardFjordTheme], undefined);
  assert.equal(settings.extensions[EXTENSION_IDS.turrellHaloTheme], undefined);
  assert.equal(settings.extensions[EXTENSION_IDS.urushiMakieTheme], undefined);
  assert.equal(settings.extensions[EXTENSION_IDS.imageViewer].enabled, true);
  assert.deepEqual(settings.extensions[EXTENSION_IDS.imageViewer].grantedPermissions, [
    "fs.cloud.read",
  ]);
  assert.deepEqual(settings.removedBundledExtensions, []);
  // 用户安装的包在 extensions/packages，数据在 extensions/data。Installed packages and data live side by side.
  assert.equal(
    existsSync(
      join(config.userData, "extensions", "packages", EXTENSION_IDS.sample, "manifest.json"),
    ),
    true,
  );
  assert.equal(existsSync(storage(EXTENSION_IDS.markdown)), true);
  assert.equal(existsSync(join(config.userData, "extension-data")), false);
  await goToChat();
  pass(
    "bundled extensions are active on first launch with their permissions approved, with data in extensions/data, and their cards draw the SVG icons in the text color",
  );
}

async function installOptionalExtensions(): Promise<void> {
  runtime().marketplace = new ExtensionMarketplace(config.testServiceUrl + "/");
  await goToExtensions();
  for (const [id, name] of [
    [EXTENSION_IDS.excalidraw, "Excalidraw"],
    [EXTENSION_IDS.warmMinimalismTheme, "Warm Minimalism Theme"],
    [EXTENSION_IDS.svalbardFjordTheme, "极昼冰川"],
    [EXTENSION_IDS.turrellHaloTheme, "浮光掠影"],
    [EXTENSION_IDS.urushiMakieTheme, "漆器莳绘"],
  ]) {
    await clickText("Marketplace");
    const button = `[data-marketplace-id="${id}"] button:not(:disabled)`;
    await untilHost(`Boolean(document.querySelector('${button}'))`, name);
    assert.ok(
      await evalHost<boolean>(
        `[...document.querySelectorAll('[data-marketplace-id]')].some(row => row.textContent.includes('Linear') && row.querySelector('button')?.textContent.includes('Download ZIP'))`,
      ),
    );
    await clickHost(button);
    await expectConfirmation("install", [`Install ${name}?`], `the ${name} install approval`);
    await answerConfirmation("Install");
    await untilStatus(id, "Disabled");
    await enable(id, name);
    await untilStatus(id, "Active");
    assert.equal((await runtime().listExtensions()).find((item) => item.id === id)?.source, "user");
  }
  await goToChat();
  pass(
    "Marketplace installs optional Desktop packages with approval and offers Server ZIP downloads",
  );
}

async function enableSample(): Promise<void> {
  const dialogText = await enable(EXTENSION_IDS.sample, "Sample");
  for (const permission of [
    "context.user",
    "context.project",
    "context.agent",
    "fs.cloud.read",
    "fs.cloud.write",
    "execution",
    "a2a",
    "chat.composer",
    "chat.observe",
    "clipboard.read",
    "clipboard.write",
  ]) {
    assert.ok(dialogText.includes(permission), `approval lists ${permission}`);
  }
  assert.ok(
    dialogText.includes(new URL(config.testServiceUrl).host),
    "approval lists the host permission",
  );
  await untilStatus(EXTENSION_IDS.sample, "Active");
  const settings = await readJson<{
    extensions: Record<string, { enabled: boolean; grantedPermissions: string[] }>;
  }>(join(config.userData, "settings.json"));
  assert.equal(settings.extensions[EXTENSION_IDS.sample].enabled, true);
  assert.equal(settings.extensions[EXTENSION_IDS.sample].grantedPermissions.length, 11);
  await goToChat();
  await untilHost(
    `Boolean(document.querySelector('.agw-ribbon [data-entry-id="${EXTENSION_IDS.sample}:open"]'))`,
    "sample Ribbon items",
  );
  pass("enabling sample asks for approval, records it, and adds its Ribbon items");
}

async function processIsolation(): Promise<void> {
  await enable(EXTENSION_IDS.reactTs, "React TS");
  await untilStatus(EXTENSION_IDS.reactTs, "Active");
  await goToChat();
  await clickHost(`.agw-ribbon [data-entry-id="${EXTENSION_IDS.sample}:open"]`);
  await clickHost(`.agw-ribbon [data-entry-id="${EXTENSION_IDS.sample}:list"]`);
  const background = await untilFrame(EXTENSION_IDS.sample, "background");
  const main = await untilFrame(EXTENSION_IDS.sample, "mainView");
  const sidebar = await untilFrame(EXTENSION_IDS.sample, "sidebarView");
  await openMainView(`${EXTENSION_IDS.reactTs}:app`);
  const react = await untilFrame(EXTENSION_IDS.reactTs, "mainView");
  const hostPid = host().getOSProcessId();
  for (const frame of [background, main, sidebar, react]) {
    assert.notEqual(frame.view.webContents.getOSProcessId(), hostPid);
  }
  const storagePath = (id: string) =>
    session.fromPartition(extensionPartition(id)).getStoragePath();
  for (const frame of [background, main, sidebar]) {
    assert.notEqual(
      frame.view.webContents.getOSProcessId(),
      react.view.webContents.getOSProcessId(),
    );
    assert.equal(
      frame.view.webContents.session.getStoragePath(),
      storagePath(EXTENSION_IDS.sample),
    );
  }
  assert.equal(react.view.webContents.session.getStoragePath(), storagePath(EXTENSION_IDS.reactTs));
  await openMainView(`${EXTENSION_IDS.sample}:app`);
  pass("extension frames run in their own processes and partitions");
}

function extensionHostPid(): number | undefined {
  return app
    .getAppMetrics()
    .find(
      (metric) =>
        metric.type === "Utility" &&
        (metric.name === "Agw Extension Host" || metric.serviceName === "Agw Extension Host"),
    )?.pid;
}

async function utilityRecovery(): Promise<void> {
  const pid = await until(extensionHostPid, "the Extension Host utility process");
  const background = await untilFrame(EXTENSION_IDS.sample, "background");
  const workbench = host();
  const workbenchPid = workbench.getOSProcessId();
  assert.notEqual(pid, workbenchPid);
  assert.notEqual(pid, process.pid);
  assert.notEqual(pid, background.view.webContents.getOSProcessId());
  await evalHost("window.__extensionHostRecoveryProbe = true");

  process.kill(pid);
  await until(
    async () => {
      const currentPid = extensionHostPid();
      const frame = frameOf(EXTENSION_IDS.sample, "background");
      return currentPid && currentPid !== pid && frame && frame.frameId !== background.frameId
        ? frame
        : null;
    },
    "a new Extension Host and sample background",
    30_000,
  );
  const restarted = await untilFrame(EXTENSION_IDS.sample, "background");
  assert.equal(await api(restarted, "return api.manifest.name"), "Sample");
  assert.equal(host(), workbench);
  assert.equal(workbench.getOSProcessId(), workbenchPid);
  assert.equal(await evalHost("window.__extensionHostRecoveryProbe"), true);
  pass("the Extension Host restarts and reactivates extensions while the workbench stays open");
}

async function slotBounds(frameId: string) {
  return evalHost<{ x: number; y: number; width: number; height: number }>(`(() => {
    const rect = document.querySelector('[data-frame-id="${frameId}"]').getBoundingClientRect();
    return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
  })()`);
}

async function assertBoundsMatch(
  frame: ReturnType<typeof frameOf> & object,
  label: string,
): Promise<void> {
  await until(async () => {
    const slot = await slotBounds(frame.frameId);
    const zoom = host().getZoomFactor();
    const bounds = await frame.bounds();
    return (
      Math.abs(bounds.x - slot.x * zoom) <= 1 &&
      Math.abs(bounds.y - slot.y * zoom) <= 1 &&
      Math.abs(bounds.width - slot.width * zoom) <= 1 &&
      Math.abs(bounds.height - slot.height * zoom) <= 1
    );
  }, `bounds to follow the slot (${label})`);
}

async function viewsAndLayout(): Promise<void> {
  await goToChat();
  const main = await untilFrame(EXTENSION_IDS.sample, "mainView");
  const sidebar = await untilFrame(EXTENSION_IDS.sample, "sidebarView");
  // 视图只有占位组件，没有宿主标题条；标签页提示标明 extension。A view holds only its slot, with no host title bar;
  // the tab tooltip names the extension.
  assert.deepEqual(
    await evalHost<string[]>(
      `[...document.querySelector('[data-extension-view="${EXTENSION_IDS.sample}:app"]').children].map((child) => child.className)`,
    ),
    ["agw-extension-view-slot"],
  );
  assert.equal(
    await evalHost<boolean>(
      `[...document.querySelectorAll(".agw-workspace-tab")].some((tab) => tab.title.endsWith(" · Sample"))`,
    ),
    true,
  );
  await assertBoundsMatch(main, "initial main view");
  await assertBoundsMatch(sidebar, "initial sidebar view");

  const window = hooks.mainWindow()!;
  const [width, height] = window.getSize();
  window.setSize(width - 120, height - 80);
  await assertBoundsMatch(main, "after resizing the window");
  window.setSize(width, height);
  host().setZoomFactor(1.25);
  await assertBoundsMatch(main, "after zooming the host");
  host().setZoomFactor(1);
  await assertBoundsMatch(sidebar, "after restoring the host zoom");
  const sidebarWidth = (await slotBounds(sidebar.frameId)).width;
  const resizeHandle = await hostCenter(
    `document.querySelector('[data-testid="split-resize-handle"]')`,
  );
  host().focus();
  drag(host(), resizeHandle, { x: resizeHandle.x + 60, y: resizeHandle.y });
  await until(
    async () => Math.abs((await slotBounds(sidebar.frameId)).width - sidebarWidth - 60) <= 1,
    "the sidebar to widen by 60 pixels",
    undefined,
    () => overlayState(sidebar),
  );
  await assertBoundsMatch(main, "after dragging the sidebar");
  await assertBoundsMatch(sidebar, "after dragging the sidebar");
  await until(
    () => main.view.getVisible(),
    "the live main view after resizing the sidebar",
    undefined,
    () => overlayState(main),
  );

  const instance = await evalFrame<string>(main, "window.instance");
  assert.equal(
    await errorCode(main, 'await api.workspace.openMainView("agw.chat");'),
    "ERR_UNSUPPORTED_OPERATION",
  );
  await showChatTab();
  await until(() => !main.view.getVisible(), "the retained view to hide");
  assert.equal(frameOf(EXTENSION_IDS.sample, "mainView")?.frameId, main.frameId);
  await clickHost(`.agw-ribbon [data-entry-id="${EXTENSION_IDS.sample}:open"]`);
  await until(() => main.view.getVisible(), "the retained view to show");
  assert.equal(await evalFrame<string>(main, "window.instance"), instance);
  pass("views follow their slots and retained main views keep their page state");

  await focusHostWindow();
  await main.focus();
  await until(() => main.focused(), "the native view to have focus before the toast");
  await evalFrame(
    main,
    `document.body.style.height = "200vh";
     window.__toastClick = false;
     document.addEventListener("click", () => window.__toastClick = true, { once: true });
     true`,
  );
  await api(main, `api.ui.notify({ type: "success", message: "Rule saved" });`);
  const toast = `document.querySelector('[data-sonner-toast][data-mounted="true"][data-visible="true"][data-removed="false"]')`;
  await untilHost(
    `${toast}?.textContent.includes("Rule saved") && ${toast}.getAnimations().length === 0`,
    "the toast to finish appearing",
  );
  assert.equal(main.view.getVisible(), true, await overlayState(main));
  assert.equal(await main.focused(), true);
  assert.equal(await evalHost<boolean>(snapshotLoaded(main.frameId)), false);
  const point = { x: 80, y: 40 };
  await clickFrameAt(main, point);
  await main.mouse({ type: "mouseWheel", ...point, deltaX: 0, deltaY: -200 });
  await until(
    () => evalFrame<boolean>(main, "window.__toastClick && window.scrollY > 0"),
    "clicking and scrolling in the view while the toast is visible",
    2_000,
  );
  await evalFrame(main, 'document.body.style.removeProperty("height"); true');
  const bounds = await evalHost<Electron.Rectangle>(`${toast}.getBoundingClientRect().toJSON()`);
  assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= (await slotBounds(main.frameId)).y);
  await clickHost("[data-sonner-toast] [data-close-button]");
  await untilHost(`!document.querySelector('[data-sonner-toast]')`, "the toast to close");
  assert.equal(main.view.getVisible(), true);
  pass("toasts keep the native view focused, clickable and scrollable");
}

/**
 * Events 视图铺满 Main Workspace，Sources 列表滚动时翻页栏保持可见。
 * The Events view fills the Main Workspace and keeps pagination visible while its Sources list scrolls.
 */
async function eventsViewLayout(): Promise<void> {
  type SourceVersion = { id: string; version: number | string };
  const sourceListPath = "/api/events/sources/list";
  const { total: initialSourceCount } = await hostApi<{ total: number }>(sourceListPath);
  const sources: SourceVersion[] = [];
  for (let index = 1; index <= 30; index += 1) {
    sources.push(
      await hostSend<SourceVersion>("POST", "/api/events/sources/create", {
        name: `webhook.layout-source-${index}`,
        kind: 1,
        config: { eventTypes: ["layout.source.received"] },
        enabled: true,
      }),
    );
  }
  const firstPage = await hostApi<{ items: { name: string }[]; total: number }>(sourceListPath);
  assert.equal(firstPage.total, initialSourceCount + sources.length);
  const layoutSourcesOnFirstPage = firstPage.items.filter(({ name }) =>
    name.startsWith("webhook.layout-source-"),
  ).length;
  const main = await untilFrame(EXTENSION_IDS.sample, "mainView");
  await clickHost('.agw-ribbon [data-entry-id="agw.ribbon.events"]');
  const page = `document.querySelector('.agw-main-workspace[data-view-id="agw.events"] .agw-events-page')`;
  await untilHost(`Boolean(${page})`, "the Events view");
  // Radix Tabs 在 mousedown 时切换。Radix Tabs switch on mousedown.
  await evalHost(`(() => {
    const tab = [...document.querySelectorAll('.agw-main-workspace [role="tab"]')].find((item) => item.textContent === "Sources");
    tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    return true;
  })()`);
  const pagination = `document.querySelector('.agw-main-workspace [aria-label="Rows per page"]')`;
  await untilHost(
    `document.querySelectorAll('.agw-main-workspace button[aria-label^="Delete webhook.layout-source-"]').length === ${layoutSourcesOnFirstPage}`,
    "the first page of Layout sources",
  );
  const workspaceText = await evalHost<string>(
    `document.querySelector(".agw-main-workspace").textContent`,
  );
  assert.ok(workspaceText.includes(`Showing 1–20 of ${firstPage.total}`));
  assert.equal(await evalHost<boolean>(`Boolean(${pagination})`), true);

  const initialZoom = host().getZoomFactor();
  const initialWidth = await evalHost<number>("window.innerWidth");
  const wideZoom = Math.min(0.75, initialZoom * (initialWidth / 1840));
  try {
    host().setZoomFactor(wideZoom);
    await untilHost("window.innerWidth > 1800", "the zoomed-out host");
    const widths = await evalHost<{
      main: number;
      scroller: number;
      client: number;
      page: number;
    }>(`(() => {
      const page = ${page};
      const scroller = page.parentElement;
      return {
        main: document.querySelector(".agw-main-workspace").getBoundingClientRect().width,
        scroller: scroller.getBoundingClientRect().width,
        client: scroller.clientWidth,
        page: page.getBoundingClientRect().width,
      };
    })()`);
    assert.ok(
      widths.main > 1300,
      `the zoomed-out Main Workspace is wider than 1300: ${widths.main}`,
    );
    assert.ok(Math.abs(widths.scroller - widths.main) <= 1, JSON.stringify(widths));
    assert.ok(Math.abs(widths.page - widths.client) <= 1, JSON.stringify(widths));
  } finally {
    host().setZoomFactor(initialZoom);
  }
  await untilHost(`window.innerWidth === ${initialWidth}`, "the host at its original zoom");

  const position = () =>
    evalHost<{
      paginationTop: number;
      paginationVisible: boolean;
      scrollTop: number;
      scrollHeight: number;
      clientHeight: number;
      point: { x: number; y: number };
    }>(`(() => {
      const scroller = (${page}).querySelector('.agw-event-panel[aria-label="Sources"] .agw-event-list');
      const area = scroller.getBoundingClientRect();
      const bounds = (${page}).getBoundingClientRect();
      const button = (${pagination}).getBoundingClientRect();
      return {
        paginationTop: button.top,
        paginationVisible: button.top >= area.bottom && button.bottom <= bounds.bottom,
        scrollTop: scroller.scrollTop,
        scrollHeight: scroller.scrollHeight,
        clientHeight: scroller.clientHeight,
        point: { x: Math.round(area.left + area.width / 2), y: Math.round(area.top + area.height / 2) },
      };
    })()`);
  const start = await position();
  assert.ok(start.scrollHeight > start.clientHeight, JSON.stringify(start));
  assert.equal(start.paginationVisible, true);
  host().sendInputEvent({ type: "mouseMove", ...start.point });
  await until(async () => {
    host().sendInputEvent({ type: "mouseWheel", ...start.point, deltaX: 0, deltaY: -600 });
    return (await position()).scrollTop > start.scrollTop;
  }, "the wheel to scroll the Sources list");
  const end = await position();
  assert.equal(end.paginationVisible, true);
  assert.equal(end.paginationTop, start.paginationTop);

  for (const source of sources) {
    await hostSend("POST", "/api/events/sources/delete", {
      id: source.id,
      version: source.version,
    });
  }
  await clickHost(`.agw-ribbon [data-entry-id="${EXTENSION_IDS.sample}:open"]`);
  await until(() => main.view.getVisible(), "the sample main view to show");
  pass("the Events view fills the Main Workspace and keeps pagination visible while scrolling");
}

async function hostOverlays(): Promise<void> {
  await goToChat();
  const main = await untilFrame(EXTENSION_IDS.sample, "mainView");
  const sidebar = await untilFrame(EXTENSION_IDS.sample, "sidebarView");
  await until(() => main.view.getVisible(), "the main view");

  await openMenu("button.agw-task-button");
  await until(() => !main.view.getVisible(), "the main view to be replaced by a snapshot");
  // view 在截图加载并画出之后才隐藏。The view hides only after the snapshot loaded and was painted.
  assert.equal(
    await evalHost<boolean>(snapshotLoaded(main.frameId)),
    true,
    await overlayState(main),
  );
  await untilHost(
    `Boolean(document.querySelector('[data-slot="dropdown-menu-content"]'))`,
    "the menu",
  );
  await pressEscape();
  await until(() => main.view.getVisible(), "the main view to come back");
  await untilHost(
    `!document.querySelector('[data-frame-id="${main.frameId}"] img')`,
    "the snapshot to go away",
  );

  // 对话设置对话框位于对话列表的标题中。The chat settings dialog sits in the conversation list header.
  assert.equal(sidebar.view.getVisible(), true);
  await clickHost('.agw-ribbon [data-entry-id="agw.ribbon.conversations"]');
  await until(() => !sidebar.view.getVisible(), "the sample sidebar to hide");
  assert.ok(runtime().registry.get(sidebar.frameId));
  await clickHost('button[aria-label="Open chat settings"]');
  await untilHost(
    `Boolean(document.querySelector('[data-slot="dialog-content"]'))`,
    "the chat settings dialog",
  );
  await until(() => !main.view.getVisible(), "the modal dialog to cover the main view");
  await untilHost(
    `Boolean(document.querySelector('[data-frame-id="${main.frameId}"] img'))`,
    "the main view snapshot",
  );
  await pressEscape();
  await until(() => main.view.getVisible(), "the main view after the dialog closes");
  const mainSnapshot = `[data-frame-id="${main.frameId}"] img`;
  await untilHost(`!document.querySelector('${mainSnapshot}')`, "the dialog snapshot to go away");

  // 快速打开并关闭菜单 20 次。Open and close a menu 20 times quickly.
  await evalHost(`(async () => {
    const trigger = document.querySelector("button.agw-task-button");
    for (let index = 0; index < 20; index += 1) {
      trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
      await new Promise((resolve) => requestAnimationFrame(resolve));
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    }
    return true;
  })()`);
  await delay(1500);
  assert.equal(main.view.getVisible(), true, await overlayState(main));
  assert.equal(
    await evalHost<boolean>(
      `Boolean(document.querySelector('[data-frame-id="${main.frameId}"] img'))`,
    ),
    false,
  );
  await evalFrame(
    main,
    "window.__clicks = 0; document.addEventListener('mousedown', () => window.__clicks++); true",
  );
  const bounds = main.view.getBounds();
  main.view.webContents.sendInputEvent({
    type: "mouseDown",
    x: Math.round(bounds.width / 2),
    y: 40,
    button: "left",
    clickCount: 1,
  });
  main.view.webContents.sendInputEvent({
    type: "mouseUp",
    x: Math.round(bounds.width / 2),
    y: 40,
    button: "left",
    clickCount: 1,
  });
  await until(() => evalFrame<number>(main, "window.__clicks"), "the view to receive a click");

  const hostInstanceId = JSON.stringify(runtime().registry.hostInstanceId);
  const snapshots = await evalHost<{ frameId: string; snapshot: string | null }[]>(`(async () => {
    const obscured = window.agwDesktop.obscureExtensionFrames(${hostInstanceId}, ["${main.frameId}"]);
    window.agwDesktop.revealExtensionFrames(${hostInstanceId}, ["${main.frameId}"]);
    return obscured;
  })()`);
  assert.equal(snapshots[0].snapshot, null);
  await delay(300);
  assert.equal(main.view.getVisible(), true);
  pass("host overlays swap covered views for snapshots, and stale captures are discarded");
}

async function leaveChatRoute(): Promise<void> {
  await goToChat();
  const retained = frames().filter(
    (frame) => frame.kind === "mainView" || frame.kind === "sidebarView",
  );
  assert.ok(retained.length);
  await clickHost('a[aria-label="Settings"]');
  await untilHost("Boolean(document.querySelector('.agw-settings-nav'))", "Settings");
  assert.equal(
    await evalHost<string>(`location.pathname`),
    "/settings/appearance/",
    "the Settings button opens the Appearance page",
  );
  await until(
    async () =>
      (
        await Promise.all(
          frames().map(async (frame) => frame.kind === "background" || !(await frame.visible())),
        )
      ).every(Boolean),
    "extension views to be hidden",
  );
  await openSettingsPage("/extensions/");
  for (const frame of retained) assert.ok(runtime().registry.get(frame.frameId));
  await goToChat();
  pass("leaving the chat route hides extension views while Settings stays usable");
}

async function contextAndFiles(): Promise<void> {
  const sampleView = `${EXTENSION_IDS.sample}:app`;
  await clickHost(`.agw-ribbon [data-entry-id="${EXTENSION_IDS.sample}:open"]`);
  const sampleTab = await selectedWorkspaceTab(sampleView);
  const main = await untilFrame(EXTENSION_IDS.sample, "mainView");
  await openNewConversation();
  await selectHostTarget("Echo");
  type Context = {
    project: { id: string; name: string; directories: { uri: string }[] } | null;
    target: { type: string; id: string; name: string; description: string | null } | null;
    user: { id: string; isAdmin: boolean } | null;
    extension: { storageUri: string };
  };
  const readContext = () => api<Context>(main, "return api.context.get();");
  const context = await until(
    async () => {
      const value = await readContext();
      return value.project && value.target?.id === config.agentId && value.user ? value : null;
    },
    "the project, selected chat target and user in the context",
    20_000,
    async () => JSON.stringify(await readContext()),
  );
  const session = await hostApi<{ userId: string; isAdmin: boolean }>("/api/auth/session");
  const projects = await hostApi<{ id: string; name: string }[]>("/api/projects");
  const agents =
    await hostApi<{ id: string; name: string; description: string | null }[]>("/api/agents");
  assert.equal(context.project!.id, config.projectId);
  assert.equal(
    context.project!.name,
    projects.find((project) => project.id === config.projectId)?.name,
  );
  const agent = agents.find((item) => item.id === context.target!.id);
  assert.ok(agent, `the target ${context.target!.id} is a Host Agent`);
  assert.deepEqual(
    {
      type: context.target!.type,
      name: context.target!.name,
      description: context.target!.description,
    },
    { type: "agent", name: agent.name, description: agent.description ?? null },
  );
  assert.deepEqual(
    { id: context.user!.id, isAdmin: context.user!.isAdmin },
    { id: session.userId, isAdmin: session.isAdmin },
  );
  const targets = await api<Record<string, unknown>[]>(main, "return api.context.listTargets();");
  assert.ok(targets.some((target) => target.name === config.agentName));
  assert.ok(targets.every((target) => !("systemPrompt" in target)));
  pass("context matches the Host data and listTargets omits configuration");

  await activateWorkspaceTab(sampleTab, sampleView);
  const storageUri = context.extension.storageUri;
  assert.equal(
    await api<string>(
      main,
      `await api.fs.writeFile(${JSON.stringify(`${storageUri}/config.json`)}, '{"theme":"dark"}');
       return api.fs.readTextFile(${JSON.stringify(`${storageUri}/config.json`)});`,
    ),
    '{"theme":"dark"}',
  );
  // macOS FSEvents 可能在监听开始后才报告不久之前的写入：先等它过去，再以写入前的 changed 数量为基准。
  // macOS FSEvents may report a recent write after the watch starts: let it pass, then count changed events before writing.
  await delay(500);
  await api(
    main,
    `
    window.__changes = [];
    window.__watch = await api.fs.watch(${JSON.stringify(`${storageUri}/config.json`)}, {}, (event) => window.__changes.push(event));`,
  );
  await delay(300);
  const changedCount = "window.__changes.filter((event) => event.type === 'changed').length";
  const changedBefore = await evalFrame<number>(main, changedCount);
  await api(
    main,
    `await api.fs.writeFile(${JSON.stringify(`${storageUri}/config.json`)}, '{"theme":"light"}');`,
  );
  await until(
    () => evalFrame<boolean>(main, `${changedCount} > ${changedBefore}`),
    "a changed event after the write",
  );
  pass("the storage directory is readable, writable and watchable");

  const directory = context.project!.directories[0].uri;
  await api(
    main,
    `await api.fs.writeFile(${JSON.stringify(`${directory}ext/written.md`)}, "from extension");`,
  );
  assert.equal(
    await readFile(join(config.projectDirectory, "ext", "written.md"), "utf8"),
    "from extension",
  );
  assert.equal(
    await api<string>(
      main,
      `return api.fs.readTextFile(${JSON.stringify(`${directory}readme.md`)});`,
    ),
    "hello cloud\n",
  );
  assert.equal(
    await errorCode(main, `await api.fs.readFile(${JSON.stringify(`${directory}missing.md`)})`),
    "ENOENT",
  );

  await clickHost('.agw-ribbon [data-entry-id="agw.ribbon.files"]');
  await untilHost(
    `[...document.querySelectorAll('.agw-left-sidebar *')].some((item) => item.textContent === "readme.md")`,
    "the file tree",
  );
  await evalHost(`(() => {
    const node = [...document.querySelectorAll('.agw-left-sidebar *')].find((item) => item.textContent === "readme.md");
    const rect = node.getBoundingClientRect();
    node.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: rect.left + 5, clientY: rect.top + 5 }));
    return true;
  })()`);
  await clickText("Read with Sample · Sample", OPEN_CONTEXT_MENU);
  const explorerFile = join(storage(EXTENSION_IDS.sample), "explorer-read.json");
  const explorerRead = await until(
    async () => (existsSync(explorerFile) ? readJson<{ text: string }>(explorerFile) : null),
    "the explorer action to read the file",
  );
  assert.equal(explorerRead.text, "hello cloud\n");
  await clickHost('.agw-ribbon [data-entry-id="agw.ribbon.conversations"]');
  pass(
    "cloud files are readable and writable, and the explorer context menu reaches the extension",
  );
}

async function execution(): Promise<string> {
  const main = await untilFrame(EXTENSION_IDS.sample, "mainView");
  const result = await api<{ conversationId: string; text: string }>(
    main,
    `
    const session = await api.execution.createSession({ projectId: ${JSON.stringify(config.projectId)} });
    const finished = new Promise((resolve) => {
      const texts = [];
      session.onMessage((message) => {
        if (message.role === "assistant") {
          for (const content of message.contents ?? []) if (typeof content.content === "string") texts.push(content.content);
        }
        if (message.additionalProperties?.type === "agw-turn-finished") resolve(texts.join(""));
      });
    });
    await session.send({ target: { type: "agent", id: ${JSON.stringify(config.agentId)} }, text: "integration hello" });
    const text = await finished;
    await session.dispose();
    return { conversationId: session.conversationId, text };`,
  );
  assert.match(result.text, /Echo: integration hello/u);
  // 刷新后列表最上方是最新的对话。After the refresh the newest conversation is at the top of the list.
  await untilHost(`${CONVERSATION_ITEMS}.length > 0`, "the conversation in the list");
  await evalHost(`${CONVERSATION_ITEMS}[0].click(); true`);
  await waitForConversation(result.conversationId);
  const conversationTabId = await selectedWorkspaceTab("agw.chat");
  await untilHost(
    `document.querySelector('${ACTIVE_WORKSPACE}')?.textContent.includes("Echo: integration hello")`,
    "the conversation in the chat view",
  );
  const codes = await api<string[]>(
    main,
    `
    const sessions = [];
    for (let index = 0; index < 4; index += 1) sessions.push(await api.execution.createSession({ projectId: ${JSON.stringify(config.projectId)} }));
    let fifth = "ok";
    try { await api.execution.createSession({ projectId: ${JSON.stringify(config.projectId)} }); } catch (error) { fifth = error.code; }
    for (const session of sessions) await session.dispose();
    return [fifth];`,
  );
  assert.deepEqual(codes, ["ERR_TOO_MANY_SESSIONS"]);
  pass(
    "extensions run Agents, the conversation appears in the list and chat, and sessions are limited to four",
  );
  return conversationTabId;
}

async function a2aAndHttp(): Promise<void> {
  await openMainView(`${EXTENSION_IDS.sample}:app`);
  const main = await untilFrame(EXTENSION_IDS.sample, "mainView");
  const agents = await api<{ name: string }[]>(main, "return api.a2a.listAgents();");
  assert.ok(agents.some((agent) => agent.name === config.agentName));
  const reply = await api<{ task?: { status: { state: string } } }>(
    main,
    `return api.a2a.request(${JSON.stringify(config.agentName)}, {
    method: "SendMessage",
    params: { message: { role: "ROLE_USER", messageId: crypto.randomUUID(), parts: [{ text: "a2a hello" }] } },
  });`,
  );
  // Server 当前的 SendMessage 结果不含 Agent 输出，因此检查任务完成且回显 Agent 收到了这条消息。
  // The Server's SendMessage result currently omits the Agent output, so check the task completed and the echo Agent got the message.
  assert.equal(reply.task?.status.state, "TASK_STATE_COMPLETED", JSON.stringify(reply));
  assert.ok((await serviceState()).echoInputs.includes("a2a hello"));
  pass("A2A lists the Agent and SendMessage runs it");

  const ok = await api<string>(
    main,
    `const response = await api.http.request({ url: ${JSON.stringify(`${config.testServiceUrl}/ok`)} }); return response.text();`,
  );
  assert.equal(ok, "ok");
  assert.equal(
    await errorCode(
      main,
      `await api.http.request({ url: ${JSON.stringify(`${config.testServiceUrl}/redirect-out`)} })`,
    ),
    "ERR_HOST_NOT_PERMITTED",
  );
  pass("http.request reaches the declared service and refuses redirects to undeclared hosts");
}

async function chatContributions(conversationTabId: string): Promise<void> {
  await activateWorkspaceTab(conversationTabId, "agw.chat");
  await openMenu(`${ACTIVE_WORKSPACE} button[aria-label="Add"]`);
  await clickText("Insert greeting · Sample", OPEN_MENU);
  await untilHost(
    `[...document.querySelectorAll('${ACTIVE_WORKSPACE} textarea')].some((area) => area.value.includes("Hello from sample"))`,
    "the inserted greeting",
  );
  pass("the composer + menu runs the extension command that inserts text");

  await untilHost(`!${OPEN_MENU}`, "the composer menu to close");
  await openMenu(`${ACTIVE_WORKSPACE} .agw-msg-actions button[aria-label="More message actions"]`);
  await clickText("Open in Sample · Sample", OPEN_MENU);
  const main = await untilFrame(EXTENSION_IDS.sample, "mainView");
  const received = await until(
    () =>
      evalFrame<string | null>(
        main,
        "(window.lastShowParams ?? window.lastParams)?.message?.text || null",
      ),
    "the main view to receive the message",
  );
  // 打开的对话中第一条消息是 execution 步骤发送的文本。The first message of the open conversation is the text sent earlier.
  assert.equal(received, "integration hello");
  pass("message actions open the extension view with the message");
}

type MouseAction = "move" | "down" | "drag" | "up";
type NativeMouse = (
  type: "position" | MouseAction,
  x: number,
  y: number,
) => Promise<{ x: number; y: number }>;

async function withNativeMouse(run: (input: NativeMouse) => Promise<void>): Promise<void> {
  const driver = spawn(join(__dirname, "native-mouse"), [], { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(driver, "close");
  const responses = createInterface({ input: driver.stdout })[Symbol.asyncIterator]();
  const input: NativeMouse = async (type, x, y) => {
    driver.stdin.write(`${JSON.stringify({ type, x, y })}\n`);
    const response = await responses.next();
    assert.ok(!response.done, "The native mouse driver terminated.");
    return JSON.parse(response.value) as { x: number; y: number };
  };
  const cursor = await input("position", 0, 0);
  try {
    await run(input);
  } finally {
    await input("up", cursor.x, cursor.y);
    await input("move", cursor.x, cursor.y);
    driver.stdin.end();
    const [exitCode] = await closed;
    assert.equal(exitCode, 0);
  }
}

async function checkFloatingChat(): Promise<void> {
  if (process.platform === "darwin") await withNativeMouse(floatingChat);
  else await floatingChat();
}

async function floatingChat(nativeMouse?: NativeMouse): Promise<void> {
  const chatButton = 'button[aria-label="Open chat"]';
  const chatPanel = '[data-slot="floating-chat-panel"]';
  type ButtonBounds = {
    left: number;
    top: number;
    width: number;
    height: number;
    viewportWidth: number;
    viewportHeight: number;
  };
  const electronMouseEvents = {
    move: { type: "mouseMove" },
    down: { type: "mouseDown", button: "left", clickCount: 1, modifiers: ["leftbuttondown"] },
    drag: { type: "mouseMove", modifiers: ["leftbuttondown"] },
    up: { type: "mouseUp", button: "left", clickCount: 1 },
  } satisfies Record<MouseAction, Omit<Electron.MouseInputEvent, "x" | "y">>;
  const mouse = async (
    view: WebContentsView,
    action: MouseAction,
    point: { x: number; y: number },
  ): Promise<void> => {
    const parent = hooks.mainWindow()!.getContentBounds();
    const bounds = view.getBounds();
    const globalX = parent.x + bounds.x + point.x;
    const globalY = parent.y + bounds.y + point.y;
    if (nativeMouse) {
      // AppKit 改变拖动层尺寸时会读取系统按键状态。AppKit reads the system mouse button state when the drag layer resizes.
      await nativeMouse(action, globalX, globalY);
      return;
    }
    view.webContents.sendInputEvent({ ...electronMouseEvents[action], ...point, globalX, globalY });
  };
  const describeButton = async (view: WebContentsView): Promise<string> =>
    JSON.stringify({
      windowFocused: hooks.mainWindow()!.isFocused(),
      visible: view.getVisible(),
      bounds: view.getBounds(),
      document: await view.webContents.executeJavaScript(
        `({
          focused: document.hasFocus(),
          visibility: document.visibilityState,
          button: document.querySelector(${JSON.stringify(chatButton)})?.getBoundingClientRect().toJSON(),
          gesture: window.chatGestureTrace,
        })`,
      ),
    });
  const focusButton = async (view: WebContentsView): Promise<void> => {
    const window = hooks.mainWindow()!;
    app.focus({ steal: true });
    window.focus();
    view.webContents.focus();
    await until(
      async () =>
        window.isFocused() &&
        view.getVisible() &&
        (await view.webContents.executeJavaScript(
          `document.visibilityState === "visible" && document.hasFocus()`,
        )),
      "the native Chat button to be visible and focused",
      undefined,
      () => describeButton(view),
    );
    await view.webContents.executeJavaScript(`(async () => {
      if (!window.chatGestureTrace) {
        const record = (entry) => {
          if (window.chatGestureTrace.length < 16) {
            window.chatGestureTrace.push({ at: Date.now(), ...entry });
          }
        };
        for (const type of ["pointerdown", "pointercancel", "lostpointercapture", "pointerup", "click"]) {
          document.addEventListener(type, (event) => record({
            type,
            x: event.clientX,
            y: event.clientY,
            buttons: event.buttons,
            hit: event.composedPath().includes(document.querySelector(${JSON.stringify(chatButton)})),
          }), true);
        }
        window.addEventListener("blur", () => record({ type: "documentBlur" }));
        window.agwFloatingChatButton.onState(({ dragging }) => {
          if (dragging === window.lastChatDragging) return;
          window.lastChatDragging = dragging;
          record({ type: "dragState", dragging });
        });
      }
      window.chatGestureTrace = [];
      window.lastChatDragging = (await window.agwFloatingChatButton.getState()).dragging;
    })()`);
  };
  const clickWithMouse = async (
    view: WebContentsView,
    point: { x: number; y: number },
  ): Promise<void> => {
    await focusButton(view);
    const before = view.getBounds();
    const release = { x: before.x + point.x, y: before.y + point.y };
    await mouse(view, "move", point);
    await mouse(view, "down", point);
    await until(
      async () => {
        const { width, height } = view.getBounds();
        const [windowWidth, windowHeight] = hooks.mainWindow()!.getContentSize();
        return (
          width === windowWidth &&
          height === windowHeight &&
          (await view.webContents.executeJavaScript(
            `innerWidth === ${width} && innerHeight === ${height} && Boolean(document.elementFromPoint(${release.x}, ${release.y})?.closest(${JSON.stringify(chatButton)}))`,
          ))
        );
      },
      "the Chat click layer",
      undefined,
      () => describeButton(view),
    );
    await mouse(view, "up", release);
  };
  const nativeButton = (): WebContentsView | undefined =>
    hooks
      .mainWindow()
      ?.contentView.children.find(
        (view): view is WebContentsView =>
          view instanceof WebContentsView &&
          view.webContents.getURL().startsWith("agw-floating-chat://app/"),
      );
  const dragWithMouse = async (
    view: WebContentsView,
    start: { x: number; y: number },
    end: { x: number; y: number },
  ): Promise<void> => {
    await focusButton(view);
    const origin = view.getBounds();
    const localStart = { x: start.x - origin.x, y: start.y - origin.y };
    await mouse(view, "move", localStart);
    await mouse(view, "down", localStart);
    await until(
      () => {
        const [width, height] = hooks.mainWindow()!.getContentSize();
        const bounds = view.getBounds();
        return bounds.width === width && bounds.height === height;
      },
      "the Chat drag layer across the application window",
      undefined,
      () => describeButton(view),
    );
    for (let step = 1; step <= 5; step += 1) {
      await mouse(view, "drag", {
        x: Math.round(start.x + ((end.x - start.x) * step) / 5),
        y: Math.round(start.y + ((end.y - start.y) * step) / 5),
      });
    }
    if (nativeMouse) await delay(32);
    await mouse(view, "up", end);
  };
  const buttonBounds = async (): Promise<ButtonBounds | null> => {
    const view = nativeButton();
    if (!view?.getVisible()) return null;
    const rect: {
      left: number;
      top: number;
      width: number;
      height: number;
    } | null = await view.webContents.executeJavaScript(`(() => {
      const button = document.querySelector(${JSON.stringify(chatButton)});
      if (!button) return null;
      const {left, top, width, height} = button.getBoundingClientRect();
      return {left, top, width, height};
    })()`);
    const bounds = view.getBounds();
    if (
      !rect ||
      bounds.width !== FLOATING_CHAT_BUTTON_VIEW_SIZE ||
      bounds.height !== FLOATING_CHAT_BUTTON_VIEW_SIZE ||
      rect.left + rect.width > bounds.width ||
      rect.top + rect.height > bounds.height
    ) {
      return null;
    }
    const [viewportWidth, viewportHeight] = hooks.mainWindow()!.getContentSize();
    return {
      ...rect,
      left: bounds.x + rect.left,
      top: bounds.y + rect.top,
      viewportWidth,
      viewportHeight,
    };
  };
  const clickButton = async () => {
    await until(buttonBounds, "the window Chat icon button");
    const view = nativeButton()!;
    const point: { x: number; y: number } = await view.webContents.executeJavaScript(`(() => {
      const rect = document.querySelector(${JSON.stringify(chatButton)}).getBoundingClientRect();
      return {x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2)};
    })()`);
    await clickWithMouse(view, point);
  };
  const buttonFocused = async () => {
    const view = nativeButton();
    return (
      view?.getVisible() &&
      view.webContents.executeJavaScript(
        `document.hasFocus() && document.activeElement?.getAttribute("aria-label") === "Open chat"`,
      )
    );
  };
  const centerOfButton = (bounds: ButtonBounds) => ({
    x: Math.round(bounds.left + bounds.width / 2),
    y: Math.round(bounds.top + bounds.height / 2),
  });
  const dragAndSnap = async (side: "left" | "right", verticalPosition: number, label: string) => {
    const before = await until(buttonBounds, `the ${label} floating Chat button`);
    await dragWithMouse(nativeButton()!, centerOfButton(before), {
      x: side === "left" ? 40 : before.viewportWidth - 40,
      y: Math.round(before.viewportHeight * verticalPosition),
    });
    const after = await until(async () => {
      const [bounds, panelOpen] = await Promise.all([
        buttonBounds(),
        evalHost<boolean>(`Boolean(document.querySelector(${JSON.stringify(chatPanel)}))`),
      ]);
      return bounds &&
        !panelOpen &&
        (side === "left"
          ? bounds.left <= 24
          : bounds.left + bounds.width >= bounds.viewportWidth - 24)
        ? bounds
        : null;
    }, `the ${label} button to snap ${side} without opening Chat`);
    assert.ok(Math.abs(after.top - before.top) > 20);
    return after;
  };
  const sendAndAssertContext = async (text: string, path: string, label: string) => {
    await selectHostTarget("Echo", chatPanel);
    await setInput(`${chatPanel} textarea[role="combobox"]`, text);
    const sendButton = `${chatPanel} button[aria-label="Send message"]`;
    await untilHost(
      `document.querySelector(${JSON.stringify(sendButton)})?.disabled === false`,
      "the floating Chat send button",
    );
    await clickHost(sendButton);
    await until(
      async () =>
        (await serviceState()).echoInputs.some(
          (request) =>
            request.includes(text) && request.includes(`"projectRelativePath": "${path}"`),
        ),
      label,
    );
  };
  const closeChat = async (label: string) => {
    await clickHost('button[aria-label="Close chat"]');
    await untilHost(`!document.querySelector(${JSON.stringify(chatPanel)})`, label);
  };
  const waitForPanel = (label: string) =>
    until(
      () => evalHost<boolean>(`Boolean(document.querySelector(${JSON.stringify(chatPanel)}))`),
      label,
      undefined,
      async () => {
        const view = nativeButton();
        return view ? describeButton(view) : "The native Chat button is unavailable.";
      },
    );

  await openNewConversation();
  await selectHostTarget("Echo");

  await openFileInTree("src/app.ts");
  await focusHostWindow();
  await dragAndSnap("left", 0.42, "Source");
  await dragAndSnap("right", 0.58, "Source");

  await clickButton();
  await waitForPanel("the Source floating Chat panel");
  await sendAndAssertContext(
    "source floating chat context",
    "src/app.ts",
    "the Source file path in the floating Chat request",
  );
  await closeChat("the Source floating Chat panel to close");
  await until(buttonFocused, "the Source Chat button to regain focus");

  await showChatTab();
  await untilHost(
    `!document.querySelector(${JSON.stringify(chatPanel)})`,
    "Chat to stay closed while Source hides",
  );
  await openFileInTree("src/app.ts");
  await until(buttonBounds, "the Source Chat button after showing the file");
  await untilHost(
    `!document.querySelector(${JSON.stringify(chatPanel)})`,
    "Chat to stay closed after showing Source",
  );

  await openMainView(`${EXTENSION_IDS.sample}:app`);
  const main = await untilFrame(EXTENSION_IDS.sample, "mainView");
  await api(
    main,
    `window.floatingChatHandle = await api.chat.createFloatingChat({
      context: { projectRelativePath: "extension/sample.md" },
    }); return true;`,
  );
  await until(buttonBounds, "the SDK floating Chat button");
  await clickButton();
  await waitForPanel("the extension floating Chat panel");
  await sendAndAssertContext(
    "extension floating chat context",
    "extension/sample.md",
    "the extension context in the floating Chat request",
  );
  await closeChat("the extension floating Chat panel to close");
  await until(
    async () => main.view.getVisible() && (await buttonFocused()),
    "the extension view and floating Chat button to regain focus",
  );
  await api(main, "await window.floatingChatHandle.dispose(); return true;");
  await until(() => !nativeButton()?.getVisible(), "the extension floating Chat button to dispose");

  await openFileInTree("notes/edit.md");
  await selectViewer(MIXED_VIEWER);
  const mixed = await mixedShowing("true", "notes/edit.md in Mixed for floating Chat");
  await focusHostWindow();
  const mixedLeft = await dragAndSnap("left", 0.42, "Mixed");
  const workspaceLeft = await evalHost<number>(
    `document.querySelector('.agw-main-workspace').getBoundingClientRect().left`,
  );
  assert.ok(mixedLeft.left < workspaceLeft);
  assert.ok(await mixed.visible());
  await openMenuAndWait(MORE_BUTTON);
  await until(
    () => !nativeButton()?.getVisible(),
    "the Chat icon to hide while a file menu is open",
  );
  await pressEscape();
  await until(buttonBounds, "the Chat icon after dismissing the file menu");
  await until(() => mixed.visible(), "Mixed to remain interactive after dismissing the menu");
  await dragAndSnap("right", 0.58, "Mixed");

  await clickButton();
  await waitForPanel("the Mixed floating Chat panel");
  await sendAndAssertContext(
    "mixed floating chat initial context",
    "notes/edit.md",
    "the initial Mixed file path in the floating Chat request",
  );
  await closeChat("the Mixed Chat panel to close");
  await until(
    async () => (await mixed.visible()) && buttonFocused(),
    "the Mixed view and Chat button to regain focus",
  );

  await selectViewer("source");
  await until(async () => !(await mixed.visible()), "Mixed to hide safely");
  await selectViewer(MIXED_VIEWER);
  const restoredMixed = await mixedShowing("true", "Mixed to show again for floating Chat");
  await until(buttonBounds, "the Mixed Chat button after showing the viewer");
  await clickButton();
  await waitForPanel("the restored Mixed floating Chat panel");
  await sendAndAssertContext(
    "mixed floating chat restored context",
    "notes/edit.md",
    "the restored Mixed file path in the floating Chat request",
  );
  await closeChat("the restored Mixed Chat panel to close");
  await until(
    async () => (await restoredMixed.visible()) && buttonFocused(),
    "the restored Mixed view and Chat button to regain focus",
  );

  await openFileInTree("readme.md");
  await selectViewer(MIXED_VIEWER);
  const switchedMixed = await mixedShowing("true", "readme.md in Mixed after switching files");
  await until(buttonBounds, "the Mixed Chat button after switching files");
  await clickButton();
  await waitForPanel("the switched-file Mixed floating Chat panel");
  await sendAndAssertContext(
    "mixed floating chat switched file context",
    "readme.md",
    "the switched Mixed file path in the floating Chat request",
  );
  await closeChat("the switched-file Mixed Chat panel to close");
  await until(
    async () => (await switchedMixed.visible()) && buttonFocused(),
    "the switched Mixed view and Chat button to regain focus",
  );

  await showChatTab();
  await untilHost(
    `!document.querySelector(${JSON.stringify(chatPanel)})`,
    "the floating Chat panel to close before returning to Chat",
  );
  await showSidebarView("agw.conversations", "agw.ribbon.conversations");
  pass(
    "Source and Mixed Chat icons snap to the application edges, preserve editor interaction, send file context, and regain focus",
  );
}

const CHAT_MARKDOWN = [
  "Markdown check[^n] and [^missing].",
  "",
  "| Item | Count |",
  "| --- | ---: |",
  "| apples | 3 |",
  "",
  "- [ ] first loose task",
  "",
  "- [x] second loose task",
  "",
  "Mixed list:",
  "",
  "- plain item",
  "- [ ] task item",
  "  see [^n]",
  "",
  "```ts",
  "const answer = 42;",
  "```",
  "",
  "```py",
  "if ready:",
  "    run()",
  "```",
  "",
  "Indented code follows:",
  "",
  "    indented code line",
  "",
  "<b>raw</b> C++ and C++ $x^2$",
  "",
  "[^n]: Footnote text.",
].join("\n");

const CONVERSATION_ITEMS = `[...document.querySelectorAll('.agw-left-sidebar[data-view-id="agw.conversations"] button[data-conversation-row]')]`;
const MARKDOWN_CONVERSATION = `${CONVERSATION_ITEMS}.find((item) => item.textContent.includes("Markdown check"))`;
const MARKDOWN_REPLY = `[...document.querySelectorAll('${ACTIVE_WORKSPACE} .msg-content')].find((element) => element.textContent.includes("Echo: Markdown check"))`;

/** 回复中标题为 language 的代码块。The reply's code block whose header names language. */
function codeBlock(language: string): string {
  return `[...${MARKDOWN_REPLY}.querySelectorAll(".msg-content-md-code-block")].find((block) => block.querySelector(".msg-content-md-code-header span")?.textContent === ${JSON.stringify(language)})`;
}

async function copyCode(language: string, expected: string): Promise<void> {
  host().focus();
  const block = codeBlock(language);
  await untilHost(
    `(${block})?.querySelector("pre code")?.textContent === ${JSON.stringify(`${expected}\n`)}`,
    `the rendered ${language} code block`,
  );
  await evalHost(`${block}.querySelector('button[aria-label="Copy code"]').click(); true`);
  await untilHost(
    `Boolean(${block}.querySelector('button[aria-label="Code copied"]'))`,
    `the ${language} code to be copied`,
  );
  await until(
    async () => (await clipboard.readText()) === expected,
    `the ${language} code on the system clipboard`,
  );
}

async function chatMarkdown(): Promise<void> {
  const main = await untilFrame(EXTENSION_IDS.sample, "mainView");
  const result = await api<{ conversationId: string; text: string }>(
    main,
    `
    const session = await api.execution.createSession({ projectId: ${JSON.stringify(config.projectId)} });
    const finished = new Promise((resolve) => {
      const texts = [];
      session.onMessage((message) => {
        if (message.role === "assistant") {
          for (const content of message.contents ?? []) if (typeof content.content === "string") texts.push(content.content);
        }
        if (message.additionalProperties?.type === "agw-turn-finished") resolve(texts.join(""));
      });
    });
    await session.send({ target: { type: "agent", id: ${JSON.stringify(config.agentId)} }, text: ${JSON.stringify(CHAT_MARKDOWN)} });
    const text = await finished;
    await session.dispose();
    return { conversationId: session.conversationId, text };`,
  );
  assert.match(result.text, /^Echo: Markdown check/u);
  await untilHost(`Boolean(${MARKDOWN_CONVERSATION})`, "the Markdown conversation in the list");
  await evalHost(`${MARKDOWN_CONVERSATION}.click(); true`);
  await waitForConversation(result.conversationId);
  await untilHost(
    `Boolean(${MARKDOWN_REPLY}?.querySelector("section[data-footnotes]"))`,
    "the rendered Markdown reply",
  );

  const reply = await evalHost<Record<string, unknown>>(`(() => {
    const message = ${MARKDOWN_REPLY};
    const reference = message.querySelector("sup > a[data-footnote-ref]");
    const footnote = message.querySelector("section[data-footnotes] li");
    const region = message.querySelector('[role="region"][aria-label="Scrollable table"]');
    const lists = [...message.querySelectorAll("ul")];
    const looseLists = lists.filter((list) => list.textContent.includes("loose task"));
    const mixedLists = lists.filter((list) => list.textContent.includes("plain item"));
    return {
      referenceText: reference?.textContent,
      referenceTarget: Boolean(footnote?.id) && reference?.getAttribute("href") === "#" + footnote.id,
      missingReferenceText: message.textContent.includes("[^missing]"),
      headCells: region?.querySelectorAll("thead th").length,
      secondColumnAlign: region?.querySelectorAll("tbody td")[1]?.style.textAlign,
      cellParagraphs: region?.querySelectorAll("td p").length,
      looseLists: looseLists.length,
      looseItemsWithCheckboxInParagraph: [...(looseLists[0]?.children ?? [])].map((item) => Boolean(item.querySelector(":scope > p > input[type=checkbox]"))),
      mixedLists: mixedLists.length,
      mixedListReference: Boolean(mixedLists[0]?.querySelector("li:last-child a[data-footnote-ref]")),
      pythonText: ${codeBlock("py")}?.querySelector("pre code")?.textContent,
      indentedCode: [...message.querySelectorAll("pre.msg-content-md-code")].map((pre) => [pre.closest(".msg-content-md-code-block") === null, pre.textContent]),
      htmlElements: message.querySelectorAll("b, u").length,
      literalText: message.textContent.includes("<b>raw</b>") && message.textContent.includes("C++ and C++"),
      math: Boolean(message.querySelector(".katex")),
    };
  })()`);
  assert.deepEqual(reply, {
    referenceText: "1",
    referenceTarget: true,
    missingReferenceText: true,
    headCells: 2,
    secondColumnAlign: "right",
    cellParagraphs: 0,
    looseLists: 1,
    looseItemsWithCheckboxInParagraph: [true, true],
    mixedLists: 1,
    mixedListReference: true,
    pythonText: "if ready:\n    run()\n",
    indentedCode: [[true, "indented code line\n"]],
    htmlElements: 0,
    literalText: true,
    math: true,
  });
  await copyCode("ts", "const answer = 42;");
  await copyCode("py", "if ready:\n    run()");
  pass(
    "chat replies render footnotes, tables, task lists, code blocks, math, and raw HTML as text with Tiptap",
  );

  const page = await evalHost<Record<string, unknown>>(`(() => {
    const userMessage = [...document.querySelectorAll('${ACTIVE_WORKSPACE} .agw-msg-user')].find((element) => element.textContent.includes("Markdown check"));
    const ids = [...document.querySelectorAll('${ACTIVE_WORKSPACE} [id]')].map((element) => element.id);
    const message = ${MARKDOWN_REPLY};
    message.querySelector("sup > a[data-footnote-ref]").click();
    return {
      userMessageReference: Boolean(userMessage?.querySelector("a[data-footnote-ref]")),
      uniqueIds: ids.length === new Set(ids).size,
      focusedFootnote: document.activeElement === message.querySelector("section[data-footnotes] li"),
      hash: location.hash,
    };
  })()`);
  assert.deepEqual(page, {
    userMessageReference: true,
    uniqueIds: true,
    focusedFootnote: true,
    hash: "",
  });
  pass(
    "user messages use Tiptap too, footnote ids stay unique, and a reference focuses its footnote",
  );

  await evalHost(
    `${CONVERSATION_ITEMS}.find((item) => !item.textContent.includes("Markdown check")).click(); true`,
  );
  await untilHost(
    `(${ACTIVE_CONVERSATION_ID}) !== ${JSON.stringify(result.conversationId)}`,
    "another conversation to open",
  );
  await evalHost(`${MARKDOWN_CONVERSATION}.click(); true`);
  await untilHost(
    `Boolean(${MARKDOWN_REPLY}?.querySelector("section[data-footnotes]"))`,
    "the Markdown reply after switching back",
  );
  assert.equal(
    await evalHost<boolean>(
      `document.querySelector('${ACTIVE_WORKSPACE}').textContent.includes("This view couldn’t be loaded")`,
    ),
    false,
  );
  pass("switching conversations keeps the Markdown reply rendering");
}

/** sample 主视图收到的通信事件。The traffic events the sample main view received. */
type ObservedEvent = {
  kind: string;
  origin: { kind: string; extensionId?: string };
  scope: { serverId: string; projectId: string | null; conversationId: string | null };
  ok?: boolean;
  request?: { path?: string; args?: { type?: string }[] };
  value?: { usage?: { totalTokenCount: number } };
  message?: { role?: string; contents: { type: string; content?: unknown }[] };
};

const CONVERSATION_DETAILS_PATH = "/api/projects/{projectId}/conversations/{conversationId}";
const ASIDE_TOTAL_TERM = `[...(document.querySelector('${ACTIVE_WORKSPACE} aside[aria-label="Current conversation details"]')?.querySelectorAll("dt") ?? [])].find((term) => term.textContent === "Total")`;
const COMPOSER = `${ACTIVE_WORKSPACE} textarea[role="combobox"]`;
const SEND_BUTTON = `${ACTIVE_WORKSPACE} button[aria-label="Send message"]`;

/** UsageContent 中 totalTokenCount 的合计。The sum of totalTokenCount over UsageContent contents. */
function usageTotal(events: readonly ObservedEvent[]): number {
  return events
    .flatMap((event) => event.message?.contents ?? [])
    .filter((content) => content.type === "UsageContent")
    .reduce(
      (sum, content) =>
        sum + ((content.content as { totalTokenCount?: number } | null)?.totalTokenCount ?? 0),
      0,
    );
}

/** 等待 ChatAside 的 Total 显示 `total`。Waits until ChatAside's Total shows `total`. */
async function untilAsideTotal(total: number, label: string): Promise<void> {
  await until(
    async () =>
      (await evalHost<string | null>(
        `${ASIDE_TOTAL_TERM}?.nextElementSibling?.textContent ?? null`,
      )) === formatTokenCount(total),
    label,
    30_000,
    async () =>
      `Total ${await evalHost<string | null>(`${ASIDE_TOTAL_TERM}?.nextElementSibling?.textContent ?? null`)}`,
  );
}

/**
 * chat.observe：sample 订阅通信事件，看到打开对话时的详情与历史、宿主发出的执行请求与推送的用量，以及自己的会话产生的事件；
 * ChatAside 的 Total 从详情基线开始，加上推送的用量，Turn 结算后再加上没有推送的 summary 用量。
 * chat.observe: sample subscribes to traffic events and sees the details and history of an opened conversation, the
 * host's execution requests and pushed usage, and the events of its own session; ChatAside's Total starts at the
 * details baseline, adds the pushed usage, and once the turn settles also the summary usage that was never pushed.
 */
async function chatObserve(): Promise<void> {
  const main = await untilFrame(EXTENSION_IDS.sample, "mainView");
  await api(
    main,
    `
    window.__chat = { responses: [], usage: [], requests: [], history: [] };
    const observe = (filter, name) => api.chat.observe(filter, (event) => window.__chat[name].push(event));
    window.__chatSubscriptions = [
      await observe({ kinds: ["response"], channels: ["http"] }, "responses"),
      await observe({ sources: ["live"], contentTypes: ["UsageContent"] }, "usage"),
      await observe({ kinds: ["request"], channels: ["execution"] }, "requests"),
      await observe({ sources: ["history"] }, "history"),
    ];`,
  );
  const observed = (name: "responses" | "usage" | "requests" | "history") =>
    evalFrame<ObservedEvent[]>(main, `window.__chat.${name}`);

  const previousTab = await evalHost<string | null>(
    `${workspaceTabWithTitle("integration hello")}?.dataset.tabId ?? null`,
  );
  if (previousTab) await closeWorkspaceTab(previousTab);
  await openNewConversation();
  const executionConversation = `${CONVERSATION_ITEMS}.find((item) => item.textContent.includes("integration hello"))`;
  await untilHost(`Boolean(${executionConversation})`, "the execution conversation in the list");
  await evalHost(`${executionConversation}.click(); true`);
  const conversationId = await until(
    () => evalHost<string | null>(ACTIVE_CONVERSATION_ID),
    "the execution conversation to open",
  );
  await untilHost(
    `document.querySelector('${ACTIVE_WORKSPACE}')?.textContent.includes("Echo: integration hello")`,
    "the execution conversation in the chat view",
  );
  const baseline = await until(async () => {
    const details = (await observed("responses")).find(
      (event) =>
        event.ok === true &&
        event.request?.path === CONVERSATION_DETAILS_PATH &&
        event.scope.conversationId === conversationId,
    );
    return details?.value?.usage ? { total: details.value.usage.totalTokenCount } : null;
  }, "the conversation details response in sample");
  await until(
    async () =>
      (await observed("history")).some(
        (event) =>
          event.scope.conversationId === conversationId &&
          event.message?.role === "user" &&
          event.message.contents.some((content) => content.content === "integration hello"),
      ),
    "the history messages in sample",
  );
  assert.deepEqual(await observed("usage"), []);
  pass(
    "chat.observe receives the details response and the history messages of a conversation opened after subscribing",
  );

  // ChatAside 只在对话区域宽度不小于 64rem 时显示；宽度不足时由 sample 隐藏 Left Sidebar。
  // ChatAside shows only when the conversation area is at least 64rem wide; otherwise sample hides the Left Sidebar.
  const totalVisible = `(() => {
    const term = ${ASIDE_TOTAL_TERM};
    const rect = term?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return false;
    return term.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  })()`;
  const hidSidebar = !(await evalHost<boolean>(totalVisible));
  if (hidSidebar) await api(main, "await api.workspace.setSidebarVisible(false);");
  await untilHost(totalVisible, "the Total row of the conversation details");
  await untilAsideTotal(baseline.total, "the details baseline in ChatAside");

  await setInput(COMPOSER, "observe hello");
  await untilHost(
    `document.querySelector(${JSON.stringify(SEND_BUTTON)})?.disabled === false`,
    "the send button",
  );
  await clickHost(SEND_BUTTON);
  await untilHost(
    `document.querySelector('${ACTIVE_WORKSPACE}')?.textContent.includes("Echo: observe hello")`,
    "the reply to observe hello",
  );
  await until(
    async () =>
      (await observed("requests")).some(
        (event) =>
          event.origin.kind === "client" &&
          event.scope.conversationId === conversationId &&
          event.request?.args?.[0]?.type === "ExecCommand",
      ),
    "the host's ExecCommand request in sample",
  );
  await until(
    async () => usageTotal(await observed("usage")) === 2,
    "the pushed usage in sample",
    20_000,
    async () => JSON.stringify(await observed("usage")),
  );
  await untilAsideTotal(baseline.total + 2, "the baseline plus the pushed usage in ChatAside");
  // 宿主的 Turn 结束后发送按钮恢复为 Send message。The send button returns once the host's turn finishes.
  await untilHost(
    `Boolean(document.querySelector(${JSON.stringify(SEND_BUTTON)})) && !document.querySelector('${ACTIVE_WORKSPACE} button[aria-label="Stop execution"]')`,
    "the host turn to finish",
  );
  pass(
    "chat.observe receives the host's ExecCommand and pushed usage, and ChatAside adds the pushed usage to the baseline",
  );

  const summaryTurn = await api<{ text: string }>(
    main,
    `
    const session = await api.execution.createSession({ projectId: ${JSON.stringify(config.projectId)}, conversationId: ${JSON.stringify(conversationId)} });
    const finished = new Promise((resolve) => {
      const texts = [];
      session.onMessage((message) => {
        if (message.role === "assistant") {
          for (const content of message.contents ?? []) if (typeof content.content === "string") texts.push(content.content);
        }
        if (message.additionalProperties?.type === "agw-turn-finished") resolve(texts.join(""));
      });
    });
    await session.send({ target: { type: "agent", id: ${JSON.stringify(config.summaryAgentId)} }, text: "summary hello" });
    const text = await finished;
    await session.dispose();
    return { text };`,
  );
  assert.match(summaryTurn.text, /Echo: summary hello/u);
  const fromSample = (event: ObservedEvent) =>
    event.origin.kind === "extension" && event.origin.extensionId === EXTENSION_IDS.sample;
  assert.ok(
    (await observed("requests")).some(
      (event) => fromSample(event) && event.scope.conversationId === conversationId,
    ),
    "sample sees the requests of its own session",
  );
  assert.equal(usageTotal((await observed("usage")).filter(fromSample)), 2);
  await untilAsideTotal(
    baseline.total + 2 + 4,
    "the pushed usage and the summary usage in ChatAside after the turn settles",
  );
  pass(
    "a session of sample carries the extension origin, and ChatAside counts the summary usage once the turn settles",
  );

  // 恢复此前的状态：取消订阅、显示 Left Sidebar，并重新打开 Markdown 对话。
  // Restore the earlier state: cancel the subscriptions, show the Left Sidebar and reopen the Markdown conversation.
  await api(main, "for (const subscription of window.__chatSubscriptions) subscription.dispose();");
  if (hidSidebar) await api(main, "await api.workspace.setSidebarVisible(true);");
  await showMarkdownReply();
}

type ConversationSummaryDto = {
  conversationId: string;
  title: string;
  extensionId: string;
  openToExtensions: boolean;
};

/** 测试 Project 最近的 50 个对话。The test Project's newest 50 conversations. */
async function listConversations(): Promise<ConversationSummaryDto[]> {
  return (
    await hostApi<{ items: ConversationSummaryDto[] }>(
      `/api/projects/${config.projectId}/conversations?pageIndex=1&pageSize=50`,
    )
  ).items;
}

const READ_ONLY_CODES = Array<string>(4).fill("ERR_CONVERSATION_READ_ONLY");

/**
 * 在 frame 中为对话创建会话并逐个尝试写入操作，返回 readOnly 与每个操作的结果；`keep` 为 true 时会话留在 `window.__readOnly` 中收集回复文本。
 * Creates a session on the conversation in the frame and tries every write, returning readOnly and each outcome; with `keep` the session stays in `window.__readOnly` collecting reply text.
 */
async function writeProbe(
  frame: FrameHandle,
  conversationId: string,
  keep = false,
): Promise<{ readOnly: boolean; codes: string[] }> {
  return api<{ readOnly: boolean; codes: string[] }>(
    frame,
    `
    const session = await api.execution.createSession({ projectId: ${JSON.stringify(config.projectId)}, conversationId: ${JSON.stringify(conversationId)} });
    const outcome = async (write) => { try { await write(); return "ok"; } catch (error) { return error.code ?? error.message; } };
    const codes = [
      await outcome(() => session.send({ target: { type: "agent", id: ${JSON.stringify(config.agentId)} }, text: "read only" })),
      await outcome(() => session.interrupt()),
      await outcome(() => session.setPermissionMode("fullAccess")),
      await outcome(() => session.respond({ kind: "workflow-gate", interactionId: "gate", approved: true, choiceId: "continue" })),
    ];
    if (${JSON.stringify(keep)}) {
      const texts = [];
      session.onMessage((message) => {
        if (message.role !== "assistant") return;
        for (const content of message.contents ?? []) if (typeof content.content === "string") texts.push(content.content);
      });
      window.__readOnly = { session, texts };
    } else {
      await session.dispose();
    }
    return { readOnly: session.readOnly, codes };`,
  );
}

/** 在聊天输入框的目标选择中选中名为 title 的目标。Selects the target titled title in the chat composer's target select. */
async function selectHostTarget(title: string, workspace = ACTIVE_WORKSPACE): Promise<void> {
  const targetSelect = `${workspace} [id^="chat-target-select-"]`;
  await clickHost(targetSelect);
  const option = `[...document.querySelectorAll('[role="option"]')].find((item) => item.textContent.trim() === ${JSON.stringify(title)})`;
  await untilHost(`Boolean(${option})`, `the ${title} target option`);
  await evalHost(`${option}.click(); true`);
  await untilHost(
    `document.querySelector('${targetSelect}')?.textContent.trim() === ${JSON.stringify(title)}`,
    `the ${title} target`,
  );
}

/** 宿主在打开的对话中发送一条消息，等待回复与 Turn 结束。The host sends a message in the open conversation and waits for the reply and the end of the turn. */
async function hostSendAndWait(text: string): Promise<void> {
  await setInput(COMPOSER, text);
  await untilHost(
    `document.querySelector(${JSON.stringify(SEND_BUTTON)})?.disabled === false`,
    "the send button",
  );
  await clickHost(SEND_BUTTON);
  await untilHost(
    `document.querySelector('${ACTIVE_WORKSPACE}')?.textContent.includes(${JSON.stringify(`Echo: ${text}`)})`,
    `the reply to ${text}`,
  );
  await untilHost(
    `Boolean(document.querySelector(${JSON.stringify(SEND_BUTTON)})) && !document.querySelector('${ACTIVE_WORKSPACE} button[aria-label="Stop execution"]')`,
    `the turn of ${text} to finish`,
  );
}

/**
 * 规则 1 与 2：宿主创建的对话对 sample 只读，只读会话收到宿主下一轮的回复；宿主继续 sample 的对话后创建方仍为 sample。
 * Rules 1 and 2: a host conversation is read-only for sample and its read-only session gets the host's next reply; after the host continues sample's conversation, sample is still its creator.
 */
async function hostConversationReadOnly(): Promise<void> {
  await goToChat();
  await openNewConversation();
  // 新对话的默认目标是项目最近选择或默认 Agent，这里选中回显 Agent。A new chat defaults to the project's latest choice or the default Agent, so pick the echo Agent.
  await selectHostTarget("Echo");
  await hostSendAndWait("host hello");
  const conversationId = await until(
    () => evalHost<string | null>(ACTIVE_CONVERSATION_ID),
    "the host conversation id",
  );
  const conversations = await listConversations();
  const hostConversation = conversations.find((item) => item.conversationId === conversationId);
  assert.deepEqual(
    hostConversation && {
      extensionId: hostConversation.extensionId,
      openToExtensions: hostConversation.openToExtensions,
    },
    { extensionId: "host", openToExtensions: false },
  );
  // chatObserve() 中宿主已在 sample 创建的对话里继续聊天。The host already continued sample's conversation in chatObserve().
  assert.equal(
    conversations.find((item) => item.title === "integration hello")?.extensionId,
    EXTENSION_IDS.sample,
  );
  pass(
    "the list reports the host as the creator of its conversation and keeps sample's after the host continued it",
  );

  const main = await untilFrame(EXTENSION_IDS.sample, "mainView");
  assert.deepEqual(await writeProbe(main, conversationId, true), {
    readOnly: true,
    codes: READ_ONLY_CODES,
  });
  pass(
    "sample's session on a host conversation is read-only and every write fails with ERR_CONVERSATION_READ_ONLY",
  );

  await hostSendAndWait("host again");
  await until(
    () => evalFrame<boolean>(main, `window.__readOnly.texts.join("").includes("Echo: host again")`),
    "the host's reply in sample's read-only session",
  );
  const turns = await hostApi<{ items: { inputSummary: string }[] }>(
    `/api/projects/conversation-turns?conversationId=${conversationId}`,
  );
  assert.deepEqual(turns.items.map((item) => item.inputSummary).sort(), [
    "host again",
    "host hello",
  ]);
  pass("the read-only session receives the host's next reply, and only the host's two turns exist");

  await api(main, "await window.__readOnly.session.dispose(); delete window.__readOnly;");
  await showMarkdownReply();
}

async function undeclaredExtension(): Promise<void> {
  await enable(EXTENSION_IDS.undeclared, "Undeclared");
  await untilStatus(EXTENSION_IDS.undeclared, "Active");
  await goToChat();
  await openMainView(`${EXTENSION_IDS.undeclared}:app`);
  const page = await untilFrame(EXTENSION_IDS.undeclared, "mainView");
  // 先发长地址，让 CSP 限流上报这条用于检查换行的记录。
  // Try the long URL first so the rate-limited CSP reporter records it for the wrapping check.
  const longUrl = `https://example.com/${"long-path-segment".repeat(30)}`;
  assert.equal(
    await evalFrame(
      page,
      `fetch(${JSON.stringify(longUrl)}).then(() => "loaded", () => "blocked")`,
    ),
    "blocked",
  );
  assert.equal(
    await evalFrame(page, `fetch("https://example.com/").then(() => "loaded", () => "blocked")`),
    "blocked",
  );
  const before = await evalFrame<string>(page, "location.href");
  await evalFrame(page, `location.href = "https://example.com/"; true`).catch(() => undefined);
  await delay(800);
  assert.equal(await evalFrame<string>(page, "location.href"), before);
  const windows = BrowserWindow.getAllWindows().length;
  assert.equal(await evalFrame(page, `window.open("https://example.com/") === null`), true);
  assert.equal(BrowserWindow.getAllWindows().length, windows);
  assert.equal(
    await errorCode(page, `await api.fs.readFile("file:///etc/hosts")`),
    "ERR_PERMISSION_DENIED",
  );
  assert.equal(
    await evalFrame(
      page,
      `fetch("agw-extension://${EXTENSION_IDS.sample}/index.html").then(() => "loaded", () => "blocked")`,
    ),
    "blocked",
  );
  await goToExtensions();
  await clickText(
    "Details",
    `document.querySelector('[data-extension-id="${EXTENSION_IDS.undeclared}"]')`,
  );
  await untilHost(
    `document.querySelector('[data-extension-id="${EXTENSION_IDS.undeclared}"] [data-testid="blocked-requests"]')?.textContent.includes(${JSON.stringify(longUrl)})`,
    "the blocked request on the Extensions page",
  );
  const overflow = await evalHost<{ list: number[]; card: number[] }>(`(() => {
    const card = document.querySelector('[data-extension-id="${EXTENSION_IDS.undeclared}"]');
    const list = card.querySelector('[data-testid="blocked-requests"]');
    return { list: [list.scrollWidth, list.clientWidth], card: [card.scrollWidth, card.clientWidth] };
  })()`);
  assert.ok(
    overflow.list[0] <= overflow.list[1],
    `the blocked request list wraps: ${JSON.stringify(overflow)}`,
  );
  assert.ok(
    overflow.card[0] <= overflow.card[1],
    `the extension card does not overflow: ${JSON.stringify(overflow)}`,
  );
  pass("undeclared hosts, navigation, popups, local files and other extensions are blocked");
  await goToChat();
}

async function hookOrderAndReload(): Promise<void> {
  assert.deepEqual(await readJson<string[]>(join(storage(EXTENSION_IDS.sample), "hooks.json")), [
    "onInstalled:install:null",
    "activate",
  ]);
  await reloadExtension(EXTENSION_IDS.sample);
  await untilStatus(EXTENSION_IDS.sample, "Active");
  await until(
    async () =>
      (await readJson<string[]>(join(storage(EXTENSION_IDS.sample), "hooks.json"))).length === 4,
    "hooks after reload",
  );
  assert.deepEqual(await readJson<string[]>(join(storage(EXTENSION_IDS.sample), "hooks.json")), [
    "onInstalled:install:null",
    "activate",
    "deactivate",
    "activate",
  ]);
  assert.equal(
    frames(EXTENSION_IDS.sample).filter((frame) => frame.kind === "background").length,
    1,
  );
  await goToChat();
  pass("hooks run in order and Reload does not call onInstalled again");

  // Extensions 页面的 Inspect 为 background 打开可用的 DevTools。Inspect on the Extensions page opens working DevTools.
  await goToExtensions();
  await clickText(
    "Details",
    `document.querySelector('[data-extension-id="${EXTENSION_IDS.sample}"]')`,
  );
  await clickText(
    "Inspect",
    `document.querySelector('[data-extension-id="${EXTENSION_IDS.sample}"]')`,
  );
  const background = await untilFrame(EXTENSION_IDS.sample, "background");
  const contents = background.view.webContents;
  await until(
    async () =>
      contents.isDevToolsOpened() &&
      contents.devToolsWebContents !== null &&
      !contents.devToolsWebContents.isLoading() &&
      (await contents.devToolsWebContents.executeJavaScript("document.readyState")) === "complete",
    "the background DevTools to load",
  );
  assert.match(contents.devToolsWebContents!.getURL(), /^devtools:\/\/devtools\/bundled\//u);
  assert.equal(await evalFrame<boolean>(background, "typeof window.api === 'object'"), true);
  contents.closeDevTools();
  await goToChat();
  pass("Inspect opens DevTools for the background, where window.api is available");
}

async function failureModes(): Promise<void> {
  await enable(EXTENSION_IDS.noBackground, "No Background");
  await untilStatus(EXTENSION_IDS.noBackground, "Active");
  await goToChat();
  await openMainView(`${EXTENSION_IDS.noBackground}:app`);
  await untilFrame(EXTENSION_IDS.noBackground, "mainView");
  pass("an extension without background activates directly and opens its view");

  await enable(EXTENSION_IDS.broken, "Broken");
  await untilStatus(EXTENSION_IDS.broken, "Failed");
  assert.match(
    await evalHost<string>(
      `document.querySelector('[data-extension-id="${EXTENSION_IDS.broken}"]').textContent`,
    ),
    /broken on purpose/u,
  );
  assert.equal(await extensionStatus(EXTENSION_IDS.sample), "Active");
  pass("a failing activate marks only that extension as failed");

  const syncStart = `performance.getEntriesByName("agw.desktop.extensions.server_sync").find((entry) => entry.detail?.result === "success")?.startTime ?? -1`;
  const synchronized = await evalHost<number>(syncStart);
  const contentsBeforeSync = createdWebContents;
  await evalHost('window.dispatchEvent(new Event("focus")); true');
  await untilHost(`(${syncStart}) > ${synchronized}`, "the Server catalog synchronization");
  assert.equal(await extensionStatus(EXTENSION_IDS.broken), "Failed");
  assert.equal(createdWebContents, contentsBeforeSync);
  pass(
    "Server catalog synchronization keeps a failed local extension and its error without creating another page",
  );

  const neverRequests = async () =>
    (await serviceState()).requests.filter((line) => line === "GET /never").length;
  const requestsBefore = await neverRequests();
  await enable(EXTENSION_IDS.slow, "Slow");
  await untilStatus(EXTENSION_IDS.slow, "Activating");
  // activate 发出请求后再停用，才能检查请求被关闭。Disable after activate sent its request, so its closing can be checked.
  await until(async () => (await neverRequests()) > requestsBefore, "the pending request");
  const neverClosed = (await serviceState()).neverClosed;
  await disable(EXTENSION_IDS.slow);
  await untilStatus(EXTENSION_IDS.slow, "Disabled", 3000);
  assert.equal(frames(EXTENSION_IDS.slow).length, 0);
  await until(
    async () => (await serviceState()).neverClosed > neverClosed,
    "the pending request connection to close",
  );
  await enable(EXTENSION_IDS.slow, "Slow");
  await untilStatus(EXTENSION_IDS.slow, "Failed", 25_000);
  assert.match(
    await evalHost<string>(
      `document.querySelector('[data-extension-id="${EXTENSION_IDS.slow}"]').textContent`,
    ),
    /ACTIVATION_TIMEOUT/u,
  );
  await disable(EXTENSION_IDS.slow);
  pass("disabling during activation finishes at once, and a stuck activate times out");

  await enable(EXTENSION_IDS.stuckDeactivate, "Stuck Deactivate");
  await untilStatus(EXTENSION_IDS.stuckDeactivate, "Active");
  await goToChat();
  await openMainView(`${EXTENSION_IDS.stuckDeactivate}:app`);
  await untilFrame(EXTENSION_IDS.stuckDeactivate, "mainView");
  const started = Date.now();
  await disable(EXTENSION_IDS.stuckDeactivate);
  await untilStatus(EXTENSION_IDS.stuckDeactivate, "Disabled", 10_000);
  assert.ok(Date.now() - started >= 4500, "deactivate waited for its timeout");
  assert.ok(existsSync(join(storage(EXTENSION_IDS.stuckDeactivate), "view-unload.json")));
  assert.equal(frames(EXTENSION_IDS.stuckDeactivate).length, 0);
  pass("a stuck deactivate ends after its timeout, after the view unloaded");
}

/**
 * 规则 3：extension 创建的对话对其他 extension 只读；no-background 可以在新对话中写入并成为它的创建方。
 * Rule 3: a conversation an extension created is read-only for other extensions; no-background may write in a new conversation and becomes its creator.
 */
async function otherExtensionReadOnly(): Promise<void> {
  await goToChat();
  await openMainView(`${EXTENSION_IDS.noBackground}:app`);
  const other = await untilFrame(EXTENSION_IDS.noBackground, "mainView");
  const samples = (await listConversations()).find((item) => item.title === "integration hello");
  assert.ok(samples, "sample's conversation in the list");
  assert.deepEqual(await writeProbe(other, samples.conversationId), {
    readOnly: true,
    codes: READ_ONLY_CODES,
  });

  const created = await api<{ conversationId: string; readOnly: boolean; text: string }>(
    other,
    `
    const session = await api.execution.createSession({ projectId: ${JSON.stringify(config.projectId)} });
    const finished = new Promise((resolve) => {
      const texts = [];
      session.onMessage((message) => {
        if (message.role === "assistant") {
          for (const content of message.contents ?? []) if (typeof content.content === "string") texts.push(content.content);
        }
        if (message.additionalProperties?.type === "agw-turn-finished") resolve(texts.join(""));
      });
    });
    await session.send({ target: { type: "agent", id: ${JSON.stringify(config.agentId)} }, text: "no background hello" });
    const text = await finished;
    await session.dispose();
    return { conversationId: session.conversationId, readOnly: session.readOnly, text };`,
  );
  assert.equal(created.readOnly, false);
  assert.match(created.text, /Echo: no background hello/u);
  const details = await hostApi<{ extensionId: string }>(
    `/api/projects/${config.projectId}/conversations/${created.conversationId}`,
  );
  assert.equal(details.extensionId, EXTENSION_IDS.noBackground);

  const sample = await untilFrame(EXTENSION_IDS.sample, "background");
  assert.deepEqual(await writeProbe(sample, created.conversationId), {
    readOnly: true,
    codes: READ_ONLY_CODES,
  });
  pass(
    "extensions are read-only on each other's conversations, and a new conversation records its extension",
  );
  await showChatTab();
}

async function busyExtension(): Promise<void> {
  await enable(EXTENSION_IDS.busy, "Busy");
  await untilStatus(EXTENSION_IDS.busy, "Active");
  await goToChat();
  const background = await untilFrame(EXTENSION_IDS.busy, "background");
  const pid = background.view.webContents.getOSProcessId();
  await showChatTab();
  await openMenu(`${ACTIVE_WORKSPACE} button[aria-label="Add"]`);
  const sample = await untilFrame(EXTENSION_IDS.sample, "background");
  const [frameGaps, load] = await Promise.all([
    evalHost<number[]>(`new Promise((resolve) => {
      const start = performance.now();
      let lastFrame = start;
      const gaps = [];
      function record(now) {
        gaps.push(now - lastFrame);
        lastFrame = now;
        if (now - start >= 30_000) resolve(gaps);
        else requestAnimationFrame(record);
      }
      requestAnimationFrame(record);
    })`),
    api<{ largeParams: string; busy: number; reads: number }>(
      sample,
      `
      const uri = api.context.get().extension.storageUri + "/responsiveness.bin";
      const size = 4 * 1024 * 1024;
      await api.fs.writeFile(uri, new Uint8Array(size));
      try {
        const largeParams = await api.workspace.openMainView(
          "app", { text: "x".repeat(64 * 1024) },
        ).then(() => "ok", (error) => error.code);
        const outcomes = await Promise.all(Array.from({ length: 80 }, () =>
          api.fs.listTextEncodings().then(() => "ok", (error) => error.code),
        ));
        const busy = outcomes.filter((code) => code === "ERR_EXTENSION_BUSY").length;
        let reads = 0;
        const deadline = performance.now() + 29_000;
        while (performance.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          if ((await api.fs.readFile(uri)).byteLength === size) reads++;
        }
        return { largeParams, busy, reads };
      } finally {
        await api.fs.delete(uri);
      }
    `,
    ),
    (async () => {
      await clickText("Spin forever · Busy", OPEN_MENU);
      await goToExtensions();
      await untilStatus(EXTENSION_IDS.busy, "Failed", 30_000);
    })(),
  ]);
  assert.equal(load.largeParams, "ERR_INVALID_ARGUMENT");
  assert.ok(load.busy > 0, "the extension's request limit was reached");
  assert.ok(load.reads > 0, "the other extension kept reading files");
  const sortedGaps = frameGaps.toSorted((left, right) => left - right);
  const p99 = sortedGaps[Math.ceil(sortedGaps.length * 0.99) - 1]!;
  const max = sortedGaps.at(-1)!;
  assert.ok(p99 <= 100 && max <= 250, `Workbench frame gaps: P99 ${p99} ms, max ${max} ms`);
  pass(`30 s workbench frame gaps under extension load: P99 ${p99} ms, max ${max} ms`);
  assert.match(
    await evalHost<string>(
      `document.querySelector('[data-extension-id="${EXTENSION_IDS.busy}"]').textContent`,
    ),
    /UNRESPONSIVE/u,
  );
  assert.equal(frames(EXTENSION_IDS.busy).length, 0);
  await until(
    () => !app.getAppMetrics().some((metric) => metric.pid === pid),
    "the hung process to exit",
  );
  assert.equal(await extensionStatus(EXTENSION_IDS.sample), "Active");
  pass("a hung background is ended and only its extension fails");

  await reloadExtension(EXTENSION_IDS.busy);
  await untilStatus(EXTENSION_IDS.busy, "Active");
  await goToChat();
  await openMainView(`${EXTENSION_IDS.busy}:app`);
  const view = await untilFrame(EXTENSION_IDS.busy, "mainView");
  const busyBackground = await untilFrame(EXTENSION_IDS.busy, "background");
  const samePid =
    view.view.webContents.getOSProcessId() === busyBackground.view.webContents.getOSProcessId();
  void evalFrame(view, "document.querySelector('#spin').click()").catch(() => undefined);
  if (!samePid) {
    await untilHost(
      `[...document.querySelectorAll('[data-extension-view="${EXTENSION_IDS.busy}:app"] button')].some((button) => button.textContent.includes("Reload view"))`,
      "the view error panel",
      30_000,
    );
    assert.equal(frameOf(EXTENSION_IDS.busy, "background")?.frameId, busyBackground.frameId);
    // 离开工作区会清除标签页的视图错误。Leaving the workspace clears the tab's view error.
    await clickText(
      "Reload view",
      `document.querySelector('[data-extension-view="${EXTENSION_IDS.busy}:app"]')`,
    );
    const reloadedView = await until(() => {
      const current = frameOf(EXTENSION_IDS.busy, "mainView");
      return current &&
        current.frameId !== view.frameId &&
        runtime().registry.get(current.frameId)?.pageId
        ? current
        : null;
    }, "the replacement Busy view");
    assert.equal(await api(reloadedView, "return api.manifest.name"), "Busy");
    assert.equal(await api(busyBackground, "return api.manifest.name"), "Busy");
  } else {
    await untilHost(
      `[...document.querySelectorAll('[data-extension-view="${EXTENSION_IDS.busy}:app"] button')].some((button) => button.textContent.includes("Reload extension"))`,
      "the extension error view",
      30_000,
    );
    await clickText(
      "Reload extension",
      `document.querySelector('[data-extension-view="${EXTENSION_IDS.busy}:app"]')`,
    );
    await goToExtensions();
    await untilStatus(EXTENSION_IDS.busy, "Active");
    await goToChat();
    await openMainView(`${EXTENSION_IDS.busy}:app`);
    await untilFrame(EXTENSION_IDS.busy, "mainView");
  }
  assert.ok(frameOf(EXTENSION_IDS.sample, "background"), "sample keeps running");
  pass(
    `a hung view is handled by its process (${samePid ? "shared with background" : "separate"})`,
  );

  const crashed = await untilFrame(EXTENSION_IDS.busy, "mainView");
  crashed.view.webContents.forcefullyCrashRenderer();
  await untilHost(
    `[...document.querySelectorAll('[data-extension-view="${EXTENSION_IDS.busy}:app"] button')].some((button) => /Reload (view|extension)/.test(button.textContent))`,
    "the crash error panel",
    30_000,
  );
  pass("a crashed view shows its error panel");
  await disable(EXTENSION_IDS.busy);
  await goToChat();
}

async function unresponsiveIframe(): Promise<void> {
  await openFileInTree("readme.md");
  await selectViewer(MIXED_VIEWER);
  const editor = await untilViewerFrame(EXTENSION_IDS.markdown, "markdown");
  const editorPage = runtime().registry.get(editor.frameId)?.pageId;
  const sidebarId = `${EXTENSION_IDS.bareRepository}:explorer`;
  await showSidebarView(sidebarId, `${EXTENSION_IDS.bareRepository}:repositories`);
  const sidebar = await untilFrame(EXTENSION_IDS.bareRepository, "sidebarView");
  assert.ok(editor.embedded && sidebar.embedded && editorPage);
  await focusHostWindow();
  await until(() => sidebar.visible(), "the Git iframe to become visible");
  const workbench = host();
  const workbenchPid = workbench.getOSProcessId();
  // 让一个 iframe 的页面线程停止响应心跳。Block the page thread so this iframe stops answering heartbeats.
  void evalFrame(
    sidebar,
    "(() => { const end = performance.now() + 25_000; while (performance.now() < end) {} })()",
  ).catch(() => undefined);
  await until(
    () => runtime().registry.get(sidebar.frameId) === undefined,
    "the unresponsive iframe registration to be removed",
    35_000,
  );
  assert.equal(host(), workbench);
  assert.equal(workbench.getOSProcessId(), workbenchPid);
  assert.equal(runtime().registry.get(editor.frameId)?.pageId, editorPage);
  await clickText("Reload view", `document.querySelector('[data-extension-view="${sidebarId}"]')`);
  const replacement = await untilFrame(EXTENSION_IDS.bareRepository, "sidebarView");
  assert.notEqual(replacement.frameId, sidebar.frameId);
  await until(() => replacement.visible(), "the reloaded Git iframe to become visible");
  pass("the heartbeat removes and reloads only the hung iframe while the workbench stays alive");
}

async function badView(): Promise<void> {
  await enable(EXTENSION_IDS.badView, "Bad View");
  await untilStatus(EXTENSION_IDS.badView, "Active");
  await goToChat();
  await openMainView(`${EXTENSION_IDS.badView}:app`);
  const frame = await until(() => frameOf(EXTENSION_IDS.badView, "mainView"), "the bad view frame");
  const contents = frame.view.webContents;
  await untilHost(
    `[...document.querySelectorAll('[data-extension-view="${EXTENSION_IDS.badView}:app"] button')].some((button) => button.textContent.includes("Reload view"))`,
    "the handshake error panel",
    25_000,
  );
  await until(() => contents.isDestroyed(), "the failed view WebContents to be destroyed");
  await goToExtensions();
  assert.equal(await extensionStatus(EXTENSION_IDS.badView), "Active");
  assert.ok(frameOf(EXTENSION_IDS.badView, "background"));
  await disable(EXTENSION_IDS.badView);
  await goToChat();
  pass("a view that never connects shows an error panel while its extension stays active");
}

async function closeReasons(): Promise<void> {
  await goToChat();
  await openMainView(`${EXTENSION_IDS.sample}:app`);
  const main = await untilFrame(EXTENSION_IDS.sample, "mainView");
  const background = await untilFrame(EXTENSION_IDS.sample, "background");
  const hubBefore = (await serviceState()).hub.hubOpen;
  await api(main, `await window.openTrackedSession(${JSON.stringify(config.projectId)});`);
  await api(background, `await window.openTrackedSession(${JSON.stringify(config.projectId)});`);
  await until(
    async () => (await serviceState()).hub.hubOpen >= hubBefore + 2,
    "two session connections",
  );
  await disable(EXTENSION_IDS.sample);
  await untilStatus(EXTENSION_IDS.sample, "Disabled", 10_000);
  for (const file of ["background-close.json", "main-close.json"]) {
    const record = await readCloseRecord(file);
    assert.deepEqual(
      record.closes.map((close) => close.reason),
      ["deactivated"],
      file,
    );
    assert.ok(record.closes[0].at <= record.hookAt, `${file}: onClose ran before the hook`);
    assertRefusedWhileClosing(record, file);
  }
  await until(
    async () => (await serviceState()).hub.hubOpen <= hubBefore,
    "session connections to close",
  );
  pass(
    "closing frames end their sessions before the hooks run and refuse new sessions and watchers",
  );

  await enable(EXTENSION_IDS.sample, "Sample");
  await untilStatus(EXTENSION_IDS.sample, "Active");
  await goToChat();
  await clickHost(`.agw-ribbon [data-entry-id="${EXTENSION_IDS.sample}:list"]`);
  const sidebar = await untilFrame(EXTENSION_IDS.sample, "sidebarView");
  const sidebarHubBefore = (await serviceState()).hub.hubOpen;
  await api(sidebar, `await window.openTrackedSession(${JSON.stringify(config.projectId)});`);
  await until(
    async () => (await serviceState()).hub.hubOpen > sidebarHubBefore,
    "the sidebar session connection",
  );
  const storageUri = await api<string>(sidebar, "return api.context.get().extension.storageUri;");
  await api(
    sidebar,
    `window.__sidebarWatch = await api.fs.watch(${JSON.stringify(storageUri)}, {}, () => {});`,
  );
  assert.equal((await runtime().frameResources(sidebar.frameId)).watchers, 1);
  await clickHost('.agw-ribbon [data-entry-id="agw.ribbon.conversations"]');
  await until(async () => !(await sidebar.visible()), "the sidebar to hide");
  assert.equal((await runtime().frameResources(sidebar.frameId)).watchers, 1);
  assert.ok((await serviceState()).hub.hubOpen > sidebarHubBefore);
  await reloadExtension(EXTENSION_IDS.sample);
  await until(() => !runtime().registry.get(sidebar.frameId), "the old sidebar to close");
  const record = await readCloseRecord("sidebar-close.json");
  assert.deepEqual(
    record.closes.map((close) => close.reason),
    ["deactivated"],
  );
  assertRefusedWhileClosing(record, "sidebar-close.json");
  assert.equal((await runtime().frameResources(sidebar.frameId)).watchers, 0);
  await until(
    async () => (await serviceState()).hub.hubOpen <= sidebarHubBefore,
    "the sidebar session connection to close",
  );
  pass("sidebar sessions and watchers survive navigation and close on extension reload");

  await untilStatus(EXTENSION_IDS.sample, "Active");
  await goToChat();
  await fetch(`${config.testServiceUrl}/__test/delay-hub?enabled=true`);
  const held = (await serviceState()).hub;
  await clickHost(`.agw-ribbon [data-entry-id="${EXTENSION_IDS.sample}:list"]`);
  const pendingSidebar = await untilFrame(EXTENSION_IDS.sample, "sidebarView");
  await api(
    pendingSidebar,
    `void window.openTrackedSession(${JSON.stringify(config.projectId)}).catch(() => undefined); return true;`,
  );
  await until(async () => (await serviceState()).hub.held > held.held, "the held hub connection");
  await clickHost('.agw-ribbon [data-entry-id="agw.ribbon.conversations"]');
  await until(async () => !(await pendingSidebar.visible()), "the pending sidebar to hide");
  assert.equal((await serviceState()).hub.heldClosed, held.heldClosed);
  await reloadExtension(EXTENSION_IDS.sample);
  await until(
    async () => (await serviceState()).hub.heldClosed > held.heldClosed,
    "the held connection to close",
  );
  await fetch(`${config.testServiceUrl}/__test/delay-hub?enabled=false`);
  const pending = await until(async () => {
    const current = await readCloseRecord("sidebar-close.json");
    return current.opens.length > 0 ? current : null;
  }, "the pending session record");
  assert.deepEqual(
    pending.opens.map((open) => open.outcome),
    ["ERR_FRAME_CLOSING"],
  );
  const hub = (await serviceState()).hub;
  assert.equal(hub.held, hub.heldClosed);
  await untilStatus(EXTENSION_IDS.sample, "Active");
  pass("an unfinished createSession survives hiding and is aborted on extension reload");
}

type CloseRecord = {
  hookAt: number;
  closes: { reason: string; at: number }[];
  duringClose: { operation: string; outcome: string | null }[];
  duringHook: { operation: string; outcome: string | null }[];
  opens: { outcome: string | null }[];
};

function readCloseRecord(file: string): Promise<CloseRecord> {
  return readJson<CloseRecord>(join(storage(EXTENSION_IDS.sample), file));
}

/** 关闭期间（onClose 与关闭钩子中）新建会话与监听都被拒绝。New sessions and watchers are refused while closing. */
function assertRefusedWhileClosing(record: CloseRecord, file: string): void {
  assert.equal(record.duringHook.length, 2, `${file}: the closing hook tried both operations`);
  assert.equal(
    record.duringClose.length,
    record.closes.length * 2,
    `${file}: every onClose tried both operations`,
  );
  for (const attempt of [...record.duringClose, ...record.duringHook]) {
    assert.equal(attempt.outcome, "ERR_FRAME_CLOSING", `${file}: ${attempt.operation}`);
  }
}

async function otherStacks(): Promise<void> {
  for (const [id, name, text] of [
    [EXTENSION_IDS.reactTs, "React TS", "react-ts ok"],
    [EXTENSION_IDS.wasm, "WASM", "42"],
    [EXTENSION_IDS.vue, "Vue", "vue ok"],
    [EXTENSION_IDS.blazor, "Blazor", "blazor ok"],
  ] as const) {
    await goToExtensions();
    if ((await extensionStatus(id)) !== "Active") {
      await enable(id, name);
      await untilStatus(id, "Active");
    }
    await goToChat();
    await openMainView(`${id}:app`);
    const frame = await untilFrame(id, "mainView");
    await until(
      () =>
        evalFrame<string>(frame, "document.querySelector('#result')?.textContent ?? ''").then(
          (value) => value.includes(text),
        ),
      `${id} to render`,
      60_000,
    );
    pass(`${id} renders and completes context and storage calls`);
  }
}

/**
 * 执行 `action` 期间系统文件选择对话框直接返回 `path`：系统对话框无法自动操作。
 * While `action` runs the native file picker returns `path` right away: the native picker cannot be automated.
 */
async function withPickedPath(path: string, action: () => Promise<void>): Promise<void> {
  const original = dialog.showOpenDialog;
  dialog.showOpenDialog = (async () => ({
    canceled: false,
    filePaths: [path],
  })) as typeof dialog.showOpenDialog;
  try {
    await action();
  } finally {
    dialog.showOpenDialog = original;
  }
}

/**
 * 悬停 "Install extension" 按钮显示 tooltip，点击后在对话框中选择安装来源。
 * Hovering the Install extension button shows its tooltip; clicking it opens a dialog where `label` picks the source.
 */
async function chooseInstallSource(label: string): Promise<void> {
  const trigger = `document.querySelector('button[aria-label="Install extension"]')`;
  await untilHost(`Boolean(${trigger})`, "the Install extension button");
  await evalHost(`(() => {
    ${trigger}.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
    return true;
  })()`);
  await untilHost(
    `[...document.querySelectorAll('[data-slot="tooltip-content"]')].some((element) => element.textContent.includes("Install extension"))`,
    "the Install extension tooltip",
  );
  await evalHost(`${trigger}.click(); true`);
  await untilHost(
    `${OPEN_DIALOG}?.textContent.includes("Choose where to install the extension from.") === true`,
    "the install source dialog",
  );
  await clickText(label, OPEN_DIALOG);
  await untilHost(`!${OPEN_DIALOG}`, "the install source dialog to close");
}

async function zipInstall(): Promise<void> {
  await goToExtensions();
  await withPickedPath(join(config.fixtures, "sample-v2.zip"), async () => {
    await chooseInstallSource("Install from .zip");
    await expectConfirmation(
      "install",
      ["Version 1.1.0 · Replaces version 1.0.0"],
      "the version change",
    );
    await answerConfirmation("Replace");
  });
  await untilStatus(EXTENSION_IDS.sample, "Disabled");
  await untilHost(
    `document.querySelector('[data-extension-id="${EXTENSION_IDS.sample}"]').textContent.includes("Permission approval required")`,
    "the approval badge",
  );
  await enable(EXTENSION_IDS.sample, "Sample");
  await untilStatus(EXTENSION_IDS.sample, "Active");
  await until(
    async () =>
      (await readJson<string[]>(join(storage(EXTENSION_IDS.sample), "hooks.json"))).includes(
        "onInstalled:update:1.0.0",
      ),
    "onInstalled(update)",
  );
  pass(
    "installing a zip with a new permission disables the extension until approved, then calls onInstalled(update)",
  );
}

async function connectionChanges(): Promise<void> {
  type Entry = { project: { id: string } | null; conversation: { id: string } | null };
  const logFile = join(storage(EXTENSION_IDS.sample), "context-log.json");
  const log = async () => (existsSync(logFile) ? readJson<Entry[]>(logFile) : []);
  // 清空次数：project 从有值变为 null 的次数。Clears: transitions of project from a value to null.
  const clears = (entries: Entry[]) =>
    entries.filter(
      (entry, index) => index > 0 && entry.project === null && entries[index - 1].project !== null,
    ).length;
  const editProfile = async (label: string, change: { url?: string; token?: string }) => {
    await goToChat();
    // 对话页面写回当前 Project 后再修改。Edit once the chat page has written the current Project back.
    await until(
      async () => (await log()).at(-1)?.project?.id === config.projectId,
      `the current project (${label})`,
    );
    const start = (await log()).length - 1;
    await openSettingsPage("/settings/");
    await clickHost(`button[aria-label="Edit ${config.remoteProfile.name}"]`);
    if (change.url) await setInput("#server-profile-url", change.url);
    if (change.token) await setInput("#server-profile-token", change.token);
    await clickHost('[data-slot="dialog-content"][data-state="open"] button[type="submit"]');
    await untilHost(`!${OPEN_DIALOG}`, "the profile dialog to close");
    await until(
      async () => clears((await log()).slice(start)) > 0,
      `a context clear after ${label}`,
    );
    await delay(1500);
    const entries = (await log()).slice(start);
    assert.equal(clears(entries), 1, `${label}: ${JSON.stringify(entries)}`);
    assert.equal(entries.at(-1)?.project, null);
    assert.equal(entries.at(-1)?.conversation, null);
  };
  await editProfile("the URL change", {
    url: config.remoteProfile.baseUrl.replace("127.0.0.1", "localhost"),
  });
  await editProfile("the token change", { token: config.secondToken });
  const background = await untilFrame(EXTENSION_IDS.sample, "background");
  const projects = await api<{ id: string }[]>(background, "return api.context.listProjects();");
  assert.ok(projects.some((project) => project.id === config.projectId));
  await goToChat();
  pass("changing the profile URL or token clears the context once and requests keep working");
}

/** 文件树中名称为 name 的项（测试数据中的名称不重复）。The file tree item named name (names in the test data are unique). */
function treeItem(name: string): string {
  return `[...document.querySelectorAll('.agw-left-sidebar *')].find((element) => element.textContent === ${JSON.stringify(name)} && element.children.length === 0)`;
}

/**
 * 在 Files 中点击文件，`path` 中的目录依次展开。
 * Clicks a file in Files, expanding the directories in `path` on the way.
 */
async function clickFileInTree(path: string, pinned = false): Promise<void> {
  await goToChat();
  if (
    !(await evalHost<boolean>(
      `Boolean(document.querySelector('.agw-left-sidebar[data-view-id="agw.files"]'))`,
    ))
  ) {
    await clickHost('.agw-ribbon [data-entry-id="agw.ribbon.files"]');
  }
  const segments = path.split("/");
  for (const directory of segments.slice(0, -1)) {
    const row = `${treeItem(directory)}?.parentElement`;
    await untilHost(`Boolean(${row})`, `${directory}/ in the file tree`);
    if (!(await evalHost<boolean>(`Boolean(${row}.querySelector(".lucide-chevron-down"))`))) {
      await evalHost(`${row}.click(); true`);
    }
  }
  const item = treeItem(segments.at(-1)!);
  await untilHost(`Boolean(${item})`, `${path} in the file tree`);
  await evalHost(`(() => {
    const item = ${item};
    window.__fileClick = performance.timeOrigin + performance.now();
    item.click();
    if (${pinned}) {
      item.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
      item.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    }
    return true;
  })()`);
}

/** 在 Files 中点击文件并等待文件视图显示它。Clicks a file in Files and waits for the File view to show it. */
async function openFileInTree(path: string, pinned = false): Promise<string> {
  await clickFileInTree(path, pinned);
  const id = await selectedWorkspaceTab("agw.file", workspaceTabWithTitle(basename(path)));
  await untilHost(shownFileIs(basename(path)), `the file view to show ${path}`);
  return id;
}

function shownFileIs(name: string): string {
  return `document.querySelector('${ACTIVE_TAB}[data-tab-kind="file"] .agw-workspace-tab-title')?.textContent === ${JSON.stringify(name)} && Boolean(document.querySelector('${ACTIVE_WORKSPACE} .agw-file-content'))`;
}

function viewerTab(id: string): string {
  return `document.querySelector('${FILE_ACTIONS} [data-file-viewer-tab="${id}"]')`;
}

/**
 * 读取 Monaco 中可见行的文字，按位置排列，并将不换行空格还原为空格。
 * Reads Monaco's visible lines in position order and converts non-breaking spaces to regular spaces.
 */
function visibleMonacoText(editor: string): string {
  return `[...document.querySelectorAll(${JSON.stringify(`${editor} .view-line`)})]
    .map((line) => [parseFloat(line.style.top), line.textContent.replace(/\\u00a0/g, " ")])
    .sort((left, right) => left[0] - right[0])
    .map((entry) => entry[1])
    .join("\\n")`;
}

const FILE_DIFF = `${ACTIVE_WORKSPACE} [data-code-view="diff"]`;
const SOURCE_TEXT = visibleMonacoText(`${ACTIVE_WORKSPACE} [data-code-view="source"]`);
const MODIFIED_DIFF_TEXT = visibleMonacoText(`${FILE_DIFF} .editor.modified`);

function sourceIncludes(text: string): string {
  return `(${SOURCE_TEXT}).includes(${JSON.stringify(text)})`;
}

async function filesView(): Promise<void> {
  await openFileInTree("readme.md");
  // Markdown 文件默认由 Markdown extension 的 Mixed 打开，切换到 Source 显示原文。Markdown opens in the Markdown
  // extension's Mixed; Source shows the text.
  await untilHost(
    `${viewerTab(`${EXTENSION_IDS.markdown}:markdown`)}?.getAttribute("aria-selected") === "true"`,
    "the Mixed tab",
  );
  await selectViewer("source");
  await untilHost(sourceIncludes("hello cloud"), "the file content");
  await showChatTab();
  await untilHost(`Boolean(document.querySelector('${COMPOSER}'))`, "the composer");
  await clickHost('.agw-ribbon [data-entry-id="agw.ribbon.conversations"]');
  pass("the Files view opens file content and the chat composer survives switching back");
}

/** 宿主页面中元素的中心点，元素可见时返回。The center of a host page element once it is visible. */
function hostCenter(element: string) {
  return until(
    () =>
      evalHost<{ x: number; y: number } | null>(`(() => {
        const element = ${element};
        if (!element) return null;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 ? { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) } : null;
      })()`),
    element,
  );
}

/**
 * 使用临时 Git 仓库验证 agw:// 页面中的 Monaco worker、diff 插入行与修改侧的待发送评论。
 * Tests the agw:// Monaco worker, diff insertions and pending modified-side comments in a temporary Git repository.
 */
async function monacoDiffAndComments(): Promise<void> {
  const project = config.projectDirectory;
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: project, stdio: "pipe" });
  const diffFile = "extension-diff-fixture.txt";
  const markdownFile = "extension-diff-fixture.md";
  const imageFile = "extension-diff-fixture.png";
  const fixtureFiles = [diffFile, markdownFile, imageFile];
  const diffPath = join(project, diffFile);
  const markdownPath = join(project, markdownFile);
  const imagePath = join(project, imageFile);
  const markdown = await readFile(join(project, "readme.md"), "utf8");
  try {
    await writeFile(diffPath, "before\n");
    await writeFile(markdownPath, markdown);
    await copyFile(join(project, "images", "logo.png"), imagePath);
    git("init", "--quiet");
    git("add", ...fixtureFiles);
    git(
      "-c",
      "user.name=Agw Tests",
      "-c",
      "user.email=tests@agw.local",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "-m",
      "fixture",
    );
    await writeFile(diffPath, "before\nchanged line\n");
    await writeFile(markdownPath, `${markdown}changed line\n`);
    await copyFile(resolve("assets", "tray-icon.png"), imagePath);
    await showSidebarView("agw.files", "agw.ribbon.files");
    await clickHost("#diff-mode");
    // 等变更树加载完成，再点击 Unstaged 中的文件。Wait for the change tree, then click the file under Unstaged.
    await untilHost(`Boolean(${treeItem("Unstaged")})`, "the Unstaged group");
    await clickFileInTree(diffFile);
    await untilHost(shownFileIs(diffFile), "the diff view to show its fixture file");
    await untilHost(
      `Boolean(document.querySelector('${FILE_DIFF} .line-insert'))`,
      "the inserted line in the diff",
    );
    await untilHost(
      `(${MODIFIED_DIFF_TEXT}).includes("changed line")`,
      "the changed line in the modified side",
    );
    assert.equal(
      await evalHost<string>(`document.querySelector('[data-diff-side="modified"]').textContent`),
      "Working Tree",
    );

    // 鼠标移到修改侧第 2 行的行号上，按下行号旁的 "Add comment"。Hover modified line 2 and press its "Add comment".
    const lineNumber = `[...document.querySelectorAll('${FILE_DIFF} .editor.modified .line-numbers')].find((element) => element.textContent === "2")`;
    host().sendInputEvent({ type: "mouseMove", ...(await hostCenter(lineNumber)) });
    const button = await hostCenter(
      `document.querySelector('${FILE_DIFF} .editor.modified [aria-label="Add comment, line 2"]:not(.is-hidden)')`,
    );
    host().sendInputEvent({ type: "mouseMove", ...button });
    host().sendInputEvent({ type: "mouseDown", ...button, button: "left", clickCount: 1 });
    host().sendInputEvent({ type: "mouseUp", ...button, button: "left", clickCount: 1 });
    const textarea = `${ACTIVE_WORKSPACE} [data-comment-line="2"] textarea`;
    await setInput(textarea, "Changed in the working tree");
    await evalHost(
      `document.querySelector(${JSON.stringify(textarea)}).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })); true`,
    );
    await untilHost(
      `document.querySelector('${ACTIVE_WORKSPACE} [data-comment-line="2"]')?.textContent.includes("Changed in the working tree")`,
      "the comment on the modified side",
    );
    assert.deepEqual(
      consoleMessages.filter((entry) => entry.message.includes("Could not create web worker")),
      [],
    );

    // 评论成为输入框的待发送评论；清除后不影响之后的步骤。The comment becomes a pending comment; clearing it keeps later
    // steps unaffected.
    await showChatTab();
    await untilHost(
      `document.querySelector('${ACTIVE_WORKSPACE}')?.textContent.includes("1 code comment")`,
      "the pending code comment",
    );
    await clickHost(`${ACTIVE_WORKSPACE} button[aria-label="Clear pending code comments"]`);
    await untilHost(
      `!document.querySelector('${ACTIVE_WORKSPACE}')?.textContent.includes("1 code comment")`,
      "the cleared code comment",
    );
    await clickFileInTree(markdownFile);
    await untilHost(shownFileIs(markdownFile), "the diff view to show its Markdown fixture");
    await diffModeFileView(markdownPath, markdown, imageFile);
    await clickHost("#diff-mode");
    await untilHost(
      `document.querySelector("#diff-mode")?.getAttribute("aria-checked") === "false"`,
      "Diff mode off",
    );
    for (const file of fixtureFiles) {
      const tabId = await evalHost<string | null>(
        `${workspaceTabWithTitle(file)}?.dataset.tabId ?? null`,
      );
      if (!tabId) continue;
      await closeWorkspaceTab(tabId);
      await untilHost(`!document.querySelector('${workspaceTab(tabId)}')`, `${file} to close`);
    }
    pass(
      "Diff mode shows a working-tree change in Monaco's diff editor with its worker, and a modified-side comment becomes a pending code comment",
    );
  } finally {
    await Promise.all(fixtureFiles.map((file) => rm(join(project, file), { force: true })));
    await rm(join(project, ".git"), { recursive: true, force: true });
  }
}

const VIEW_FILE_BUTTON = `${FILE_ACTIONS} button[aria-label="View file"]`;
const VIEW_UNSAVED_FILE_BUTTON = `${FILE_ACTIONS} button[aria-label="View file, unsaved changes"]`;
const VIEW_CHANGES_BUTTON = `${FILE_ACTIONS} button[aria-label="View changes"]`;

async function diffModeFileView(
  markdownPath: string,
  markdown: string,
  imageFile: string,
): Promise<void> {
  await clickHost(VIEW_FILE_BUTTON);
  await untilHost(selectedViewerIs(MIXED_VIEWER), "the Mixed viewer in Diff mode");
  assert.deepEqual(await evalHost<string[]>(FILE_VIEWER_TABS), [
    MIXED_VIEWER,
    MARKDOWN_VIEWER,
    "source",
  ]);
  await untilHost(
    `Boolean(document.querySelector('${VIEW_CHANGES_BUTTON}'))`,
    "the View changes button",
  );
  await diffModeSourceEdits(markdownPath, markdown);

  await clickFileInTree(imageFile);
  await untilHost(
    `document.querySelector('${ACTIVE_WORKSPACE}')?.textContent.includes("Binary file; its contents are not shown.")`,
    "the binary diff",
  );
  await clickHost(VIEW_FILE_BUTTON);
  await untilHost(selectedViewerIs(IMAGE_VIEWER), "the Image viewer in Diff mode");
  assert.deepEqual(await evalHost<string[]>(FILE_VIEWER_TABS), [IMAGE_VIEWER, "source"]);
  pass(
    "Diff mode switches to the file view: Markdown opens in Mixed, Source edits survive returning to the diff " +
      "and a save shows in it, and a changed image opens in the Image viewer",
  );
}

async function diffModeSourceEdits(markdownPath: string, markdown: string): Promise<void> {
  await selectViewer("source");
  await untilHost(sourceIncludes("changed line"), "the file text in Source");
  await focusSourceEditor();
  moveSourceCursor("end");
  await typeInSource("file view edit");
  await untilHost(SOURCE_UNSAVED, "the unsaved Source edit");

  await clickHost(VIEW_CHANGES_BUTTON);
  await untilHost(
    `(${MODIFIED_DIFF_TEXT}).includes("changed line")`,
    "the diff after leaving Source",
  );
  await untilHost(
    `Boolean(document.querySelector('${VIEW_UNSAVED_FILE_BUTTON}'))`,
    "the unsaved mark on View file",
  );
  assert.equal((await evalHost<string>(MODIFIED_DIFF_TEXT)).includes("file view edit"), false);

  await clickHost(VIEW_UNSAVED_FILE_BUTTON);
  await untilHost(selectedViewerIs("source"), "Source after returning from the diff");
  await untilHost(sourceIncludes("file view edit"), "the preserved Source edit");
  await focusSourceEditor();
  saveInSource();
  await untilFileText(
    markdownPath,
    `${markdown}changed line\nfile view edit`,
    "the saved file view edit",
  );
  await untilHost(saveStatusIs("saved"), "the saved Source status");
  await clickHost(VIEW_CHANGES_BUTTON);
  await untilHost(
    `(${MODIFIED_DIFF_TEXT}).includes("file view edit")`,
    "the saved line in the diff",
  );
}

const MARKDOWN_VIEWER = `${EXTENSION_IDS.markdown}:preview`;

/** 文件标题行的 "More" 按钮。The file title row's "More" button. */
const MORE_BUTTON = `${FILE_ACTIONS} button[aria-label="More"]`;
/** 打开的 "More" 菜单第一行的查看器说明。The viewer info in the first row of the open "More" menu. */
const MORE_MENU_INFO = `${OPEN_MENU}?.querySelector('[data-slot="dropdown-menu-label"]')?.textContent`;

/**
 * 等待关闭中的菜单卸载，并等 Radix 在卸载后的 setTimeout(0) 中把焦点还给触发按钮；之后获得焦点的元素（例如 Source 的
 * 编辑器）不会再被拿走焦点。
 * Waits for closing menus to unmount and for Radix to return focus to the trigger in its setTimeout(0) after unmount,
 * so an element focused afterwards (such as Source's editor) keeps focus.
 */
async function untilMenusClosed(): Promise<void> {
  await untilHost(
    `!document.querySelector('[data-slot="dropdown-menu-content"]')`,
    "the menu to close",
  );
  await evalHost(NEXT_RENDERED_FRAME);
}

/** 打开文件标题行的 "More" 菜单并选择一项。Opens the file title row's "More" menu and chooses an entry. */
async function chooseFileHeaderEntry(text: string): Promise<void> {
  await openMenuAndWait(MORE_BUTTON);
  await clickText(text, OPEN_MENU);
  await untilMenusClosed();
}

/**
 * 文件标题行右侧各元素及其是否在窗口内可以点到，例如 `[["File views", true], ["More", true]]`。
 * The file title row's right-side items and whether each is clickable inside the window.
 */
const FILE_HEADER_ACTIONS = `(() => {
  const actions = document.querySelector('${FILE_ACTIONS}');
  const clickable = (element) => {
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return rect.right <= window.innerWidth && (hit === element || element.contains(hit));
  };
  return [...(actions?.children ?? [])].map((element) => [element.getAttribute("aria-label") ?? element.getAttribute("role"), clickable(element)]);
})()`;
/**
 * 等待独立确认窗口显示给定类型的确认，文字包含全部 `texts`。
 * Waits for the separate confirmation window to show a confirmation of the given kind whose text holds every `texts`.
 */
async function expectConfirmation(
  kind: string,
  texts: readonly string[],
  label: string,
): Promise<BrowserWindow> {
  return until(async () => {
    const window = visibleConfirmationWindow();
    if (!window) return null;
    const state = (await window.webContents.executeJavaScript(
      `(() => { const root = document.getElementById("confirmation"); return { kind: root?.dataset.kind ?? null, text: root?.innerText ?? "" }; })()`,
      true,
    )) as { kind: string | null; text: string };
    return state.kind === kind && texts.every((text) => state.text.includes(text)) ? window : null;
  }, label);
}

/** 没有显示中的确认窗口。No confirmation window is shown. */
function noConfirmation(): boolean {
  return visibleConfirmationWindow() === null;
}

function markdownText(includes: string): string {
  return `Boolean(document.querySelector("article.markdown-body")?.textContent.includes(${JSON.stringify(includes)}))`;
}

/** 选择 Preview：Markdown 文件默认由 Mixed 打开。Selects Preview; Markdown files open in Mixed by default. */
async function selectPreview(): Promise<void> {
  await selectViewer(MARKDOWN_VIEWER);
}

/** 用 Electron 创建可播放的短片和两页 PDF。Generate a playable clip and two PDF pages in Electron. */
async function markdownMedia(): Promise<void> {
  const fixture = new BrowserWindow({
    show: false,
    webPreferences: { backgroundThrottling: false },
  });
  try {
    const html = '<p style="break-after:page">First text</p><p>Second text</p>';
    await fixture.loadURL("data:text/html;charset=UTF-8," + encodeURIComponent(html));
    await writeFile(projectPath("notes/document.pdf"), await fixture.webContents.printToPDF({}));
    const bytes: ArrayBuffer = await fixture.webContents.executeJavaScript(`(async () => {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      const stream = canvas.captureStream(15);
      const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8" });
      const data = new Promise(resolve => recorder.ondataavailable = e => resolve(e.data.arrayBuffer()));
      recorder.start();
      for (let i = 0; i < 18; i++) {
        ctx.fillRect(i * 10, 0, 10, 30);
        await new Promise(resolve => setTimeout(resolve, 70));
      }
      recorder.stop();
      stream.getTracks().forEach(track => track.stop());
      return data;
    })()`);
    await writeFile(projectPath("notes/clip.webm"), new Uint8Array(bytes));
  } finally {
    fixture.destroy();
  }
  const logStart = consoleMessages.length;
  await openFileInTree("notes/media.md");
  const mixed = await mixedShowing(
    'Boolean(document.querySelector(".ProseMirror video"))',
    "media.md",
  );
  const check = async (frame: FrameHandle) => {
    await until(
      () =>
        evalFrame<boolean>(
          frame,
          `(() => {
      const video = document.querySelector(".media-embed video");
      return video?.readyState >= 1 && video.controls && video.paused
        && document.querySelector(".pdf-page-label")?.textContent === "2 / 2"
        && document.querySelector(".pdf-view .textLayer") !== null;
    })()`,
        ),
      "WebM metadata, PDF page fragment and text layer",
      30_000,
    );
    await clickInFrame(
      frame,
      'document.querySelector(".pdf-view [aria-label=\\"Previous page\\"]")',
    );
    await until(
      () =>
        evalFrame<boolean>(
          frame,
          'document.querySelector(".pdf-page-label")?.textContent === "1 / 2"',
        ),
      "the previous PDF page",
    );
    assert.ok(
      await evalFrame<boolean>(
        frame,
        'Boolean(document.querySelector(".media-embed[data-media-type=audio] button") && !document.querySelector(".media-embed audio"))',
      ),
    );
  };
  await check(mixed);
  await selectPreview();
  const preview = await untilViewerFrame(EXTENSION_IDS.markdown, "preview");
  await check(preview);
  assert.equal(
    consoleMessages
      .slice(logStart)
      .some(({ message }) => /violates.*Content Security Policy/iu.test(message)),
    false,
  );
  pass("Mixed and Preview decode a WebM, open a two-page PDF and defer external audio");
}

async function textEditorPreview(): Promise<void> {
  await openFileInTree("guide.md");
  await selectPreview();
  const firstPreview = await untilViewerFrame(EXTENSION_IDS.markdown, "preview");
  const rendered = `(() => {
    const article = document.querySelector("article.markdown-body");
    const image = article?.querySelector('img[alt="Logo"]');
    return article?.querySelector("h1")?.textContent === "Guide"
      && Boolean(article.querySelector("table td"))
      && Boolean(article.querySelector("pre code.hljs .hljs-keyword"))
      && Boolean(image?.src.startsWith("blob:") && image.complete && image.naturalWidth > 0);
  })()`;
  await until(() => evalFrame<boolean>(firstPreview, rendered), "the rendered Markdown");
  pass(
    "Markdown files open in the Markdown extension's Preview with headings, tables, highlighted code, and project images",
  );

  const structure = await evalFrame<Record<string, unknown>>(
    firstPreview,
    `(() => {
      const article = document.querySelector("article.markdown-body");
      return {
        headingId: Boolean(article.querySelector("h1#guide")),
        headCells: article.querySelectorAll("table thead th").length,
        cellParagraphs: article.querySelectorAll("table td p").length,
        footnoteReference: Boolean(article.querySelector('sup a[data-footnote-ref][href="#user-content-fn-note"]')),
        footnote: Boolean(article.querySelector("section.footnotes li#user-content-fn-note")),
        tasks: article.querySelectorAll("li.task-list-item input:enabled").length,
        highlighted: article.querySelector("details.callout[open] mark")?.textContent,
        boldElements: article.querySelectorAll("b").length,
        rawHtmlText: article.textContent.includes("<b>raw</b>"),
      };
    })()`,
  );
  assert.deepEqual(structure, {
    headingId: true,
    headCells: 2,
    cellParagraphs: 0,
    footnoteReference: true,
    footnote: true,
    tasks: 2,
    highlighted: "Highlighted text",
    boldElements: 0,
    rawHtmlText: true,
  });
  pass(
    "the Markdown extension's Preview renders heading ids, footnotes, task lists, and raw HTML as text",
  );
  const originalGuide = await readFile(projectPath("guide.md"), "utf8");
  const guideCheckbox = 'document.querySelector("article td input[type=checkbox]")';
  const taskCheckbox = 'document.querySelector("article li.task-list-item input")';
  await clickInFrame(firstPreview, guideCheckbox);
  const tableChecked = originalGuide.replace("[ ] alpha", "[x] alpha");
  await untilFileText(projectPath("guide.md"), tableChecked, "the table checkbox in Preview");
  await clickInFrame(firstPreview, taskCheckbox);
  await untilFileText(
    projectPath("guide.md"),
    tableChecked.replace("[x] done", "[ ] done"),
    "the list checkbox in Preview",
  );
  await selectViewer(MIXED_VIEWER);
  await mixedShowing(
    'document.querySelector(".ProseMirror td input")?.checked === true && document.querySelector(".ProseMirror li.task-item input")?.checked === false',
    "the two Preview edits in Mixed",
  );
  await selectPreview();
  await clickInFrame(firstPreview, taskCheckbox);
  await untilFileText(projectPath("guide.md"), tableChecked, "the restored task");
  await clickInFrame(firstPreview, guideCheckbox);
  await untilFileText(projectPath("guide.md"), originalGuide, "the restored table");

  // 文件标题行右侧只有切换按钮与 "More"；"More" 菜单中的 "Reload view" 用新的 frame 重新加载查看器。
  // The file title row's right side holds only the switch and "More"; "Reload view" in the "More" menu reloads the
  // viewer in a new frame.
  assert.deepEqual(await evalHost(FILE_HEADER_ACTIONS), [
    ["File views", true],
    ["More", true],
  ]);
  await chooseFileHeaderEntry("Reload view");
  await until(
    () => !runtime().registry.get(firstPreview.frameId),
    "the old Preview frame to close",
  );
  const preview = await untilViewerFrame(EXTENSION_IDS.markdown, "preview");
  await until(() => evalFrame<boolean>(preview, rendered), "the Markdown after reloading");
  pass("Reload view in the More menu reloads the viewer");

  // 文件查看器没有宿主标题条，来源显示在 "More" 菜单的第一行。
  // File viewers have no host title bar; the source shows in the first row of the "More" menu.
  assert.equal(
    await evalHost<boolean>(
      `Boolean(document.querySelector('${ACTIVE_WORKSPACE} .agw-extension-view-header'))`,
    ),
    false,
  );
  const pageBeforeInfo = runtime().registry.get(preview.frameId)!.pageId;
  await evalFrame(preview, "window.__infoProbe = 1; true");
  // 重新加载的查看器显示后再打开菜单：遮挡开始时 view 还没有显示就直接隐藏，没有截图。Open the menu once the
  // reloaded viewer shows: a view that is not showing yet when obscuring starts is hidden at once, without a snapshot.
  await until(
    () => preview.visible(),
    "the reloaded preview to show",
    undefined,
    () => overlayState(preview),
  );
  await openMenuAndWait(MORE_BUTTON);
  await untilHost(
    `${MORE_MENU_INFO}?.includes("Preview") && ${MORE_MENU_INFO}.includes("Markdown")`,
    "the viewer info in the More menu",
  );
  // 菜单覆盖 iframe 时保留文档与位置。The menu overlays the iframe while its document stays in place.
  assert.equal(await preview.visible(), true);
  assert.equal(
    await evalHost<boolean>(snapshotLoaded(preview.frameId)),
    false,
    await overlayState(preview),
  );
  await pressEscape();
  await untilHost(`!${OPEN_MENU}`, "the More menu to close");
  await until(() => preview.visible(), "the preview after the More menu closes");
  await untilHost(
    `!document.querySelector('[data-frame-id="${preview.frameId}"] img')`,
    "the preview snapshot to go away",
  );
  assert.equal(runtime().registry.get(preview.frameId)!.pageId, pageBeforeInfo);
  assert.equal(await evalFrame<number>(preview, "window.__infoProbe"), 1);
  // 文件标题行的边框与主区域两侧对齐，没有内边距留下的空隙。The file title row's border spans the main workspace edge to edge.
  const edges = await evalHost<{ header: [number, number]; main: [number, number] }>(`(() => {
    const header = document.querySelector('.agw-workspace-toolbar').getBoundingClientRect();
    const main = document.querySelector('.agw-main-workspace').getBoundingClientRect();
    return { header: [header.left, header.right], main: [main.left, main.right] };
  })()`);
  assert.deepEqual(edges.header, edges.main);
  pass("the first row of the More menu names the viewer and its extension");

  await selectViewer("source");
  await untilHost(sourceIncludes("[Notes](docs/notes.md)"), "the Markdown source");
  // 切换到 Source 时查看器隐藏并保留页面。Switching to Source hides the viewer and keeps its page.
  await until(async () => !(await preview.visible()), "the preview to hide");
  assert.ok(runtime().registry.get(preview.frameId)?.pageId);
  // 源码中的长行不撑宽主区；Source 时标题行仍有切换按钮与 "More"，都在窗口内可以点到。
  // Long source lines do not widen the main workspace; with Source the title row keeps the switch and "More", both
  // clickable inside the window.
  assert.equal(
    await evalHost<boolean>(
      `document.querySelector('.agw-main-workspace').getBoundingClientRect().right <= window.innerWidth`,
    ),
    true,
  );
  assert.deepEqual(await evalHost(FILE_HEADER_ACTIONS), [
    ["File views", true],
    ["More", true],
  ]);
  // "More" 菜单的第一行仍说明切换前的查看器，刷新项为 "Reload file"。The "More" menu's first row still describes the
  // viewer selected before the switch, and its reload entry is "Reload file".
  await openMenuAndWait(MORE_BUTTON);
  await untilHost(
    `${MORE_MENU_INFO}?.includes("Preview") && ${MORE_MENU_INFO}.includes("Markdown") && [...${OPEN_MENU}.querySelectorAll('[role="menuitem"]')].some((item) => item.textContent === "Reload file")`,
    "the viewer info and Reload file with Source selected",
  );
  await pressEscape();
  await untilHost(`!${OPEN_MENU}`, "the More menu to close");
  // "Reload file" 重新读取源码；新行写在开头，位于 Monaco 的可见区域中。"Reload file" reads the source again; the new
  // line goes first, inside Monaco's visible area.
  const guidePath = join(config.projectDirectory, "guide.md");
  const guide = await readFile(guidePath, "utf8");
  await writeFile(guidePath, `Reloaded source line.\n${guide}`);
  await chooseFileHeaderEntry("Reload file");
  await untilHost(sourceIncludes("Reloaded source line."), "the reloaded source");
  await writeFile(guidePath, guide);
  await selectPreview();
  await until(() => preview.visible(), "the preview to show again");

  await evalFrame(preview, `document.querySelector('a[href="docs/notes.md"]').click(); true`);
  await selectedWorkspaceTab("agw.file", workspaceTabWithTitle("notes.md"));
  await untilHost(shownFileIs("notes.md"), "docs/notes.md in the file view");
  await untilHost(selectedViewerIs(MIXED_VIEWER), "docs/notes.md in the default Mixed viewer");
  await selectPreview();
  const notesPreview = await untilViewerFrame(EXTENSION_IDS.markdown, "preview");
  await until(
    () => evalFrame<boolean>(notesPreview, markdownText("project notes")),
    "the notes preview",
  );
  assert.notEqual(notesPreview.frameId, preview.frameId);
  pass(
    "Source shows the text and a relative link opens its file in a new tab with its own Preview frame",
  );

  await openFileInTree("guide.md");
  await selectPreview();
  await until(() => evalFrame<boolean>(preview, markdownText("Example")), "the guide preview");
  await evalFrame(
    preview,
    `document.querySelector('a[href="https://example.com/docs"]').click(); true`,
  );
  await expectConfirmation(
    "open-link",
    ["https://example.com/docs", `Markdown (${EXTENSION_IDS.markdown})`],
    "the Open link confirmation",
  );
  await answerConfirmation("Cancel");
  await untilHost(shownFileIs("guide.md"), "the guide to stay open");
  pass("an external link asks in the separate confirmation window before opening the browser");

  await disable(EXTENSION_IDS.markdown);
  await untilStatus(EXTENSION_IDS.markdown, "Disabled", 10_000);
  assert.equal(frames(EXTENSION_IDS.markdown).length, 0);
  await openFileInTree("guide.md");
  await untilHost(
    `!document.querySelector('${FILE_ACTIONS} [data-file-viewer-tab]') && ${sourceIncludes("[Notes](docs/notes.md)")}`,
    "the Markdown source without viewers",
  );
  await enable(EXTENSION_IDS.markdown, "Markdown");
  await untilStatus(EXTENSION_IDS.markdown, "Active");
  await openFileInTree("readme.md");
  await selectPreview();
  const enabled = await untilViewerFrame(EXTENSION_IDS.markdown, "preview");
  await until(() => evalFrame<boolean>(enabled, markdownText("hello cloud")), "the readme preview");
  pass(
    "disabling the Markdown extension leaves only the source, and enabling it again restores the preview",
  );
}

const EXCALIDRAW_VIEWER = `${EXTENSION_IDS.excalidraw}:editor`;
// 测试写到磁盘上的 Excalidraw 场景，元素的其余字段由 restore 补全。A scene the test writes to disk; restore fills the
// other element fields.
const DIAGRAM_ON_DISK = {
  type: "excalidraw",
  version: 2,
  source: "https://excalidraw.com",
  elements: [] as {
    id: string;
    type: string;
    x: number;
    y: number;
    width: number;
    height: number;
    isDeleted?: boolean;
  }[],
  appState: { viewBackgroundColor: "#ffffff" },
  files: {},
};
const UNSAVED_MARKER = `Boolean(${viewerTab(EXCALIDRAW_VIEWER)}?.querySelector('[aria-label="Unsaved changes"]'))`;
// Excalidraw 根元素的主题，没有根元素时为 null。The theme of the Excalidraw root, or null without one.
const EXCALIDRAW_THEME = `(() => {
  const root = document.querySelector(".excalidraw");
  return root ? (root.classList.contains("theme--dark") ? "dark" : "light") : null;
})()`;
// 静态画布上的深色像素数，画布尚未渲染时为 -1；暗色主题只给画布加 CSS 滤镜，像素仍是浅色主题。
// Dark pixels on the static canvas, or -1 before it renders; the dark theme only adds a CSS filter, so pixels stay light.
const DRAWN_PIXELS = `(() => {
  const canvas = document.querySelector("canvas.excalidraw__canvas.static");
  if (!canvas || canvas.width === 0) return -1;
  const data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
  let count = 0;
  for (let index = 0; index < data.length; index += 4) if (data[index] < 128) count += 1;
  return count;
})()`;

/** 将按键发送到 Chromium 中当前聚焦的元素。Dispatches a key to Chromium's focused element. */
async function pressBrowserKey(
  contents: WebContents,
  keyCode: string,
  modifiers: ("meta" | "control" | "shift" | "alt")[] = [],
): Promise<void> {
  const key = keyCode === "Right" ? "ArrowRight" : keyCode;
  const specialKeys: Record<string, number> = { Enter: 13, Escape: 27, End: 35, ArrowRight: 39 };
  const upper = key.toUpperCase();
  const text = modifiers.some((modifier) => modifier !== "shift")
    ? undefined
    : key.length === 1
      ? modifiers.includes("shift")
        ? upper
        : key
      : key === "Enter"
        ? "\r"
        : undefined;
  const params = {
    key: text && key.length === 1 ? text : key,
    code: key.length === 1 ? `Key${upper}` : key,
    windowsVirtualKeyCode: specialKeys[key] ?? upper.charCodeAt(0),
    modifiers: browserModifiers(modifiers),
  };
  const debuggerApi = browserDebugger(contents);
  await debuggerApi.sendCommand("Input.dispatchKeyEvent", {
    ...params,
    type: text ? "keyDown" : "rawKeyDown",
    text,
  });
  await debuggerApi.sendCommand("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
}

/** 在 frame 中按下并松开一个键。Presses and releases a key in a frame. */
async function pressKey(
  frame: FrameHandle,
  keyCode: string,
  modifiers: ("meta" | "control" | "shift" | "alt")[] = [],
): Promise<void> {
  const contents = frame.contents;
  await frame.focus();
  const workspaceShortcut =
    (frame.kind === "workspaceDialog" && keyCode === "Escape") ||
    (keyCode === "w" && modifiers.length === 1 && modifiers[0] === MOD);
  if (frame.embedded && !workspaceShortcut) return pressBrowserKey(contents, keyCode, modifiers);
  contents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
  if (modifiers.length === 0) contents.sendInputEvent({ type: "char", keyCode });
  contents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
}

function* dragEvents(
  start: { x: number; y: number },
  end: { x: number; y: number },
): Generator<FrameMouseInput> {
  yield { type: "mouseMove", ...start };
  yield { type: "mouseDown", ...start, button: "left", clickCount: 1 };
  for (let step = 1; step <= 5; step += 1) {
    yield {
      type: "mouseMove",
      x: Math.round(start.x + ((end.x - start.x) * step) / 5),
      y: Math.round(start.y + ((end.y - start.y) * step) / 5),
      modifiers: ["leftbuttondown"],
    };
  }
  yield { type: "mouseUp", ...end, button: "left", clickCount: 1 };
}

/** 向 WebContents 发送鼠标拖动事件。Drags with the left button in a WebContents. */
function drag(
  contents: WebContents,
  start: { x: number; y: number },
  end: { x: number; y: number },
) {
  for (const event of dragEvents(start, end)) contents.sendInputEvent(event);
}

async function dragFrame(
  frame: FrameHandle,
  start: { x: number; y: number },
  end: { x: number; y: number },
) {
  if (frame.embedded)
    await evalHost(
      "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))",
    );
  for (const event of dragEvents(start, end)) await frame.mouse(event);
}

async function excalidrawEditor(): Promise<void> {
  const drawOnCanvas = async (
    frame: FrameHandle,
    start: { x: number; y: number },
    end: { x: number; y: number },
  ) => {
    const hit = `document.elementFromPoint(${start.x}, ${start.y})`;
    await until(
      () => evalFrame(frame, `${hit}?.matches("canvas.excalidraw__canvas.interactive") === true`),
      "the interactive Excalidraw canvas at the drag origin",
      undefined,
      () => evalFrame(frame, `${hit}?.className.toString() ?? "No element"`),
    );
    await dragFrame(frame, start, end);
  };
  const diagramPath = join(config.projectDirectory, "diagram.excalidraw");
  const diagramTab = await openFileInTree("diagram.excalidraw");
  await untilHost(
    `${viewerTab(EXCALIDRAW_VIEWER)}?.getAttribute("aria-selected") === "true"`,
    "the Excalidraw tab",
  );
  const editor = await untilViewerFrame(EXTENSION_IDS.excalidraw, "editor");
  await until(
    async () => (await evalFrame<number>(editor, DRAWN_PIXELS)) > 0,
    "the restored diagram",
  );
  await delay(500);
  assert.equal(await evalHost<boolean>(UNSAVED_MARKER), false);
  pass("Excalidraw files open in the Excalidraw editor with the saved scene");

  await selectViewer("source");
  await untilHost(sourceIncludes('"elements"'), "the Excalidraw source");
  assert.deepEqual(await evalHost(FILE_HEADER_ACTIONS), [
    ["File views", true],
    ["More", true],
  ]);
  await selectViewer(EXCALIDRAW_VIEWER);
  await until(() => editor.visible(), "the editor to show again");
  pass("with Source selected the Excalidraw file keeps the switch and the More menu");

  await pressKey(editor, "r");
  await until(
    () =>
      evalFrame<boolean>(
        editor,
        `document.querySelector('[data-testid="toolbar-rectangle"]')?.checked === true`,
      ),
    "the rectangle tool",
  );
  const { width, height } = await editor.bounds();
  const start = { x: Math.round(width * 0.55), y: Math.round(height * 0.65) };
  await drawOnCanvas(editor, start, { x: start.x + 120, y: start.y + 80 });
  await untilHost(UNSAVED_MARKER, "the unsaved marker");

  await openFileInTree("guide.md");
  assert.equal(noConfirmation(), true);
  await activateWorkspaceTab(diagramTab, "agw.file");
  await closeWorkspaceTab(diagramTab);
  await expectConfirmation(
    "discard-unsaved",
    ["diagram.excalidraw", "Excalidraw"],
    "the discard confirmation before closing the diagram tab",
  );
  await answerConfirmation("Cancel");
  assert.equal(await evalHost<boolean>(shownFileIs("diagram.excalidraw")), true);
  assert.equal(await evalHost<boolean>(UNSAVED_MARKER), true);

  await clickHost('a[aria-label="Settings"]');
  await expectConfirmation(
    "discard-unsaved",
    ["diagram.excalidraw"],
    "the discard confirmation before Settings",
  );
  await answerConfirmation("Cancel");
  assert.equal(await evalHost<boolean>("location.pathname.startsWith('/desktop/chat')"), true);
  pass(
    "an edited diagram stays open while opening files and asks before closing or leaving for Settings",
  );

  // 同一个文件重新显示时文档会话不读取，未保存的矩形与画布保留。Showing the same file again does not read, so the
  // unsaved rectangle and the canvas stay.
  const drawn = await evalFrame<number>(editor, DRAWN_PIXELS);
  await selectViewer("source");
  await until(async () => !(await editor.visible()), "the editor to hide");
  await selectViewer(EXCALIDRAW_VIEWER);
  await until(() => editor.visible(), "the editor to show again");
  await delay(500);
  assert.equal(await evalHost<boolean>(UNSAVED_MARKER), true);
  assert.equal(await evalFrame<number>(editor, DRAWN_PIXELS), drawn);
  pass("showing the same Excalidraw file again keeps its unsaved drawing");

  // Mod+Shift+S 是 Excalidraw 自己的“保存到磁盘”：不打开保存对话框，也不写入文件，保存只经过文档会话。系统保存对话框
  // 无法自动操作，这里记录页面对 showSaveFilePicker 的调用与 session 中的下载，并在 window 的捕获阶段记录按键。
  // Mod+Shift+S is Excalidraw's own "save to disk": it opens no save dialog and writes nothing, so saving goes only
  // through the document session. The native save dialog cannot be automated, so the page's showSaveFilePicker calls
  // and the session's downloads are recorded, and the key is recorded in the window's capture phase.
  const sceneBeforeSaveAs = await readFile(diagramPath, "utf8");
  const pickerSupported = await evalFrame<boolean>(
    editor,
    `(() => {
      const supported = typeof window.showSaveFilePicker === "function";
      window.__saveAsCalls = 0;
      window.showSaveFilePicker = async () => {
        window.__saveAsCalls += 1;
        throw new DOMException("The user aborted a request.", "AbortError");
      };
      window.__saveAsKeys = [];
      window.addEventListener("keydown", (event) => {
        if (event.key.toLowerCase() === "s") window.__saveAsKeys.push({ shift: event.shiftKey, prevented: event.defaultPrevented });
      }, true);
      return supported;
    })()`,
  );
  const downloads: string[] = [];
  const onDownload = (_event: Electron.Event, item: Electron.DownloadItem) => {
    downloads.push(item.getFilename());
    item.cancel();
  };
  editor.contents.session.on("will-download", onDownload);
  try {
    await pressKey(editor, "s", [MOD, "shift"]);
    await until(
      () => evalFrame<boolean>(editor, "window.__saveAsKeys.length > 0"),
      "the Mod+Shift+S keydown",
    );
    await delay(1000);
  } finally {
    editor.contents.session.off("will-download", onDownload);
  }
  console.log(`showSaveFilePicker in the Excalidraw page: ${pickerSupported}`);
  assert.deepEqual(
    {
      keys: await evalFrame(editor, "window.__saveAsKeys"),
      pickerCalls: await evalFrame<number>(editor, "window.__saveAsCalls"),
      downloads,
      excalidrawDialog: await evalFrame<boolean>(
        editor,
        `Boolean(document.querySelector(".excalidraw .Modal, .excalidraw .Dialog"))`,
      ),
      hostDialog: !noConfirmation(),
      unsaved: await evalHost<boolean>(UNSAVED_MARKER),
      sceneUnchanged: (await readFile(diagramPath, "utf8")) === sceneBeforeSaveAs,
    },
    {
      keys: [{ shift: true, prevented: true }],
      pickerCalls: 0,
      downloads: [],
      excalidrawDialog: false,
      hostDialog: false,
      unsaved: true,
      sceneUnchanged: true,
    },
  );
  pass("Mod+Shift+S in Excalidraw opens no save dialog and writes nothing");

  await pressKey(editor, "s", [MOD]);
  await until(async () => {
    const scene = JSON.parse(await readFile(diagramPath, "utf8")) as {
      elements: { type: string; isDeleted: boolean }[];
    };
    return scene.elements.filter((element) => !element.isDeleted).length === 3;
  }, "the saved diagram");
  await untilHost(`!${UNSAVED_MARKER}`, "the unsaved marker to clear");
  assert.equal(noConfirmation(), true);
  await openFileInTree("guide.md");
  assert.equal(noConfirmation(), true);
  await until(async () => !(await editor.visible()), "the Excalidraw frame to hide");
  pass("saving writes the new element and later file changes need no confirmation");

  // 冲突：保存时磁盘上的场景已被其他写入方修改。A conflict: the scene on disk was changed by another writer.
  await openFileInTree("diagram.excalidraw");
  const conflicted = await untilViewerFrame(EXTENSION_IDS.excalidraw, "editor");
  assert.equal(conflicted.frameId, editor.frameId);
  await until(
    () =>
      evalFrame<boolean>(
        conflicted,
        `(${DRAWN_PIXELS}) > 0 && !document.querySelector(".editor > .status.overlay")`,
      ),
    "the saved diagram on the canvas",
  );
  await pressKey(conflicted, "r");
  await until(
    () =>
      evalFrame<boolean>(
        conflicted,
        `document.querySelector('[data-testid="toolbar-rectangle"]')?.checked === true`,
      ),
    "the rectangle tool",
  );
  const bounds = await conflicted.bounds();
  const third = { x: Math.round(bounds.width * 0.55), y: Math.round(bounds.height * 0.45) };
  await drawOnCanvas(conflicted, third, { x: third.x + 100, y: third.y + 60 });
  await untilHost(UNSAVED_MARKER, "the unsaved marker for the conflict");
  type Scene = typeof DIAGRAM_ON_DISK;
  const readScene = async () => JSON.parse(await readFile(diagramPath, "utf8")) as Scene;
  const writeScene = (scene: Scene) =>
    writeFile(diagramPath, `${JSON.stringify(scene, null, 2)}\n`);
  const liveElements = (scene: Scene) => scene.elements.filter((element) => !element.isDeleted);
  await writeScene({
    ...DIAGRAM_ON_DISK,
    elements: [{ id: "disk", type: "diamond", x: 100, y: 300, width: 80, height: 80 }],
  });
  await pressKey(conflicted, "s", [MOD]);
  await expectConflictDialog("Excalidraw", "diagram.excalidraw", conflicted);
  await answerConfirmation("Overwrite");
  await untilHost(`!${UNSAVED_MARKER}`, "the unsaved marker to clear");
  const overwritten = await readScene();
  assert.deepEqual(
    liveElements(overwritten)
      .map((element) => element.type)
      .sort(),
    ["ellipse", "rectangle", "rectangle", "rectangle"],
  );
  assert.equal(
    overwritten.elements.some((element) => element.id === "disk"),
    false,
  );
  pass(
    "saving over a changed diagram shows the Excalidraw conflict dialog, and Overwrite writes the new rectangle",
  );

  // 没有修改时重新显示读取磁盘上的新场景，未保存标记不出现。Showing again with no changes reads the new scene from
  // disk without the unsaved marker appearing.
  await selectViewer("source");
  await until(async () => !(await conflicted.visible()), "the editor to hide");
  const beforeRefresh = await evalFrame<number>(conflicted, DRAWN_PIXELS);
  await writeScene({
    ...overwritten,
    elements: [
      ...overwritten.elements,
      { id: "added", type: "diamond", x: 100, y: 320, width: 200, height: 200 },
    ],
  });
  await selectViewer(EXCALIDRAW_VIEWER);
  let markerSeen = false;
  await until(async () => {
    if (await evalHost<boolean>(UNSAVED_MARKER)) markerSeen = true;
    return (await evalFrame<number>(conflicted, DRAWN_PIXELS)) !== beforeRefresh;
  }, "the refreshed diagram");
  await delay(500);
  assert.equal(markerSeen || (await evalHost<boolean>(UNSAVED_MARKER)), false);
  pass("showing the unchanged diagram again reads the file from disk without an unsaved marker");

  // 场景打开期间切换宿主主题，画布随之切换。The host theme changes while the scene is open and the canvas follows.
  const startTheme = await evalHost<"light" | "dark">(
    `document.querySelector('[aria-label="Use dark theme"]') ? "light" : "dark"`,
  );
  const otherTheme = startTheme === "light" ? "dark" : "light";
  const canvasThemeIs = (theme: "light" | "dark") => async () =>
    (await evalFrame<string | null>(conflicted, EXCALIDRAW_THEME)) === theme;
  await until(canvasThemeIs(startTheme), `the ${startTheme} Excalidraw canvas`);
  await clickHost(`[aria-label="Use ${otherTheme} theme"]`);
  await until(canvasThemeIs(otherTheme), `the ${otherTheme} Excalidraw canvas`);
  pass("a host theme change while a scene is open switches the Excalidraw canvas theme");

  // Reload 放弃画布上的修改并显示磁盘上的场景，载入后不出现未保存标记。Reload discards the canvas changes and shows the
  // scene on disk, with no unsaved marker after loading.
  await pressKey(conflicted, "r");
  const fourth = { x: Math.round(bounds.width * 0.55), y: Math.round(bounds.height * 0.3) };
  await drawOnCanvas(conflicted, fourth, { x: fourth.x + 100, y: fourth.y + 60 });
  await untilHost(UNSAVED_MARKER, "the unsaved marker for another rectangle");
  const beforeReload = await evalFrame<number>(conflicted, DRAWN_PIXELS);
  const reloaded = {
    ...DIAGRAM_ON_DISK,
    elements: [{ id: "reloaded", type: "rectangle", x: 0, y: 0, width: 120, height: 90 }],
  };
  await writeScene(reloaded);
  await pressKey(conflicted, "s", [MOD]);
  await expectConflictDialog("Excalidraw", "diagram.excalidraw", conflicted);
  await answerConfirmation("Reload");
  await untilHost(`!${UNSAVED_MARKER}`, "the unsaved marker to clear after Reload");
  // 画布不再是 Reload 之前的绘制结果。The canvas no longer shows the drawing from before Reload.
  await until(
    async () => (await evalFrame<number>(conflicted, DRAWN_PIXELS)) !== beforeReload,
    "the diagram on disk on the canvas",
  );
  await delay(500);
  assert.equal(await evalHost<boolean>(UNSAVED_MARKER), false);
  assert.deepEqual(await readScene(), reloaded);
  pass("Reload shows the diagram on disk and leaves no unsaved marker");

  // 主题切换之后载入的场景保持宿主主题。A scene loaded after the theme change keeps the host theme.
  assert.equal(await canvasThemeIs(otherTheme)(), true);
  await clickHost(`[aria-label="Use ${startTheme} theme"]`);
  await until(canvasThemeIs(startTheme), `the ${startTheme} Excalidraw canvas again`);
  pass("a scene loaded after a host theme change keeps the host theme");

  await openFileInTree("guide.md");
  assert.equal(noConfirmation(), true);
  await until(async () => !(await conflicted.visible()), "the Excalidraw frame to hide");
  pass("after an Overwrite or a Reload, other files open without confirmation");

  await openFileInTree("blank.excalidraw");
  const blank = await untilViewerFrame(EXTENSION_IDS.excalidraw, "editor");
  await until(async () => (await evalFrame<number>(blank, DRAWN_PIXELS)) === 0, "the blank canvas");
  assert.equal(
    await evalFrame<boolean>(blank, `Boolean(document.querySelector(".status-error"))`),
    false,
  );
  await delay(500);
  assert.equal(await evalHost<boolean>(UNSAVED_MARKER), false);

  // 离开对话页面会关闭查看器，所以在最后检查被拦截的请求。Leaving the chat page closes viewers, so blocked requests come last.
  await goToExtensions();
  await clickText(
    "Details",
    `document.querySelector('[data-extension-id="${EXTENSION_IDS.excalidraw}"]')`,
  );
  await untilHost(
    `Boolean(document.querySelector('[data-extension-id="${EXTENSION_IDS.excalidraw}"] [data-slot="collapsible-content"][data-state="open"]'))`,
    "the Excalidraw details",
  );
  assert.equal(
    await evalHost<string | null>(
      `document.querySelector('[data-extension-id="${EXTENSION_IDS.excalidraw}"] [data-testid="blocked-requests"]')?.textContent ?? null`,
    ),
    null,
  );
  await goToChat();
  pass("an empty file opens as a blank canvas and Excalidraw loads without blocked requests");
}

/* ---------- Markdown extension 与 todo-editor Markdown extension and todo-editor ---------- */

const MIXED_VIEWER = `${EXTENSION_IDS.markdown}:markdown`;
const FILE_VIEWER_TABS = `[...document.querySelectorAll('${FILE_ACTIONS} [data-file-viewer-tab]')].map((tab) => tab.getAttribute("data-file-viewer-tab"))`;
/** 宿主文件名后的保存状态。The save status after the host's file name. */
function saveStatusIs(status: string): string {
  return `document.querySelector('${ACTIVE_WORKSPACE} [data-file-save-status]')?.getAttribute("data-file-save-status") === ${JSON.stringify(status)}`;
}
const EDITOR = `document.querySelector(".ProseMirror")`;
/** 文件视图中 Source 的区域。Source's area in the File view. */
const SOURCE_AREA = `${ACTIVE_WORKSPACE} .agw-file-source`;
const SOURCE_STATUS = `(document.querySelector('${SOURCE_AREA} [data-code-view-status-bar]')?.textContent ?? "")`;
const SOURCE_ERROR = `(document.querySelector('${SOURCE_AREA} [data-source-error]')?.textContent ?? "")`;
/** 状态栏的编码按钮（状态栏中第一个弹出菜单按钮）。The status bar's encoding button, its first popup button. */
const SOURCE_ENCODING_BUTTON = `document.querySelector('${SOURCE_AREA} [data-code-view-status-bar] button[aria-haspopup="menu"]')`;
/** Source 的编辑器获得焦点。Source's editor has focus. */
const SOURCE_FOCUSED = `Boolean(document.querySelector('${SOURCE_AREA} [data-code-view="source"] .monaco-editor')?.contains(document.activeElement))`;
/** Source 有未保存修改。Source has unsaved changes. */
const SOURCE_UNSAVED = saveStatusIs("unsaved");

/** 状态栏弹出菜单中文字为 text 的项。The item of a status bar popup menu with the text `text`. */
function sourceMenuItem(text: string): string {
  return `[...document.querySelectorAll('${SOURCE_AREA} [data-code-view-status-bar] [role="menuitem"]')].find((item) => item.textContent === ${JSON.stringify(text)})`;
}

function unsavedIn(viewerId: string): string {
  return `Boolean(${viewerTab(viewerId)}?.querySelector('[aria-label="Unsaved changes"]'))`;
}

function selectedViewerIs(viewerId: string): string {
  return `${viewerTab(viewerId)}?.getAttribute("aria-selected") === "true"`;
}

/** 查看器已选中，文件名后显示 "Saved"。The viewer is selected and "Saved" shows after the file name. */
function savedIn(viewerId: string): string {
  return `${selectedViewerIs(viewerId)} && ${saveStatusIs("saved")}`;
}

function projectPath(path: string): string {
  return join(config.projectDirectory, ...path.split("/"));
}

async function selectViewer(viewerId: string): Promise<void> {
  await clickHostElement(viewerTab(viewerId));
  await untilHost(selectedViewerIs(viewerId), `the ${viewerId} tab`);
}

/** Mixed 中文字包含 text 的顶层块，tag 为块的选择器。The top-level Mixed block containing text; tag selects the block. */
function mixedBlock(text: string, tag = "*"): string {
  return `[...document.querySelectorAll(".ProseMirror > ${tag}")].find((block) => block.textContent.includes(${JSON.stringify(text)}))`;
}

/**
 * 等待 frame 渲染完下一帧：requestAnimationFrame 中排入的任务在这一帧的布局与 ResizeObserver 回调之后运行，
 * 读取的是这一帧渲染的布局（例如 floating-ui 在下一帧修正的弹出层位置）。
 * Waits until the frame has rendered its next frame: a task queued from requestAnimationFrame runs after that frame's
 * layout and ResizeObserver callbacks, so reads see the layout of that frame (for example a popup position floating-ui
 * corrects in the next frame).
 */
const NEXT_RENDERED_FRAME = `new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)))`;

/** 渲染完下一帧后 frame 中元素的中心点，以及这一点是否点到元素本身。An element's center in a frame once the frame has
 *  rendered its next frame, and whether that point hits it. */
function centerOf(frame: FrameHandle, element: string) {
  return evalFrame<{ x: number; y: number; hit: boolean } | null>(
    frame,
    `(async () => {
      await ${NEXT_RENDERED_FRAME};
      const element = ${element};
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      return { x, y, hit: rect.width > 0 && (hit === element || element.contains(hit)) };
    })()`,
  );
}

async function clickFrameAt(
  frame: FrameHandle,
  point: { x: number; y: number },
  button: "left" | "right" = "left",
  modifiers: ("meta" | "control")[] = [],
  clickCount = 1,
) {
  const position = { x: Math.round(point.x), y: Math.round(point.y), modifiers };
  await frame.mouse({ type: "mouseMove", ...position });
  await frame.mouse({ type: "mouseDown", ...position, button, clickCount });
  await frame.mouse({ type: "mouseUp", ...position, button, clickCount });
}

/** 用鼠标点击 frame 中可以点到的元素。Clicks a hittable element in a frame with the mouse. */
async function clickInFrame(
  frame: FrameHandle,
  element: string,
  modifiers: ("meta" | "control")[] = [],
  { scroll = true }: { scroll?: boolean } = {},
): Promise<void> {
  const window = hooks.mainWindow()!;
  app.focus({ steal: true });
  window.focus();
  await until(
    async () =>
      window.isVisible() &&
      !window.isMinimized() &&
      (await frame.visible()) &&
      (await evalFrame<boolean>(frame, `document.visibilityState === "visible"`)),
    `frame ${frame.frameId} to be visible before clicking ${element}`,
    undefined,
    () => overlayState(frame),
  );
  // 排版可能让目标超出可见区，点击前将其滚动到可见位置。Typography can push targets off-screen. Scroll them into view before clicking.
  // `/` 菜单先显示在光标下方，floating-ui 下一帧定位。The `/` menu starts below the caret. floating-ui moves it on the next frame.
  // 过早滚动会移动整个页面，导致点击别的选项。Scrolling too early can shift the page and make the click hit another option.
  // 等渲染完成再滚动和执行 centerOf，点击才能命中。Scroll and hit-test with centerOf after layout so the click hits.
  // 对 sticky 大纲项调用 scrollIntoView 会滚动页面。Calling scrollIntoView on a sticky outline item scrolls the page.
  if (scroll) {
    await until(
      () =>
        evalFrame<boolean>(
          frame,
          `(async () => {
            if (!(${element})) return false;
            await ${NEXT_RENDERED_FRAME};
            const element = ${element};
            if (!element) return false;
            element.scrollIntoView({ block: "center" });
            return true;
          })()`,
        ),
      `${element} to exist`,
      undefined,
      () => overlayState(frame),
    );
  }
  const point = await until(
    async () => {
      const center = await centerOf(frame, element);
      return center?.hit ? center : null;
    },
    `${element} to be clickable`,
    undefined,
    () => overlayState(frame),
  );
  await frame.focus();
  await clickFrameAt(frame, point, "left", modifiers);
}

/**
 * 把可编辑区域中的光标放在元素末尾，或元素中文字 `after` 之后；ProseMirror 在 selectionchange 时读取。
 * Puts the caret at the end of an element in an editable area, or after the text `after` in it; ProseMirror reads
 * it on selectionchange.
 */
async function placeCaret(frame: FrameHandle, element: string, after?: string): Promise<void> {
  await frame.focus();
  await evalFrame(
    frame,
    `(() => {
      const element = ${element};
      element.closest('[contenteditable="true"]').focus();
      const range = document.createRange();
      const after = ${JSON.stringify(after ?? null)};
      if (after === null) {
        // 元素中最后一段文字的末尾。The end of the element's last text.
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        let last = null;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) last = node;
        if (last) range.setStart(last, last.data.length);
        else range.selectNodeContents(element);
        range.collapse(!!last);
      } else {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node && !node.data.includes(after)) node = walker.nextNode();
        if (!node) throw new Error("The text " + after + " is not in the element.");
        range.setStart(node, node.data.indexOf(after) + after.length);
        range.collapse(true);
      }
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return true;
    })()`,
  );
  await delay(200);
}

/** 选中可编辑区域中元素里的文字 text。Selects the text in an element of an editable area. */
async function selectTextIn(frame: FrameHandle, element: string, text: string): Promise<void> {
  await frame.focus();
  await evalFrame(
    frame,
    `(() => {
      const element = ${element};
      element.closest('[contenteditable="true"]').focus();
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node && !node.data.includes(${JSON.stringify(text)})) node = walker.nextNode();
      const start = node.data.indexOf(${JSON.stringify(text)});
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + ${text.length});
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return true;
    })()`,
  );
  await delay(200);
}

/** 向 frame 中获得焦点的元素输入文字。Types text into the focused element of a frame. */
async function typeIn(frame: FrameHandle, text: string): Promise<void> {
  await frame.focus();
  if (frame.embedded) {
    // 在 iframe 文档内触发输入，使用该编辑器的选区。Insert text in the iframe document using the editor's selection.
    assert.equal(
      await evalFrame(frame, `document.execCommand("insertText", false, ${JSON.stringify(text)})`),
      true,
    );
    return;
  }
  await frame.contents.insertText(text);
}

function saveIn(frame: FrameHandle): Promise<void> {
  return pressKey(frame, "s", [MOD]);
}

/** 在宿主页面按下并松开一个键，焦点所在的元素接收。Presses and releases a key in the host page's focused element. */
function pressHostKey(
  keyCode: string,
  modifiers: ("meta" | "control" | "shift" | "alt")[] = [],
): void {
  const contents = host();
  contents.focus();
  contents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
  if (modifiers.length === 0) contents.sendInputEvent({ type: "char", keyCode });
  contents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
}

/** 用鼠标点击 Source 的编辑区，使编辑器获得焦点。Clicks Source's text area with the mouse so the editor has focus. */
async function focusSourceEditor(): Promise<void> {
  const point = await hostCenter(
    `document.querySelector('${SOURCE_AREA} [data-code-view="source"] .view-lines')`,
  );
  const contents = host();
  contents.focus();
  contents.sendInputEvent({ type: "mouseMove", ...point });
  contents.sendInputEvent({ type: "mouseDown", ...point, button: "left", clickCount: 1 });
  contents.sendInputEvent({ type: "mouseUp", ...point, button: "left", clickCount: 1 });
  await untilHost(SOURCE_FOCUSED, "the focused Source editor");
}

/** 把 Source 编辑器的光标移到文档开头或末尾。Moves the Source editor's cursor to the start or end of the document. */
function moveSourceCursor(to: "start" | "end"): void {
  if (process.platform === "darwin") pressHostKey(to === "end" ? "Down" : "Up", ["meta"]);
  else pressHostKey(to === "end" ? "End" : "Home", ["control"]);
}

/** 向 Source 编辑器输入文字。Types text into the Source editor. */
async function typeInSource(text: string): Promise<void> {
  host().focus();
  await host().insertText(text);
}

/** 焦点在 Source 中时按 Cmd/Ctrl+S。Presses Cmd/Ctrl+S with focus inside Source. */
function saveInSource(): void {
  pressHostKey("s", [MOD]);
}

async function untilFileText(path: string, expected: string, label: string): Promise<void> {
  await until(
    async () => (await readFile(path, "utf8")) === expected,
    label,
    20_000,
    async () => JSON.stringify(await readFile(path, "utf8")),
  );
}

async function untilFileBytes(path: string, expected: Buffer, label: string): Promise<void> {
  await until(
    async () => (await readFile(path)).equals(expected),
    label,
    20_000,
    async () => (await readFile(path)).toString("hex"),
  );
}

/** 等待 Mixed 显示满足条件的已保存文档。Waits for Mixed to show a saved document matching the predicate. */
async function mixedShowing(predicate: string, label: string): Promise<FrameHandle> {
  const frame = await untilViewerFrame(EXTENSION_IDS.markdown, "markdown");
  await until(
    async () => {
      const error = await evalFrame<string | null>(
        frame,
        'document.querySelector(".document-error [role=alert] p:last-child")?.textContent ?? null',
      );
      if (error) throw new Error(`Mixed could not load ${label}: ${error}`);
      return (
        (await evalHost<boolean>(savedIn(MIXED_VIEWER))) &&
        (await evalFrame<boolean>(frame, `Boolean(${EDITOR}) && (${predicate})`))
      );
    },
    label,
    undefined,
    async () =>
      JSON.stringify({
        saved: await evalHost<boolean>(savedIn(MIXED_VIEWER)),
        status: await evalHost(
          `document.querySelector('${ACTIVE_WORKSPACE} [data-file-save-status]')?.getAttribute("data-file-save-status")`,
        ),
        body: await evalFrame(
          frame,
          `({ready:Boolean(${EDITOR}), matches:Boolean(${predicate}), hidden:document.querySelector(".edit-scroll")?.hidden, inert:document.body.inert, blocks:[...document.querySelectorAll(".ProseMirror > *")].slice(-5).map(e=>[e.tagName,e.textContent.length])})`,
        ),
      }),
  );
  return frame;
}

/**
 * 等待 Source 显示满足条件的已保存文档，编辑器获得焦点。Waits for Source to show a saved document matching the predicate,
 * with its editor focused.
 */
async function sourceShowing(predicate: string, label: string): Promise<void> {
  hooks.mainWindow()!.focus();
  await until(
    () =>
      evalHost<boolean>(
        `${saveStatusIs("saved")} && Boolean(document.querySelector('${SOURCE_AREA} [data-code-view-status-bar]')) && ${SOURCE_FOCUSED} && (${predicate})`,
      ),
    label,
    undefined,
    // 超时信息列出每个条件，以及获得焦点的元素。The timeout message lists every condition and the focused element.
    () =>
      evalHost<string>(`JSON.stringify({
        saveStatus: document.querySelector("[data-file-save-status]")?.getAttribute("data-file-save-status") ?? null,
        statusBar: ${SOURCE_STATUS},
        focused: ${SOURCE_FOCUSED},
        error: ${SOURCE_ERROR},
        loading: Boolean(document.querySelector('${SOURCE_AREA} p')?.textContent.startsWith("Loading ")),
        active: document.activeElement === null ? null : document.activeElement.tagName + " " + (document.activeElement.getAttribute("aria-label") ?? document.activeElement.className),
        matches: Boolean(${predicate}),
        text: (${SOURCE_TEXT}).slice(0, 120),
        editors: [...document.querySelectorAll('${SOURCE_AREA} [data-code-view="source"], ${SOURCE_AREA} .monaco-editor, ${SOURCE_AREA} .view-lines')].map((element) => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return {
            className: element.className,
            width: rect.width,
            height: rect.height,
            display: style.display,
            visibility: style.visibility,
            lineCount: element.querySelectorAll(".view-line").length,
            text: element.textContent.slice(0, 120),
          };
        }),
      })`),
  );
}

/**
 * 独立确认窗口中的冲突消息框：标题为来源（extension 名称或 "Agw Desktop"），文字与按钮符合文档会话的规定，默认焦点为
 * Cancel，按钮都在窗口内可以点到；extension 查看器不被宿主遮罩盖住，保持显示（Source 时 `frame` 为 null）。
 * The conflict message box in the separate confirmation window: titled with its origin (the extension name or "Agw
 * Desktop"), with the document session's text and buttons, Cancel focused and every button clickable inside the
 * window; no host overlay covers an extension viewer, which stays shown (`frame` is null for Source).
 */
async function expectConflictDialog(
  title: string,
  fileName: string,
  frame: FrameHandle | null,
): Promise<void> {
  const window = await expectConfirmation("message", [title], `the ${title} conflict confirmation`);
  const readBox = () =>
    window.webContents.executeJavaScript(
      `(() => {
    const root = document.getElementById("confirmation");
    const buttons = [...root.querySelectorAll("footer button")];
    const clickable = (element) => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight
        && (hit === element || element.contains(hit));
    };
    return {
      title: root.querySelector("h1").textContent,
      message: root.querySelector(".message").textContent,
      detail: root.querySelector(".detail")?.textContent === "Overwrite it with your version, or reload it and discard your changes.",
      buttons: buttons.map((button) => button.textContent),
      clickable: buttons.map(clickable),
      focused: document.activeElement?.textContent ?? null,
    };
  })()`,
      true,
    ) as Promise<{ clickable: boolean[]; focused: string | null }>;
  const box = await until(
    async () => {
      const current = await readBox();
      return current.clickable.every(Boolean) && current.focused === "Cancel" ? current : null;
    },
    `the ${title} conflict confirmation to settle`,
    20_000,
    async () => JSON.stringify(await readBox()),
  );
  assert.deepEqual(box, {
    title,
    message: `${fileName} was changed on disk after it was opened.`,
    detail: true,
    buttons: ["Overwrite", "Reload", "Cancel"],
    clickable: [true, true, true],
    focused: "Cancel",
  });
  if (frame !== null)
    await until(
      () => frame.visible(),
      `the ${title} editor behind the confirmation`,
      10_000,
      () => overlayState(frame),
    );
}

/** 页面中运行的 worker 的脚本地址（通过 DevTools 协议）。Script URLs of the workers running in a page (through CDP). */
async function workerUrls(contents: WebContents): Promise<string[]> {
  const debuggerApi = browserDebugger(contents);
  const urls: string[] = [];
  const onMessage = (_event: unknown, method: string, params: { targetInfo?: { url: string } }) => {
    if (method === "Target.attachedToTarget" && params.targetInfo) urls.push(params.targetInfo.url);
  };
  debuggerApi.on("message", onMessage);
  try {
    await debuggerApi.sendCommand("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
    await delay(300);
    return urls;
  } finally {
    debuggerApi.off("message", onMessage);
    await debuggerApi.sendCommand("Target.setAutoAttach", {
      autoAttach: false,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
  }
}

async function closeToasts(): Promise<void> {
  while (await evalHost<boolean>(`Boolean(document.querySelector('[data-sonner-toast]'))`)) {
    await evalHost(
      `document.querySelector('[data-sonner-toast] [data-close-button]')?.click(); true`,
    );
    await delay(300);
  }
}

/**
 * 让测试窗口回到前台并等待宿主页面获得焦点。macOS 上 `webContents.focus()` 只请求激活应用，用户正在使用其他应用时页面可能随后
 * 收到 blur，而 Radix 菜单在 window blur 时关闭。
 * Brings the test window to the front and waits for the host page to have focus. On macOS `webContents.focus()` only
 * requests activation, so while the user works in another app the page may get a blur later, and Radix menus close on
 * window blur.
 */
async function focusHostWindow(): Promise<void> {
  app.focus({ steal: true });
  hooks.mainWindow()!.focus();
  host().focus();
  await untilHost("document.hasFocus()", "the host page to have focus");
}

async function viewerOrderAndDefaults(): Promise<void> {
  for (const [path, tabs] of [
    ["notes/edit.md", [MIXED_VIEWER, MARKDOWN_VIEWER, "source"]],
    ["diagram.excalidraw", [EXCALIDRAW_VIEWER, "source"]],
  ] as const) {
    await openFileInTree(path);
    await untilHost(selectedViewerIs(tabs[0]), `the default viewer of ${path}`);
    assert.deepEqual(await evalHost<string[]>(FILE_VIEWER_TABS), tabs, path);
  }
  // 其他文件只有 Source，标题行没有切换按钮。Other files have only Source, without the switch in the title row.
  await openFileInTree("src/app.ts");
  await sourceShowing(sourceIncludes("function"), "app.ts in Source");
  assert.deepEqual(await evalHost<string[]>(FILE_VIEWER_TABS), []);
  pass(
    "viewers follow their priority: Mixed, Preview, Source for Markdown, Excalidraw then Source for diagrams, Source alone for other files",
  );

  const settingsPath = join(config.userData, "settings.json");
  const defaults = async () =>
    (await readJson<{ fileViewerDefaults: Record<string, string> }>(settingsPath))
      .fileViewerDefaults;
  await openFileInTree("notes/edit.md");
  await selectViewer("source");
  const sourceRead = `${saveStatusIs("saved")} && ${SOURCE_STATUS}.includes("Markdown")`;
  await untilHost(sourceRead, "edit.md read in Source");
  await chooseFileHeaderEntry("Open with Source by default for *.md");
  await until(
    async () => (await defaults())["*.md"] === "source",
    "the *.md default in settings.json",
  );
  await reopenFileInTree("readme.md");
  await untilHost(selectedViewerIs("source"), "Source as the default for readme.md");
  await sourceShowing(sourceIncludes("hello cloud"), "readme.md in Source");
  assert.deepEqual(await evalHost<string[]>(FILE_VIEWER_TABS), [
    MIXED_VIEWER,
    MARKDOWN_VIEWER,
    "source",
  ]);
  await chooseFileHeaderEntry("Reset default for *.md");
  await until(async () => !("*.md" in (await defaults())), "the *.md default to be removed");
  // 重置不切换正在显示的查看器。The reset keeps the viewer being shown.
  assert.equal(await evalHost<boolean>(selectedViewerIs("source")), true);
  await reopenFileInTree("guide.md");
  await untilHost(selectedViewerIs(MIXED_VIEWER), "Mixed as the default for guide.md");
  pass(
    "More sets Source as the default for *.md in settings.json, and after Reset default for *.md the shown file keeps Source while other Markdown files open in Mixed",
  );

  // extension 查看器为默认时排在最前。An extension viewer that is the default comes first.
  await selectPreview();
  await chooseFileHeaderEntry("Open with Preview by default for *.md");
  await until(
    async () => (await defaults())["*.md"] === MARKDOWN_VIEWER,
    "Preview as the *.md default in settings.json",
  );
  await reopenFileInTree("readme.md");
  await untilHost(selectedViewerIs(MARKDOWN_VIEWER), "Preview as the default for readme.md");
  assert.deepEqual(await evalHost<string[]>(FILE_VIEWER_TABS), [
    MARKDOWN_VIEWER,
    MIXED_VIEWER,
    "source",
  ]);
  await chooseFileHeaderEntry("Reset default for *.md");
  await until(async () => !("*.md" in (await defaults())), "the *.md default to be removed");
  await untilHost(
    `${FILE_VIEWER_TABS}.join() === ${JSON.stringify([MIXED_VIEWER, MARKDOWN_VIEWER, "source"].join())}`,
    "the priority order after the reset",
  );
  pass(
    "a Preview default for *.md comes first in the switch, and Reset default restores the order",
  );
}

async function sharedMarkdownDraft(): Promise<void> {
  const path = projectPath("notes/edit.md");
  const original = await readFile(path, "utf8");
  await selectViewer(MIXED_VIEWER);
  const mixed = await mixedShowing(`Boolean(${mixedBlock("Second paragraph", "p")})`, "edit.md");
  await placeCaret(mixed, mixedBlock("Second paragraph", "p"));
  await typeIn(mixed, " From Mixed.");
  await selectViewer(MARKDOWN_VIEWER);
  const preview = await untilViewerFrame(EXTENSION_IDS.markdown, "preview");
  await until(
    () =>
      evalFrame<boolean>(
        preview,
        'document.querySelector("article.markdown-body")?.textContent.includes("From Mixed.")',
      ),
    "the unsaved Mixed edit in Preview",
  );
  await clickInFrame(preview, 'document.querySelector("article li.task-list-item input")');
  await selectViewer("source");
  await untilHost(SOURCE_UNSAVED, "the existing draft after a Preview edit");
  await focusSourceEditor();
  pressHostKey("z", [MOD]);
  await selectViewer(MARKDOWN_VIEWER);
  await until(
    () =>
      evalFrame<boolean>(
        preview,
        'document.querySelector("article li.task-list-item input")?.checked === false && document.querySelector("article").textContent.includes("From Mixed.")',
      ),
    "only the Preview edit undone",
  );
  assert.equal(await readFile(path, "utf8"), original);
  await selectViewer("source");
  await untilHost(
    `${SOURCE_UNSAVED} && ${sourceIncludes("From Mixed.")}`,
    "the unsaved Mixed edit in Source",
  );
  await focusSourceEditor();
  moveSourceCursor("start");
  await typeInSource("Source draft\n\n");
  await untilHost(sourceIncludes("Source draft"), "the Source edit");
  await selectViewer(MIXED_VIEWER);
  const inMixed = (predicate: string, label: string) =>
    until(() => evalFrame<boolean>(mixed, predicate), label);
  await inMixed(`Boolean(${mixedBlock("Source draft")})`, "the unsaved Source edit in Mixed");
  await placeCaret(mixed, mixedBlock("Source draft"));
  await pressKey(mixed, "z", [MOD]);
  await inMixed(
    `!${mixedBlock("Source draft")} && Boolean(${mixedBlock("From Mixed.")})`,
    "only the Source edit undone",
  );
  await selectViewer("source");
  await untilHost(SOURCE_FOCUSED, "the Source editor after undo");
  await focusSourceEditor();
  pressHostKey("z", [MOD]);
  await untilHost(savedIn("source"), "undo back to the saved document");
  pressHostKey("z", [MOD, "shift"]);
  await untilHost(sourceIncludes("From Mixed."), "redo the Mixed edit from Source");
  await selectViewer(MIXED_VIEWER);
  await inMixed(`Boolean(${mixedBlock("From Mixed.")})`, "the redone text");
  await placeCaret(mixed, mixedBlock("From Mixed."));
  await pressKey(mixed, "z", [MOD, "shift"]);
  await inMixed(`Boolean(${mixedBlock("Source draft")})`, "redo the Source edit from Mixed");
  assert.equal(await readFile(path, "utf8"), original);
  await pressKey(mixed, "z", [MOD]);
  await pressKey(mixed, "z", [MOD]);
  await untilHost(savedIn(MIXED_VIEWER), "the original document after both undo steps");
  pass("Mixed, Preview and Source share a draft and preserve individual undo and redo steps");
}

async function textEditorMarkdown(): Promise<void> {
  const path = projectPath("notes/edit.md");
  const original = await readFile(path, "utf8");
  // 回到同一个文件时文件视图保留之前选中的 Source，这里重新选中 Mixed。Returning to the same file keeps the Source
  // chosen earlier, so Mixed is selected again.
  await openFileInTree("notes/edit.md");
  await selectViewer(MIXED_VIEWER);
  const mixed = await mixedShowing(`Boolean(${mixedBlock("Second paragraph", "p")})`, "edit.md");

  // 外部新文件应在保存之前出现。An external file should appear before saving.
  await placeCaret(mixed, mixedBlock("Second paragraph", "p"));
  await typeIn(mixed, " Typed in Mixed.");
  await untilHost(unsavedIn(MIXED_VIEWER), "the unsaved marker");
  await writeFile(projectPath("notes/added.md"), "added on disk\n");
  await untilHost(`Boolean(${treeItem("added.md")})`, "external addition in notes/");
  const lists = (await serviceState()).hub.files.lists;
  await saveIn(mixed);
  await untilHost(`!${unsavedIn(MIXED_VIEWER)}`, "the unsaved marker to clear");
  const typed = original.replace("at the end.\n", "at the end. Typed in Mixed.\n");
  await untilFileText(path, typed, "the paragraph edit on disk");
  await delay(350);
  assert.equal((await serviceState()).hub.files.lists, lists);
  pass("Mixed saves a paragraph edit with Cmd/Ctrl+S, changing only that paragraph on disk");
  pass("external additions appear immediately and saving a file keeps expanded directories");

  // 3：修改链接定义中的地址，只有该定义所在的行变化。Editing a definition's address changes only its line.
  await placeCaret(
    mixed,
    mixedBlock("https://example.com/first", "div.raw-block"),
    "https://example.com/first",
  );
  await typeIn(mixed, "-v2");
  await untilHost(unsavedIn(MIXED_VIEWER), "the unsaved marker for the definition");
  await saveIn(mixed);
  await untilHost(`!${unsavedIn(MIXED_VIEWER)}`, "the unsaved marker to clear");
  const definition = typed.replace(
    "[docs]: https://example.com/first\n",
    "[docs]: https://example.com/first-v2\n",
  );
  await untilFileText(path, definition, "the definition edit on disk");
  pass("editing a link definition changes only its line");

  // 4：空 paragraph 中输入 `/` 选择 Heading 2。`/` in an empty paragraph, then Heading 2.
  const trailing = `${EDITOR}.lastElementChild`;
  assert.equal(
    await evalFrame<boolean>(
      mixed,
      `${trailing}.tagName === "P" && ${trailing}.textContent === ""`,
    ),
    true,
  );
  await placeCaret(mixed, trailing);
  await typeIn(mixed, "/");
  const heading2 = `[...document.querySelectorAll('.slash-menu [role="option"]')].find((option) => option.textContent === "Heading 2")`;
  await clickInFrame(mixed, heading2);
  await until(
    () => evalFrame<boolean>(mixed, `Boolean(document.querySelector(".ProseMirror > h2"))`),
    "the Heading 2 block",
  );
  await typeIn(mixed, "New section");
  await saveIn(mixed);
  await untilHost(`!${unsavedIn(MIXED_VIEWER)}`, "the unsaved marker to clear");
  const heading = `${definition}\n## New section\n`;
  await untilFileText(path, heading, "the new heading on disk");
  pass("the / menu turns an empty paragraph into Heading 2, saved as a ## line");

  // 5：点击任务项的复选框。Clicking a task item's checkbox.
  const mixedTaskCheckbox = `[...document.querySelectorAll(".ProseMirror li.task-item")].find((item) => item.textContent.includes("open task"))?.querySelector('input[type="checkbox"]')`;
  assert.deepEqual(
    await evalFrame(
      mixed,
      `(() => {
        const checkbox = ${mixedTaskCheckbox};
        return {
          label: getComputedStyle(checkbox.parentElement).cursor,
          checkbox: getComputedStyle(checkbox).cursor,
        };
      })()`,
    ),
    { label: "pointer", checkbox: "pointer" },
  );
  await clickInFrame(mixed, mixedTaskCheckbox);
  await untilHost(unsavedIn(MIXED_VIEWER), "the unsaved marker for the checkbox");
  await saveIn(mixed);
  await untilHost(`!${unsavedIn(MIXED_VIEWER)}`, "the unsaved marker to clear");
  const checked = heading.replace("- [ ] open task", "- [x] open task");
  await untilFileText(path, checked, "the checked task on disk");
  pass("clicking a task checkbox saves only that item as - [x]");

  // 6：Preview 显示保存的内容。Preview shows the saved content.
  await selectPreview();
  const preview = await untilViewerFrame(EXTENSION_IDS.markdown, "preview");
  await until(
    () =>
      evalFrame<boolean>(
        preview,
        `document.querySelector("article.markdown-body h2")?.textContent === "New section" &&
          [...document.querySelectorAll("article.markdown-body li")].find((item) =>
            item.textContent.includes("open task"))?.querySelector('input[type="checkbox"]')?.checked === true`,
      ),
    "the saved content in Preview",
  );
  assert.deepEqual(
    await evalFrame(
      preview,
      `(() => {
        const article = document.querySelector("article.markdown-body");
        const checkbox = [...article.querySelectorAll("li")].find((item) => item.textContent.includes("open task")).querySelector('input[type="checkbox"]');
        return {
          typed: article.textContent.includes("at the end. Typed in Mixed."),
          href: [...article.querySelectorAll("a")].find((link) => link.textContent === "reference link")?.getAttribute("href") ?? null,
          openTask: checkbox.checked,
          taskDisabled: checkbox.disabled,
          taskHasPointer: getComputedStyle(checkbox).cursor === "pointer",
        };
      })()`,
    ),
    {
      typed: true,
      href: "https://example.com/first-v2",
      openTask: true,
      taskDisabled: false,
      taskHasPointer: true,
    },
  );
  pass("Preview shows the content saved in Mixed, with the link pointing to the new address");

  // 7：Source 中修改并保存，回到 Mixed 时 onShow 读取新内容。Source edits and saves; back in Mixed, onShow reads it.
  await selectViewer("source");
  // Monaco 只渲染可见的行，这里检查文件前部保存过的 paragraph；快捷键要等编辑器获得焦点后再按下。Monaco renders only
  // visible lines, so the saved paragraph near the start of the file is checked; the shortcut waits for the focused editor.
  await sourceShowing(sourceIncludes("at the end. Typed in Mixed."), "the saved edit.md in Source");
  moveSourceCursor("end");
  await typeInSource("Source line.");
  await untilHost(unsavedIn("source"), "the unsaved marker on Source");
  saveInSource();
  await untilHost(`!${unsavedIn("source")}`, "the unsaved marker on Source to clear");
  await untilFileText(path, `${checked}Source line.`, "the Source edit on disk");
  await selectViewer(MIXED_VIEWER);
  await mixedShowing(
    `Boolean(${mixedBlock("Source line.", "p")})`,
    "Mixed to show the Source change",
  );
  assert.equal(await evalHost<boolean>(unsavedIn(MIXED_VIEWER)), false);
  pass("a change saved in Source shows in Mixed when it is shown again");
}

/**
 * 在 frame 中用鼠标从一个元素的拖动手柄拖到另一个元素上方，返回拖动前手柄的中心点。
 * Drags a block by its handle onto another element and returns the handle's center before the drag.
 */
async function dragBlock(
  frame: FrameHandle,
  block: string,
  target: string,
): Promise<{ x: number; y: number }> {
  const debuggerApi = browserDebugger(frame.contents);
  try {
    const mouse = async (params: Record<string, unknown> & { x: number; y: number }) =>
      debuggerApi.sendCommand("Input.dispatchMouseEvent", {
        ...params,
        ...(await frame.point(params, true)),
      });
    const blockPoint = await until(() => centerOf(frame, block), "the block to drag");
    await evalFrame(
      frame,
      `window.__moves = window.__moves ?? 0; document.addEventListener("mousemove", () => window.__moves++, true); true`,
    );
    await mouse({ type: "mouseMoved", x: blockPoint.x, y: blockPoint.y });
    const handle = `document.querySelector(".drag-handle")`;
    const handlePoint = await until(
      async () => {
        const visible = await evalFrame<boolean>(
          frame,
          `getComputedStyle(${handle}).visibility === "visible"`,
        );
        const center = await centerOf(frame, handle);
        return visible && center?.hit ? center : null;
      },
      "the drag handle next to the block",
      20_000,
      () =>
        evalFrame<string>(
          frame,
          `(() => { const handle = ${handle}; const rect = handle?.getBoundingClientRect(); const hit = rect && document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2); return JSON.stringify({ moves: window.__moves, count: document.querySelectorAll(".drag-handle").length, style: handle?.getAttribute("style"), rect, hit: hit?.outerHTML.slice(0, 120), block: ${JSON.stringify(blockPoint)} }); })()`,
        ),
    );
    await debuggerApi.sendCommand("Input.setInterceptDrags", { enabled: true });
    const intercepted = new Promise<unknown>((resolveDrag) => {
      const onMessage = (_event: unknown, method: string, params: { data: unknown }) => {
        if (method !== "Input.dragIntercepted") return;
        debuggerApi.off("message", onMessage);
        resolveDrag(params.data);
      };
      debuggerApi.on("message", onMessage);
    });
    await mouse({ type: "mouseMoved", x: handlePoint.x, y: handlePoint.y });
    await mouse({
      type: "mousePressed",
      x: handlePoint.x,
      y: handlePoint.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    const end = await evalFrame<{ x: number; y: number }>(
      frame,
      `(() => { const rect = ${target}.getBoundingClientRect(); return { x: rect.left + 10, y: rect.top + 2 }; })()`,
    );
    await mouse({ type: "mouseMoved", x: end.x, y: end.y, button: "left", buttons: 1 });
    const data = await Promise.race([
      intercepted,
      delay(5000).then(() => {
        throw new Error("The drag did not start from the handle.");
      }),
    ]);
    const drop = await frame.point(end, true);
    for (const type of ["dragEnter", "dragOver", "drop"]) {
      await debuggerApi.sendCommand("Input.dispatchDragEvent", { type, ...drop, data });
    }
    await mouse({
      type: "mouseReleased",
      x: end.x,
      y: end.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    await debuggerApi.sendCommand("Input.setInterceptDrags", { enabled: false });
    return { x: handlePoint.x, y: handlePoint.y };
  } finally {
    debuggerApi.detach();
  }
}

/**
 * Mixed 与 Preview 使用共用排版：默认设置下按计算样式检查任务项、表格单元格、引用链接、拖动手柄菜单、引用块（不缩进）及其中的
 * 代码块与正文；Mixed 中另外检查表格工具条按钮的 tooltip。
 * Mixed and Preview use the shared typography: at the default settings the computed styles of task items, table cells,
 * a reference link, the drag-handle menu, the unindented blockquote with its code block and body text are checked;
 * Mixed also checks the table toolbar button tooltip.
 */
async function textEditorTypography(): Promise<void> {
  await openFileInTree("notes/typography.md");
  await selectViewer(MIXED_VIEWER);
  const mixed = await mixedShowing(`Boolean(${mixedBlock("Top paragraph", "p")})`, "typography.md");
  const styles = await evalFrame<Record<string, unknown>>(
    mixed,
    `(() => {
      const root = document.querySelector(".ProseMirror");
      const center = (element) => { const rect = element.getBoundingClientRect(); return rect.top + rect.height / 2; };
      const item = [...root.querySelectorAll("li.task-item")].find((candidate) => candidate.textContent.includes("first task"));
      const link = [...root.querySelectorAll("a")].find((anchor) => anchor.textContent === "typography link");
      const margins = (element) => { const style = getComputedStyle(element); return [style.marginTop, style.marginBottom]; };
      const paragraph = root.querySelector(":scope > p");
      return {
        rootClass: root.className.includes("agw-prose") && root.getAttribute("data-density") === "document",
        taskOffset: Math.abs(center(item.querySelector("input[type=checkbox]")) - center(item.querySelector(".task-content > p"))),
        cellMargins: [...root.querySelectorAll("th > p, td > p")].map(margins),
        linkDecoration: link ? getComputedStyle(link).textDecorationLine : null,
        quotedCodeMarginTop: getComputedStyle(root.querySelector("blockquote > .code-block")).marginTop,
        quoteIndent: root.querySelector(":scope > blockquote").getBoundingClientRect().left - paragraph.getBoundingClientRect().left,
        paragraphSize: getComputedStyle(paragraph).fontSize,
        paragraphLineHeight: getComputedStyle(paragraph).lineHeight,
      };
    })()`,
  );
  assert.ok(styles.rootClass, "the editing area carries agw-prose and the document density");
  assert.ok(
    (styles.taskOffset as number) <= 1,
    `the task text center is ${styles.taskOffset}px from the checkbox center`,
  );
  const cells = styles.cellMargins as string[][];
  assert.ok(cells.length >= 4, `table cell paragraphs: ${cells.length}`);
  assert.deepEqual(
    cells.flat().filter((margin) => margin !== "0px"),
    [],
    "table cell paragraphs have no margin",
  );
  assert.ok(String(styles.linkDecoration).includes("underline"), `link: ${styles.linkDecoration}`);
  assert.equal(styles.quotedCodeMarginTop, "0px");
  assert.equal(styles.quoteIndent, 0, "the blockquote starts at the paragraph's left edge");
  assert.equal(styles.paragraphSize, "16px");
  assert.equal(styles.paragraphLineHeight, "28px");

  // 光标放进表格单元格，鼠标悬停工具条的第一个图标按钮：tooltip 显示操作名称，位于工具条上方且不被遮挡；之后光标回到段落，
  // 工具条隐藏。Put the caret in a table cell and hover the toolbar's first icon button: the tooltip names the
  // operation, sits above the toolbar and is not covered; then the caret goes back to the paragraph, hiding the toolbar.
  await clickInFrame(
    mixed,
    `[...document.querySelectorAll(".ProseMirror td > p")].find((cell) => cell.textContent === "alpha")`,
  );
  const insertAbove = `document.querySelector('.table-toolbar button[aria-label="Insert row above"]')`;
  const insertAbovePoint = await until(async () => {
    const center = await centerOf(mixed, insertAbove);
    return center?.hit ? center : null;
  }, "the table toolbar");
  await evalFrame(
    mixed,
    `(() => {
      const probe = { events: [], nativeEventCount: null, dispose: null };
      const selector = '.table-toolbar button[aria-label="Insert row above"]';
      const record = (event) => {
        if (!(event.target instanceof Element) || !event.target.closest(selector)) return;
        probe.events.push({
          type: event.type,
          pointerType: "pointerType" in event ? event.pointerType : null,
          clientX: event.clientX,
          clientY: event.clientY,
        });
        if (probe.events.length > 24) probe.events.shift();
      };
      const types = ["pointerenter", "pointerover", "pointermove", "mouseenter", "mouseover", "mousemove"];
      for (const type of types) document.addEventListener(type, record, true);
      probe.dispose = () => { for (const type of types) document.removeEventListener(type, record, true); };
      window.__tableToolbarHoverProbe = probe;
      return true;
    })()`,
  );
  await mixed.focus();
  await mixed.mouse({
    type: "mouseMove",
    x: Math.round(insertAbovePoint.x),
    y: Math.round(insertAbovePoint.y),
  });
  await evalFrame(
    mixed,
    `(() => {
      const probe = window.__tableToolbarHoverProbe;
      probe.nativeEventCount = probe.events.length;
      const button = ${insertAbove};
      button.dispatchEvent(new PointerEvent("pointermove", {
        bubbles: true,
        pointerType: "mouse",
        clientX: ${Math.round(insertAbovePoint.x)},
        clientY: ${Math.round(insertAbovePoint.y)},
      }));
      return true;
    })()`,
  );
  const tooltip = await until(
    () =>
      evalFrame<{ text: string; aboveToolbar: boolean; onTop: boolean } | null>(
        mixed,
        `(async () => {
          await ${NEXT_RENDERED_FRAME};
          const tip = document.querySelector(".tooltip");
          if (!tip) return null;
          const rect = tip.getBoundingClientRect();
          const toolbar = document.querySelector(".table-toolbar").getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          return { text: tip.textContent, aboveToolbar: rect.bottom <= toolbar.top, onTop: tip.contains(hit) };
        })()`,
      ),
    "the table toolbar tooltip",
    undefined,
    () =>
      evalFrame<string>(
        mixed,
        `(async () => {
          await ${NEXT_RENDERED_FRAME};
          const button = ${insertAbove};
          const tip = document.querySelector(".tooltip");
          const target = document.elementFromPoint(${Math.round(insertAbovePoint.x)}, ${Math.round(insertAbovePoint.y)});
          const probe = window.__tableToolbarHoverProbe;
          return JSON.stringify({
            pointerEvents: probe?.events ?? null,
            nativeEventCount: probe?.nativeEventCount ?? null,
            buttonHovered: button?.matches(":hover") ?? false,
            pointTarget: target?.outerHTML.slice(0, 160) ?? null,
            tooltip: tip ? { text: tip.textContent, state: tip.dataset.state, rect: tip.getBoundingClientRect().toJSON() } : null,
          });
        })()`,
      ),
  );
  assert.deepEqual(tooltip, { text: "Insert row above", aboveToolbar: true, onTop: true });
  await evalFrame(
    mixed,
    `(() => { window.__tableToolbarHoverProbe.dispose(); delete window.__tableToolbarHoverProbe; return true; })()`,
  );
  await clickInFrame(mixed, mixedBlock("Top paragraph", "p"));
  await until(
    () => evalFrame<boolean>(mixed, `!document.querySelector(".table-toolbar")`),
    "the table toolbar to hide",
  );

  // 悬停到块上，点击拖动手柄打开 Turn into 菜单。Hover the block and click the drag handle to open the Turn into menu.
  const block = await until(
    () => centerOf(mixed, mixedBlock("Top paragraph", "p")),
    "the paragraph to hover",
  );
  await mixed.mouse({
    type: "mouseMove",
    x: Math.round(block.x),
    y: Math.round(block.y),
  });
  await clickInFrame(mixed, `document.querySelector(".drag-handle .chrome-button")`);
  await until(
    () => evalFrame<boolean>(mixed, `Boolean(document.querySelector(".drag-handle .popup-menu"))`),
    "the drag-handle menu",
  );
  assert.equal(
    await evalFrame<number>(
      mixed,
      `document.querySelectorAll('.drag-handle .popup-menu [role="menuitem"] > svg:first-child').length`,
    ),
    11,
  );
  assert.equal(
    await evalFrame<string>(
      mixed,
      `getComputedStyle(document.querySelector(".drag-handle .popup-menu")).fontSize`,
    ),
    "14px",
  );
  pass(
    "Mixed computes the shared typography: aligned task items, margin-free cell paragraphs, underlined reference links, 14px menus, a flush code block in an unindented quote, 16px/28px text, and a table toolbar tooltip above the toolbar",
  );

  await selectPreview();
  const preview = await untilViewerFrame(EXTENSION_IDS.markdown, "preview");
  await until(
    () =>
      evalFrame<boolean>(
        preview,
        `document.querySelector("article.markdown-body h1")?.textContent === "Typography sample"`,
      ),
    "typography.md in Preview",
  );
  assert.deepEqual(
    await evalFrame(
      preview,
      `(() => {
        const article = document.querySelector("article.markdown-body");
        const paragraph = article.querySelector(":scope > p");
        return [
          getComputedStyle(paragraph).fontSize,
          getComputedStyle(article.querySelector("h1")).fontSize,
          article.querySelector(":scope > blockquote").getBoundingClientRect().left - paragraph.getBoundingClientRect().left,
        ];
      })()`,
    ),
    ["16px", "28px", 0],
  );
  pass(
    "Preview computes 16px paragraphs, 28px level 1 headings and a blockquote at the paragraph's left edge at the default settings",
  );
}

/**
 * first-line.md 中的块与各块已知的第一行：文字块选取第一个文字的第一个字符，代码块选取标题栏的语言选择框，分隔线选取自身的外框。
 * `line` 在 frame 中求值，可以使用 `block` 与 `firstCharacter`。
 * The blocks of first-line.md and each block's known first line: text blocks use the first character of their first
 * text, the code block its header's language select, the rule its own box. `line` is evaluated in the frame and may
 * use `block` and `firstCharacter`.
 */
const FIRST_LINE_BLOCKS: { name: string; block: string; line: string }[] = [
  {
    name: "front matter",
    block: `document.querySelector('.ProseMirror > .raw-block[data-kind="front-matter"]')`,
    line: `firstCharacter(block.querySelector(".raw-block-label"))`,
  },
  {
    name: "paragraph",
    block: mixedBlock("Paragraph line", "p"),
    line: "firstCharacter(block)",
  },
  { name: "H1", block: mixedBlock("Level one", "h1"), line: "firstCharacter(block)" },
  { name: "H3", block: mixedBlock("Level three", "h3"), line: "firstCharacter(block)" },
  {
    name: "list item",
    block: `[...document.querySelectorAll(".ProseMirror > ul > li")].find((item) => item.textContent === "Bullet item")`,
    line: `firstCharacter(block.querySelector("p"))`,
  },
  {
    name: "task item",
    block: `document.querySelector(".ProseMirror > ul > li.task-item")`,
    line: `firstCharacter(block.querySelector(".task-content > p"))`,
  },
  {
    name: "blockquote",
    block: mixedBlock("Quoted line", "blockquote"),
    line: `firstCharacter(block.querySelector("p"))`,
  },
  {
    name: "code block",
    block: mixedBlock("const line = 1;", "div.code-block"),
    line: `block.querySelector(".code-block-header select").getBoundingClientRect()`,
  },
  {
    name: "table",
    block: mixedBlock("Cell name", ".tableWrapper"),
    line: `firstCharacter(block.querySelector("th > p"))`,
  },
  {
    name: "image placeholder",
    block: `document.querySelector(".ProseMirror > p .image-placeholder")?.closest(".ProseMirror > p")`,
    line: `firstCharacter(block.querySelector(".image-placeholder-alt"))`,
  },
  {
    name: "horizontal rule",
    block: `document.querySelector(".ProseMirror > hr")`,
    line: "block.getBoundingClientRect()",
  },
  {
    name: "HTML block",
    block: `document.querySelector('.ProseMirror > .raw-block[data-kind="html"]')`,
    line: `firstCharacter(block.querySelector(".raw-block-label"))`,
  },
];

const DRAG_HANDLE = `document.querySelector(".drag-handle")`;
// 手柄中显示出来的按钮，对齐检查测量它。The handle's visible button, which the alignment checks measure.
const DRAG_HANDLE_BUTTON = `document.querySelector(".drag-handle .chrome-button")`;

/**
 * 依次用鼠标悬停 first-line.md 的每个块，检查手柄按钮中心与块的第一行中心相差不超过 1px，所有手柄按钮的 x 与 paragraph 的相同。
 * Hovers every block of first-line.md with the mouse and checks that the handle button's center is within 1px of the
 * block's first-line center and that every handle button has the paragraph handle button's x.
 */
async function checkFirstLineHandles(frame: FrameHandle, size: string): Promise<void> {
  const debuggerApi = browserDebugger(frame.contents);
  try {
    const moveMouse = async (point: { x: number; y: number }) =>
      debuggerApi.sendCommand("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        ...(await frame.point(point, true)),
      });
    // 滚动区域的左上角在内容列的内边距中，不在编辑器元素上（手柄只响应编辑器元素上的鼠标）：滚动期间鼠标停留在这里，
    // 不会悬停到别的块上。The scroll area's top-left corner lies in the content column's padding, off the editor element
    // (the handle follows the mouse over the editor element only); the mouse rests there while scrolling, so it hovers
    // no other block.
    const outside = await evalFrame<{ x: number; y: number }>(
      frame,
      `(() => { const rect = document.querySelector(".edit-scroll").getBoundingClientRect(); return { x: rect.left + 2, y: rect.top + 2 }; })()`,
    );
    assert.equal(
      await evalFrame<boolean>(
        frame,
        `!document.querySelector(".ProseMirror").contains(document.elementFromPoint(${outside.x}, ${outside.y}))`,
      ),
      true,
    );
    const results: { name: string; handleX: number; handleCenter: number; lineCenter: number }[] =
      [];
    for (const { name, block, line } of FIRST_LINE_BLOCKS) {
      await moveMouse(outside);
      const before = await evalFrame<string>(frame, `${DRAG_HANDLE}.style.top`);
      // 鼠标在块的水平中点、顶部之下 2px；只有 1px 高的分隔线选取它的垂直中点。The mouse goes to the block's horizontal
      // middle, 2px below its top; the 1px high rule takes its vertical middle.
      const point = await evalFrame<{ x: number; y: number }>(
        frame,
        `(() => {
          const block = ${block};
          block.scrollIntoView({ block: "center" });
          const rect = block.getBoundingClientRect();
          return { x: rect.left + rect.width / 2, y: rect.top + Math.min(2, rect.height / 2) };
        })()`,
      );
      await moveMouse(point);
      // 手柄切换到这个块时 top 改变。The handle's top changes when it moves to this block.
      await until(
        () =>
          evalFrame<boolean>(
            frame,
            `getComputedStyle(${DRAG_HANDLE}).visibility === "visible" && ${DRAG_HANDLE}.style.top !== ${JSON.stringify(before)}`,
          ),
        `the drag handle next to the ${name} at ${size}`,
        20_000,
        async () =>
          `${await evalFrame<string>(
            frame,
            `JSON.stringify({ point: ${JSON.stringify(point)}, before: ${JSON.stringify(before)}, style: ${DRAG_HANDLE}.getAttribute("style"), block: (${block}).getBoundingClientRect() })`,
          )}; measured before: ${JSON.stringify(results)}`,
      );
      const measured = await evalFrame<{
        handleX: number;
        handleCenter: number;
        lineCenter: number;
      }>(
        frame,
        `(() => {
          const firstCharacter = (element) => {
            const text = element.firstChild;
            if (!(text instanceof Text)) throw new Error("The element does not start with text.");
            const range = document.createRange();
            range.setStart(text, 0);
            range.setEnd(text, 1);
            return range.getClientRects()[0];
          };
          const block = ${block};
          const line = ${line};
          const handle = ${DRAG_HANDLE_BUTTON}.getBoundingClientRect();
          return { handleX: handle.left, handleCenter: handle.top + handle.height / 2, lineCenter: line.top + line.height / 2 };
        })()`,
      );
      results.push({ name, ...measured });
    }
    console.log(
      `drag handle first lines at ${size}: ${JSON.stringify(results.map((result) => ({ ...result, offset: round(result.handleCenter - result.lineCenter) })))}`,
    );
    assert.deepEqual(
      results
        .filter((result) => Math.abs(result.handleCenter - result.lineCenter) > 1)
        .map((result) => `${result.name} ${round(result.handleCenter - result.lineCenter)}px`),
      [],
      `drag handles off the first line at ${size}`,
    );
    const paragraphX = results.find((result) => result.name === "paragraph")!.handleX;
    assert.deepEqual(
      results
        .filter((result) => result.handleX !== paragraphX)
        .map((result) => `${result.name} x ${result.handleX}`),
      [],
      `drag handles outside the paragraph handle's column (x ${paragraphX}) at ${size}`,
    );
  } finally {
    debuggerApi.detach();
  }
}

/** settings.json 中的外观设置。The appearance settings in settings.json. */
async function storedAppearance(): Promise<AppearanceSettings> {
  return (
    await readJson<{ appearance: AppearanceSettings }>(join(config.userData, "settings.json"))
  ).appearance;
}

/**
 * 在 Appearance 页面保存外观设置，等待 settings.json 中给出的字段与宿主字号更新。
 * Saves appearance settings on the Appearance page and waits for the given fields in settings.json and the host font
 * size to update.
 */
async function saveAppearance(
  appearance: Partial<AppearanceSettings> & { baseFontSize: number },
  action: () => Promise<void>,
) {
  await openSettingsPage("/settings/appearance/");
  await untilHost(
    `Boolean(document.getElementById("appearance-base-font-size"))`,
    "the Appearance page",
  );
  await action();
  await until(
    async () => {
      const stored = await storedAppearance();
      return Object.entries(appearance).every(
        ([name, value]) => stored[name as keyof AppearanceSettings] === value,
      );
    },
    `the appearance ${JSON.stringify(appearance)} in settings.json`,
  );
  await untilHost(
    `getComputedStyle(document.documentElement).fontSize === "${appearance.baseFontSize}px"`,
    `the ${appearance.baseFontSize}px host font size`,
  );
}

/** Reset all 保存的外观。The appearance Reset all saves. */
const RESET_APPEARANCE: AppearanceSettings = { ...DEFAULT_APPEARANCE, mode: "system" };

async function openFirstLine(): Promise<FrameHandle> {
  await openFileInTree("first-line.md");
  await untilHost(selectedViewerIs(MIXED_VIEWER), "Mixed for first-line.md");
  return mixedShowing(
    `Boolean(${mixedBlock("Paragraph line", "p")}) && Boolean(document.querySelector(".ProseMirror .image-placeholder-alt"))`,
    "first-line.md in Mixed",
  );
}

/**
 * 拖动手柄垂直居中在被悬停块的第一行上（设计 5），默认字号与基础字号 20 下各检查一次，最后恢复默认字号。
 * The drag handle is vertically centered on the hovered block's first line (design section 5), checked at the default
 * size and at base size 20; the default sizes are restored at the end.
 */
async function dragHandleFirstLine(): Promise<void> {
  const mixed = await openFirstLine();
  // 排版检查在同一个编辑器中留下打开的手柄菜单，菜单打开时手柄锁定；Escape 关闭菜单。The typography check leaves the
  // handle menu open in the same editor, which locks the handle; Escape closes the menu.
  await pressKey(mixed, "Escape");
  await until(
    () => evalFrame<boolean>(mixed, `!document.querySelector(".drag-handle .popup-menu")`),
    "the drag-handle menu to close",
  );
  await checkFirstLineHandles(mixed, "the default sizes");

  const larger: AppearanceSettings = { ...DEFAULT_APPEARANCE, baseFontSize: 20 };
  await saveAppearance(larger, async () => {
    await evalHost(`(() => {
      const select = document.getElementById("appearance-base-font-size");
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, "20");
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
  });
  const largerMixed = await openFirstLine();
  await until(
    () =>
      evalFrame<boolean>(
        largerMixed,
        `getComputedStyle(${mixedBlock("Paragraph line", "p")}).fontSize === "20px"`,
      ),
    "20px paragraphs in Mixed",
  );
  await checkFirstLineHandles(largerMixed, "base size 20");

  await saveAppearance(RESET_APPEARANCE, () => clickText("Reset all"));
  await goToChat();
  pass(
    "the drag handle is centered on the first line of every block kind, in one column, at the default sizes and at base size 20",
  );
}

const OUTLINE_BUTTONS = `[...document.querySelectorAll("nav.outline .outline-item")]`;
const OUTLINE_ITEMS = `${OUTLINE_BUTTONS}
  .map((heading) => [heading.textContent, heading.getAttribute("data-depth")])`;
const CURRENT_OUTLINE_ITEM = `(document.querySelector('nav.outline [aria-current="location"]')?.textContent ?? null)`;
const OUTLINE_BREAKPOINT = 960;
const OUTLINE_MIN_WIDTH = 240;
const OUTLINE_MAX_WIDTH = 400;
const OUTLINE_GUTTER = 16;
const OUTLINE_MIN_TRACK = OUTLINE_MIN_WIDTH + OUTLINE_GUTTER;
const OUTLINE_MAX_TRACK = OUTLINE_MAX_WIDTH + OUTLINE_GUTTER;
const OUTLINE_JUMP_OFFSET = 16;
const OUTLINE_LAYOUTS = {
  preview: {
    layoutSelector: ".preview-layout",
    documentColumnSelector: ".markdown-body",
    maxWidth: 980,
    gap: OUTLINE_GUTTER,
  },
  mixed: {
    layoutSelector: ".edit-layout",
    documentColumnSelector: ".edit-column",
    maxWidth: 894,
    gap: 0,
  },
};
type OutlineViewer = keyof typeof OUTLINE_LAYOUTS;
const OUTLINE_EXPECTED = [
  ["Outline sample", "0"],
  ["Install", "1"],
  ["Requirements", "2"],
  ["Versions", "3"],
  ["Level five", "4"],
  ["Level six", "5"],
  ["中文 标题", "1"],
  ["Usage", "1"],
  ["Options", "2"],
  ["Short end", "1"],
  ["Last", "1"],
];

function outlineItem(label: string): string {
  return `${OUTLINE_BUTTONS}.find((heading) => heading.textContent === ${JSON.stringify(label)})`;
}

/**
 * 大纲靠页面右边。正文列先达到最大宽度，之后大纲增加多出宽度的一半，直到最大宽度；正文列在大纲左边的区域中居中，与大纲
 * 之间至少保留 gap。
 * The outline sits at the page's right side. The document column reaches its maximum width first, then the outline
 * grows by half of the extra width up to its maximum; the document column is centered in the area left of the outline,
 * keeping at least the gap before it.
 */
function visibleOutlineLayout(viewer: OutlineViewer): string {
  const { maxWidth, gap } = OUTLINE_LAYOUTS[viewer];
  return outlineLayoutCheck(
    viewer,
    `innerWidth >= ${OUTLINE_BREAKPOINT} && visible && (() => {
      const outlineWidth = Math.min(
        Math.max(${OUTLINE_MIN_WIDTH}, (layout.width - ${maxWidth} + ${OUTLINE_MIN_WIDTH - OUTLINE_GUTTER}) / 2),
        ${OUTLINE_MAX_WIDTH},
      );
      const columnWidth = Math.min(${maxWidth}, layout.width - outlineWidth - ${OUTLINE_GUTTER});
      const leftSpace = documentColumn.left - layout.left;
      const outlineSpace = outlineBox.left - documentColumn.right;
      return Math.abs(outlineBox.width - outlineWidth) <= 1
        && Math.abs(layout.right - outlineBox.right - ${OUTLINE_GUTTER - gap}) <= 1
        && Math.abs(documentColumn.width - columnWidth) <= 1
        && Math.abs(outlineSpace - Math.max(${gap}, leftSpace)) <= 1;
    })()`,
  );
}

function hiddenOutlineLayout(viewer: OutlineViewer): string {
  const { maxWidth } = OUTLINE_LAYOUTS[viewer];
  return outlineLayoutCheck(
    viewer,
    `innerWidth < ${OUTLINE_BREAKPOINT} && !visible
      && Math.abs(documentColumn.width - Math.min(${maxWidth}, layout.width)) <= 1
      && Math.abs((documentColumn.left - layout.left) - (layout.right - documentColumn.right)) <= 1`,
  );
}

function outlineLayoutCheck(viewer: OutlineViewer, assertion: string): string {
  const { layoutSelector, documentColumnSelector } = OUTLINE_LAYOUTS[viewer];
  return `(() => {
    const layout = document.querySelector("${layoutSelector}")?.getBoundingClientRect();
    const documentColumn = document.querySelector("${documentColumnSelector}")?.getBoundingClientRect();
    const outline = document.querySelector("nav.outline");
    if (!layout || !documentColumn || !outline) return false;
    const outlineBox = outline.getBoundingClientRect();
    const visible = getComputedStyle(outline).display !== "none";
    return ${assertion};
  })()`;
}

function outlineLayoutState(frame: FrameHandle, viewer: OutlineViewer): Promise<string> {
  return evalFrame<string>(
    frame,
    outlineLayoutCheck(
      viewer,
      "JSON.stringify({ innerWidth, visible, layout, documentColumn, outlineBox })",
    ),
  );
}

async function outlinePreview(): Promise<FrameHandle> {
  await selectPreview();
  const frame = await untilViewerFrame(EXTENSION_IDS.markdown, "preview");
  await until(
    () => evalFrame<boolean>(frame, `Boolean(${outlineItem("Outline sample")})`),
    "the heading outline in Preview",
  );
  return frame;
}

async function markdownOutline(): Promise<void> {
  await openFileInTree("notes/outline.md");
  const preview = await outlinePreview();
  assert.deepEqual(await evalFrame(preview, OUTLINE_ITEMS), OUTLINE_EXPECTED);
  await until(
    () => evalFrame<boolean>(preview, visibleOutlineLayout("preview")),
    "the Preview outline layout",
    undefined,
    () => outlineLayoutState(preview, "preview"),
  );
  pass("Preview lists all six heading levels beside the document");
  await clickInFrame(preview, 'document.querySelector("#install [data-heading-toggle]")');
  assert.equal(await evalFrame(preview, 'document.getElementById("level-six").hidden'), true);
  await clickInFrame(preview, outlineItem("Level six"), [], { scroll: false });
  await until(
    () =>
      evalFrame<boolean>(
        preview,
        `!document.getElementById("level-six").hidden && ${CURRENT_OUTLINE_ITEM} === "Level six"`,
      ),
    "outline expands hidden ancestors",
  );
  await checkPreviewOutlineJumps(preview);
  await checkPreviewOutlineScroll(preview);
  await checkPreviewOutlineHeight(preview);
  await checkPreviewOutlinePin(preview);
  await checkMixedOutline();
  await checkMixedEmptyOutline();
  await checkOutlineBreakpoint();
  await checkWideOutline();
  await goToChat();
}

async function checkPreviewOutlineJumps(preview: FrameHandle): Promise<void> {
  for (const [label, id] of [
    ["Usage", "usage"],
    ["中文 标题", "中文-标题"],
  ]) {
    await clickInFrame(preview, outlineItem(label), [], { scroll: false });
    await until(
      () =>
        evalFrame<boolean>(
          preview,
          `Math.abs(document.getElementById(${JSON.stringify(id)}).getBoundingClientRect().top
            - ${OUTLINE_JUMP_OFFSET}) <= 1
            && ${CURRENT_OUTLINE_ITEM} === ${JSON.stringify(label)}`,
        ),
      `Preview to jump to ${label} and mark it current`,
    );
  }
  pass(
    "Preview outline buttons jump to the heading and mark it current, including a Chinese heading",
  );
}

async function checkPreviewOutlineScroll(preview: FrameHandle): Promise<void> {
  await evalFrame(
    preview,
    `window.scrollTo(0, scrollY + document.getElementById("usage").getBoundingClientRect().top + 100)`,
  );
  await until(
    () => evalFrame<boolean>(preview, `${CURRENT_OUTLINE_ITEM} === "Usage"`),
    "Usage current while scrolling between headings",
  );
  await evalFrame(preview, `window.scrollTo(0, document.documentElement.scrollHeight)`);
  await until(
    () => evalFrame<boolean>(preview, `${CURRENT_OUTLINE_ITEM} === "Last"`),
    "the last heading current at the bottom",
  );
  pass("Preview follows the scroll position and makes the last heading current at the bottom");
}

type PreviewOutlineViewport = {
  height: number;
  scrollTop: number;
  scrollHeight: number;
  contentWidth: number;
  contentHeight: number;
  currentHeading: string | null;
};

const PREVIEW_OUTLINE_VIEWPORT = `(() => {
  const { width, height } = document.querySelector(".markdown-body").getBoundingClientRect();
  const { clientHeight, scrollTop, scrollHeight } = document.documentElement;
  return {
    height: clientHeight,
    scrollTop,
    scrollHeight,
    contentWidth: width,
    contentHeight: height,
    currentHeading: ${CURRENT_OUTLINE_ITEM},
  };
})()`;

async function checkPreviewOutlineHeight(preview: FrameHandle): Promise<void> {
  const before = await evalFrame<PreviewOutlineViewport>(preview, PREVIEW_OUTLINE_VIEWPORT);
  const restoreSize = shortenWindow(hooks.mainWindow()!, 120);
  try {
    await until(async () => {
      const resized = await evalFrame<PreviewOutlineViewport>(preview, PREVIEW_OUTLINE_VIEWPORT);
      return (
        resized.height < before.height &&
        resized.scrollTop === before.scrollTop &&
        resized.contentWidth === before.contentWidth &&
        resized.contentHeight === before.contentHeight &&
        resized.scrollTop + resized.height < resized.scrollHeight - 1 &&
        resized.currentHeading !== null &&
        resized.currentHeading !== "Last"
      );
    }, "the current Preview heading to follow a height-only resize at the same scroll position");
  } finally {
    restoreSize();
  }
  await until(
    () => evalFrame<boolean>(preview, `${CURRENT_OUTLINE_ITEM} === "Last"`),
    "the last heading current again after restoring the height",
  );
  pass("Preview updates its current heading when only the window height changes");
}

async function checkPreviewOutlinePin(preview: FrameHandle): Promise<void> {
  await clickInFrame(preview, outlineItem("Short end"), [], { scroll: false });
  await until(
    () =>
      evalFrame<boolean>(
        preview,
        `${CURRENT_OUTLINE_ITEM} === "Short end"
          && scrollY + innerHeight >= document.documentElement.scrollHeight - 1`,
      ),
    "Short end current while Preview remains at the bottom",
  );
  pass("Preview keeps a selected short section current at the bottom");
}

async function checkMixedOutline(): Promise<void> {
  await selectViewer(MIXED_VIEWER);
  const usage = mixedBlock("Usage", "h2");
  const mixed = await mixedShowing(`Boolean(${usage})`, "notes/outline.md in Mixed");
  assert.deepEqual(await evalFrame(mixed, OUTLINE_ITEMS), OUTLINE_EXPECTED);
  await until(
    () => evalFrame<boolean>(mixed, visibleOutlineLayout("mixed")),
    "the Mixed outline layout",
  );
  await clickInFrame(mixed, outlineItem("Usage"), [], { scroll: false });
  await until(
    () =>
      evalFrame<boolean>(
        mixed,
        `(() => {
          const heading = ${usage};
          const scroller = document.querySelector(".edit-scroll");
          const selection = getSelection();
          const top = heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
          return Math.abs(top - ${OUTLINE_JUMP_OFFSET}) <= 1 && document.activeElement === ${EDITOR}
            && selection?.anchorOffset === 0 && heading.contains(selection.anchorNode)
            && ${CURRENT_OUTLINE_ITEM} === "Usage";
        })()`,
      ),
    "Mixed to jump to Usage and focus the start of the heading",
  );
  await typeIn(mixed, "Go ");
  await until(
    () =>
      evalFrame<boolean>(
        mixed,
        `Boolean(${mixedBlock("Go Usage", "h2")}) && Boolean(${outlineItem("Go Usage")})`,
      ),
    "the renamed heading in Mixed and its outline",
  );
  await untilHost(unsavedIn(MIXED_VIEWER), "the unsaved heading edit");
  await saveIn(mixed);
  await untilHost(savedIn(MIXED_VIEWER), "the saved heading edit");
  pass(
    "Mixed jumps and focuses the heading start, and updates the outline when the heading is edited",
  );
}

async function checkMixedEmptyOutline(): Promise<void> {
  await openFileInTree("notes/plain.md");
  await selectViewer(MIXED_VIEWER);
  const lastParagraph = mixedBlock("Second plain paragraph.", "p");
  const plain = await mixedShowing(
    `Boolean(${lastParagraph}) && document.querySelector(".outline-empty")?.textContent === "No headings"`,
    "the empty outline in Mixed",
  );
  const columnRect = `(() => {
    const { left, width } = document.querySelector(".edit-column").getBoundingClientRect();
    return { left, width };
  })()`;
  const before = await evalFrame<{ left: number; width: number }>(plain, columnRect);
  await placeCaret(plain, lastParagraph);
  await pressKey(plain, "Enter");
  await until(
    () =>
      evalFrame<boolean>(
        plain,
        `(() => {
          const paragraph = ${EDITOR}.lastElementChild;
          const selection = getSelection();
          return paragraph?.tagName === "P" && paragraph.textContent === ""
            && selection?.isCollapsed && paragraph.contains(selection.anchorNode);
        })()`,
      ),
    "the cursor in the new empty paragraph in Mixed",
  );
  await typeIn(plain, "/");
  await clickInFrame(
    plain,
    `[...document.querySelectorAll('.slash-menu [role="option"]')]
      .find((option) => option.textContent === "Heading 2")`,
  );
  await until(
    () => evalFrame<boolean>(plain, `Boolean(document.querySelector(".ProseMirror > h2"))`),
    "the new Heading 2 block",
  );
  await typeIn(plain, "Added");
  await until(
    () =>
      evalFrame<boolean>(
        plain,
        `JSON.stringify(${OUTLINE_ITEMS}) === '[["Added","0"]]' && ${CURRENT_OUTLINE_ITEM} === "Added"`,
      ),
    "the new current heading in the previously empty outline",
  );
  const after = await evalFrame<typeof before>(plain, columnRect);
  assert.ok(Math.abs(after.left - before.left) <= 0.5);
  assert.ok(Math.abs(after.width - before.width) <= 0.5);
  await saveIn(plain);
  await untilHost(savedIn(MIXED_VIEWER), "the saved new heading");
  pass("Mixed keeps the content column in place when its empty outline gains the first heading");
}

async function checkOutlineBreakpoint(): Promise<void> {
  const window = hooks.mainWindow()!;
  const [width, height] = window.getSize();
  await openFileInTree("notes/outline.md");
  let resizedMixed: FrameHandle;
  try {
    const [minWidth] = window.getMinimumSize();
    window.setSize(minWidth, height);
    const narrowPreview = await outlinePreview();
    await until(
      () => evalFrame<boolean>(narrowPreview, hiddenOutlineLayout("preview")),
      "Preview centered with its outline hidden below 960px",
    );
    await selectViewer(MIXED_VIEWER);
    resizedMixed = await mixedShowing(
      `Boolean(${mixedBlock("Go Usage", "h2")})`,
      "Mixed after resizing",
    );
    await until(
      () => evalFrame<boolean>(resizedMixed, hiddenOutlineLayout("mixed")),
      "Mixed centered with its outline hidden below 960px",
    );
  } finally {
    window.setSize(width, height);
  }
  await until(
    () => evalFrame<boolean>(resizedMixed, visibleOutlineLayout("mixed")),
    "the Mixed outline visible again",
  );
  const resizedPreview = await outlinePreview();
  await until(
    () => evalFrame<boolean>(resizedPreview, visibleOutlineLayout("preview")),
    "the Preview outline visible again",
  );
  pass(
    "Preview and Mixed center the content and hide the outline below 960px, then restore the outline",
  );
}

async function checkWideOutline(): Promise<void> {
  const preview = await outlinePreview();
  await checkOutlineWidths(preview, "preview");
  await selectViewer(MIXED_VIEWER);
  const mixed = await mixedShowing(
    `Boolean(${mixedBlock("Go Usage", "h2")})`,
    "Mixed for the wide outline",
  );
  await checkOutlineWidths(mixed, "mixed");
  pass(
    "Preview and Mixed widen the outline up to 400px from the extra width and center the content left of the outline",
  );
}

/**
 * 缩小页面得到窗口达不到的 CSS 宽度：先进入大纲变宽的区间，再进入大纲为最大宽度的区间。
 * Zooming out the page gives CSS widths the window cannot reach: first the range where the outline widens, then the
 * range where the outline is at its maximum width.
 */
async function checkOutlineWidths(frame: FrameHandle, viewer: OutlineViewer): Promise<void> {
  const { maxWidth } = OUTLINE_LAYOUTS[viewer];
  const ranges = [
    {
      width: maxWidth + OUTLINE_MIN_TRACK + 200,
      label: "widened",
      assertion: `outlineBox.width > ${OUTLINE_MIN_WIDTH + 1} && outlineBox.width < ${OUTLINE_MAX_WIDTH - 1}`,
    },
    {
      width: maxWidth + 2 * OUTLINE_MAX_TRACK + 200,
      label: "centered",
      assertion: `Math.abs(outlineBox.width - ${OUTLINE_MAX_WIDTH}) <= 1
        && Math.abs((documentColumn.left - layout.left) - (outlineBox.left - documentColumn.right)) <= 1`,
    },
  ];
  const contents = frame.contents;
  const zoom = contents.getZoomFactor();
  await until(
    async () =>
      (await frame.visible()) && (await evalFrame<boolean>(frame, visibleOutlineLayout(viewer))),
    `the ${viewer} outline before changing zoom`,
    undefined,
    () => outlineLayoutState(frame, viewer),
  );
  const outerWidth = (await contents.executeJavaScript("innerWidth")) as number;
  const innerWidth = await evalFrame<number>(
    frame,
    `(async () => { await ${NEXT_RENDERED_FRAME}; return innerWidth; })()`,
  );
  // iframe 缩放时工作台也缩放，侧栏仍占用其 CSS 宽度。The workbench zooms with the iframe, and its sidebar retains its CSS width.
  const workbenchInsets = outerWidth - innerWidth;
  try {
    for (const { width, label, assertion } of ranges) {
      contents.setZoomFactor((outerWidth * zoom) / (width + workbenchInsets));
      await until(
        () =>
          evalFrame<boolean>(
            frame,
            `${visibleOutlineLayout(viewer)} && ${outlineLayoutCheck(viewer, assertion)}`,
          ),
        `the ${label} ${viewer} outline at a ${width}px page`,
        undefined,
        () => outlineLayoutState(frame, viewer),
      );
    }
  } finally {
    contents.setZoomFactor(zoom);
  }
  await until(
    () =>
      Math.abs(contents.getZoomFactor() - zoom) < 0.001 &&
      evalFrame<boolean>(
        frame,
        `Math.abs(innerWidth - ${innerWidth}) <= 1 && ${visibleOutlineLayout(viewer)}`,
      ),
    `the ${viewer} outline at its original zoom`,
    undefined,
    async () =>
      `initial width ${innerWidth}, zoom ${zoom} → ${contents.getZoomFactor()}; ${await outlineLayoutState(frame, viewer)}`,
  );
}

async function markdownOutlineBackdrop(): Promise<void> {
  await openFileInTree("notes/outline.md");
  await selectViewer(MIXED_VIEWER);
  const mixed = await mixedShowing(
    `Boolean(${mixedBlock("Outline sample", "h1")})`,
    "Mixed with the backdrop",
  );
  const cardsMatch = (documentColumnSelector: string) => `(() => {
    const outline = document.querySelector("nav.outline");
    const documentColumn = document.querySelector("${documentColumnSelector}");
    const outlineStyle = getComputedStyle(outline);
    const documentColumnStyle = getComputedStyle(documentColumn);
    return document.documentElement.hasAttribute("data-workspace-backdrop")
      && outlineStyle.backgroundColor === documentColumnStyle.backgroundColor
      && outlineStyle.borderTopLeftRadius === documentColumnStyle.borderTopLeftRadius
      && Math.abs(outline.getBoundingClientRect().top - documentColumn.getBoundingClientRect().top) <= 1;
  })()`;
  await evalFrame(mixed, `document.querySelector(".edit-scroll").scrollTo(0, 0)`);
  await until(
    () => evalFrame<boolean>(mixed, cardsMatch(".edit-column")),
    "the Mixed outline card to match the content card",
  );
  const preview = await outlinePreview();
  await evalFrame(preview, `window.scrollTo(0, 0)`);
  await until(
    () => evalFrame<boolean>(preview, cardsMatch(".markdown-body")),
    "the Preview outline card to match the content card",
  );
  pass(
    "Warm Minimalism gives the outline the same background, corner radius and top as the content card",
  );
}

const OUTLINE_RESIZER = `document.querySelector("nav.outline .outline-resizer")`;
const OUTLINE_WIDTH_KEY = "markdown.outlineWidth";

type OutlineState = {
  left: number;
  width: number;
  column: number;
  stored: string | null;
  valueNow: string | null;
};

const OUTLINE_STATE = `(() => {
  const outline = document.querySelector("nav.outline").getBoundingClientRect();
  const column = document.querySelector(".document-column").getBoundingClientRect();
  return {
    left: outline.left,
    width: outline.width,
    column: column.width,
    stored: localStorage.getItem(${JSON.stringify(OUTLINE_WIDTH_KEY)}),
    valueNow: ${OUTLINE_RESIZER}.getAttribute("aria-valuenow"),
  };
})()`;

async function markdownOutlineResize(): Promise<void> {
  await openFileInTree("notes/outline.md");
  await selectViewer(MIXED_VIEWER);
  let mixed = await mixedShowing(
    `Boolean(${mixedBlock("Outline sample", "h1")})`,
    "outline.md in Mixed for resizing",
  );
  await until(
    () => evalFrame<boolean>(mixed, visibleOutlineLayout("mixed")),
    "the automatic Mixed outline",
  );
  const before = await evalFrame<OutlineState>(mixed, OUTLINE_STATE);
  assert.equal(before.stored, null);
  await focusHostWindow();
  const handle = await centerOf(mixed, OUTLINE_RESIZER);
  assert.ok(handle?.hit, "the resize handle on the outline's left edge can be hit");
  await evalFrame(
    mixed,
    `(() => {
      window.outlinePointerEvents = [];
      for (const kind of ["pointerdown", "pointermove", "pointerup", "gotpointercapture", "lostpointercapture"]) {
        document.addEventListener(kind, (event) => {
          window.outlinePointerEvents.push({ kind, target: event.target.className, x: event.clientX, y: event.clientY, button: event.button, buttons: event.buttons });
        }, true);
      }
    })()`,
  );
  const end = { x: handle.x - 100, y: handle.y };
  if (process.platform === "darwin") {
    // 用系统鼠标验证跨进程 iframe 内的指针捕获。Verify pointer capture in the out-of-process iframe with the native mouse.
    await withNativeMouse(async (input) => {
      const { x, y } = hooks.mainWindow()!.getContentBounds();
      const start = await mixed.point(handle);
      const finish = await mixed.point(end);
      await input("move", x + start.x, y + start.y);
      await until(
        () => evalFrame<boolean>(mixed, `${OUTLINE_RESIZER}.matches(":hover")`),
        "the native pointer to reach the Mixed outline handle",
      );
      await input("down", x + start.x, y + start.y);
      await until(
        () =>
          evalFrame<boolean>(
            mixed,
            'document.documentElement.hasAttribute("data-outline-resizing")',
          ),
        "the Mixed outline handle to start resizing",
        undefined,
        async () => JSON.stringify(await evalFrame(mixed, "window.outlinePointerEvents")),
      );
      for (const progress of [0.2, 0.4, 0.6, 0.8, 1]) {
        const dragX = start.x + Math.round((finish.x - start.x) * progress);
        await input("drag", x + dragX, y + start.y);
        await delay(32);
      }
      await input("up", x + finish.x, y + finish.y);
    });
  } else await dragFrame(mixed, handle, end);
  const widened = await until(
    async () => {
      const state = await evalFrame<OutlineState>(mixed, OUTLINE_STATE);
      return Math.abs(state.width - before.width - 100) <= 1 &&
        Math.abs(state.left - (before.left - 100)) <= 1 &&
        state.stored === String(Math.round(state.width))
        ? state
        : null;
    },
    "the Mixed outline 100px wider with its left edge under the pointer",
    undefined,
    async () =>
      JSON.stringify({
        state: await evalFrame<OutlineState>(mixed, OUTLINE_STATE),
        events: await evalFrame(mixed, "window.outlinePointerEvents"),
        handle,
        workbenchPoint: await mixed.point(handle, true),
      }),
  );
  const preview = await outlinePreview();
  await until(
    () =>
      evalFrame<boolean>(
        preview,
        `Math.abs(document.querySelector("nav.outline").getBoundingClientRect().width - ${widened.width}) <= 1`,
      ),
    "the Preview outline at the stored width",
  );
  pass(
    "dragging the outline's left edge in Mixed widens it under the pointer, and Preview uses the same stored width",
  );

  await selectViewer(MIXED_VIEWER);
  mixed = await mixedShowing(
    `Boolean(${mixedBlock("Outline sample", "h1")})`,
    "outline.md in Mixed for the keyboard",
  );
  await focusHostWindow();
  await mixed.focus();
  await evalFrame(mixed, `${OUTLINE_RESIZER}.focus()`);
  const outlineFocused = `document.hasFocus() && document.activeElement === ${OUTLINE_RESIZER}`;
  await until(
    () => evalFrame<boolean>(mixed, outlineFocused),
    "the Mixed outline resizer to own keyboard focus",
  );
  await pressKey(mixed, "End");
  const outlineDiagnostics = () =>
    evalFrame<string>(
      mixed,
      `JSON.stringify({ state: ${OUTLINE_STATE}, focused: ${outlineFocused}, max: ${OUTLINE_RESIZER}.getAttribute("aria-valuemax") })`,
    );
  const widest = await until(
    async () => {
      const state = await evalFrame<OutlineState>(mixed, OUTLINE_STATE);
      const width = String(Math.round(state.width));
      return Math.abs(state.column - 480) <= 1 && state.stored === width && state.valueNow === width
        ? state
        : null;
    },
    "End to leave the content column at its 480px minimum",
    undefined,
    outlineDiagnostics,
  );
  const window = hooks.mainWindow()!;
  const [width, height] = window.getSize();
  const shrink = Math.min(
    100,
    (await evalFrame<number>(mixed, "innerWidth")) - OUTLINE_BREAKPOINT - 10,
  );
  assert.ok(shrink >= 50, `the viewer is wide enough to narrow by ${shrink}px`);
  try {
    window.setSize(width - shrink, height);
    await until(async () => {
      const state = await evalFrame<OutlineState>(mixed, OUTLINE_STATE);
      return (
        Math.abs(state.column - 480) <= 1 && Math.abs(state.width - (widest.width - shrink)) <= 1
      );
    }, "the outline to give way while the content column keeps 480px");
  } finally {
    window.setSize(width, height);
  }
  await until(
    async () =>
      Math.abs((await evalFrame<OutlineState>(mixed, OUTLINE_STATE)).width - widest.width) <= 1,
    "the outline back at its End width",
  );
  // sendInputEvent 中右方向键的键名为 Right。sendInputEvent names the right arrow key Right.
  await pressKey(mixed, "Right");
  const narrower = String(Math.round(widest.width) - 16);
  await until(
    async () => {
      const state = await evalFrame<OutlineState>(mixed, OUTLINE_STATE);
      return (
        String(Math.round(state.width)) === narrower &&
        state.stored === narrower &&
        state.valueNow === narrower
      );
    },
    "ArrowRight to narrow the outline by 16px",
    undefined,
    outlineDiagnostics,
  );
  pass(
    "End keeps the 480px content column, a narrower window takes width from the outline, and ArrowRight narrows it",
  );

  const point = (await centerOf(mixed, OUTLINE_RESIZER))!;
  for (const clickCount of [1, 2]) await clickFrameAt(mixed, point, "left", [], clickCount);
  await until(
    () =>
      evalFrame<boolean>(
        mixed,
        `${visibleOutlineLayout("mixed")} && localStorage.getItem(${JSON.stringify(OUTLINE_WIDTH_KEY)}) === null`,
      ),
    "the automatic Mixed outline after a double click",
  );
  const automaticPreview = await outlinePreview();
  await until(
    () => evalFrame<boolean>(automaticPreview, visibleOutlineLayout("preview")),
    "the automatic Preview outline after the double click in Mixed",
  );
  pass("double-clicking the handle restores the automatic width in Mixed and Preview");
  await goToChat();
}

const FIND_COUNT = `(document.querySelector(".find-count")?.textContent ?? null)`;

function findInputFocused(label: "Find" | "Replace"): string {
  return `document.activeElement?.getAttribute("aria-label") === ${JSON.stringify(label)}`;
}

/** Preview 当前匹配的矩形与起点所在的元素。The rect of Preview's current match and the element of its start. */
const PREVIEW_CURRENT_MATCH = `(() => {
  const range = [...(CSS.highlights.get("markdown-find-current") ?? [])][0];
  return range ? { rect: range.getBoundingClientRect(), element: range.startContainer.parentElement } : null;
})()`;

/** Mixed 当前匹配的矩形与元素。The rect and element of Mixed's current match. */
const MIXED_CURRENT_MATCH = `(() => {
  const element = document.querySelector(".ProseMirror-active-search-match");
  return element ? { rect: element.getBoundingClientRect(), element } : null;
})()`;

/**
 * 当前匹配完整显示：在滚动区域（null 为窗口）与所在的代码块中都可见，并且不与搜索栏相交。
 * The current match shows in full: inside the scroll area (null for the window) and its code block, clear of the
 * find bar.
 */
function currentMatchVisible(match: string, scroller: string | null): string {
  const area =
    scroller === null
      ? "({ top: 0, left: 0, bottom: innerHeight, right: innerWidth })"
      : `document.querySelector(${JSON.stringify(scroller)}).getBoundingClientRect()`;
  return `(() => {
    const current = ${match};
    if (!current) return false;
    const { rect, element } = current;
    const area = ${area};
    const clip = element.closest("pre")?.getBoundingClientRect() ?? area;
    const bar = document.querySelector(".find-bar").getBoundingClientRect();
    const covered = rect.left < bar.right && rect.right > bar.left && rect.top < bar.bottom && rect.bottom > bar.top;
    return rect.width > 0 && rect.top >= area.top && rect.bottom <= area.bottom
      && rect.left >= clip.left && rect.right <= clip.right && !covered;
  })()`;
}

/** 超时诊断：计数、当前匹配、所在代码块与搜索栏的位置。Timeout diagnostics: the count and the positions of the current
 *  match, its code block and the find bar. */
function findDiagnostics(frame: FrameHandle, match: string): () => Promise<string> {
  return async () =>
    JSON.stringify(
      await evalFrame(
        frame,
        `(() => {
          const current = ${match};
          const pre = current?.element.closest("pre");
          return {
            count: ${FIND_COUNT},
            match: current?.rect.toJSON() ?? null,
            pre: pre ? { rect: pre.getBoundingClientRect().toJSON(), scrollLeft: pre.scrollLeft } : null,
            bar: document.querySelector(".find-bar")?.getBoundingClientRect().toJSON() ?? null,
            viewport: { width: innerWidth, height: innerHeight, scrollY },
          };
        })()`,
      ),
    );
}

async function markdownSearch(): Promise<void> {
  const path = projectPath("notes/search.md");
  const original = await readFile(path, "utf8");
  await openFileInTree("notes/search.md");
  await checkPreviewSearch();
  await checkMixedSearch(path, original);
  await goToChat();
}

async function checkPreviewSearch(): Promise<void> {
  await selectPreview();
  const preview = await untilViewerFrame(EXTENSION_IDS.markdown, "preview");
  await until(
    () => evalFrame<boolean>(preview, 'Boolean(document.querySelector(".mermaid-block"))'),
    "the Mermaid source block in Preview",
  );
  await evalFrame(
    preview,
    'document.querySelector(".mermaid-block").scrollIntoView({ block: "center" })',
  );
  await until(
    () =>
      evalFrame<boolean>(
        preview,
        `document.querySelector(".mermaid-block")?.dataset.diagram === "rendered"`,
      ),
    "the rendered diagram in Preview",
  );
  await evalFrame(preview, "window.scrollTo(0, 0)");
  await pressKey(preview, "f", [MOD]);
  await until(
    () => evalFrame<boolean>(preview, findInputFocused("Find")),
    "the Preview find input",
  );
  await typeIn(preview, "needle");
  const visible = currentMatchVisible(PREVIEW_CURRENT_MATCH, null);
  await until(
    () =>
      evalFrame<boolean>(
        preview,
        `${FIND_COUNT} === "1 of 3"
          && CSS.highlights.get("markdown-find-match").size === 2
          && CSS.highlights.get("markdown-find-current").size === 1
          && ${visible}`,
      ),
    "the first of three Preview matches",
    undefined,
    findDiagnostics(preview, PREVIEW_CURRENT_MATCH),
  );
  pass("Preview finds the visible text only, leaving out the rendered diagram's source and SVG");

  await pressKey(preview, "Enter");
  await until(
    () =>
      evalFrame<boolean>(
        preview,
        `${FIND_COUNT} === "2 of 3" && ${visible}
          && document.querySelector(".markdown-body pre").scrollLeft > 0`,
      ),
    "the code match scrolled into view in Preview",
    undefined,
    findDiagnostics(preview, PREVIEW_CURRENT_MATCH),
  );
  await pressKey(preview, "Enter", ["shift"]);
  await until(
    () => evalFrame<boolean>(preview, `${FIND_COUNT} === "1 of 3" && ${visible}`),
    "the first Preview match again",
    undefined,
    findDiagnostics(preview, PREVIEW_CURRENT_MATCH),
  );
  pass(
    "Preview's Enter and Shift+Enter move between matches and scroll the current one into view, also sideways in code",
  );

  await pressKey(preview, "Escape");
  await until(
    () =>
      evalFrame<boolean>(
        preview,
        `!document.querySelector(".find-bar")
          && !CSS.highlights.has("markdown-find-match") && !CSS.highlights.has("markdown-find-current")`,
      ),
    "the closed Preview find bar",
  );
  pass("Esc closes Preview's find bar and removes the highlights");
}

async function checkMixedSearch(path: string, original: string): Promise<void> {
  await selectViewer(MIXED_VIEWER);
  const mixed = await mixedShowing(
    `Boolean(${mixedBlock("The first needle", "p")})`,
    "search.md in Mixed",
  );
  await evalFrame(mixed, `document.querySelector(".edit-scroll").scrollTo(0, 0)`);
  await placeCaret(mixed, mixedBlock("Search sample", "h1"));
  await pressKey(mixed, "f", [MOD]);
  await until(() => evalFrame<boolean>(mixed, findInputFocused("Find")), "the Mixed find input");
  await typeIn(mixed, "needle");
  const visible = currentMatchVisible(MIXED_CURRENT_MATCH, ".edit-scroll");
  await until(
    () =>
      evalFrame<boolean>(
        mixed,
        `${FIND_COUNT} === "1 of 4"
          && document.querySelectorAll(".ProseMirror-search-match").length === 3
          && document.querySelectorAll(".ProseMirror-active-search-match").length === 1
          && ${visible}`,
      ),
    "the first of four Mixed matches",
    undefined,
    findDiagnostics(mixed, MIXED_CURRENT_MATCH),
  );
  // 大纲显示时搜索栏在内容列中，不遮挡大纲。With the outline shown, the bar sits in the content column clear of it.
  assert.equal(
    await evalFrame<boolean>(
      mixed,
      `document.querySelector(".find-bar").getBoundingClientRect().right
        <= document.querySelector("nav.outline").getBoundingClientRect().left + 1`,
    ),
    true,
  );
  await pressKey(mixed, "Enter");
  await until(
    () =>
      evalFrame<boolean>(
        mixed,
        `${FIND_COUNT} === "2 of 4" && ${visible}
          && document.querySelector(".code-block pre").scrollLeft > 0`,
      ),
    "the code match scrolled into view in Mixed",
    undefined,
    findDiagnostics(mixed, MIXED_CURRENT_MATCH),
  );
  await pressKey(mixed, "Enter");
  await until(
    () =>
      evalFrame<boolean>(
        mixed,
        `${FIND_COUNT} === "3 of 4" && ${visible}
          && document.querySelector('.code-block[data-diagram="rendered"]')?.hasAttribute("data-editing")`,
      ),
    "the Mermaid source match in Mixed",
    undefined,
    findDiagnostics(mixed, MIXED_CURRENT_MATCH),
  );
  await pressKey(mixed, "Enter");
  await until(
    () => evalFrame<boolean>(mixed, `${FIND_COUNT} === "4 of 4" && ${visible}`),
    "the last Mixed match",
    undefined,
    findDiagnostics(mixed, MIXED_CURRENT_MATCH),
  );
  pass(
    "Mixed highlights every match, Mermaid source included, and scrolls the current one into view, also sideways in code",
  );

  const window = hooks.mainWindow()!;
  const [width, height] = window.getSize();
  try {
    window.setSize(window.getMinimumSize()[0]!, height);
    await until(
      () =>
        evalFrame<boolean>(
          mixed,
          `(() => {
            const bar = document.querySelector(".find-bar").getBoundingClientRect();
            return innerWidth < ${OUTLINE_BREAKPOINT}
              && getComputedStyle(document.querySelector("nav.outline")).display === "none"
              && bar.left >= 0 && bar.top >= 0
              && bar.right <= document.querySelector(".edit-scroll").clientWidth;
          })()`,
        ),
      "the whole find bar at the top right below 960px",
    );
  } finally {
    window.setSize(width, height);
  }
  pass("below 960px the find bar shows in full at the top right of the page");

  if (process.platform === "darwin") await pressKey(mixed, "f", ["meta", "alt"]);
  else await pressKey(mixed, "h", ["control"]);
  await until(
    () => evalFrame<boolean>(mixed, findInputFocused("Replace")),
    "the Mixed replace input",
  );
  await typeIn(mixed, "pin");
  await pressKey(mixed, "Enter");
  await until(
    () =>
      evalFrame<boolean>(
        mixed,
        `${FIND_COUNT} === "1 of 3" && Boolean(${mixedBlock("The last pin is at the end.", "p")})`,
      ),
    "the last match replaced",
  );
  await pressKey(mixed, "Enter", [MOD]);
  await until(() => evalFrame<boolean>(mixed, `${FIND_COUNT} === "No results"`), "Replace All");
  await untilHost(unsavedIn(MIXED_VIEWER), "the unsaved replacements");
  await saveIn(mixed);
  await untilHost(`!${unsavedIn(MIXED_VIEWER)}`, "the saved replacements");
  await untilFileText(path, original.replaceAll("needle", "pin"), "the replacements on disk");
  pass("Mixed replaces one match and then all of them, and saves only the replaced text");

  await pressKey(mixed, "Escape");
  await until(
    () =>
      evalFrame<boolean>(
        mixed,
        `!document.querySelector(".find-bar") && document.activeElement === ${EDITOR}`,
      ),
    "the closed Mixed find bar with the editor focused",
  );
  await pressKey(mixed, "z", [MOD]);
  await until(
    () =>
      evalFrame<boolean>(
        mixed,
        `Boolean(${mixedBlock("The first needle", "p")}) && Boolean(${mixedBlock("The last pin", "p")})`,
      ),
    "Replace All undone in one step",
  );
  await saveIn(mixed);
  await untilFileText(
    path,
    original.replace("The last needle", "The last pin"),
    "the undone Replace All on disk",
  );
  pass("Esc returns focus to the editor, and one undo restores everything Replace All changed");
}

/**
 * 当前页面上每个拥有自己文字节点的可见元素（inline 元素改为检查最近的非 inline 祖先）中，文字被截断的元素。
 * 排除 `text-overflow: ellipsis`、可滚动容器、视觉隐藏元素，以及 textarea、input、select、pre 内的内容。
 * Every visible element of the current page that owns a text node (an inline element is tested through its nearest
 * non-inline ancestor) whose text is truncated. Excluded: `text-overflow: ellipsis`, scroll containers, visually hidden
 * elements, and the content of textarea, input, select and pre.
 */
const TRUNCATED_TEXT = `(() => {
  const describe = (element) => {
    const path = [];
    for (let node = element; node && node !== document.body && path.length < 4; node = node.parentElement) {
      const classes = [...node.classList].slice(0, 3).map((name) => "." + name).join("");
      path.unshift(node.tagName.toLowerCase() + classes);
    }
    return path.join(" > ");
  };
  const ownsText = (element) =>
    [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim() !== "");
  const tested = new Set();
  for (const element of document.body.querySelectorAll("*")) {
    if (!ownsText(element)) continue;
    if (element.closest("script, style, textarea, input, select, pre, svg")) continue;
    let target = element;
    while (target && ["inline", "contents"].includes(getComputedStyle(target).display)) target = target.parentElement;
    if (!target || target === document.body || target === document.documentElement) continue;
    tested.add(target);
  }
  const hidden = (element) => {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0 || style.visibility === "hidden") return true;
    if (rect.width <= 1 && style.overflow === "hidden") return true;
    return (style.clip !== "auto" && style.clip !== "") || (style.clipPath !== "none" && style.clipPath !== "");
  };
  const scrolls = (style) => ["auto", "scroll"].includes(style.overflowX) || ["auto", "scroll"].includes(style.overflowY);
  const checked = [...tested].filter((element) => !hidden(element));
  const truncated = checked
    .filter((element) => {
      const style = getComputedStyle(element);
      if (style.textOverflow === "ellipsis" || scrolls(style)) return false;
      // overflow-y 不是 visible 时内容被裁剪，超出 1px 即报告；visible 时内容溢出并可能盖住下方元素，超出半个行高才报告，
      // 这样 leading-none 标题约 2px 的字形溢出不计入。
      // With overflow-y not visible the content is clipped, so more than 1px is reported; with visible the content spills
      // and may cover what is below, so half a line height is reported, which skips the ~2px glyph overflow of a
      // leading-none title.
      const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize);
      const spill = element.scrollHeight - element.clientHeight;
      const verticalSpill = style.overflowY === "visible" ? spill >= 0.5 * lineHeight : spill > 1;
      return element.scrollWidth > element.clientWidth + 1 || verticalSpill;
    })
    .map((element) => ({
      selector: describe(element),
      text: element.textContent.trim().slice(0, 60),
      scroll: element.scrollWidth + "x" + element.scrollHeight,
      client: element.clientWidth + "x" + element.clientHeight,
    }));
  return { checked: checked.length, truncated };
})()`;

type ScanResult = { checked: number; truncated: { selector: string; text: string }[] };

/** 每个视图的扫描结果，在 hostScaling 结尾一起断言。The scan result of every view, asserted together at the end of hostScaling. */
const scanResults: { view: string; checked: number; reported: ScanResult["truncated"] }[] = [];

/** 扫描当前页面、记录结果并检查标题栏高度。Scans the current page, records the result, and checks the title bar height. */
async function scanTruncation(view: string): Promise<void> {
  const { checked, truncated } = await evalHost<ScanResult>(TRUNCATED_TEXT);
  assert.ok(checked > 0, `${view} has no text elements to check`);
  console.log(`SCAN ${view}: checked=${checked} reported=${truncated.length}`);
  scanResults.push({ view, checked, reported: truncated });
  assert.equal(
    await evalHost<number>(
      `document.querySelector(".agw-titlebar").getBoundingClientRect().height`,
    ),
    38,
    `${view} title bar height`,
  );
}

/** 依次打开 Settings 导航的每个页面并扫描。Opens every page of the Settings navigation in turn and scans it. */
async function scanSettingsPages(suffix: string): Promise<number> {
  const navLinks = `[...document.querySelectorAll(".agw-settings-nav section > a")]`;
  if (!(await evalHost<boolean>(`Boolean(document.querySelector(".agw-settings-nav"))`))) {
    await clickHost('a[aria-label="Settings"]');
  }
  await untilHost(`${navLinks}.length > 0`, "the Settings navigation");
  const labels = await evalHost<string[]>(`${navLinks}.map((link) => link.textContent.trim())`);
  for (const [index, label] of labels.entries()) {
    await evalHost(`${navLinks}[${index}].click(); true`);
    await untilHost(
      `(() => {
        const target = new URL(${navLinks}[${index}].href);
        return location.pathname === target.pathname && location.hash === target.hash;
      })()`,
      `${label} to be shown`,
    );
    await delay(500);
    await scanTruncation(`the Settings page ${label}${suffix}`);
  }
  return labels.length;
}

/** Quick prompts 页面中 `user` 徽标的高度。The height of the `user` badge on the Quick prompts page. */
async function quickPromptBadgeHeight(): Promise<number> {
  await openSettingsPage("/quick-prompts/");
  const badge = `[...document.querySelectorAll('[data-slot="badge"]')].find((element) => element.textContent.trim() === "user")`;
  await untilHost(`Boolean(${badge})`, "the user badge on Quick prompts");
  return evalHost<number>(`${badge}.getBoundingClientRect().height`);
}

/** 通过 Host API 添加一个 Quick prompt，使列表行得以渲染。Adds one quick prompt through the Host API so its list row renders. */
async function seedQuickPrompt(): Promise<void> {
  const headers = {
    accept: "application/json",
    authorization: `Bearer ${config.firstToken}`,
    "content-type": "application/json",
  };
  const manage = (await (
    await fetch(`${config.hostUrl}/api/quick-prompts/manage`, { headers })
  ).json()) as {
    data: { userVersion?: number | null };
  };
  const response = await fetch(`${config.hostUrl}/api/quick-prompts?kind=user`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      version: manage.data.userVersion ?? null,
      items: [{ id: "scaling-check", label: "Scaling check", text: "Summarize the open file." }],
    }),
  });
  assert.equal(response.ok, true, `PUT /api/quick-prompts -> ${response.status}`);
}

/**
 * 全屏对话框的标题和控件与 14px 高的 macOS 窗口按钮共用中心线。
 * Fullscreen dialog titles and controls share the center line of the 14px macOS window buttons.
 */
async function checkFullscreenHeaders(): Promise<void> {
  if (process.platform !== "darwin") return;
  const window = hooks.mainWindow()!;
  const flow = await hostSend<{ id: string }>("POST", "/api/agentflows", themeEdgesAgentflow());
  const offsets: Record<string, number[]> = {};
  for (const page of ["agents", "providers", "projects", "agentflows"]) {
    await openSettingsPage(`/${page}/`);
    for (const action of ["Create", "Edit"]) {
      const label = `${action} ${page}`;
      if (action === "Create")
        await clickText(action, 'document.querySelector(".agw-settings-main")');
      else await clickHost(".agw-settings-main tbody button:has(.lucide-pencil)");
      const header = `${OPEN_DIALOG}?.querySelector('[data-slot="dialog-header"]')`;
      await untilHost(`Boolean(${header}?.querySelector("button"))`, `${label} header`);
      const dirty = page === "agentflows" && action === "Edit";
      if (dirty) {
        await setInput('input[aria-label="Agentflow name"]', "Renamed flow");
        await untilHost(`${header}.textContent.includes("Unsaved changes")`, "the unsaved label");
      }
      const centers = await evalHost<number[]>(`(() => {
        const header = ${header};
        const titlebar = document.querySelector(".agw-titlebar");
        if (getComputedStyle(titlebar).webkitAppRegion !== "no-drag")
          throw new Error("${label} left the underlying title bar draggable");
        if (header.scrollWidth > header.clientWidth) throw new Error("${label} header overflowed");
        const controls = header.querySelectorAll(
          'input, button, [data-slot="dialog-title"]:not(.sr-only), [data-selectable-text] > span'
        );
        return [header, ...controls].map(element => {
          const rect = element.getBoundingClientRect();
          return rect.top + rect.height / 2;
        });
      })()`);
      const center = window.getWindowButtonPosition()!.y + 7;
      const offCenter = centers.map((y) => y - center).filter((offset) => Math.abs(offset) > 0.5);
      if (offCenter.length) offsets[label] = offCenter;
      if (page === "agentflows") await clickHost('button[aria-label="Close editor"]');
      else await clickText("Cancel", OPEN_DIALOG);
      if (dirty) await clickText("Discard", `document.querySelector('[role="alertdialog"]')`);
      await untilHost(`!${OPEN_DIALOG}`, `${label} to close`);
      await untilHost(
        `getComputedStyle(document.querySelector(".agw-titlebar")).webkitAppRegion === "drag"`,
        `${label} to restore title bar dragging`,
      );
    }
  }
  await hostSend("DELETE", `/api/agentflows?id=${encodeURIComponent(flow.id)}`);
  assert.deepEqual(offsets, {});
  pass(
    `all eight fullscreen editor headers center the macOS window buttons and controls at width ${window.getSize()[0]}`,
  );
}

/**
 * 基础字号 20 下，检查 Chat、Files、每个 Settings 页面与服务器配置对话框的文字、标题栏高度和 macOS 窗口按钮位置。
 * 检查完成后恢复默认字号。
 * At base size 20, Chat, Files, every Settings page and the server profile dialog show no truncated text, the title
 * bar is 38 px tall, and the macOS traffic lights stay centered. The default sizes are restored at the end.
 */
async function hostScaling(): Promise<void> {
  scanResults.length = 0;
  await seedQuickPrompt();
  await saveAppearance(
    { baseFontSize: 20, chatFontSize: null },
    chooseSize("appearance-base-font-size", "20"),
  );

  await openFileInTree("readme.md");
  await untilHost(
    `${viewerTab(`${EXTENSION_IDS.markdown}:markdown`)}?.getAttribute("aria-selected") === "true"`,
    "the Mixed tab",
  );
  // 对照：宽 20px 且隐藏溢出的按钮必须被扫描报告。Negative control: a 20px wide button with hidden overflow must be reported.
  await evalHost(`(() => {
    const control = document.createElement("button");
    control.id = "truncation-control";
    control.style.cssText = "width:20px;overflow:hidden;white-space:nowrap";
    control.textContent = "Truncated control";
    document.body.append(control);
    const spill = document.createElement("div");
    spill.id = "spill-control";
    spill.style.cssText = "height:1.2em;width:60px";
    spill.textContent = "Spilling control text that needs several lines to fit";
    document.body.append(spill);
    return true;
  })()`);
  const control = await evalHost<ScanResult>(TRUNCATED_TEXT);
  await evalHost(
    `document.getElementById("truncation-control").remove(); document.getElementById("spill-control").remove(); true`,
  );
  assert.ok(
    control.truncated.some((entry) => entry.text === "Truncated control"),
    `the scan reports the control button: ${JSON.stringify(control.truncated)}`,
  );
  assert.ok(
    control.truncated.some((entry) => entry.text.startsWith("Spilling control text")),
    `the scan reports the spilling control: ${JSON.stringify(control.truncated)}`,
  );
  await scanTruncation("the Files view with an open viewer tab");
  await clickHost('.agw-ribbon [data-entry-id="agw.ribbon.conversations"]');
  await scanTruncation("the chat workspace");

  const settingsPages = await scanSettingsPages("");
  assert.equal(await quickPromptBadgeHeight(), 25, "the Quick prompts badge height at base 20");

  await clickText("Servers", `document.querySelector(".agw-settings-nav")`);
  await untilHost(
    `Boolean(document.querySelector('button[aria-label="Add remote Server"]'))`,
    "Servers",
  );
  await clickHost('button[aria-label="Add remote Server"]');
  await untilHost(`Boolean(${OPEN_DIALOG})`, "the server profile dialog");
  await delay(500);
  await scanTruncation("the server profile dialog");
  await pressEscape();
  await untilHost(`!${OPEN_DIALOG}`, "the server profile dialog to close");

  // 主窗口最小宽度下再检查一次 Chat 与 Settings 页面。Chat and the Settings pages are checked again at the main window's minimum width.
  const window = hooks.mainWindow()!;
  const [width, height] = window.getSize();
  window.setSize(980, height);
  await untilHost(`window.innerWidth <= 980`, "the minimum window width");
  await goToChat();
  await scanTruncation("the chat workspace at width 980");
  await scanSettingsPages(" at width 980");
  await checkFullscreenHeaders();
  window.setSize(width, height);

  if (process.platform === "darwin") {
    assert.deepEqual(window.getWindowButtonPosition(), { x: 18, y: 12 });
  }

  await saveAppearance(RESET_APPEARANCE, () => clickText("Reset all"));
  await checkFullscreenHeaders();
  assert.equal(await quickPromptBadgeHeight(), 20, "the Quick prompts badge height at base 16");
  await goToChat();
  const reported = scanResults.flatMap((result) =>
    result.reported.map((entry) => ({ view: result.view, ...entry })),
  );
  assert.deepEqual(reported, [], `truncated text: ${JSON.stringify(reported, null, 2)}`);
  pass(
    `at base size 20, ${settingsPages} Settings pages (also at width 980), Chat, Files and the server profile dialog show no truncated text (${scanResults.length} views, ${scanResults.reduce((sum, result) => sum + result.checked, 0)} elements checked, the control button reported), the title bar is 38 px tall and the macOS traffic lights are at 18, 12`,
  );
}

/** 在 Appearance 页面把下拉框设为 value 并触发 change。Sets a select on the Appearance page to value and fires change. */
function chooseSize(id: string, value: string): () => Promise<void> {
  return async () => {
    await evalHost(`(() => {
      const select = document.getElementById(${JSON.stringify(id)});
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, ${JSON.stringify(value)});
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
  };
}

/** Appearance 页面的 Settings 小标题（text-xs）的字号。The font size of the Appearance page's text-xs eyebrow. */
function eyebrowSize(): Promise<string> {
  return evalHost<string>(
    `getComputedStyle(document.querySelector(".agw-chat-preview .agw-section-label")).fontSize`,
  );
}

const CHAT_PROSE = `.agw-prose[data-density="compact"]`;

/** 回到 Chat 并打开 Markdown 对话。Goes back to Chat and opens the Markdown conversation. */
async function showMarkdownReply(): Promise<void> {
  await goToChat();
  await untilHost(
    `Boolean(document.querySelector('${ACTIVE_WORKSPACE}, .agw-main-workspace[data-view-id="agw.empty"] button'))`,
    "the restored workspace panels",
  );
  const renderedReply = `Boolean(${MARKDOWN_REPLY}?.querySelector("section[data-footnotes]"))`;
  if (!(await evalHost<boolean>(renderedReply))) {
    await showSidebarView("agw.conversations", "agw.ribbon.conversations");
    await clickHostElement(MARKDOWN_CONVERSATION);
    await untilHost(
      `${MARKDOWN_CONVERSATION}?.getAttribute("aria-current") === "true"`,
      "the selected Markdown conversation",
    );
  }
  await untilHost(renderedReply, "the rendered Markdown reply");
}

/** Markdown 回复在 compact 排版中的第一个 paragraph 的字号。The font size of the first paragraph of the Markdown reply's compact prose. */
async function chatParagraphSize(): Promise<string> {
  await showMarkdownReply();
  return evalHost<string>(`(() => {
    const reply = ${MARKDOWN_REPLY};
    const prose = reply.matches(${JSON.stringify(CHAT_PROSE)}) ? reply : (reply.closest(${JSON.stringify(CHAT_PROSE)}) ?? reply.querySelector(${JSON.stringify(CHAT_PROSE)}));
    return getComputedStyle(prose.querySelector("p")).fontSize;
  })()`);
}

/**
 * 当前设置下新打开的 Mixed、Preview 与 Source 的字号。
 * The font sizes of Mixed, Preview and Source opened now with the current settings.
 */
async function openedViewSizes(): Promise<{
  mixed: string;
  mixedCode: string;
  preview: string;
  source: string;
}> {
  await showMarkdownReply();
  await openFileInTree("notes/typography.md");
  await selectViewer(MIXED_VIEWER);
  const mixed = await mixedShowing(`Boolean(${mixedBlock("Top paragraph", "p")})`, "typography.md");
  const mixedSizes = await evalFrame<{ paragraph: string; code: string }>(
    mixed,
    `(() => {
      const paragraph = ${mixedBlock("Top paragraph", "p")};
      return {
        paragraph: getComputedStyle(paragraph).fontSize,
        code: getComputedStyle(paragraph.querySelector("code")).fontSize,
      };
    })()`,
  );
  await selectPreview();
  const preview = await untilViewerFrame(EXTENSION_IDS.markdown, "preview");
  await until(
    () =>
      evalFrame<boolean>(
        preview,
        `document.querySelector("article.markdown-body h1")?.textContent === "Typography sample"`,
      ),
    "typography.md in Preview",
  );
  const previewSize = await evalFrame<string>(
    preview,
    `getComputedStyle(document.querySelector("article.markdown-body > p")).fontSize`,
  );
  await openFileInTree("src/app.ts");
  await sourceShowing(sourceIncludes("function"), "app.ts in Source");
  const sourceSize = await evalHost<string>(
    `getComputedStyle(document.querySelector('${SOURCE_AREA} [data-code-view="source"] .view-lines')).fontSize`,
  );
  return {
    mixed: mixedSizes.paragraph,
    mixedCode: mixedSizes.code,
    preview: previewSize,
    source: sourceSize,
  };
}

/**
 * Appearance 设置：字号随设置改变，已打开的 extension 后台 frame 不重建并收到新的主题令牌，新打开的视图使用当前字号，
 * 按比例缩小的文字随基础字号缩放；Appearance 页面没有 Document font size，Mixed 的文档字号跟随基础字号。
 * Appearance settings: sizes follow the settings, an extension's background frame stays alive and receives the new
 * theme tokens, views opened later use the current sizes, and the smaller proportional text scales with the base size;
 * the Appearance page has no Document font size and Mixed's document size follows the base size.
 */
async function appearanceSettings(): Promise<void> {
  const background = await untilFrame(EXTENSION_IDS.sample, "background");
  await evalFrame(background, `window.__appearanceMarker = "kept"; true`);
  const baseToken = (frame: FrameHandle) =>
    api<string>(frame, `return api.theme.get().tokens["--agw-font-size-base"];`);
  assert.equal(await baseToken(background), "16px");
  assert.equal(
    await api<string>(
      background,
      `return String(api.theme.get().tokens["--agw-font-size-document"]);`,
    ),
    "undefined",
  );

  // 基础字号 20：宿主、Settings 页面、Chat、新打开的 Mixed、Preview 与 Source 一起放大。
  // Base size 20 scales the host, the Settings page, Chat and Mixed, Preview and Source opened now.
  await saveAppearance(
    { ...DEFAULT_APPEARANCE, baseFontSize: 20 },
    chooseSize("appearance-base-font-size", "20"),
  );
  assert.equal(await eyebrowSize(), "15px");
  assert.equal(
    await evalHost<boolean>(
      `!document.getElementById("appearance-document-font-size") && !document.body.textContent.includes("Document font size")`,
    ),
    true,
    "the Appearance page has no Document font size",
  );
  await until(
    async () => (await baseToken(background)) === "20px",
    "the 20px base token in the background frame",
  );
  const kept = frameOf(EXTENSION_IDS.sample, "background");
  assert.equal(kept?.frameId, background.frameId);
  assert.equal(await evalFrame<string>(background, "window.__appearanceMarker"), "kept");
  assert.equal(await chatParagraphSize(), "17.5px");
  const larger = await openedViewSizes();
  assert.equal(larger.mixed, "20px");
  assert.equal(larger.preview, "20px");
  assert.equal(larger.source, "17.5px");
  pass(
    "base size 20 scales the host and the Settings page, updates the background frame's tokens without rebuilding it, and Chat, Mixed, Preview and Source opened afterwards use the new sizes",
  );

  // 聊天字号单独设置，基础字号改变时保持不变，Mixed 与 Preview 跟随基础字号。
  // The chat size is set on its own and stays when the base size changes; Mixed and Preview follow the base size.
  await saveAppearance(
    { ...DEFAULT_APPEARANCE, baseFontSize: 20, chatFontSize: 15 },
    chooseSize("appearance-chat-font-size", "15"),
  );
  assert.equal(await chatParagraphSize(), "15px");
  let sizes = await openedViewSizes();
  assert.equal(sizes.mixed, "20px");
  assert.equal(sizes.preview, "20px");
  await saveAppearance(
    { ...DEFAULT_APPEARANCE, baseFontSize: 17, chatFontSize: 15 },
    chooseSize("appearance-base-font-size", "17"),
  );
  assert.equal(await chatParagraphSize(), "15px");
  sizes = await openedViewSizes();
  assert.equal(sizes.mixed, "17px");
  assert.equal(sizes.preview, "17px");
  pass(
    "the chat size 15 stays unchanged when the base size becomes 17, and Mixed and Preview follow 17px",
  );

  // 重置后聊天字号回到跟随基础字号。Resetting returns the chat size to following the base size.
  await saveAppearance({ ...DEFAULT_APPEARANCE, baseFontSize: 17 }, () =>
    clickHost('button[aria-label="Reset chat font size"]'),
  );
  assert.equal(await chatParagraphSize(), "14.875px");
  sizes = await openedViewSizes();
  assert.equal(sizes.mixed, "17px");
  assert.equal(sizes.preview, "17px");
  pass("Reset chat font size returns to 14.875px at base size 17");

  // Code 字号只作用于 Source；重置后跟随基础字号：17 × 0.875 = 14.875，按 0.5px 四舍五入为 15。The code size applies to
  // Source alone; resetting follows the base size: 17 × 0.875 = 14.875 rounds to 15 at 0.5px steps.
  await saveAppearance(
    { ...DEFAULT_APPEARANCE, baseFontSize: 17, codeFontSize: 22 },
    chooseSize("appearance-code-font-size", "22"),
  );
  sizes = await openedViewSizes();
  assert.equal(sizes.source, "22px");
  assert.equal(sizes.mixed, "17px");
  await saveAppearance({ ...DEFAULT_APPEARANCE, baseFontSize: 17 }, () =>
    clickHost('button[aria-label="Reset code font size"]'),
  );
  sizes = await openedViewSizes();
  assert.equal(sizes.source, "15px");
  pass(
    "the Appearance code size 22 applies to Source alone, and Reset code font size returns Source to 15px at base size 17",
  );

  // 基础字号 12：按比例缩小的文字随之缩小。Base size 12 scales the smaller proportional text down with it.
  await saveAppearance(
    { ...DEFAULT_APPEARANCE, baseFontSize: 12 },
    chooseSize("appearance-base-font-size", "12"),
  );
  assert.equal(await eyebrowSize(), "9px");
  assert.equal(await chatParagraphSize(), "10.5px");
  assert.deepEqual(await openedViewSizes(), {
    mixed: "12px",
    mixedCode: "10.5px",
    preview: "12px",
    source: "10.5px",
  });
  await saveAppearance(DEFAULT_APPEARANCE, chooseSize("appearance-base-font-size", "16"));
  assert.equal(await eyebrowSize(), "12px");
  pass(
    "base size 12 gives 9px text-xs, a 10.5px chat paragraph, 12px Mixed and Preview with 10.5px inline code and 10.5px Source; base size 16 gives 12px text-xs",
  );
}

/* ---------- 主题 Themes ---------- */

const SOFT_THEME = `${EXTENSION_IDS.softTheme}:soft`;
const WARM_THEME = `${EXTENSION_IDS.warmMinimalismTheme}:warm-minimalism`;
const MOUNTAIN_PAPER_THEME = `${EXTENSION_IDS.mountainPaperTheme}:mountain-paper`;
const TURRELL_HALO_THEME = `${EXTENSION_IDS.turrellHaloTheme}:turrell-halo`;
const URUSHI_MAKIE_THEME = `${EXTENSION_IDS.urushiMakieTheme}:urushi-makie`;
const SVALBARD_FJORD_THEME = `${EXTENSION_IDS.svalbardFjordTheme}:svalbard-fjord`;
const CONTRAST_THEME = `${EXTENSION_IDS.contrastTheme}:contrast`;
const RING_THEME = `${EXTENSION_IDS.contrastTheme}:ring`;
const THEME_SELECT = `document.getElementById("appearance-theme")`;

/** 等待 settings.json 中的外观包含给出的字段。Waits for the appearance in settings.json to contain the given fields. */
async function untilAppearance(expected: Partial<AppearanceSettings>): Promise<void> {
  await until(
    async () => {
      const stored = await storedAppearance();
      return Object.entries(expected).every(
        ([name, value]) => stored[name as keyof AppearanceSettings] === value,
      );
    },
    `the appearance ${JSON.stringify(expected)} in settings.json`,
  );
}

/** 宿主根元素上变量的计算值。The computed value of a variable on the host root. */
function hostVariable(name: string): Promise<string> {
  return evalHost<string>(
    `getComputedStyle(document.documentElement).getPropertyValue(${JSON.stringify(name)}).trim()`,
  );
}

/** 宿主页面中元素的计算样式。A computed style of a host page element. */
function hostStyle(element: string, property: string): Promise<string> {
  return evalHost<string>(
    `getComputedStyle(${element}).getPropertyValue(${JSON.stringify(property)})`,
  );
}

/** CSS 颜色值在宿主页面中的计算颜色。The computed color the host page gives a CSS color value. */
function hostColor(value: string): Promise<string> {
  return evalHost<string>(`(() => {
    const probe = document.createElement("span");
    probe.style.color = ${JSON.stringify(value)};
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  })()`);
}

/** 把鼠标移到宿主页面元素的中心。Moves the mouse to the center of a host page element. */
async function hoverHost(element: string): Promise<void> {
  const point = await evalHost<{ x: number; y: number }>(`(() => {
    const rect = ${element}.getBoundingClientRect();
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
  })()`);
  host().sendInputEvent({ type: "mouseMove", x: point.x, y: point.y });
  await untilHost(`${element}.matches(":hover")`, `the pointer over ${element}`);
  await untilTransitionsEnd();
}

/** 用键盘方式聚焦宿主页面元素：先按一次 Shift，脚本聚焦随后显示焦点指示。Focuses a host element the keyboard way. */
async function focusVisibleHost(element: string): Promise<void> {
  host().focus();
  host().sendInputEvent({ type: "keyDown", keyCode: "Shift" });
  host().sendInputEvent({ type: "keyUp", keyCode: "Shift" });
  await evalHost(`${element}.focus(); true`);
  await untilHost(`${element}.matches(":focus-visible")`, `keyboard focus on ${element}`);
  await untilTransitionsEnd();
}

/** 显示左侧栏视图；Ribbon 项会切换视图，所以已显示时不点击。Shows a sidebar view; Ribbon items toggle, so a shown view is not clicked. */
async function showSidebarView(viewId: string, entryId = viewId): Promise<void> {
  const shown = `Boolean(document.querySelector('.agw-left-sidebar[data-view-id="${viewId}"]'))`;
  if (!(await evalHost<boolean>(shown)))
    await clickHost(`.agw-ribbon [data-entry-id="${entryId}"]`);
  await untilHost(shown, `the ${viewId} sidebar view`);
  await untilTransitionsEnd();
}

/** 等待宿主页面的 CSS 过渡结束，读取的是最终颜色。Waits for the host's CSS transitions to end so reads see final colors. */
async function untilTransitionsEnd(): Promise<void> {
  await untilHost(
    `document.getAnimations().every((animation) => !(animation instanceof CSSTransition) || animation.playState === "finished")`,
    "CSS transitions to end",
  );
}

async function openAppearancePage(): Promise<void> {
  await openSettingsPage("/settings/appearance/");
  await untilHost(`Boolean(${THEME_SELECT})`, "the Appearance page");
}

/** 在 Appearance 页面选择主题。Chooses a theme on the Appearance page. */
async function chooseTheme(themeId: string): Promise<void> {
  await openAppearancePage();
  await untilHost(
    `[...${THEME_SELECT}.options].some((option) => option.value === ${JSON.stringify(themeId)})`,
    `${themeId} in the Theme select`,
  );
  await chooseSize("appearance-theme", themeId)();
  await untilAppearanceApplied({ theme: themeId });
}

/** 在 Appearance 页面选择 Mode。Chooses a mode on the Appearance page. */
async function chooseMode(mode: "system" | "light" | "dark"): Promise<void> {
  await openAppearancePage();
  await clickHost(`[data-appearance-mode="${mode}"]`);
  await untilAppearanceApplied({ mode });
}

/** 宿主页面中 ThemeProvider 提供的值。The value ThemeProvider provides in the host page. */
const THEME_CONTEXT = `(() => {
  const start = document.querySelector(".agw-app-shell");
  let fiber = start[Object.keys(start).find((key) => key.startsWith("__reactFiber$"))];
  while (fiber && typeof fiber.memoizedProps?.value?.saveAppearance !== "function") fiber = fiber.return;
  if (!fiber) throw new Error("The theme context was not found.");
  return fiber.memoizedProps.value;
})()`;

/**
 * 等待 settings.json 与 ThemeProvider 都使用给出的外观，并且 `<html>` 上正好是它的主题变量与深浅色。
 * Waits until settings.json and ThemeProvider both use the given appearance and `<html>` carries exactly its theme
 * variables and light or dark class.
 */
async function untilAppearanceApplied(expected: Partial<AppearanceSettings>): Promise<void> {
  await untilAppearance(expected);
  await untilHost(
    `(() => {
      const theme = ${THEME_CONTEXT};
      const expected = ${JSON.stringify(expected)};
      const root = document.documentElement;
      const names = ${JSON.stringify([...THEME_TOKEN_KINDS.keys()])};
      const mode = expected.mode ?? theme.appearance?.mode;
      return Object.entries(expected).every(([name, value]) => theme.appearance?.[name] === value)
        && names.every((name) => root.style.getPropertyValue(name) === (theme.appliedTokens[name] ?? ""))
        && theme.kind !== null
        && root.classList.contains("dark") === (theme.kind === "dark")
        && (mode === "system" || theme.kind === mode);
    })()`,
    `the appearance ${JSON.stringify(expected)} to apply`,
  );
}

/**
 * 不离开当前页面修改外观：调用 ThemeProvider 提供的 saveAppearance，与 Appearance 页面保存时的路径相同。用于必须保持打开的
 * 视图（图片预览、对话框、extension 视图），Appearance 页面在另一个路由中。
 * Changes the appearance without leaving the page: calls the saveAppearance ThemeProvider provides, the same path the
 * Appearance page saves through. Used for views that must stay open (the image preview, dialogs, extension views),
 * since the Appearance page is another route.
 */
async function applyAppearanceInPlace(changes: Partial<AppearanceSettings>): Promise<void> {
  await evalHost(`(async () => {
    const theme = ${THEME_CONTEXT};
    await theme.saveAppearance({ ...theme.appearance, ...${JSON.stringify(changes)} });
    return true;
  })()`);
  await untilAppearanceApplied(changes);
}

/**
 * 主题选择：无效的 JSON 和 CSS 主题显示校验错误；Manage 只显示主题 extension，类型
 * Select 切换到文件查看器与全部 extension；Extensions 页面的卡片按 gallery 排列；目录安装的主题 extension 启用后出现在下拉框
 * 中；Soft 与 Light 下宿主与侧栏的颜色、Mixed 页面的变量；切换主题时没有过渡动画。
 * Theme selection: invalid JSON and CSS themes show their validation errors. Manage shows only theme extensions,
 * and the type Select switches to file viewers and to every
 * extension; the Extensions page lays its cards out as a gallery; a theme extension installed from a folder appears once
 * enabled; Soft with Light colors the host, the sidebars and the Mixed page variables; switching themes runs no transitions.
 */
async function themeSelection(): Promise<void> {
  // 首次启动时把 next-themes 的值（没有值时为 system）迁移到 settings.json。The first launch migrates next-themes' value.
  const migrated = await storedAppearance();
  assert.equal(migrated.theme, "default");
  assert.equal(migrated.mode, "system");
  pass("the first launch stores the Default theme and the migrated System mode");

  await goToExtensions();
  const badTheme = `document.querySelector('[data-extension-id="${EXTENSION_IDS.badTheme}"]')`;
  await untilHost(`Boolean(${badTheme})`, "the bad-theme card");
  assert.equal(await extensionStatus(EXTENSION_IDS.badTheme), "Invalid");
  const badText = await evalHost<string>(`${badTheme}.textContent`);
  assert.ok(
    badText.includes("INVALID_THEME_VALUE (contributes.themes[0].light.--background)"),
    badText,
  );
  assert.ok(
    badText.includes("UNKNOWN_THEME_VARIABLE (contributes.themes[0].light.--page-background)"),
    badText,
  );
  assert.ok(badText.includes("Themes: Bad"), badText);
  assert.ok(badText.includes("themes/remote.css"), badText);
  assert.ok(badText.includes("themes/remote-svg.css"), badText);
  await openAppearancePage();
  assert.equal(
    await evalHost<boolean>(
      `[...${THEME_SELECT}.options].some((option) => option.value.startsWith("${EXTENSION_IDS.badTheme}:"))`,
    ),
    false,
  );
  pass("an invalid theme file shows its validation error and the theme stays out of the select");

  await clickText("Manage");
  await untilHost(
    `new URLSearchParams(location.search).get("category") === "themes"`,
    "the theme extensions",
  );
  const listed = () =>
    evalHost<string[]>(
      `[...document.querySelectorAll("[data-extension-id]")].map((card) => card.dataset.extensionId)`,
    );
  await until(async () => (await listed()).length > 0, "theme extension cards");
  assert.deepEqual(await listed(), [
    EXTENSION_IDS.badTheme,
    EXTENSION_IDS.softTheme,
    EXTENSION_IDS.warmMinimalismTheme,
    EXTENSION_IDS.mountainPaperTheme,
    EXTENSION_IDS.svalbardFjordTheme,
    EXTENSION_IDS.turrellHaloTheme,
    EXTENSION_IDS.urushiMakieTheme,
  ]);
  assert.equal(
    await evalHost<string>(
      `document.querySelector(${JSON.stringify(EXTENSION_TYPE_SELECT)}).textContent`,
    ),
    "Theme",
  );
  assert.ok(
    (
      await evalHost<string>(
        `document.querySelector('[data-extension-id="${EXTENSION_IDS.softTheme}"]').textContent`,
      )
    ).includes("Themes: Soft"),
  );
  await chooseExtensionType("File viewer");
  await untilHost(
    `(() => { const search = new URLSearchParams(location.search); return search.get("category") === "file-viewers" && search.has("returnTo"); })()`,
    "the file viewer extensions",
  );
  await until(async () => {
    const ids = await listed();
    return ids.includes(EXTENSION_IDS.markdown) && !ids.includes(EXTENSION_IDS.softTheme);
  }, "the file viewer extension cards");
  assert.ok(
    await evalHost<boolean>(
      `[...document.querySelectorAll('[data-extension-id="${EXTENSION_IDS.markdown}"] [data-slot="badge"]')].some((badge) => badge.textContent === "File viewer")`,
    ),
  );
  await chooseExtensionType("All types");
  await untilHost(`!new URLSearchParams(location.search).has("category")`, "every extension");
  await until(
    async () => (await listed()).includes(EXTENSION_IDS.sample),
    "the full extension list",
  );
  // 卡片按标题排序：Markdown 的 id 排在 Soft Theme 之后，标题排在它之前。Cards are ordered by title: Markdown's id
  // sorts after Soft Theme's, its title before it.
  const installedTitles = [
    "Excalidraw",
    "Image Viewer",
    "Markdown",
    "Soft Theme",
    "Warm Minimalism Theme",
  ];
  assert.deepEqual(
    (
      await evalHost<string[]>(
        `[...document.querySelectorAll('[data-testid="extension-gallery"] > [data-extension-id] h2')].map((title) => title.textContent)`,
      )
    ).filter((title) => installedTitles.includes(title)),
    installedTitles,
  );
  pass(
    "Manage opens the Extensions page with only theme extensions, and the type Select lists file viewers and then every extension ordered by name",
  );

  // 卡片占满内容区，随可用宽度显示两列或三列。The gallery fills the content area and uses two or three columns.
  const galleryColumns = (columns: number) => `(() => {
    const gallery = document.querySelector('[data-testid="extension-gallery"]');
    const main = gallery.closest("main");
    const { paddingLeft, paddingRight } = getComputedStyle(main);
    const availableWidth = main.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight);
    const rects = [...gallery.children].map((card) => card.getBoundingClientRect());
    return rects.length > ${columns}
      && new Set(rects.map((rect) => rect.left)).size === ${columns}
      && Math.abs(gallery.getBoundingClientRect().width - availableWidth) <= 1;
  })()`;
  const mainWindow = hooks.mainWindow()!;
  const [windowWidth, windowHeight] = mainWindow.getSize();
  const minimumWidth = mainWindow.getMinimumSize()[0]!;
  const contents = mainWindow.webContents;
  const zoom = contents.getZoomFactor();
  try {
    mainWindow.setSize(minimumWidth, windowHeight);
    await untilHost(
      `innerWidth <= ${minimumWidth} && ${galleryColumns(2)}`,
      "two gallery columns at the minimum window width",
    );
    // 缩小页面以测试超宽内容区。Zoom out to test a wide content area on any display.
    contents.setZoomFactor(mainWindow.getContentSize()[0]! / 2048);
    await untilHost(galleryColumns(3), "three gallery columns at a wide content width");
  } finally {
    contents.setZoomFactor(zoom);
    mainWindow.setSize(windowWidth, windowHeight);
  }
  await untilHost(galleryColumns(2), "two gallery columns after restoring the window width");
  pass("the Extensions gallery fills the content area with two or three columns");

  await installFromFolder(join(config.fixtures, EXTENSION_IDS.contrastTheme), "Contrast Themes");
  await untilStatus(EXTENSION_IDS.contrastTheme, "Disabled");
  const approval = await enable(EXTENSION_IDS.contrastTheme, "Contrast Themes");
  assert.ok(approval.includes("This extension requests no permissions."), approval);
  await untilStatus(EXTENSION_IDS.contrastTheme, "Active");
  await openAppearancePage();
  assert.deepEqual(
    await evalHost<[string, string][]>(
      `[...${THEME_SELECT}.options].map((option) => [option.value, option.textContent])`,
    ),
    [
      ["default", "Default"],
      [CONTRAST_THEME, "Contrast"],
      [RING_THEME, "Ring only"],
      [SOFT_THEME, "Soft"],
      [WARM_THEME, "Warm Minimalism"],
      [MOUNTAIN_PAPER_THEME, "暖纸山居"],
      [TURRELL_HALO_THEME, "浮光掠影"],
      [URUSHI_MAKIE_THEME, "漆器莳绘"],
      [SVALBARD_FJORD_THEME, "极昼冰川"],
    ],
  );
  pass("a theme extension installed from a folder lists its themes in the select once enabled");

  await chooseMode("light");
  // 推送给 extension 的变量：Default 下全部有值；Soft 没有设置的变量与 Default 相同。
  // Variables pushed to extensions: all have values under Default; those Soft leaves unset equal Default's.
  const background = await untilFrame(EXTENSION_IDS.sample, "background");
  const pushed = () => api<Record<string, string>>(background, "return api.theme.get().tokens;");
  const defaultTokens = await pushed();
  assert.deepEqual(
    THEME_TOKEN_NAMES.filter((name) => !defaultTokens[name]),
    [],
    "pushed variables without a Default value",
  );
  await chooseTheme(SOFT_THEME);
  const softFile = await readJson<Record<"common" | "light", Record<string, string>>>(
    resolve("../../extensions/soft-theme/themes/soft.json"),
  );
  const softNames = new Set([...Object.keys(softFile.common), ...Object.keys(softFile.light)]);
  const derived = [
    "--radius-sm",
    "--radius-md",
    "--radius-lg",
    "--radius-xl",
    "--font-sans",
    "--font-mono",
  ];
  const softTokens = await until(async () => {
    const tokens = await pushed();
    return tokens["--foreground"] === "#0d0d0d" ? tokens : null;
  }, "the Soft variables in the background frame");
  assert.deepEqual(
    THEME_TOKEN_NAMES.filter(
      (name) =>
        !softNames.has(name) && !derived.includes(name) && softTokens[name] !== defaultTokens[name],
    ),
    [],
    "variables Soft leaves unset that differ from Default",
  );
  assert.equal(softTokens["--radius-lg"], "0.75rem");
  pass(
    "every pushed variable has a Default value, and the ones Soft leaves unset keep their Default values",
  );
  await untilHost(
    `getComputedStyle(document.body).backgroundColor === "rgb(255, 255, 255)" && getComputedStyle(document.querySelector(".agw-settings-nav")).backgroundColor === "rgb(249, 249, 249)"`,
    "the Soft host and settings navigation colors",
  );
  await goToChat();
  assert.equal(
    await hostStyle(`document.querySelector(".agw-ribbon")`, "background-color"),
    "rgb(249, 249, 249)",
  );
  assert.equal(
    await hostStyle(`document.querySelector(".agw-left-sidebar")`, "background-color"),
    "rgb(249, 249, 249)",
  );
  await openFileInTree("readme.md");
  await untilHost(selectedViewerIs(MIXED_VIEWER), "Mixed for readme.md");
  const mixed = await mixedShowing(EDITOR, "readme.md in Mixed");
  await until(
    async () =>
      (await evalFrame<string>(
        mixed,
        `getComputedStyle(document.documentElement).getPropertyValue("--background").trim()`,
      )) === "#ffffff",
    "the Soft background variable in Mixed",
  );
  pass(
    "Soft with Light colors the host white, the Ribbon, Left Sidebar and Settings navigation #f9f9f9, and Mixed gets --background #ffffff",
  );

  // 同一 Mode 下从 Default 切换到 Soft：下一帧没有 CSS 过渡，选中的设置项已经是 Soft 的颜色。
  // Default to Soft in the same mode: the next frame runs no CSS transition and the selected item already shows Soft.
  await chooseTheme("default");
  await untilHost(
    `!document.documentElement.style.getPropertyValue("--sidebar-accent")`,
    "Default",
  );
  const switched = await evalHost<{
    transitions: string[];
    background: string;
  }>(`new Promise((resolve) => {
    const root = document.documentElement;
    const observer = new MutationObserver(() => {
      if (root.style.getPropertyValue("--sidebar-accent") !== "#ececec") return;
      observer.disconnect();
      requestAnimationFrame(() => resolve({
        transitions: document.getAnimations().filter((animation) => animation instanceof CSSTransition).map((animation) => animation.transitionProperty),
        background: getComputedStyle(document.querySelector(".agw-settings-nav section > a.is-active")).backgroundColor,
      }));
    });
    observer.observe(root, { attributes: true, attributeFilter: ["style"] });
    const select = ${THEME_SELECT};
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, ${JSON.stringify(SOFT_THEME)});
    select.dispatchEvent(new Event("change", { bubbles: true }));
  })`);
  assert.deepEqual(switched, { transitions: [], background: "rgb(236, 236, 236)" });
  await untilAppearance({ theme: SOFT_THEME });
  pass(
    "switching from Default to Soft in Light runs no CSS transition and the selected navigation item shows Soft at once",
  );
}

type BackdropStyles = {
  image: string;
  attachment: string;
  card: string;
  radius: string;
  margin: string;
};

/** Mixed 与 Preview 中背景图形所在的元素与卡片元素。The backdrop element and the card in Mixed and Preview. */
const MIXED_BACKDROP = [
  `document.querySelector(".edit-scroll")`,
  `document.querySelector(".edit-column")`,
] as const;
const PREVIEW_BACKDROP = [`document.body`, `document.querySelector(".markdown-body")`] as const;

/** 等待 frame 中背景元素与卡片的计算样式满足条件。Waits until the backdrop and card styles in a frame match. */
function untilBackdrop(
  frame: FrameHandle,
  [backdrop, card]: readonly [string, string],
  matches: (styles: BackdropStyles) => boolean,
  label: string,
): Promise<BackdropStyles> {
  return until(async () => {
    const styles = await evalFrame<BackdropStyles>(
      frame,
      `(() => {
        const backdrop = getComputedStyle(${backdrop});
        const card = getComputedStyle(${card});
        return { image: backdrop.backgroundImage, attachment: backdrop.backgroundAttachment, card: card.backgroundColor, radius: card.borderTopLeftRadius, margin: card.marginTop };
      })()`,
    );
    return matches(styles) ? styles : null;
  }, label);
}

type WorkspaceStyles = {
  /** `<html>` 上是否有 `data-workspace-backdrop`。Whether `<html>` has `data-workspace-backdrop`. */
  marked: boolean;
  image: string;
  /** Chat 列的背景、圆角与其中的 `--background`。The Chat column's background, radius and `--background`. */
  card: string | null;
  radius: string | null;
  cardBackground: string | null;
  /** Chat 列四周的留白与输入框区域的下边角。The space around the Chat column and the composer's lower corner. */
  padding: string | null;
  composerRadius: string | null;
  /** 文件 Source 区域的背景与外边距，没有显示时为 null。The file Source area's background and margin, or null. */
  source: { background: string; margin: string } | null;
};

/** 等待宿主 Main Workspace 的计算样式满足条件。Waits until the host Main Workspace styles match. */
function untilWorkspace(
  matches: (styles: WorkspaceStyles) => boolean,
  label: string,
): Promise<WorkspaceStyles> {
  return until(async () => {
    const styles = await evalHost<WorkspaceStyles>(`(() => {
      const panel = document.querySelector('${ACTIVE_WORKSPACE}');
      const style = (selector) => {
        const element = panel?.querySelector(selector);
        return element ? getComputedStyle(element) : null;
      };
      const column = style(".agw-chat-column");
      const source = document.querySelector('${SOURCE_AREA}');
      return {
        marked: document.documentElement.hasAttribute("data-workspace-backdrop"),
        image: getComputedStyle(document.querySelector(".agw-main-workspace")).backgroundImage,
        card: column?.backgroundColor ?? null,
        radius: column?.borderTopLeftRadius ?? null,
        cardBackground: column?.getPropertyValue("--background").trim() ?? null,
        padding: style(".agw-chat-column-area")?.paddingTop ?? null,
        composerRadius: style(".agw-chat-composer")?.borderBottomLeftRadius ?? null,
        source: source ? { background: getComputedStyle(source).backgroundColor, margin: getComputedStyle(source).marginTop } : null,
      };
    })()`);
    return matches(styles) ? styles : null;
  }, label);
}

/**
 * Warm Minimalism：浅色与深色下宿主与侧栏的颜色，推送给 extension 的变量与主题名称，宿主 Main Workspace 的背景图形与
 * 卡片，以及 Mixed 与 Preview 自己绘制的背景图形与卡片。
 * Warm Minimalism: the host and sidebar colors in Light and Dark, the variables and theme name pushed to extensions,
 * the host Main Workspace backdrop and cards, and the backdrop and card Mixed and Preview draw themselves.
 */
async function warmMinimalismTheme(): Promise<void> {
  await chooseMode("light");
  await chooseTheme(WARM_THEME);
  await untilHost(
    `getComputedStyle(document.body).backgroundColor === "rgb(247, 244, 240)" && getComputedStyle(document.querySelector(".agw-settings-nav")).backgroundColor === "rgb(241, 236, 229)"`,
    "the Warm Minimalism host and settings navigation colors in Light",
  );
  const background = await untilFrame(EXTENSION_IDS.sample, "background");
  const pushedWith = (variable: string, value: string) =>
    until(async () => {
      const tokens = await api<Record<string, string>>(
        background,
        "return api.theme.get().tokens;",
      );
      return tokens[variable] === value ? tokens : null;
    }, `${variable} ${value} in the background frame`);
  const light = await pushedWith("--background", "#f7f4f0");
  assert.equal(light["--ring"], "#e85a35");
  assert.equal(light["--color-emerald-500"], "#4cc35a");
  assert.equal(light["--radius-lg"], "0.875rem");
  await goToChat();
  assert.equal(
    await hostStyle(`document.querySelector(".agw-ribbon")`, "background-color"),
    "rgb(241, 236, 229)",
  );
  assert.equal(
    await hostStyle(`document.querySelector(".agw-left-sidebar")`, "background-color"),
    "rgb(241, 236, 229)",
  );
  pass(
    "Warm Minimalism with Light colors the host #f7f4f0 and the sidebars #f1ece5, and extensions receive its coral ring, green palette and radius",
  );

  // 主题名称：extension 从 theme.get() 得到正在使用的主题的 id 与名称。Theme name: extensions get the id and title of
  // the theme in use from theme.get().
  const identity = () =>
    api<[string, string]>(
      background,
      "const theme = api.theme.get(); return [theme.id, theme.title];",
    );
  assert.deepEqual(await identity(), [WARM_THEME, "Warm Minimalism"]);
  // 工作区背景：宿主在 Main Workspace 上画背景图形，Chat 列显示为卡片，卡片内的 --background 为卡片颜色。
  // Workspace backdrop: the host draws it on the Main Workspace, the Chat column becomes a card, and --background inside
  // the card is the card color.
  await showChatTab();
  await untilWorkspace(
    (styles) =>
      styles.marked &&
      styles.image.startsWith("radial-gradient(") &&
      styles.card === "rgb(255, 254, 252)" &&
      styles.radius === "18px" &&
      styles.cardBackground === "#fffefc" &&
      styles.padding === "16px" &&
      styles.composerRadius === "18px",
    "the Warm Minimalism backdrop and Chat card in the Main Workspace",
  );
  pass(
    "Warm Minimalism draws its backdrop on the Main Workspace with the Chat column on a card, and extensions receive the theme id and title",
  );

  // Markdown extension 自己绘制背景：Mixed 与 Preview 在背景图形上用卡片显示文档；已打开的 frame 随主题切换立即更新，
  // 不重建。
  // The Markdown extension draws its own backdrop: Mixed and Preview show the document on a card over it; open frames
  // follow theme changes at once without being rebuilt.
  const lightCard = (styles: BackdropStyles) =>
    styles.image.startsWith("radial-gradient(") &&
    styles.card === "rgb(255, 254, 252)" &&
    styles.radius === "18px";
  const darkCard = (styles: BackdropStyles) =>
    styles.image.includes("rgba(58, 40, 31, 0.7)") && styles.card === "rgb(35, 32, 29)";
  const noCard = (styles: BackdropStyles) =>
    styles.image === "none" &&
    styles.card === "rgba(0, 0, 0, 0)" &&
    styles.radius === "0px" &&
    styles.margin === "0px";
  const fileTab = await openFileInTree("readme.md");
  await untilHost(selectedViewerIs(MIXED_VIEWER), "Mixed for readme.md");
  const mixed = await mixedShowing("true", "readme.md in Mixed");
  const mixedLight = await untilBackdrop(
    mixed,
    MIXED_BACKDROP,
    lightCard,
    "the Warm Minimalism backdrop and card in Mixed",
  );
  assert.equal(mixedLight.margin, "32px");
  // Source 与 extension 查看器相同，没有卡片：它占满标题行下方的区域，用宿主背景色盖住背景图形，Monaco 使用同一颜色。
  // Source has no card, like extension viewers: it fills the area below the title row and covers the backdrop with
  // the host background, and Monaco uses the same color.
  await selectViewer("source");
  await untilWorkspace(
    (styles) =>
      styles.source?.background === "rgb(247, 244, 240)" && styles.source.margin === "0px",
    "Source filling the Main Workspace",
  );
  await untilHost(
    `getComputedStyle(document.querySelector('${SOURCE_AREA} .monaco-editor-background')).backgroundColor === "rgb(247, 244, 240)"`,
    "Monaco in Source with the host background",
  );
  await selectViewer(MARKDOWN_VIEWER);
  const preview = await untilViewerFrame(EXTENSION_IDS.markdown, "preview");
  const previewLight = await untilBackdrop(
    preview,
    PREVIEW_BACKDROP,
    lightCard,
    "the Warm Minimalism backdrop and card in Preview",
  );
  // 每一层渐变各有一个计算值。Each gradient layer has its own computed value.
  assert.ok(
    previewLight.attachment.split(", ").every((value) => value === "fixed"),
    previewLight.attachment,
  );
  await applyAppearanceInPlace({ theme: WARM_THEME, mode: "dark" });
  await untilBackdrop(preview, PREVIEW_BACKDROP, darkCard, "the dark backdrop in Preview");
  await applyAppearanceInPlace({ theme: "default" });
  await untilBackdrop(preview, PREVIEW_BACKDROP, noCard, "no backdrop in Preview under Default");
  assert.equal(
    (await untilViewerFrame(EXTENSION_IDS.markdown, "preview")).frameId,
    preview.frameId,
  );
  await showChatTab();
  await untilWorkspace(
    (styles) =>
      !styles.marked &&
      styles.image === "none" &&
      styles.card === "rgba(0, 0, 0, 0)" &&
      styles.radius === "0px" &&
      styles.padding === "0px",
    "no backdrop or Chat card in the Main Workspace under Default",
  );
  await until(
    async () => (await identity()).join() === "default,Default",
    "the Default theme id and title in the background frame",
  );
  await activateWorkspaceTab(fileTab, "agw.file");
  await selectViewer(MIXED_VIEWER);
  const defaultMixed = await mixedShowing("true", "readme.md in Mixed under Default");
  await untilBackdrop(defaultMixed, MIXED_BACKDROP, noCard, "no backdrop in Mixed under Default");
  await applyAppearanceInPlace({ theme: WARM_THEME });
  await untilBackdrop(defaultMixed, MIXED_BACKDROP, darkCard, "the dark backdrop in Mixed");
  assert.equal(
    (await untilViewerFrame(EXTENSION_IDS.markdown, "markdown")).frameId,
    defaultMixed.frameId,
  );
  await showChatTab();
  await untilWorkspace(
    (styles) =>
      styles.marked &&
      styles.image.includes("rgba(58, 40, 31, 0.7)") &&
      styles.card === "rgb(35, 32, 29)",
    "the dark backdrop and Chat card in the Main Workspace",
  );
  pass(
    "Warm Minimalism shows its backdrop with the document on a card in the Main Workspace, Mixed and Preview in both modes, and Default keeps the plain layout, without rebuilding the frames",
  );

  await chooseMode("dark");
  await untilHost(
    `getComputedStyle(document.body).backgroundColor === "rgb(27, 25, 23)" && getComputedStyle(document.querySelector(".agw-settings-nav")).backgroundColor === "rgb(21, 19, 17)"`,
    "the Warm Minimalism host and settings navigation colors in Dark",
  );
  const dark = await pushedWith("--background", "#1b1917");
  assert.equal(dark["--ring"], "#f27a58");
  pass("Warm Minimalism with Dark colors the host #1b1917 and the sidebars #151311");
}

/**
 * 侧栏变量：测试主题只把侧栏设为深色，主界面保持浅色；侧栏中共享组件的普通、悬停、选中与焦点状态和边框使用侧栏变量，
 * 主区域与 body 下的对话框使用界面变量。
 * Sidebar variables: the test theme darkens only the sidebars and the main interface stays light; shared components in
 * the sidebars use the sidebar variables for normal, hover, selected and focus states and borders, while the main area
 * and dialogs under body use the interface variables.
 */
async function sidebarThemes(): Promise<void> {
  await chooseMode("light");
  await chooseTheme(CONTRAST_THEME);
  const expected: Record<string, string> = {
    "--sidebar": "#17191d",
    "--sidebar-foreground": "#ffffff",
    "--agw-sidebar-muted-foreground": "#d1d5db",
    "--sidebar-accent": "#303030",
    "--sidebar-accent-foreground": "#ffffff",
    "--sidebar-border": "#525252",
    "--sidebar-ring": "#48aaff",
  };
  for (const [name, value] of Object.entries(expected)) {
    assert.equal(await hostVariable(name), value, name);
  }
  assert.equal(
    await evalHost<boolean>(`document.documentElement.classList.contains("dark")`),
    false,
  );
  assert.equal(await hostStyle("document.body", "background-color"), "rgb(255, 255, 255)");

  const sidebar = "rgb(23, 25, 29)";
  const white = "rgb(255, 255, 255)";
  const muted = "rgb(209, 213, 219)";
  const accent = "rgb(48, 48, 48)";
  const border = "rgb(82, 82, 82)";
  const focusRing = await hostColor("color-mix(in oklab, #48aaff 50%, transparent)");

  // 设置导航。The settings navigation.
  const nav = `document.querySelector(".agw-settings-nav")`;
  const navLink = (active: boolean) =>
    `[...document.querySelectorAll(".agw-settings-nav section > a")].find((link) => link.classList.contains("is-active") === ${active})`;
  assert.equal(await hostStyle(nav, "background-color"), sidebar);
  assert.equal(await hostStyle(nav, "border-right-color"), border);
  assert.equal(
    await hostStyle(`${nav}.querySelector(".agw-settings-nav-heading")`, "color"),
    white,
  );
  assert.equal(await hostStyle(`${nav}.querySelector(".agw-settings-nav-label")`, "color"), muted);
  assert.equal(await hostStyle(navLink(true), "background-color"), accent);
  assert.equal(await hostStyle(navLink(true), "color"), white);
  assert.equal(await hostStyle(navLink(false), "color"), muted);
  await hoverHost(navLink(false));
  assert.equal(
    await hostStyle(navLink(false), "background-color"),
    await hostColor("color-mix(in oklab, #303030 70%, transparent)"),
  );
  assert.equal(await hostStyle(navLink(false), "color"), white);
  await focusVisibleHost(navLink(false));
  assert.equal(await hostStyle(navLink(false), "outline-color"), focusRing);

  // body 下的对话框与主区域使用界面变量。Dialogs under body and the main area use the interface variables.
  await goToExtensions();
  await clickHost(
    `[data-extension-id="${EXTENSION_IDS.contrastTheme}"] button[aria-label="Uninstall"]`,
  );
  await untilHost(`Boolean(${OPEN_DIALOG})`, "the uninstall dialog");
  assert.equal(await hostStyle(OPEN_DIALOG, "background-color"), "rgb(255, 247, 237)");
  assert.equal(await hostStyle(OPEN_DIALOG, "color"), "rgb(23, 25, 29)");
  assert.equal(
    await hostStyle(`document.querySelector(".agw-settings-main")`, "color"),
    "rgb(23, 25, 29)",
  );
  await clickText("Cancel", OPEN_DIALOG);
  await untilHost(`!${OPEN_DIALOG}`, "the uninstall dialog to close");

  // Ribbon 与对话列表。The Ribbon and the conversation list.
  await goToChat();
  await showSidebarView("agw.conversations", "agw.ribbon.conversations");
  const ribbon = `document.querySelector(".agw-ribbon")`;
  const ribbonItem = (id: string) =>
    `document.querySelector('.agw-ribbon [data-entry-id="${id}"]')`;
  assert.equal(await hostStyle(ribbon, "background-color"), sidebar);
  assert.equal(await hostStyle(ribbon, "border-right-color"), border);
  assert.equal(
    await hostStyle(`${ribbon}.querySelector(".agw-ribbon-separator")`, "background-color"),
    border,
  );
  assert.equal(await hostStyle(ribbonItem("agw.ribbon.conversations"), "background-color"), accent);
  assert.equal(await hostStyle(ribbonItem("agw.ribbon.conversations"), "color"), white);
  assert.equal(await hostStyle(ribbonItem("agw.ribbon.files"), "color"), muted);
  await hoverHost(ribbonItem("agw.ribbon.files"));
  assert.equal(await hostStyle(ribbonItem("agw.ribbon.files"), "background-color"), accent);
  assert.equal(await hostStyle(ribbonItem("agw.ribbon.files"), "color"), white);
  await focusVisibleHost(ribbonItem("agw.ribbon.files"));
  assert.equal(await hostStyle(ribbonItem("agw.ribbon.files"), "outline-color"), focusRing);

  const leftSidebar = `document.querySelector(".agw-left-sidebar")`;
  assert.equal(await hostStyle(leftSidebar, "background-color"), sidebar);
  const title = `[...${leftSidebar}.querySelectorAll("h2")].find((heading) => heading.textContent === "Conversations")`;
  assert.equal(await hostStyle(title, "color"), white);
  await untilHost(`${CONVERSATION_ITEMS}.length >= 2`, "two conversations");
  const activeConversation = `${CONVERSATION_ITEMS}.find((item) => item.getAttribute("aria-current") === "true")?.parentElement`;
  const idleConversation = `${CONVERSATION_ITEMS}.find((item) => item.getAttribute("aria-current") !== "true")?.parentElement`;
  await evalHost(`${MARKDOWN_CONVERSATION}.click(); true`);
  await untilHost(
    `${MARKDOWN_CONVERSATION}?.getAttribute("aria-current") === "true"`,
    "the open conversation in the list",
  );
  await untilTransitionsEnd();
  assert.equal(await hostStyle(activeConversation, "background-color"), accent);
  assert.equal(await hostStyle(activeConversation, "color"), white);
  assert.equal(await hostStyle(idleConversation, "color"), white);
  await hoverHost(idleConversation);
  assert.equal(await hostStyle(idleConversation, "background-color"), accent);
  assert.equal(await hostStyle(idleConversation, "color"), white);
  assert.equal(
    await hostStyle(`document.querySelector(".agw-main-workspace")`, "color"),
    "rgb(23, 25, 29)",
  );

  // 文件树。The file tree.
  await showSidebarView("agw.files", "agw.ribbon.files");
  const fileRow = `${treeItem("readme.md")}?.closest(".cursor-pointer")`;
  await untilHost(`Boolean(${fileRow})`, "readme.md in the file tree");
  assert.equal(await hostStyle(fileRow, "color"), white);
  await hoverHost(fileRow);
  assert.equal(await hostStyle(fileRow, "background-color"), accent);
  assert.equal(await hostStyle(fileRow, "color"), white);
  const chevron = `${leftSidebar}.querySelector(".file-tree .lucide-chevron-right, .file-tree .lucide-chevron-down")`;
  await untilHost(`Boolean(${chevron})`, "a folder chevron");
  assert.equal(await hostStyle(chevron, "color"), muted);
  await showSidebarView("agw.conversations", "agw.ribbon.conversations");
  pass(
    "the sidebar variables color the Ribbon, Settings navigation, conversation list and file tree in every state while the main area and dialogs keep the interface colors",
  );
}

/** 128×96 的两色 PNG。A two-color 128×96 PNG. */
function testImageDataUrl(): string {
  const width = 128;
  const height = 96;
  const bitmap = Buffer.alloc(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    const left = index % width < width / 2;
    // BGRA
    bitmap.set(left ? [200, 80, 20, 255] : [20, 160, 60, 255], index * 4);
  }
  return nativeImage.createFromBitmap(bitmap, { width, height }).toDataURL();
}

const IMAGE_REPLY = `[...document.querySelectorAll('${ACTIVE_WORKSPACE} .msg-content')].find((element) => element.textContent.includes("Echo: Image check"))`;

/** 图片预览中受主题影响的颜色。The image preview colors themes affect. */
async function imagePreviewColors(): Promise<Record<string, string>> {
  const zoomIn = `document.querySelector('.agw-image-zoom button[aria-label="Zoom in"]')`;
  await hoverHost(zoomIn);
  await focusVisibleHost(zoomIn);
  return evalHost<Record<string, string>>(`(() => {
    const container = getComputedStyle(document.querySelector(".agw-image-preview .yarl__container"));
    const zoom = getComputedStyle(document.querySelector(".agw-image-zoom"));
    const button = getComputedStyle(${zoomIn});
    return {
      backdrop: container.backgroundColor,
      toolbar: zoom.backgroundColor,
      text: zoom.color,
      border: zoom.borderTopColor,
      shadow: zoom.boxShadow,
      hover: button.backgroundColor,
      focus: button.outlineColor,
    };
  })()`);
}

/** 状态指示器、运行图标、警告提示与 Server 光环的颜色；没有实际状态的项用相同 class 的探针。Status colors; probes reuse the classes. */
async function statusColors(): Promise<Record<string, string>> {
  return evalHost<Record<string, string>>(`(() => {
    const titlebar = document.querySelector(".agw-titlebar");
    const probes = document.createElement("div");
    probes.innerHTML = '<span class="agw-status-dot is-idle"></span><span class="agw-status-dot is-running"></span><span class="agw-status-dot is-waiting-approval"></span><span class="agw-status-dot is-completed-unread"></span><svg class="animate-spin text-(--agw-status-running)"></svg><div class="border border-amber-500/40 bg-amber-500/10"></div>';
    titlebar.append(probes);
    const style = (element) => getComputedStyle(element);
    const [idle, running, waiting, completed, icon, warning] = probes.children;
    const online = document.querySelector(".agw-server-state.is-online");
    const result = {
      idle: style(idle).backgroundColor,
      running: style(running).backgroundColor,
      runningHalo: style(running).boxShadow,
      waiting: style(waiting).backgroundColor,
      completed: style(completed).backgroundColor,
      runningIcon: style(icon).color,
      warningBorder: style(warning).borderTopColor,
      warningBackground: style(warning).backgroundColor,
      online: style(online).backgroundColor,
      onlineHalo: style(online).boxShadow,
    };
    probes.remove();
    return result;
  })()`);
}

/**
 * 图片预览、状态指示器与聊天链接：打开预览后切换 Default、Soft 与测试主题，颜色立即更新，图片与缩放比例保持；只修改
 * --sidebar-ring 时运行图标颜色不变；回到 Default 后恢复默认值。
 * The image preview, status indicators and chat links: switching Default, Soft and the test theme with the preview open
 * updates its colors at once while the image and zoom stay; changing only --sidebar-ring keeps the running icon color;
 * Default restores the default values.
 */
async function imagePreviewThemes(): Promise<void> {
  await chooseMode("light");
  await chooseTheme("default");
  await goToChat();
  await openMainView(`${EXTENSION_IDS.sample}:app`);
  const main = await untilFrame(EXTENSION_IDS.sample, "mainView");
  const text = `Image check [docs](https://example.com/docs)\n\n![Pixel](${testImageDataUrl()})`;
  const conversationId = await api<string>(
    main,
    `
    const session = await api.execution.createSession({ projectId: ${JSON.stringify(config.projectId)} });
    const finished = new Promise((resolve) => {
      session.onMessage((message) => {
        if (message.additionalProperties?.type === "agw-turn-finished") resolve();
      });
    });
    await session.send({ target: { type: "agent", id: ${JSON.stringify(config.agentId)} }, text: ${JSON.stringify(text)} });
    await finished;
    await session.dispose();
    return session.conversationId;`,
  );
  await showSidebarView("agw.conversations", "agw.ribbon.conversations");
  const conversation = `${CONVERSATION_ITEMS}.find((item) => item.textContent.includes("Image check"))`;
  await untilHost(`Boolean(${conversation})`, "the image conversation in the list");
  await evalHost(`${conversation}.click(); true`);
  await waitForConversation(conversationId);
  const link = `${IMAGE_REPLY}?.querySelector('.agw-prose a[href="https://example.com/docs"]')`;
  const image = `${IMAGE_REPLY}?.querySelector('img[aria-label="Preview image: Pixel"]')`;
  await untilHost(
    `Boolean(${link}) && ${image}?.complete && ${image}.naturalWidth === 128`,
    "the image reply",
  );

  await chooseTheme(SOFT_THEME);
  await goToChat();
  await untilHost(`Boolean(${link})`, "the image reply after Soft");
  assert.equal(await hostStyle(link, "color"), "rgb(1, 105, 204)");
  pass("chat links use the Soft link color rgb(1, 105, 204)");
  await chooseTheme("default");
  await goToChat();
  await untilHost(`Boolean(${image}?.complete)`, "the image reply after Default");
  const defaultStatus = await statusColors();

  await evalHost(`${image}.click(); true`);
  const preview = `document.querySelector('.agw-image-preview [aria-label="Zoom level"]')`;
  await untilHost(`Boolean(${preview})`, "the image preview");
  await clickHost('.agw-image-zoom button[aria-label="Zoom in"]');
  await untilHost(`${preview}.textContent !== "100%"`, "the zoomed image");
  const zoomLevel = await evalHost<string>(`${preview}.textContent`);
  const shownImage = `document.querySelector(".agw-image-preview .yarl__slide_image")`;
  const source = await evalHost<string>(`${shownImage}.currentSrc`);
  const defaultColors = await imagePreviewColors();
  assert.deepEqual(defaultColors, {
    backdrop: await hostColor("rgb(9 11 15 / 96%)"),
    toolbar: "rgb(32, 35, 41)",
    text: "rgb(245, 246, 247)",
    border: await hostColor("rgb(255 255 255 / 16%)"),
    shadow: `${await hostColor("rgb(0 0 0 / 24%)")} 0px 4px 24px 0px`,
    hover: await hostColor("rgb(255 255 255 / 12%)"),
    focus: "rgb(255, 255, 255)",
  });

  const unchangedPreview = async (label: string) => {
    assert.equal(
      await evalHost<string>(`${preview}.textContent`),
      zoomLevel,
      `${label} keeps the zoom`,
    );
    assert.equal(
      await evalHost<string>(`${shownImage}.currentSrc`),
      source,
      `${label} keeps the image`,
    );
  };
  await applyAppearanceInPlace({ theme: SOFT_THEME });
  await untilHost(
    `getComputedStyle(document.querySelector(".agw-image-zoom")).backgroundColor === "rgb(48, 48, 48)"`,
    "the Soft image toolbar",
  );
  assert.deepEqual(await imagePreviewColors(), {
    backdrop: await hostColor("rgb(13 13 13 / 96%)"),
    toolbar: "rgb(48, 48, 48)",
    text: "rgb(236, 236, 236)",
    border: "rgb(66, 66, 66)",
    shadow: `${await hostColor("rgb(0 0 0 / 24%)")} 0px 4px 24px 0px`,
    hover: "rgb(66, 66, 66)",
    focus: "rgb(72, 170, 255)",
  });
  await unchangedPreview("Soft");

  await applyAppearanceInPlace({ theme: CONTRAST_THEME });
  await untilHost(
    `getComputedStyle(document.querySelector(".agw-image-zoom")).backgroundColor === "rgb(17, 34, 51)"`,
    "the test theme image toolbar",
  );
  assert.deepEqual(await imagePreviewColors(), {
    backdrop: await hostColor("rgb(10 20 30 / 90%)"),
    toolbar: "rgb(17, 34, 51)",
    text: "rgb(250, 250, 250)",
    border: "rgb(68, 85, 102)",
    shadow: `${await hostColor("rgb(1 2 3 / 50%)")} 0px 4px 24px 0px`,
    hover: "rgb(51, 68, 85)",
    focus: "rgb(255, 136, 0)",
  });
  await unchangedPreview("the test theme");
  pass(
    "with the image preview open, Default, Soft and the test theme recolor its backdrop, toolbar, border, hover, focus and shadow at once while the image and zoom stay",
  );

  // 测试主题的色阶与状态变量；Tailwind 组合多个阴影，光环是最后一个。The test theme's palette and status variables;
  // Tailwind composes several shadows and the halo is the last one.
  const { runningHalo, onlineHalo, ...contrastStatus } = await statusColors();
  assert.deepEqual(contrastStatus, {
    idle: "rgb(17, 17, 17)",
    running: "rgb(68, 68, 68)",
    waiting: "rgb(34, 34, 34)",
    completed: "rgb(51, 51, 51)",
    runningIcon: "rgb(68, 68, 68)",
    warningBorder: await hostColor("color-mix(in oklab, #222222 40%, transparent)"),
    warningBackground: await hostColor("color-mix(in oklab, #222222 10%, transparent)"),
    online: "rgb(51, 51, 51)",
  });
  const halo = async (color: string) =>
    `${await hostColor(`color-mix(in srgb, ${color} 14%, transparent)`)} 0px 0px 0px 3px`;
  assert.ok(runningHalo.endsWith(await halo("#444444")), runningHalo);
  assert.ok(onlineHalo.endsWith(await halo("#555555")), onlineHalo);
  await applyAppearanceInPlace({ theme: RING_THEME });
  await until(
    async () => (await hostVariable("--sidebar-ring")) === "#ff00ff",
    "the ring-only theme",
  );
  const ringStatus = await statusColors();
  assert.equal(ringStatus.runningIcon, defaultStatus.runningIcon);
  assert.equal(ringStatus.running, defaultStatus.running);
  assert.equal(defaultStatus.runningIcon, "rgb(0, 111, 238)");
  await applyAppearanceInPlace({ theme: "default" });
  await until(async () => (await hostVariable("--sidebar-ring")) !== "#ff00ff", "Default");
  assert.deepEqual(await statusColors(), defaultStatus);
  assert.deepEqual(await imagePreviewColors(), defaultColors);
  await unchangedPreview("Default");
  pass(
    "the test theme recolors the status indicators, running icon, warning and Server halo; --sidebar-ring alone keeps the running icon; Default restores every default color",
  );
  await pressEscape();
  await untilHost(`!document.querySelector(".agw-image-preview")`, "the image preview to close");
}

/**
 * Memory 的 Markdown 预览：两种 Mode 下切换 Default、Soft 与测试主题，inline code 与 fenced code 的背景立即更新，
 * pre code 保持透明，内容与排版不变。
 * The Memory Markdown preview: switching Default, Soft and the test theme in both modes updates the inline and fenced
 * code backgrounds at once; pre code stays transparent and the content and typography stay.
 */
async function memoryPreviewThemes(): Promise<void> {
  await openSettingsPage("/user-memory/");
  await clickText("Add Memory");
  await untilHost(`Boolean(${OPEN_DIALOG})`, "the memory dialog");
  await setInput(
    'textarea[aria-label="Memory content"]',
    "Use `inline code` here.\n\n```\nfenced code\n```\n",
  );
  await evalHost(`(() => {
    const tab = [...${OPEN_DIALOG}.querySelectorAll('[role="tab"]')].find((element) => element.textContent === "Preview");
    tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    return true;
  })()`);
  const article = `${OPEN_DIALOG}?.querySelector("article.prose")`;
  await untilHost(`Boolean(${article}?.querySelector("pre code"))`, "the memory preview");
  const read = () =>
    evalHost<Record<string, string>>(`(() => {
      const article = ${article};
      const inline = getComputedStyle(article.querySelector("p code"));
      const pre = getComputedStyle(article.querySelector("pre"));
      const preCode = getComputedStyle(article.querySelector("pre code"));
      return {
        inline: inline.backgroundColor,
        pre: pre.backgroundColor,
        preCode: preCode.backgroundColor,
        text: article.textContent,
        typography: [inline.fontSize, inline.padding, inline.borderRadius, pre.fontSize, pre.padding, pre.margin, pre.borderRadius].join(" "),
      };
    })()`);
  const initial = await read();
  const expect = async (mode: "light" | "dark", themeId: string, background: string) => {
    await applyAppearanceInPlace({ mode, theme: themeId });
    await untilHost(
      `document.documentElement.classList.contains("dark") === ${mode === "dark"}`,
      `the ${mode} mode`,
    );
    const color = await hostColor(background);
    await until(async () => (await read()).pre === color, `${themeId} ${mode} code background`);
    const values = await read();
    assert.deepEqual(
      values,
      {
        inline: color,
        pre: color,
        preCode: "rgba(0, 0, 0, 0)",
        text: initial.text,
        typography: initial.typography,
      },
      `${themeId} ${mode}`,
    );
  };
  for (const mode of ["light", "dark"] as const) {
    await expect(mode, "default", mode === "light" ? "oklch(0.95 0 0)" : "oklch(0.2 0 0)");
    await expect(mode, SOFT_THEME, mode === "light" ? "#f9f9f9" : "#181818");
    await expect(mode, CONTRAST_THEME, mode === "light" ? "#fde68a" : "#3f3f46");
  }
  await pressEscape();
  await untilHost(`!${OPEN_DIALOG}`, "the memory dialog to close");
  await applyAppearanceInPlace({ mode: "light", theme: "default" });
  pass(
    "in both modes Default, Soft and the test theme update the Memory preview's inline and fenced code backgrounds at once while pre code stays transparent and the content and typography stay",
  );
}

/**
 * 深色 Mode 与 extension 视图：Soft 深色的宿主背景；调用 theme.apply() 的视图在原 frame 中收到新值，不调用的页面没有主题
 * 变量且样式不变；标题栏按钮修改 Mode 后 Appearance 页面与 settings.json 同步。
 * Dark mode and extension views: Soft's dark host background; a view that calls theme.apply() receives the new values in
 * the same frame, a page that does not has no theme variables and keeps its style; the title bar button's mode change
 * reaches the Appearance page and settings.json.
 */
async function darkModeAndExtensionViews(): Promise<void> {
  await chooseMode("light");
  await chooseTheme(SOFT_THEME);
  await goToChat();
  await openFileInTree("readme.md");
  await untilHost(selectedViewerIs(MIXED_VIEWER), "Mixed for readme.md");
  const mixed = await mixedShowing(EDITOR, "readme.md in Mixed");
  await evalFrame(mixed, `window.__themeMarker = "kept"; true`);
  // sample 的侧栏视图不调用 theme.apply()，与 Mixed 同时显示。Sample's sidebar view does not call theme.apply() and shows
  // next to Mixed.
  await showSidebarView(`${EXTENSION_IDS.sample}:list`);
  const sample = await untilFrame(EXTENSION_IDS.sample, "sidebarView");
  const sampleStyle = () =>
    evalFrame<{ variables: string[]; background: string; color: string; font: string }>(
      sample,
      `(() => {
        const root = document.documentElement;
        const body = getComputedStyle(document.body);
        return {
          variables: [...root.style].filter((name) => name.startsWith("--")),
          background: body.backgroundColor,
          color: body.color,
          font: body.fontFamily,
        };
      })()`,
    );
  const sampleBefore = await sampleStyle();
  assert.deepEqual(sampleBefore.variables, []);

  await applyAppearanceInPlace({ mode: "dark" });
  await untilHost(
    `getComputedStyle(document.body).backgroundColor === "rgb(33, 33, 33)"`,
    "the Soft dark host background",
  );
  await until(
    async () =>
      (await evalFrame<string>(
        mixed,
        `getComputedStyle(document.documentElement).getPropertyValue("--background").trim()`,
      )) === "#212121",
    "the dark Soft background in the open Mixed frame",
  );
  assert.equal((await untilViewerFrame(EXTENSION_IDS.markdown, "markdown")).frameId, mixed.frameId);
  assert.equal(await evalFrame<string>(mixed, "window.__themeMarker"), "kept");
  assert.deepEqual(await sampleStyle(), sampleBefore);
  await showSidebarView("agw.conversations", "agw.ribbon.conversations");
  pass(
    "Soft with Dark colors the host rgb(33, 33, 33), the open Mixed frame receives the new variables without being rebuilt, and a page without theme.apply() has no theme variables and keeps its style",
  );

  // 标题栏按钮在浅色与深色之间切换并保存 Mode。The title bar button toggles light and dark and saves the mode.
  await clickHost('[aria-label="Use light theme"]');
  await untilAppearance({ mode: "light" });
  await untilHost(`!document.documentElement.classList.contains("dark")`, "the light mode");
  await openAppearancePage();
  assert.equal(
    await evalHost<string | null>(
      `document.querySelector('[data-appearance-mode="light"]').getAttribute("aria-pressed")`,
    ),
    "true",
  );
  await clickHost('[aria-label="Use dark theme"]');
  await untilAppearance({ mode: "dark" });
  await untilHost(
    `document.querySelector('[data-appearance-mode="dark"]').getAttribute("aria-pressed") === "true"`,
    "Dark mode on the Appearance page",
  );
  pass("the title bar button saves the light and dark modes and the Appearance page follows");
  await goToExtensions();
  await assertBundledIconsUseTextColor();
  pass("in Dark mode the bundled extension cards draw their SVG icons in the card text color");
  await chooseMode("light");
  await chooseTheme("default");
}

/** 覆盖分支、等待与人工选择的 Agentflow。An Agentflow covering branches, waiting and a human choice. */
function themeEdgesAgentflow(): Record<string, unknown> {
  const node = (nodeId: string, kind: string, routingStrategy: string, x: number, y: number) => ({
    nodeId,
    kind,
    routingStrategy,
    name: nodeId,
    position: { x, y },
  });
  const edge = (edgeId: string, sourceNodeId: string, targetNodeId: string) => ({
    edgeId,
    sourceNodeId,
    targetNodeId,
    label: null,
    conditions: [],
    isFanInBarrier: false,
    isSwitchDefault: false,
    switchCaseOrder: 0,
    choiceId: null,
  });
  return {
    name: "Theme edges",
    description: "Desktop theme integration test graph",
    definition: {
      nodes: [
        node("input", "input", "fanOut", 0, 120),
        {
          ...node("agent-a", "agent", "switch", 320, 0),
          relateId: config.agentId,
          instructions: "",
        },
        {
          ...node("agent-b", "agent", "direct", 640, 300),
          relateId: config.agentId,
          instructions: "",
        },
        {
          ...node("gate", "humanGate", "choice", 640, 0),
          humanPrompt: "Review the result.",
          choices: [{ choiceId: "continue", label: "Continue" }],
          allowResponseText: false,
        },
        { ...node("output", "output", "direct", 960, 120), enableSummary: false },
      ],
      edges: [
        edge("e-fan-out", "input", "agent-a"),
        edge("e-direct", "input", "agent-b"),
        {
          ...edge("e-switch-case", "agent-a", "gate"),
          conditions: [{ field: "contains", value: "urgent", path: "" }],
        },
        { ...edge("e-switch-default", "agent-a", "agent-b"), isSwitchDefault: true },
        { ...edge("e-choice", "gate", "output"), choiceId: "continue" },
        { ...edge("e-wait", "agent-b", "output"), isFanInBarrier: true },
      ],
    },
  };
}

/** 构建器中每条边线与它箭头的颜色，以及图的状态。The color of every edge and its arrowhead, and the graph state. */
const AGENTFLOW_GRAPH = `(() => {
  const dialog = ${OPEN_DIALOG};
  const markers = [...dialog.querySelectorAll("marker")];
  const edges = Object.fromEntries([...dialog.querySelectorAll(".react-flow__edge")].map((edge) => {
    const path = edge.querySelector("path.react-flow__edge-path");
    const markerEnd = path.getAttribute("marker-end");
    const marker = markers.find((item) => "url('#" + item.id + "')" === markerEnd);
    if (!marker) throw new Error("No SVG marker matches " + markerEnd);
    const arrow = getComputedStyle(marker.querySelector("polyline, path"));
    return [edge.dataset.testid, [getComputedStyle(path).stroke, arrow.stroke, arrow.fill]];
  }));
  const nodes = [...dialog.querySelectorAll(".react-flow__node")].map((node) => [node.dataset.id, node.style.transform, Boolean(node.querySelector(".border-primary"))]);
  const labels = [...dialog.querySelectorAll(".react-flow__edgelabel-renderer span[title]")].map((label) => label.textContent);
  return { edges, nodes, labels, unsaved: dialog.textContent.includes("Unsaved changes") };
})()`;

const PAPER_THEME = `${EXTENSION_IDS.cssTheme}:paper`;

/** CSS 主题的级联、模式切换与清理。CSS theme cascade, mode switching and cleanup. */
async function cssThemes(): Promise<void> {
  await chooseMode("light");
  await chooseTheme("default");

  await installFromFolder(join(config.fixtures, EXTENSION_IDS.cssTheme), "CSS Themes");
  await untilStatus(EXTENSION_IDS.cssTheme, "Disabled");
  const approval = await enable(EXTENSION_IDS.cssTheme, "CSS Themes");
  assert.ok(approval.includes("This extension requests no permissions."), approval);
  await untilStatus(EXTENSION_IDS.cssTheme, "Active");
  const themeCard = await evalHost<string>(
    `document.querySelector('[data-extension-id="${EXTENSION_IDS.cssTheme}"]').textContent`,
  );
  assert.ok(themeCard.includes("Themes: Paper, Namespace, Cover"), themeCard);

  await openAppearancePage();
  const form = 'document.querySelector(".agw-appearance-form")';
  const active = 'document.querySelector(".agw-settings-nav-item.is-active")';
  const sheets = () =>
    evalHost<number>('document.querySelectorAll("style[data-agw-theme]").length');
  assert.equal(await sheets(), 0);
  assert.equal(await hostStyle(form, "gap"), "16px");
  await chooseTheme(PAPER_THEME);
  assert.equal(await sheets(), 1);
  assert.equal(await hostVariable("--background"), "#fffdf8");
  assert.equal(await hostStyle(form, "gap"), "20px");
  assert.equal(await hostStyle(active, "border-left-color"), "rgb(11, 110, 79)");
  await chooseMode("dark");
  assert.equal(await hostVariable("--background"), "#24211d");
  const background = await untilFrame(EXTENSION_IDS.sample, "background");
  await until(
    () =>
      api<boolean>(
        background,
        `const theme = api.theme.get();
         return theme.id === ${JSON.stringify(PAPER_THEME)} && theme.kind === "dark"
           && theme.tokens["--background"] === "#24211d" && theme.cssText === undefined;`,
      ),
    "computed CSS theme variables in the extension",
  );
  await untilHost(
    'document.documentElement.hasAttribute("data-workspace-backdrop")',
    "the dark CSS workspace backdrop",
  );
  await goToChat();
  assert.equal(await hostStyle('document.querySelector(".agw-ribbon")', "display"), "grid");
  assert.equal(await hostStyle('document.querySelector(".agw-main-workspace")', "gap"), "20px");
  await chooseTheme(SOFT_THEME);
  assert.equal(await sheets(), 0);
  assert.equal(await hostVariable("--css-theme-gap"), "");
  await chooseMode("light");
  await chooseTheme(PAPER_THEME);
  assert.equal(await sheets(), 1);

  await disable(EXTENSION_IDS.cssTheme);
  await untilStatus(EXTENSION_IDS.cssTheme, "Disabled");
  await openAppearancePage();
  await untilAppearanceApplied({ theme: "default" });
  assert.equal(
    await evalHost<boolean>(
      `[...${THEME_SELECT}.options].some((option) => option.value === ${JSON.stringify(PAPER_THEME)})`,
    ),
    false,
  );
  assert.equal(await sheets(), 0);
  assert.equal(await hostVariable("--css-theme-gap"), "");
  assert.equal(await hostStyle(form, "gap"), "16px");
  pass("CSS themes style Settings and the workspace, follow mode, and clear on change or disable");
}

/**
 * Agentflow 的连线与 SVG 箭头使用主题变量，切换主题时一起变化，节点、连线、选中状态与未保存修改保持。
 * The editor's edges and SVG arrowheads use the theme variable and change together
 * with the theme, while nodes, edge data, the selection and unsaved changes stay.
 */
async function agentflowEdgeThemes(): Promise<void> {
  const created = await hostSend<{ id: string }>("POST", "/api/agentflows", themeEdgesAgentflow());
  await openSettingsPage("/agentflows/");
  const row = `[...document.querySelectorAll("tr")].find((item) => item.textContent.includes("Theme edges"))`;
  await untilHost(
    `Boolean(${row}?.querySelector('[title="Edit agentflow"]'))`,
    "the Theme edges row",
  );
  await evalHost(`${row}.querySelector('[title="Edit agentflow"]').click(); true`);
  await untilHost(
    `${OPEN_DIALOG}?.querySelectorAll(".react-flow__edge").length === 6 && Boolean(${OPEN_DIALOG}.querySelector("marker"))`,
    "the six edges in the editor",
  );
  type Graph = {
    edges: Record<string, [string, string, string]>;
    nodes: [string, string, boolean][];
    labels: string[];
    unsaved: boolean;
  };
  const colors = (color: string) =>
    Object.fromEntries(
      ["e-fan-out", "e-direct", "e-switch-case", "e-switch-default", "e-choice", "e-wait"].map(
        (id) => [`rf__edge-${id}`, [color, color, color]],
      ),
    );
  assert.deepEqual((await evalHost<Graph>(AGENTFLOW_GRAPH)).edges, colors("rgb(71, 85, 105)"));
  await applyAppearanceInPlace({ theme: CONTRAST_THEME });
  await until(
    async () =>
      isDeepStrictEqual((await evalHost<Graph>(AGENTFLOW_GRAPH)).edges, colors("rgb(1, 2, 3)")),
    "the test theme edge colors",
  );
  await applyAppearanceInPlace({ theme: "default" });
  // 拖动 agent-b：选中它并产生未保存修改。Dragging agent-b selects it and makes an unsaved change.
  const node = `${OPEN_DIALOG}.querySelector('.react-flow__node[data-id="agent-b"]')`;
  await clickHostElement(node);
  await untilHost(`Boolean(${node}.querySelector(".border-primary"))`, "the selected agent-b");
  await clickHostElement(`${OPEN_DIALOG}.querySelector('button[aria-label="Fit view"]')`);
  const start = await hostCenter(node);
  await untilHost(
    `${node}.contains(document.elementFromPoint(${start.x}, ${start.y}))`,
    "agent-b at the drag start point",
  );
  const position = await evalHost<string>(`${node}.style.transform`);
  const end = { x: start.x + 40, y: start.y + 30 };
  const contents = host();
  contents.focus();
  contents.sendInputEvent({ type: "mouseMove", ...start });
  contents.sendInputEvent({
    type: "mouseDown",
    ...start,
    button: "left",
    clickCount: 1,
    modifiers: ["leftbuttondown"],
  });
  try {
    contents.sendInputEvent({ type: "mouseMove", ...end, modifiers: ["leftbuttondown"] });
    await untilHost(
      `${node}.style.transform !== ${JSON.stringify(position)}`,
      "the changed agent-b position during the drag",
    );
  } finally {
    contents.sendInputEvent({ type: "mouseUp", ...end, button: "left", clickCount: 1 });
  }
  await untilHost(`${OPEN_DIALOG}.textContent.includes("Unsaved changes")`, "the moved agent-b");
  await untilHost(`Boolean(${node}.querySelector(".border-primary"))`, "the selected agent-b");
  const before = await evalHost<Graph>(AGENTFLOW_GRAPH);

  await applyAppearanceInPlace({ theme: CONTRAST_THEME });
  await until(
    async () =>
      (await evalHost<Graph>(AGENTFLOW_GRAPH)).edges["rf__edge-e-choice"]?.[0] === "rgb(1, 2, 3)",
    "the test theme choice edge color",
  );
  const after = await evalHost<Graph>(AGENTFLOW_GRAPH);
  assert.deepEqual({ ...after, edges: before.edges }, before);
  await applyAppearanceInPlace({ theme: "default" });
  await until(
    async () => isDeepStrictEqual((await evalHost<Graph>(AGENTFLOW_GRAPH)).edges, before.edges),
    "the Default edge colors",
  );
  assert.deepEqual(await evalHost<Graph>(AGENTFLOW_GRAPH), before);
  pass("the test theme recolors Agentflow edges and their arrowheads while retaining editor state");

  await clickHostElement(`${OPEN_DIALOG}?.querySelector('button[aria-label="Close editor"]')`);
  await untilHost(
    `[...document.querySelectorAll('[role="alertdialog"]')].some((element) => element.textContent.includes("Discard unsaved changes?"))`,
    "the discard confirmation",
  );
  await clickText("Discard", `[...document.querySelectorAll('[role="alertdialog"]')].at(-1)`);
  await untilHost(`!${OPEN_DIALOG}`, "the builder to close");
  await hostSend("DELETE", `/api/agentflows?id=${encodeURIComponent(created.id)}`);
  pass("the Agentflow editor closes after confirming Discard on unsaved changes");
}

/**
 * Source 的字体：打开 Source 时切换到 Soft，编辑器换成 Soft 的等宽字体，未保存的修改保留。
 * Source's font: switching to Soft with Source open changes the editor to Soft's monospace font and keeps unsaved
 * changes.
 */
async function sourceThemeFont(): Promise<void> {
  await goToChat();
  await openFileInTree("readme.md");
  await selectViewer("source");
  await sourceShowing(sourceIncludes("hello cloud"), "readme.md in Source");
  const font = () =>
    evalHost<string>(
      `getComputedStyle(document.querySelector('${SOURCE_AREA} [data-code-view="source"] .view-lines')).fontFamily`,
    );
  const defaultFont = await font();
  assert.ok(defaultFont.startsWith('"JetBrains Mono"'), defaultFont);
  moveSourceCursor("end");
  await typeInSource("unsaved");
  await untilHost(unsavedIn("source"), "the unsaved marker on Source");
  await applyAppearanceInPlace({ theme: SOFT_THEME });
  await until(
    async () => (await font()).startsWith('ui-monospace, "SF Mono", Menlo, Consolas, monospace'),
    "Soft's monospace font in Source",
  );
  await applyAppearanceInPlace({ theme: "default" });
  await until(async () => (await font()) === defaultFont, "the Default monospace font in Source");
  assert.equal(await evalHost<boolean>(unsavedIn("source")), true);
  assert.equal(await evalHost<boolean>(sourceIncludes("unsaved")), true);
  // 放弃修改，之后的步骤从磁盘内容开始。Discard the change so later steps start from the disk content.
  await chooseFileHeaderEntry("Reload file");
  await expectConfirmation(
    "message",
    ["Discard unsaved changes to readme.md?"],
    "the discard confirmation",
  );
  await answerConfirmation("Discard");
  await untilHost(`!${unsavedIn("source")}`, "the discarded change");
  pass(
    "switching to Soft with Source open changes the editor font and keeps the unsaved change, and Default restores it",
  );
}

/** Excalidraw 界面引用的宿主变量。The host variables the Excalidraw interface references. */
const EXCALIDRAW_VARIABLES: Record<string, string> = {
  "--island-bg-color": "--popover",
  "--popup-bg-color": "--popover",
  "--sidebar-bg-color": "--popover",
  "--default-bg-color": "--background",
  "--input-bg-color": "--background",
  "--color-surface-lowest": "--background",
  "--popup-secondary-bg-color": "--muted",
  "--color-surface-low": "--muted",
  "--color-surface-mid": "--muted",
  "--color-on-surface": "--foreground",
  "--text-primary-color": "--foreground",
  "--popup-text-color": "--foreground",
  "--icon-fill-color": "--foreground",
  "--input-label-color": "--muted-foreground",
  "--keybinding-color": "--muted-foreground",
  "--color-disabled": "--muted-foreground",
  "--default-border-color": "--border",
  "--dialog-border-color": "--border",
  "--sidebar-border-color": "--border",
  "--color-border-outline": "--border",
  "--color-border-outline-variant": "--border",
  "--input-border-color": "--input",
  "--button-hover-bg": "--accent",
  "--button-active-bg": "--accent",
  "--input-hover-bg-color": "--accent",
  "--color-surface-high": "--accent",
  "--color-primary-light": "--accent",
  "--color-primary-light-darker": "--accent",
  "--color-surface-primary-container": "--accent",
  "--color-on-primary-container": "--accent-foreground",
  "--color-primary": "--primary",
  "--color-primary-darker": "--primary",
  "--color-primary-darkest": "--primary",
  "--color-primary-hover": "--primary",
  "--color-brand-hover": "--primary",
  "--color-brand-active": "--primary",
  "--button-active-border": "--primary",
  "--popup-text-inverted-color": "--primary-foreground",
  "--focus-highlight-color": "--ring",
  "--select-highlight-color": "--ring",
  "--link-color": "--agw-prose-link",
};

/**
 * Excalidraw 界面的颜色：映射的变量与宿主变量不同的名称，以及工具栏、菜单、属性面板、选中与悬停的工具、Save 按钮和弹窗的
 * [实际, 期望] 颜色。
 * The Excalidraw interface colors: the mapped variables that differ from the host variables, and [actual, expected]
 * colors of the toolbar, menu, properties panel, selected and hovered tools, the Save button and dialogs.
 */
const EXCALIDRAW_COLORS = `(() => {
  const mapping = ${JSON.stringify(EXCALIDRAW_VARIABLES)};
  const host = getComputedStyle(document.documentElement);
  const token = (name) => host.getPropertyValue(name).trim();
  const probe = document.createElement("span");
  document.body.append(probe);
  const color = (value) => {
    probe.style.color = value;
    return getComputedStyle(probe).color;
  };
  const differing = (element) =>
    element ? Object.entries(mapping).filter(([name, source]) => getComputedStyle(element).getPropertyValue(name).trim() !== token(source)).map(([name]) => name) : null;
  const pair = (selector, property, source) => {
    const element = document.querySelector(selector);
    return element ? [getComputedStyle(element).getPropertyValue(property), color(token(source))] : [selector, "missing"];
  };
  const result = {
    root: differing(document.querySelector(".editor .excalidraw")),
    modal: differing(document.querySelector(".excalidraw.excalidraw-modal-container")),
    toolbar: pair(".Island.App-toolbar", "background-color", "--popover"),
    panel: pair(".App-menu__left .Island, .App-menu__left.Island", "background-color", "--popover"),
    selectedTool: pair(".ToolIcon_type_radio:checked + .ToolIcon__icon", "background-color", "--accent"),
    saveBorder: pair(".save-button", "border-top-color", "--border"),
    saveText: pair(".save-button", "color", "--foreground"),
  };
  const hovered = document.querySelector(".ToolIcon__icon:hover");
  if (hovered) result.hoveredTool = [getComputedStyle(hovered).backgroundColor, color(token("--accent"))];
  const menu = document.querySelector(".dropdown-menu .dropdown-menu-container");
  if (menu) result.menu = [getComputedStyle(menu).backgroundColor, color(token("--popover"))];
  const dialog = document.querySelector(".excalidraw-modal-container .Island");
  if (dialog) result.dialog = [getComputedStyle(dialog).backgroundColor, color(token("--popover"))];
  probe.remove();
  return result;
})()`;

/**
 * Excalidraw 的工具栏与菜单：同一 Mode 下切换 Default、Soft 与测试主题，两种 Mode 都检查；界面颜色引用宿主变量，frame、
 * 文档会话、画布与未保存修改保持。
 * Excalidraw's toolbar and menus: switching Default, Soft and the test theme in the same mode, in both modes; the
 * interface colors reference the host variables while the frame, the document session, the canvas and unsaved changes
 * stay.
 */
async function excalidrawThemes(): Promise<void> {
  await chooseMode("light");
  await goToChat();
  await openFileInTree("diagram.excalidraw");
  await untilHost(
    `${viewerTab(EXCALIDRAW_VIEWER)}?.getAttribute("aria-selected") === "true"`,
    "the Excalidraw tab",
  );
  const editor = await untilViewerFrame(EXTENSION_IDS.excalidraw, "editor");
  await until(async () => (await evalFrame<number>(editor, DRAWN_PIXELS)) > 0, "the diagram");
  await pressKey(editor, "r");
  const { width, height } = await editor.bounds();
  const start = { x: Math.round(width * 0.6), y: Math.round(height * 0.6) };
  await dragFrame(editor, start, { x: start.x + 90, y: start.y + 60 });
  await untilHost(UNSAVED_MARKER, "the unsaved marker");
  const drawn = await evalFrame<number>(editor, DRAWN_PIXELS);
  // 悬停一个工具按钮，打开主菜单。Hover a tool button and open the main menu.
  const toolPoint = await evalFrame<{ x: number; y: number }>(
    editor,
    `(() => { const rect = document.querySelector('[data-testid="toolbar-ellipse"]').closest("label").getBoundingClientRect(); return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }; })()`,
  );
  await editor.mouse({ type: "mouseMove", ...toolPoint });
  await evalFrame(
    editor,
    `document.querySelector('[data-testid="main-menu-trigger"]').click(); true`,
  );
  await until(
    () =>
      evalFrame<boolean>(
        editor,
        `Boolean(document.querySelector(".dropdown-menu .dropdown-menu-container")) && Boolean(document.querySelector(".ToolIcon__icon:hover"))`,
      ),
    "the open main menu and a hovered tool",
  );

  type Colors = Record<string, string[] | null>;
  const check = async (label: string) => {
    const colors = await evalFrame<Colors>(editor, EXCALIDRAW_COLORS);
    const { root, modal, ...pairs } = colors;
    assert.deepEqual(root, [], `${label}: variables of the Excalidraw root`);
    if (modal !== null) assert.deepEqual(modal, [], `${label}: variables of the dialog container`);
    for (const [name, [actual, expected]] of Object.entries(pairs) as [string, string[]][]) {
      assert.equal(actual, expected, `${label}: ${name}`);
    }
    assert.equal(await evalFrame<number>(editor, DRAWN_PIXELS), drawn, `${label}: the canvas`);
    assert.equal(await evalHost<boolean>(UNSAVED_MARKER), true, `${label}: the unsaved marker`);
    assert.equal(
      (await untilViewerFrame(EXTENSION_IDS.excalidraw, "editor")).frameId,
      editor.frameId,
      `${label}: the frame`,
    );
    return pairs;
  };
  // 各主题的 --accent，用来确认 frame 已经收到这个主题的变量。Each theme's --accent, to confirm the frame received it.
  const accents: Record<"light" | "dark", Record<string, string>> = {
    light: { default: "#f0f1f3", [SOFT_THEME]: "#ececec", [CONTRAST_THEME]: "#fed7aa" },
    dark: { default: "#202329", [SOFT_THEME]: "#2f2f2f", [CONTRAST_THEME]: "#44403c" },
  };
  const untilFrameTheme = async (mode: "light" | "dark", themeId: string) => {
    await until(
      async () => (await evalFrame<string>(editor, EXCALIDRAW_THEME)) === mode,
      `the ${mode} Excalidraw`,
    );
    await until(
      async () =>
        (await evalFrame<string>(
          editor,
          `getComputedStyle(document.documentElement).getPropertyValue("--accent").trim()`,
        )) === accents[mode][themeId],
      `${themeId} ${mode} variables in the Excalidraw frame`,
    );
  };
  for (const mode of ["light", "dark"] as const) {
    const seen: string[] = [];
    for (const themeId of ["default", SOFT_THEME, CONTRAST_THEME, "default"]) {
      await applyAppearanceInPlace({ mode, theme: themeId });
      await untilFrameTheme(mode, themeId);
      await until(async () => {
        const colors = await evalFrame<Colors>(editor, EXCALIDRAW_COLORS);
        return colors.root?.length === 0 && colors.toolbar?.[0] === colors.toolbar?.[1];
      }, `${themeId} ${mode} in Excalidraw`);
      const pairs = await check(`${themeId} ${mode} with the menu open`);
      assert.ok(
        pairs.menu && pairs.hoveredTool,
        `${themeId} ${mode}: the open menu and the hovered tool`,
      );
      seen.push(pairs.selectedTool![0]);
    }
    // Default、Soft 与测试主题的选中工具颜色各不相同，回到 Default 后恢复。The three themes differ and Default comes back.
    assert.equal(new Set(seen.slice(0, 3)).size, 3, `${mode}: ${seen.join(", ")}`);
    assert.equal(seen[3], seen[0]);
  }

  // 主菜单的 Help 打开弹窗，弹窗渲染在 body 下的容器中。Help in the main menu opens a dialog in a container under body.
  await evalFrame(editor, `document.querySelector('[data-testid="help-menu-item"]').click(); true`);
  await until(
    () =>
      evalFrame<boolean>(
        editor,
        `Boolean(document.querySelector(".excalidraw-modal-container .Island"))`,
      ),
    "the help dialog",
  );
  for (const themeId of [CONTRAST_THEME, "default"]) {
    await applyAppearanceInPlace({ mode: "light", theme: themeId });
    await untilFrameTheme("light", themeId);
    await until(async () => {
      const colors = await evalFrame<Colors>(editor, EXCALIDRAW_COLORS);
      return colors.modal?.length === 0 && colors.dialog?.[0] === colors.dialog?.[1];
    }, `${themeId} in the Excalidraw dialog`);
    await check(`${themeId} light with the help dialog open`);
  }
  await pressKey(editor, "Escape");
  await pressKey(editor, "s", [MOD]);
  await untilHost(`!${UNSAVED_MARKER}`, "the saved diagram");
  pass(
    "in both modes Default, Soft and the test theme recolor Excalidraw's toolbar, menu, properties panel, tools, Save button and dialogs through the host variables, while the frame, canvas and unsaved changes stay",
  );
}

/* ---------- Image Viewer ---------- */

const IMAGE_VIEWER = `${EXTENSION_IDS.imageViewer}:image`;

type ImageState = {
  natural: [number, number] | null;
  /** 图片在 frame 视口中的位置与显示尺寸。The image's position in the frame viewport and its displayed size. */
  rect: { left: number; top: number; width: number; height: number } | null;
  /** 显示区在视口中的位置、可见尺寸与滚动状态。The display area's viewport position, visible size and scrolling. */
  stage: {
    left: number;
    top: number;
    width: number;
    height: number;
    scrollLeft: number;
    scrollTop: number;
    scrollWidth: number;
    scrollHeight: number;
  } | null;
  size: string | null;
  fileSize: string | null;
  zoom: string | null;
  fitPressed: boolean;
  dragging: boolean;
  error: string | null;
};

const IMAGE_STATE = `(() => {
  const stage = document.querySelector(".image-stage");
  const image = document.querySelector(".image-content img");
  const stageRect = stage?.getBoundingClientRect();
  const imageRect = image?.getBoundingClientRect();
  return {
    natural: image ? [image.naturalWidth, image.naturalHeight] : null,
    rect: imageRect
      ? { left: imageRect.left, top: imageRect.top, width: imageRect.width, height: imageRect.height }
      : null,
    stage: stage
      ? {
          left: stageRect.left,
          top: stageRect.top,
          width: stage.clientWidth,
          height: stage.clientHeight,
          scrollLeft: stage.scrollLeft,
          scrollTop: stage.scrollTop,
          scrollWidth: stage.scrollWidth,
          scrollHeight: stage.scrollHeight,
        }
      : null,
    size: document.querySelector("[data-image-size]")?.textContent ?? null,
    fileSize: document.querySelector("[data-file-size]")?.textContent ?? null,
    zoom: document.querySelector("[data-zoom]")?.textContent ?? null,
    fitPressed:
      document.querySelector('.image-status-bar button[title="Fit to window"]')?.getAttribute("aria-pressed") === "true",
    dragging: Boolean(stage?.hasAttribute("data-dragging")),
    error: document.querySelector(".image-error")?.textContent ?? null,
  };
})()`;

/** Image 查看器状态栏中按 aria-label 或文字找到的按钮。A status bar button of the Image viewer, by aria-label or text. */
function imageButton(name: string): string {
  return `[...document.querySelectorAll(".image-status-bar button")].find((button) => (button.getAttribute("aria-label") ?? button.textContent.trim()) === ${JSON.stringify(name)})`;
}

/** 视口中一点下的图片像素坐标。The image pixel coordinates under a viewport point. */
function imagePointAt(state: ImageState, point: { x: number; y: number }) {
  const rect = state.rect!;
  return {
    x: ((point.x - rect.left) / rect.width) * state.natural![0],
    y: ((point.y - rect.top) / rect.height) * state.natural![1],
  };
}

async function imageViewer(): Promise<void> {
  // 1：PNG 默认由 Image 查看器打开并适应显示区。PNG opens in the Image viewer by default, fitted to the display area.
  await openFileInTree("images/logo.png");
  await untilHost(selectedViewerIs(IMAGE_VIEWER), "the Image tab");
  assert.deepEqual(await evalHost<string[]>(FILE_VIEWER_TABS), [IMAGE_VIEWER, "source"]);
  const viewer = await untilViewerFrame(EXTENSION_IDS.imageViewer, "image");
  const untilState = async (check: (current: ImageState) => boolean, label: string) => {
    const activeViewer = await untilViewerFrame(EXTENSION_IDS.imageViewer, "image");
    return until(async () => {
      const current = await evalFrame<ImageState>(activeViewer, IMAGE_STATE);
      return check(current) ? current : null;
    }, label);
  };
  const fitted = await untilState(
    (current) => current.natural?.[0] === 1024 && current.rect !== null,
    "the decoded logo",
  );
  assert.deepEqual(fitted.natural, [1024, 1024]);
  assert.equal(fitted.size, "1024 × 1024");
  assert.match(fitted.fileSize!, /^\d+(\.\d)? (B|KB|MB)$/u);
  assert.equal(fitted.fitPressed, true);
  // 较小的一边四周各留 16 像素，不能滚动，比例与显示尺寸一致。16 pixels on each side of the tighter dimension, no
  // scrolling, and a zoom matching the displayed size.
  const stage = fitted.stage!;
  const fittedWidth = Math.min(1024, stage.width - 32, stage.height - 32);
  assert.ok(Math.abs(fitted.rect!.width - fittedWidth) < 1, JSON.stringify(fitted));
  assert.equal(stage.scrollWidth, stage.width);
  assert.equal(stage.scrollHeight, stage.height);
  assert.equal(fitted.zoom, `${Math.round((fitted.rect!.width / 1024) * 100)}%`);
  pass(
    "PNG files open in the Image viewer before Source, fitted to the display area with their pixel and file sizes",
  );

  // 2：1:1 以显示区中心缩放到实际大小；+ 与 − 按档位缩放。1:1 zooms to actual size at the center; + and − step.
  await clickInFrame(viewer, imageButton("Actual size"));
  const actual = await untilState((current) => current.zoom === "100%", "the 100% zoom");
  assert.deepEqual([actual.rect!.width, actual.rect!.height], [1024, 1024]);
  assert.equal(actual.fitPressed, false);
  const scrolled = actual.stage!;
  assert.ok(scrolled.scrollHeight > scrolled.height, JSON.stringify(scrolled));
  assert.ok(
    Math.abs(scrolled.scrollTop - (scrolled.scrollHeight - scrolled.height) / 2) <= 1 &&
      Math.abs(scrolled.scrollLeft - (scrolled.scrollWidth - scrolled.width) / 2) <= 1,
    JSON.stringify(scrolled),
  );
  await clickInFrame(viewer, imageButton("Zoom in"));
  await untilState((current) => current.zoom === "150%", "the 150% zoom");
  await clickInFrame(viewer, imageButton("Zoom out"));
  await untilState((current) => current.zoom === "100%", "the 100% zoom again");
  pass(
    "1:1 shows actual pixels with the image center at the display center, and the zoom buttons step 100% → 150% → 100%",
  );

  // 3：带 Ctrl 的滚轮在指针处放大，指针下的图片点不动。Ctrl + wheel zooms in at the pointer, keeping the point under it.
  const beforeWheel = await evalFrame<ImageState>(viewer, IMAGE_STATE);
  const visibleLeft = Math.max(beforeWheel.stage!.left, beforeWheel.rect!.left);
  const visibleRight = Math.min(
    beforeWheel.stage!.left + beforeWheel.stage!.width,
    beforeWheel.rect!.left + beforeWheel.rect!.width,
  );
  const visibleTop = Math.max(beforeWheel.stage!.top, beforeWheel.rect!.top);
  const visibleBottom = Math.min(
    beforeWheel.stage!.top + beforeWheel.stage!.height,
    beforeWheel.rect!.top + beforeWheel.rect!.height,
  );
  const point = {
    x: Math.round((visibleLeft + visibleRight) / 2),
    y: Math.round(visibleTop + (visibleBottom - visibleTop) / 3),
  };
  const under = imagePointAt(beforeWheel, point);
  await viewer.mouse({ type: "mouseMove", ...point });
  await viewer.mouse({
    type: "mouseWheel",
    ...point,
    deltaX: 0,
    deltaY: 120,
    modifiers: ["control"],
  });
  const wheeled = await untilState((current) => current.zoom !== "100%", "the wheel zoom");
  assert.ok(wheeled.rect!.width > 1024, `the wheel zooms in: ${wheeled.zoom}`);
  const after = imagePointAt(wheeled, point);
  assert.ok(
    Math.abs(after.x - under.x) < 1.5 && Math.abs(after.y - under.y) < 1.5,
    JSON.stringify({ point, under, after }),
  );
  pass("Ctrl + wheel zooms in at the pointer and keeps the image point under it");

  // 4：拖动按位移滚动显示区。Dragging scrolls the display area by the pointer movement.
  const beforeDrag = wheeled.stage!;
  await dragFrame(viewer, point, { x: point.x - 60, y: point.y - 40 });
  const dragged = await untilState(
    (current) => !current.dragging && current.stage!.scrollTop !== beforeDrag.scrollTop,
    "the drag to scroll",
  );
  assert.ok(
    Math.abs(
      dragged.stage!.scrollLeft -
        Math.min(beforeDrag.scrollLeft + 60, beforeDrag.scrollWidth - beforeDrag.width),
    ) <= 1 &&
      Math.abs(
        dragged.stage!.scrollTop -
          Math.min(beforeDrag.scrollTop + 40, beforeDrag.scrollHeight - beforeDrag.height),
      ) <= 1,
    JSON.stringify({ beforeDrag, after: dragged.stage }),
  );
  assert.equal(dragged.zoom, wheeled.zoom);
  pass("dragging a zoomed image scrolls the display area by the pointer movement");

  // 5：Fit 回到适应显示区。Fit returns to fitting the display area.
  await clickInFrame(viewer, imageButton("Fit"));
  const refitted = await untilState((current) => current.fitPressed, "Fit");
  assert.equal(refitted.zoom, fitted.zoom);
  assert.equal(refitted.stage!.scrollHeight, refitted.stage!.height);
  assert.equal(refitted.stage!.scrollWidth, refitted.stage!.width);
  pass("Fit returns to the fitted zoom without scrolling");

  // 6：不能解码的文件显示说明。A file that cannot be decoded shows an explanation.
  await openFileInTree("images/broken.png");
  await untilHost(selectedViewerIs(IMAGE_VIEWER), "the Image tab for broken.png");
  const broken = await untilState((current) => current.error !== null, "the decoding error");
  assert.equal(
    broken.error,
    "Could not display broken.pngThe file is not a valid image, or its format is not supported.",
  );
  pass("a .png that is not an image shows that it cannot be displayed");

  // 7：SVG 由 Image 查看器显示；再次显示时重新读取文件。SVG shows in the Image viewer and is read again on the next show.
  await openFileInTree("images/shape.svg");
  await untilHost(selectedViewerIs(IMAGE_VIEWER), "the Image tab for shape.svg");
  assert.deepEqual(await evalHost<string[]>(FILE_VIEWER_TABS), [IMAGE_VIEWER, "source"]);
  const shape = await untilState((current) => current.size === "200 × 100", "the SVG size");
  assert.equal(shape.zoom, "100%");
  assert.equal(shape.fitPressed, true);
  await writeFile(
    projectPath("images/shape.svg"),
    `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="150"><rect width="300" height="150" fill="#3b82f6"/></svg>\n`,
  );
  await selectViewer("source");
  await selectViewer(IMAGE_VIEWER);
  await untilState((current) => current.size === "300 × 150", "the rewritten SVG");
  pass("SVG files open in the Image viewer, which reads the file again when it is shown again");
}

/**
 * 主题不可用：停用 Soft 所属的 extension 或删除测试主题的 extension 后，主题恢复为 Default 并显示提示。
 * Unavailable themes: disabling Soft's extension or uninstalling the test themes' extension returns to Default with a
 * notice.
 */
async function themeExtensionRemoval(): Promise<void> {
  await chooseTheme(SOFT_THEME);
  await disable(EXTENSION_IDS.softTheme);
  await untilStatus(EXTENSION_IDS.softTheme, "Disabled");
  await untilAppearance({ theme: "default" });
  await untilHost(
    `[...document.querySelectorAll("[data-sonner-toast]")].some((toast) => toast.textContent.includes("Soft is no longer available. Using Default."))`,
    "the Soft notice",
  );
  await untilHost(
    `!document.documentElement.style.getPropertyValue("--sidebar")`,
    "the theme variables to be removed",
  );
  pass("disabling Soft's extension returns to Default with a notice and saves default");
  await enable(EXTENSION_IDS.softTheme, "Soft Theme");
  await untilStatus(EXTENSION_IDS.softTheme, "Active");

  await chooseTheme(CONTRAST_THEME);
  await goToExtensions();
  await clickHost(
    `[data-extension-id="${EXTENSION_IDS.contrastTheme}"] button[aria-label="Uninstall"]`,
  );
  await clickText("Uninstall", OPEN_DIALOG);
  await untilHost(
    `!document.querySelector('[data-extension-id="${EXTENSION_IDS.contrastTheme}"]')`,
    "the test themes to leave the list",
  );
  await untilAppearance({ theme: "default" });
  await untilHost(
    `[...document.querySelectorAll("[data-sonner-toast]")].some((toast) => toast.textContent.includes("Contrast is no longer available. Using Default."))`,
    "the Contrast notice",
  );
  await untilHost(
    `!document.documentElement.style.getPropertyValue("--sidebar")`,
    "the theme variables to be removed",
  );
  pass("uninstalling the test themes' extension returns to Default with a notice");
}

/** 为重新启动的检查保存 Soft 与 Dark。Saves Soft and Dark for the restart check. */
async function themeBeforeRestart(): Promise<void> {
  await chooseMode("dark");
  await chooseTheme(SOFT_THEME);
  await untilHost(
    `getComputedStyle(document.body).backgroundColor === "rgb(33, 33, 33)"`,
    "Soft dark",
  );
  pass("Soft and Dark are saved for the restart check");
}

const TEXT_EDITOR_SETTINGS_FILE = join(storage(EXTENSION_IDS.markdown), "settings.json");
const TEXT_EDITOR_DEFAULTS = { schemaVersion: 3, documentFontSize: null, loadExternalImages: true };
const DOCUMENT_SIZE_SELECT = "text-editor-document-font-size";

/** 在设置页 frame 中按文字或 aria-label 找按钮的表达式。Expression for a button in the settings page frame, by text or aria-label. */
function settingsButton(name: string): string {
  return `[...document.querySelectorAll("button")].find((button) => (button.getAttribute("aria-label") ?? button.textContent.trim()) === ${JSON.stringify(name)})`;
}

/** 打开 Extensions → Markdown 的设置页并等待下拉框出现。Opens Extensions → Markdown settings and waits for the select. */
async function openTextEditorSettings(): Promise<FrameHandle> {
  await goToExtensions();
  await until(
    () => !frameOf(EXTENSION_IDS.markdown, "settings"),
    "the previous settings frame to close",
  );
  await clickHost(
    `[data-extension-id="${EXTENSION_IDS.markdown}"] a[href^="/extensions/settings/"]`,
  );
  await untilHost(`location.pathname.startsWith("/extensions/settings/")`, "the settings route");
  const frame = await untilFrame(EXTENSION_IDS.markdown, "settings");
  await until(
    () =>
      evalFrame<boolean>(
        frame,
        `Boolean(document.getElementById(${JSON.stringify(DOCUMENT_SIZE_SELECT)}))`,
      ),
    "the Markdown settings select",
  );
  // 设置页只显示 extension 自己的页面，没有视图标题条。The settings page shows only the extension's page, with no
  // view title bar.
  assert.deepEqual(
    await evalHost<{ view: boolean; header: boolean }>(`(() => {
      const view = document.querySelector('[data-extension-view="settings:${EXTENSION_IDS.markdown}"]');
      return { view: Boolean(view), header: Boolean(view?.querySelector(".agw-extension-view-header")) };
    })()`),
    { view: true, header: false },
    "the settings page has no view header",
  );
  // 原生视图是矩形的，与圆角边框各边至少相隔 4px 才不会盖住圆角。The native view is rectangular; at least 4px from every
  // side of the rounded border keeps it off the corners.
  const insets = await evalHost<number[]>(`(() => {
    const view = document.querySelector('[data-extension-view="settings:${EXTENSION_IDS.markdown}"]');
    const slot = view.querySelector(".agw-extension-view-slot").getBoundingClientRect();
    const border = view.parentElement.getBoundingClientRect();
    return [slot.left - border.left, slot.top - border.top, border.right - slot.right, border.bottom - slot.bottom];
  })()`);
  assert.ok(
    insets.every((inset) => inset >= 4),
    `the settings view stays inside the rounded border: ${JSON.stringify(insets)}`,
  );
  return frame;
}

/** 在设置页把下拉框设为 value 并触发 change。Sets a select on the settings page to value and fires change. */
async function chooseInSettings(frame: FrameHandle, id: string, value: string): Promise<void> {
  await evalFrame(
    frame,
    `(() => {
      const select = document.getElementById(${JSON.stringify(id)});
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, ${JSON.stringify(value)});
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`,
  );
}

async function untilTextEditorSettings(
  expected: { schemaVersion: number; documentFontSize: number | null; loadExternalImages: boolean },
  label: string,
): Promise<void> {
  await until(
    async () => isDeepStrictEqual(await readJson<unknown>(TEXT_EDITOR_SETTINGS_FILE), expected),
    label,
    20_000,
    async () => readFile(TEXT_EDITOR_SETTINGS_FILE, "utf8"),
  );
}

/**
 * Markdown 设置：设置页提供文档字号和图片加载选项，选择写入 settings.json，新打开的 Mixed 与 Preview 使用选择的字号，Source 的字号
 * 不受影响；Reset 恢复跟随；设置文件不合法时查看器显示错误，设置页只有 Reset all 可用；最后保存文档字号 20 与 Appearance
 * {18, 15}，供重新启动后检查。
 * Markdown settings: the page saves document size and external image preferences to settings.json. Mixed and
 * Preview opened afterwards use the chosen size while Source's size stays, Reset returns to following, an invalid
 * settings file makes the viewers show the error and leaves only Reset all working on the settings page; document size
 * 20 and Appearance {18, 15} stay saved for the check after the restart.
 */
async function textEditorSettings(): Promise<void> {
  // 基础字号 16：文档字号跟随为 16 px。Base 16: the document size follows at 16 px.
  let page = await openTextEditorSettings();
  // 设置页的标签、下拉框与按钮为 14px。The labels, select and buttons of the settings page are 14px.
  assert.deepEqual(
    await evalFrame<string[]>(
      page,
      `(() => {
        const size = (element) => getComputedStyle(element).fontSize;
        const label = [...document.querySelectorAll("label")].find((item) => item.textContent === "Document font size");
        return [
          size(label),
          size(document.getElementById(${JSON.stringify(DOCUMENT_SIZE_SELECT)})),
          size(${settingsButton("Reset document font size")}),
          size(${settingsButton("Reset all")}),
        ];
      })()`,
    ),
    ["14px", "14px", "14px", "14px"],
    "the settings page controls compute 14px at the default appearance",
  );
  const state = await evalFrame<Record<string, string | string[]>>(
    page,
    `(() => {
      const select = (id) => document.getElementById(id);
      return {
        document: select(${JSON.stringify(DOCUMENT_SIZE_SELECT)}).value,
        documentText: select(${JSON.stringify(DOCUMENT_SIZE_SELECT)}).selectedOptions[0].textContent,
        labels: [...document.querySelectorAll("label")].map((label) => label.textContent.trim()),
      };
    })()`,
  );
  assert.deepEqual(state, {
    document: "follow",
    documentText: "Follow base size (16 px)",
    labels: ["Document font size", "Load external images automatically"],
  });
  assert.equal(
    existsSync(TEXT_EDITOR_SETTINGS_FILE),
    false,
    "no settings file before the first change",
  );
  await clickInFrame(page, 'document.querySelector("input[type=checkbox]")');
  await untilTextEditorSettings(
    { ...TEXT_EDITOR_DEFAULTS, loadExternalImages: false },
    "external images disabled",
  );
  await clickInFrame(page, 'document.querySelector("input[type=checkbox]")');
  await untilTextEditorSettings(TEXT_EDITOR_DEFAULTS, "external images enabled");

  // 文档字号 20 只作用于 Mixed 与 Preview。Document size 20 applies to Mixed and Preview only.
  await chooseInSettings(page, DOCUMENT_SIZE_SELECT, "20");
  await untilTextEditorSettings(
    { ...TEXT_EDITOR_DEFAULTS, documentFontSize: 20 },
    "document size 20 in settings.json",
  );
  await backToTestProjectChat();
  let sizes = await openedViewSizes();
  assert.equal(sizes.mixed, "20px");
  assert.equal(sizes.preview, "20px");
  assert.equal(sizes.source, "14px");
  pass(
    "document size 20 is saved, Mixed and Preview opened afterwards use it, and Source keeps the Appearance size",
  );

  // Reset 与 Reset all。Reset and Reset all.
  page = await openTextEditorSettings();
  await clickInFrame(page, settingsButton("Reset document font size"));
  await untilTextEditorSettings(TEXT_EDITOR_DEFAULTS, "Reset document font size in settings.json");
  sizes = await openedViewSizes();
  assert.equal(sizes.mixed, "16px");
  assert.equal(sizes.preview, "16px");
  page = await openTextEditorSettings();
  await chooseInSettings(page, DOCUMENT_SIZE_SELECT, "24");
  await untilTextEditorSettings(
    { ...TEXT_EDITOR_DEFAULTS, documentFontSize: 24 },
    "document size 24 in settings.json",
  );
  await clickInFrame(page, settingsButton("Reset all"));
  await untilTextEditorSettings(TEXT_EDITOR_DEFAULTS, "Reset all in settings.json");
  pass("Reset document font size and Reset all return Mixed to 16px");

  // 设置文件不合法：Mixed 显示错误，设置页只有 Reset all 可用。An invalid settings file: Mixed shows the error and only Reset all works.
  await writeFile(TEXT_EDITOR_SETTINGS_FILE, "{ not json");
  await backToTestProjectChat();
  await openFileInTree("notes/typography.md");
  await selectViewer(MIXED_VIEWER);
  const mixed = await untilViewerFrame(EXTENSION_IDS.markdown, "markdown");
  await until(
    () =>
      evalFrame<boolean>(
        mixed,
        `document.body.textContent.includes("Markdown settings are invalid:") && document.body.textContent.includes("Open Markdown settings to reset them.")`,
      ),
    "the invalid settings error in Mixed",
  );
  assert.equal(
    await evalFrame<boolean>(mixed, `Boolean(document.querySelector(".ProseMirror"))`),
    false,
  );
  page = await openTextEditorSettings();
  await until(
    () =>
      evalFrame<boolean>(
        page,
        `document.body.textContent.includes("Markdown settings are invalid:") && document.body.textContent.includes("Use Reset all to restore the defaults.")`,
      ),
    "the invalid settings error on the settings page",
  );
  assert.deepEqual(
    await evalFrame<string[]>(
      page,
      `[...document.querySelectorAll("select, button")].filter((element) => !element.disabled).map((element) => element.textContent.trim())`,
    ),
    ["Reset all"],
  );
  await clickInFrame(page, settingsButton("Reset all"));
  await untilTextEditorSettings(TEXT_EDITOR_DEFAULTS, "Reset all after the invalid file");
  await until(
    () =>
      evalFrame<boolean>(
        page,
        `!document.body.textContent.includes("Markdown settings are invalid:") &&!document.getElementById(${JSON.stringify(DOCUMENT_SIZE_SELECT)}).disabled`,
      ),
    "the settings page to recover",
  );
  sizes = await openedViewSizes();
  assert.equal(sizes.mixed, "16px");
  pass(
    "an invalid settings file shows the error in Mixed and leaves only Reset all on the settings page, which restores the defaults",
  );

  // 保存文档字号 20 与 Appearance {18, 15}，供重新启动后检查；文档字号与基础字号 18 不同。Saves document size 20 and
  // Appearance {18, 15} for the check after the restart; the document size differs from the base size 18.
  page = await openTextEditorSettings();
  await chooseInSettings(page, DOCUMENT_SIZE_SELECT, "20");
  await untilTextEditorSettings(
    { ...TEXT_EDITOR_DEFAULTS, documentFontSize: 20 },
    "document size 20 in settings.json",
  );
  await saveAppearance(
    { ...DEFAULT_APPEARANCE, baseFontSize: 18 },
    chooseSize("appearance-base-font-size", "18"),
  );
  await saveAppearance(
    { baseFontSize: 18, chatFontSize: 15 },
    chooseSize("appearance-chat-font-size", "15"),
  );
  assert.equal(await chatParagraphSize(), "15px");
  pass("document size 20 and Appearance {18, 15} stay saved for the restart check");
}

/**
 * Mixed 的编码与 Save 在宿主文件标题栏的 More 菜单中（文件标题栏条目设计第 3.1 节）："Reload view" 之后是显示编码名称的
 * 子菜单与 Save；Reopen with Encoding 按选择的编码重新读取，Save 在有未保存修改时可用并写入文件；Mixed 页面没有顶部条。
 * 结束时文件内容与编码都与开始时相同。
 * Mixed's encoding and Save are in the More menu of the host's file header (file header items design, section 3.1):
 * after "Reload view" come a submenu named after the encoding and Save; Reopen with Encoding reads the file again in
 * the chosen encoding, and Save is available with unsaved changes and writes the file; the Mixed page has no top bar.
 * The file content and encoding end as they began.
 */
async function mixedEncodingInfo(): Promise<void> {
  const path = projectPath("notes/edit.md");
  const original = await readFile(path, "utf8");
  const mixed = await mixedShowing(
    `Boolean(${mixedBlock("Source line.", "p")})`,
    "edit.md in Mixed",
  );
  assert.equal(
    await evalFrame<boolean>(mixed, `Boolean(document.querySelector(".edit-viewer > header"))`),
    false,
  );
  // 第二层子菜单在第一层之后打开，取最后一个打开的子菜单。The second submenu opens after the first; take the last open one.
  const lastSubmenu = `[...document.querySelectorAll('[data-slot="dropdown-menu-sub-content"][data-state="open"]')].at(-1)`;
  const menuEntries = `[...${OPEN_MENU}.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent + (item.getAttribute("aria-disabled") === "true" ? " (disabled)" : ""))`;
  /** 打开 More 菜单，等到前三项为 Reload view、编码与 Save。Opens More and waits for Reload view, the encoding and Save. */
  const expectEntries = async (label: string, save: string) => {
    await openMenuAndWait(MORE_BUTTON);
    await untilHost(
      `JSON.stringify(${menuEntries}.slice(0, 3)) === ${JSON.stringify(JSON.stringify(["Reload view", label, save]))}`,
      `Reload view, the ${label} encoding and ${save} in the More menu`,
    );
  };
  const reopenWith = async (current: string, encoding: string, label: string) => {
    await clickText(current, OPEN_MENU);
    await clickText("Reopen with Encoding", lastSubmenu);
    await clickText(encoding, lastSubmenu);
    await untilHost(`!${OPEN_MENU}`, "the More menu to close");
    await expectEntries(label, "Save (disabled)");
  };
  const closeMenu = async () => {
    await pressEscape();
    await untilHost(`!${OPEN_MENU}`, "the More menu to close");
  };

  await expectEntries("UTF-8", "Save (disabled)");
  await reopenWith("UTF-8", "Chinese Simplified (GB18030)", "GB18030");
  await reopenWith("GB18030", "Unicode (UTF-8)", "UTF-8");
  await closeMenu();
  await mixedShowing(`Boolean(${mixedBlock("Source line.", "p")})`, "edit.md read as UTF-8 again");
  pass(
    "Mixed shows its encoding as a submenu of the host's More menu, whose Reopen with Encoding reads the file in the chosen encoding",
  );

  // 输入后 Save 可用，选择它写入文件；撤销输入再保存，文件回到原样。Typing makes Save available and choosing it writes
  // the file; undoing the typing and saving again restores the file.
  await placeCaret(mixed, mixedBlock("Source line.", "p"));
  await typeIn(mixed, "!");
  await untilHost(unsavedIn(MIXED_VIEWER), "the unsaved marker after typing");
  await expectEntries("UTF-8", "Save");
  await clickText("Save", OPEN_MENU);
  await untilFileText(
    path,
    original.replace("Source line.", "Source line.!"),
    "edit.md saved from More",
  );
  await untilHost(`!${unsavedIn(MIXED_VIEWER)}`, "the unsaved marker to clear");
  await until(
    () => evalFrame<boolean>(mixed, `document.hasFocus() && document.activeElement === ${EDITOR}`),
    "the More menu to return focus to Mixed after saving",
  );
  await pressKey(mixed, "z", [MOD]);
  await untilHost(unsavedIn(MIXED_VIEWER), "the unsaved marker after undoing");
  await chooseFileHeaderEntry("Save");
  await untilFileText(path, original, "edit.md restored");
  await expectEntries("UTF-8", "Save (disabled)");
  await closeMenu();
  pass("Save in the More menu is available with unsaved changes and writes the Mixed document");
}

async function mixedInteractions(): Promise<void> {
  const mixed = await mixedShowing(
    `Boolean(${mixedBlock("Source line.", "p")})`,
    "edit.md in Mixed",
  );
  const codeBlock = mixedBlock("const x = 1;", "div.code-block");

  // 代码块的 Copy 在没有剪贴板权限时通过 execCommand("copy") 复制。Copy works through execCommand("copy") without a
  // clipboard permission.
  await clipboard.writeText("");
  await clickInFrame(mixed, `${codeBlock}.querySelector(".code-block-copy")`);
  await until(async () => (await clipboard.readText()) === "const x = 1;", "the copied code");
  pass("the code block Copy button puts the code on the clipboard");

  // 语言选择框在 pointerdown 时得到全部选项，早于原生列表打开（原生列表在 mousedown 的默认行为中打开）。
  // The language select gets every option on pointerdown, before the native list opens on mousedown's default action.
  const options = await evalFrame<{ before: number; after: number; value: string }>(
    mixed,
    `(() => {
      const select = ${codeBlock}.querySelector("select.code-block-language");
      const before = select.options.length;
      select.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
      return { before, after: select.options.length, value: select.value };
    })()`,
  );
  assert.equal(options.before, 2);
  assert.ok(options.after > 20, `the select lists every language: ${options.after}`);
  assert.equal(options.value, "typescript");
  pass("the code block language select gets its options on pointerdown");

  // Mod+点击链接只调用 ui.openExternal 或 workspace.openFile，不打开其他窗口。Mod+click on a link only calls
  // ui.openExternal or workspace.openFile and opens no other window.
  const windows = BrowserWindow.getAllWindows().length;
  const openedWindows: number[] = [];
  const recordWindow = (_event: Electron.Event, window: BrowserWindow) => {
    openedWindows.push(window.id);
  };
  const mixedUrl = mixed.page.url;
  const link = (text: string) =>
    `[...document.querySelectorAll(".ProseMirror a")].find((element) => element.textContent === ${JSON.stringify(text)})`;
  app.on("browser-window-created", recordWindow);
  try {
    await clickInFrame(mixed, link("example"), [MOD]);
    const confirmation = await expectConfirmation(
      "open-link",
      ["https://example.com/related", "Markdown"],
      "the Open link confirmation from Mixed",
    );
    const confirmationId = confirmation.id;
    await answerConfirmation("Cancel");
    await clickInFrame(mixed, link("readme"), [MOD]);
    await untilHost(shownFileIs("readme.md"), "readme.md opened from the Mixed link");
    assert.equal(BrowserWindow.getAllWindows().length, windows);
    assert.deepEqual(openedWindows, [confirmationId]);
    assert.equal(mixed.page.url, mixedUrl);
  } finally {
    app.off("browser-window-created", recordWindow);
  }
  pass(
    "Mod+click on links asks before opening the browser or opens the project file, and opens no extra window",
  );

  await openFileInTree("notes/edit.md");
  await untilHost(selectedViewerIs(MIXED_VIEWER), "the Mixed tab");
  await mixedShowing(`Boolean(${mixedBlock("Related:", "p")})`, "edit.md in Mixed again");

  // 格式工具条中的 Turn into 弹出菜单获得焦点时工具条保持显示。The formatting toolbar stays while its Turn into popup
  // has focus.
  await selectTextIn(mixed, mixedBlock("Related:", "p"), "Related");
  const toolbar = `document.querySelector(".formatting-menu")`;
  const toolbarButton = (label: string) =>
    `${toolbar}?.querySelector('button[aria-label=${JSON.stringify(label)}]')`;
  await clickInFrame(mixed, toolbarButton("Turn into"));
  const popupItem = (text: string) =>
    `[...(${toolbar}?.querySelectorAll('[role="menuitem"]') ?? [])].find((item) => item.textContent === ${JSON.stringify(text)})`;
  await until(
    async () => (await centerOf(mixed, popupItem("Heading 3")))?.hit,
    "the Turn into menu",
  );
  assert.equal((await centerOf(mixed, toolbarButton("Bold")))?.hit, true);
  await clickInFrame(mixed, popupItem("Heading 3"));
  await until(
    () => evalFrame<boolean>(mixed, `Boolean(${mixedBlock("Related:", "h3")})`),
    "the paragraph to become Heading 3",
  );
  await untilHost(unsavedIn(MIXED_VIEWER), "the unsaved marker after Turn into");
  pass(
    "the formatting toolbar keeps focus with its Turn into popup and turns the block into Heading 3",
  );

  // 拖动手柄移动块与列表项。The drag handle moves blocks and list items.
  const order = (selector: string) =>
    evalFrame<string[]>(
      mixed,
      `[...document.querySelectorAll(${JSON.stringify(selector)})].map((element) => element.textContent)`,
    );
  const blockHandle = await dragBlock(
    mixed,
    mixedBlock("Setext heading", "h1"),
    mixedBlock("First paragraph", "p"),
  );
  await until(async () => {
    const blocks = await order(".ProseMirror > *");
    const moved = blocks.findIndex((text) => text === "Setext heading");
    return moved >= 0 && blocks[moved + 1]?.startsWith("First paragraph");
  }, "the heading to move above the first paragraph");
  const items = `.ProseMirror > ul > li`;
  const starItem = (text: string) =>
    `[...document.querySelectorAll(${JSON.stringify(items)})].find((item) => item.textContent === ${JSON.stringify(text)})`;
  const itemHandle = await dragBlock(mixed, starItem("star item two"), starItem("star item one"));
  await until(async () => {
    const listed = await order(items);
    return (
      listed.indexOf("star item two") >= 0 &&
      listed.indexOf("star item two") < listed.indexOf("star item one")
    );
  }, "the list item to move up");
  // 列表项的手柄与顶层块的手柄在同一列，不随列表缩进移动。A list item's handle shares the top-level blocks' column.
  assert.ok(
    Math.abs(itemHandle.x - blockHandle.x) <= 1,
    `the list item's handle (x ${itemHandle.x}) is in the top-level column (x ${blockHandle.x})`,
  );
  pass("the drag handle moves a block and a list item, in one column left of the content");

  // `/` 菜单的 Image：地址输入框打开期间在它前面输入文字，确认后图片仍插入在输入 `/` 的 paragraph 中。
  // The `/` menu's Image: text typed before the place while the address input is open still leaves the image in the
  // paragraph where `/` was typed.
  await placeCaret(mixed, mixedBlock("Source line.", "p"));
  await pressKey(mixed, "Enter");
  const lastBlock = `${EDITOR}.lastElementChild`;
  await until(
    () =>
      evalFrame<boolean>(
        mixed,
        `${lastBlock}.tagName === "P" && ${lastBlock}.textContent === "" && ${lastBlock}.previousElementSibling.textContent === "Source line."`,
      ),
    "an empty paragraph after Source line.",
  );
  await typeIn(mixed, "/");
  await clickInFrame(
    mixed,
    `[...document.querySelectorAll('.slash-menu [role="option"]')].find((option) => option.textContent === "Image")`,
  );
  const addressInput = `document.querySelector('.image-insert input[aria-label="Image address"]')`;
  await until(
    () => evalFrame<boolean>(mixed, `document.activeElement === ${addressInput}`),
    "the image address input",
  );
  await placeCaret(mixed, mixedBlock("Source line.", "p"));
  await typeIn(mixed, " Typed before the image.");
  await until(
    () =>
      evalFrame<boolean>(
        mixed,
        `Boolean(${mixedBlock("Source line. Typed before the image.", "p")})`,
      ),
    "the text typed before the image",
  );
  await evalFrame(mixed, `${addressInput}.focus(); true`);
  await typeIn(mixed, "https://example.com/later.png");
  await pressKey(mixed, "Enter");
  const laterImage = `document.querySelector('.ProseMirror .edit-image .media-embed')`;
  await until(
    () => evalFrame<boolean>(mixed, `!${addressInput} && Boolean(${laterImage})`),
    "the inserted image",
  );
  assert.deepEqual(
    await evalFrame(
      mixed,
      `(() => {
        const block = ${laterImage}.closest(".ProseMirror > *");
        return { last: block === ${lastBlock}, tag: block.tagName, before: block.previousElementSibling.textContent };
      })()`,
    ),
    { last: true, tag: "P", before: "Source line. Typed before the image." },
  );
  pass(
    "the / menu's image address input follows text typed before it and inserts where / was typed",
  );

  // More 菜单的 "Reload view" 在有未保存修改时先确认。"Reload view" in the More menu asks first when there are unsaved
  // changes.
  await chooseFileHeaderEntry("Reload view");
  await expectConfirmation(
    "discard-unsaved",
    ["Discard unsaved changes?", "edit.md"],
    "the discard confirmation for Reload view",
  );
  await answerConfirmation("Cancel");
  assert.equal((await untilViewerFrame(EXTENSION_IDS.markdown, "markdown")).frameId, mixed.frameId);
  assert.equal(await evalFrame<boolean>(mixed, `Boolean(${mixedBlock("Related:", "h3")})`), true);
  assert.equal(await evalHost<boolean>(unsavedIn(MIXED_VIEWER)), true);
  await chooseFileHeaderEntry("Reload view");
  await answerConfirmation("Discard");
  await until(() => !runtime().registry.get(mixed.frameId), "the old Mixed frame to close");
  const reloaded = await untilViewerFrame(EXTENSION_IDS.markdown, "markdown");
  await until(
    async () =>
      (await evalHost<boolean>(savedIn(MIXED_VIEWER))) &&
      (await evalFrame<boolean>(
        reloaded,
        `Boolean(${mixedBlock("Related:", "p")}) && !${mixedBlock("Related:", "h3")}`,
      )),
    "the file content after Reload view",
  );
  assert.equal(await evalHost<boolean>(unsavedIn(MIXED_VIEWER)), false);
  pass(
    "Reload view asks before discarding Mixed changes: Cancel keeps them, Discard reloads the viewer",
  );
}

/**
 * Source 的编辑（设计文档第 5 节）：Format 与 Save、高亮与 worker、JSON 校验、换行与 BOM、编码、无法编码的字符、二进制与
 * 未识别编码的面板。
 * Editing in Source (design section 5): Format and Save, highlighting and workers, JSON validation, line breaks and
 * BOM, encodings, unencodable characters, and the binary and undetected-encoding panels.
 */
async function sourceEditing(): Promise<void> {
  // 1：More 菜单中的 Format 用 Prettier 格式化，Save 写入后磁盘内容与格式化结果相同。Format in the More menu formats with
  // Prettier and Save writes the formatted text.
  const appPath = projectPath("src/app.ts");
  const appTab = await openFileInTree("src/app.ts");
  await sourceShowing(sourceIncludes("function   add"), "app.ts in Source");
  // 代码文件只有 Source，标题行没有切换按钮。A code file has only Source, without the switch in the title row.
  assert.deepEqual(await evalHost<string[]>(FILE_VIEWER_TABS), []);
  // Prettier 注册完成后 Format 才可用。Format becomes available once Prettier is registered.
  const formatAvailable = `[...${OPEN_MENU}.querySelectorAll('[role="menuitem"]')].some((item) => item.textContent === "Format" && item.getAttribute("aria-disabled") !== "true")`;
  await until(
    async () => {
      await openMenuAndWait(MORE_BUTTON);
      if (await evalHost<boolean>(formatAvailable)) return true;
      await pressEscape();
      await untilHost(`!${OPEN_MENU}`, "the More menu to close");
      return false;
    },
    "Format to become available in the More menu",
    20_000,
  );
  await clickText("Format", OPEN_MENU);
  const formatted =
    "function add(a: number, b: number) {\n    return a + b;\n}\nconst total = add(1, 2);\n";
  await untilHost(
    `(${SOURCE_TEXT}) === ${JSON.stringify(formatted)}`,
    "the Prettier output",
    20_000,
  );
  await untilHost(SOURCE_UNSAVED, "the unsaved status after formatting");
  await chooseFileHeaderEntry("Save");
  await untilHost(saveStatusIs("saved"), "the saved status");
  await untilFileText(appPath, formatted, "the formatted app.ts on disk");
  pass(
    "Format in the More menu formats TypeScript with Prettier and Save there writes the formatted text",
  );

  // 语法高亮、worker 与 codicon 字体在宿主页面中加载，Monaco 没有退回主线程。Highlighting, workers and the codicon font
  // load in the host page, and Monaco did not fall back to the main thread.
  const assets = `(() => ({
    tokens: new Set([...document.querySelectorAll('${SOURCE_AREA} .view-line span span')].map((span) => span.className)).size,
    codicon: [...document.fonts].some((font) => font.family.replaceAll('"', "") === "codicon" && font.status === "loaded"),
  }))()`;
  await until(
    async () => {
      const loaded = await evalHost<{ tokens: number; codicon: boolean }>(assets);
      return loaded.tokens >= 4 && loaded.codicon;
    },
    "highlighting and the codicon font",
    20_000,
    async () => JSON.stringify(await evalHost(assets)),
  );
  // webpack 用 chunk 编号命名 worker 文件；editor worker 先运行，JSON worker 在打开 JSON 文件后运行。webpack names worker
  // files by chunk id; the editor worker runs first and the JSON worker once a JSON file is open.
  const rendererWorkers = async () =>
    (await workerUrls(host())).filter((url) =>
      /^agw:\/\/app\/_next\/static\/chunks\/[^/]+\.js$/u.test(url),
    );
  await until(
    async () => (await rendererWorkers()).length >= 1,
    "the editor worker",
    20_000,
    async () => JSON.stringify(await workerUrls(host())),
  );
  assert.deepEqual(
    consoleMessages.filter((entry) => entry.message.includes("Could not create web worker")),
    [],
  );
  pass("Source highlights with Monaco's workers and codicon font in the host page");

  await focusHostWindow();
  await focusSourceEditor();
  const appCursorAtEnd = `${SOURCE_STATUS}.startsWith("Ln 5, Col 1")`;
  moveSourceCursor("end");
  await until(
    () => evalHost<boolean>(appCursorAtEnd),
    "the TypeScript cursor at the end of the file",
    20_000,
    () => evalHost<string>(SOURCE_STATUS),
  );

  // 2：带注释的 JSON 没有错误标记；无效内容出现标记，说明 JSON 语言服务在运行。Commented JSON has no error marks; an
  // invalid edit gets one, so the JSON language service runs.
  await openFileInTree("config.json");
  await sourceShowing(sourceIncludes('"port": 8080'), "config.json in Source");
  await delay(2000);
  const squiggles = `document.querySelectorAll('${SOURCE_AREA} [class*="squiggly-"]').length`;
  assert.equal(await evalHost<number>(squiggles), 0);
  await focusHostWindow();
  await focusSourceEditor();
  moveSourceCursor("start");
  await untilHost(
    `document.hasFocus() && ${SOURCE_FOCUSED} && ${SOURCE_STATUS}.startsWith("Ln 1, Col 1")`,
    "the cursor at the start of the JSON editor",
  );
  await typeInSource("x");
  await until(
    () => evalHost<boolean>(`(${SOURCE_TEXT}).startsWith("x{") && ${SOURCE_UNSAVED}`),
    "the invalid edit in the active JSON tab",
    20_000,
    () =>
      evalHost<string>(`JSON.stringify({
        text: (${SOURCE_TEXT}).slice(0, 120),
        status: ${SOURCE_STATUS},
        focused: document.hasFocus() && ${SOURCE_FOCUSED}
      })`),
  );
  await untilHost(`${squiggles} > 0`, "an error mark for invalid JSON");
  pressHostKey("z", [MOD]);
  await untilHost(`${squiggles} === 0`, "the mark to go away");
  await untilHost(saveStatusIs("saved"), "undo to clear the unsaved status");
  assert.ok((await rendererWorkers()).length >= 2, JSON.stringify(await workerUrls(host())));
  assert.deepEqual(
    consoleMessages.filter((entry) => entry.message.includes("Could not create web worker")),
    [],
  );
  pass("JSON with comments shows no error marks while the JSON worker validates edits");
  await activateWorkspaceTab(appTab, "agw.file");
  await sourceShowing(
    `(${SOURCE_TEXT}) === ${JSON.stringify(formatted)} && ${appCursorAtEnd}`,
    "unchanged TypeScript text and cursor after switching back",
  );
  pass("editing JSON leaves the previous Source tab's text and cursor intact");

  // 3：CRLF 与 UTF-8 BOM 按原样写回。CRLF and the UTF-8 BOM are written back.
  await openFileInTree("crlf.txt");
  await sourceShowing(sourceIncludes("first line"), "crlf.txt in Source");
  const crlfStatus = await evalHost<string>(SOURCE_STATUS);
  assert.ok(crlfStatus.includes("CRLF") && crlfStatus.includes("UTF-8 with BOM"), crlfStatus);
  moveSourceCursor("end");
  await typeInSource("third line");
  saveInSource();
  await untilFileBytes(
    projectPath("crlf.txt"),
    Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("first line\r\nsecond line\r\nthird line"),
    ]),
    "crlf.txt with its BOM and CRLF",
  );
  pass("crlf.txt shows CRLF and UTF-8 with BOM and keeps both when saved");

  // 4：UTF-16LE 与 GB18030 按原编码写回；GBK 不能编码的字符报错，按 UTF-8 保存成功。UTF-16LE and GB18030 are written
  // back in their encodings; a character GBK cannot encode fails, and saving as UTF-8 succeeds.
  await openFileInTree("utf16.txt");
  await sourceShowing(sourceIncludes("UTF-16 text: héllo wörld"), "utf16.txt in Source");
  assert.ok((await evalHost<string>(SOURCE_STATUS)).includes("UTF-16LE with BOM"));
  moveSourceCursor("end");
  await typeInSource("third ✓");
  saveInSource();
  await untilFileBytes(
    projectPath("utf16.txt"),
    Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from("UTF-16 text: héllo wörld\nsecond line\nthird ✓", "utf16le"),
    ]),
    "utf16.txt in UTF-16LE with BOM",
  );
  const gbkPath = projectPath("gbk.txt");
  const chinese = iconv.decode(await readFile(gbkPath), "gb18030");
  await openFileInTree("gbk.txt");
  await sourceShowing(sourceIncludes(chinese.split("\n")[0]), "gbk.txt in Source");
  assert.ok((await evalHost<string>(SOURCE_STATUS)).includes("GB18030"));
  moveSourceCursor("end");
  await typeInSource("第三行");
  saveInSource();
  await untilFileBytes(gbkPath, iconv.encode(`${chinese}第三行`, "gb18030"), "gbk.txt in GB18030");
  pass("UTF-16LE and GB18030 files show their encodings and are saved in them");

  await untilHost(`${SOURCE_ENCODING_BUTTON}?.textContent === "GB18030"`, "the GB18030 button");
  await clickHostElement(SOURCE_ENCODING_BUTTON);
  await clickHostElement(sourceMenuItem("Reopen with Encoding…"));
  await clickHost(`${SOURCE_AREA} [data-code-view-status-bar] [data-encoding="gbk"]`);
  await untilHost(`${SOURCE_ENCODING_BUTTON}?.textContent === "GBK"`, "gbk.txt reopened as GBK");
  await focusSourceEditor();
  moveSourceCursor("end");
  await typeInSource("😀");
  await untilHost(SOURCE_UNSAVED, "the unsaved status for the emoji");
  saveInSource();
  await untilHost(
    `[...document.querySelectorAll('[data-sonner-toast]')].some((toast) => toast.textContent.includes("cannot be encoded as gbk"))`,
    "the unencodable error",
  );
  await closeToasts();
  assert.equal(await evalHost<boolean>(SOURCE_UNSAVED), true);
  await untilFileBytes(gbkPath, iconv.encode(`${chinese}第三行`, "gb18030"), "gbk.txt unchanged");
  await clickHostElement(SOURCE_ENCODING_BUTTON);
  await clickHostElement(sourceMenuItem("Save with Encoding…"));
  await clickHost(
    `${SOURCE_AREA} [data-code-view-status-bar] [data-encoding="utf-8"][data-bom="false"]`,
  );
  await untilHost(saveStatusIs("saved"), "the saved status after saving as UTF-8");
  await untilFileBytes(gbkPath, Buffer.from(`${chinese}第三行😀`, "utf8"), "gbk.txt in UTF-8");
  assert.equal(await evalHost<string>(`${SOURCE_ENCODING_BUTTON}?.textContent`), "UTF-8");
  pass(
    "a character GBK cannot encode fails to save and keeps the unsaved status, and Save with Encoding UTF-8 succeeds",
  );

  // 5：二进制文件与不能识别编码的文件。A binary file and a file whose encoding is not detected.
  await openFileInTree("data.bin");
  await untilHost(
    `${SOURCE_ERROR}.includes("This file is binary, so it can't be edited as text.")`,
    "the binary panel",
  );
  await openFileInTree("unknown.txt");
  await untilHost(
    `${SOURCE_ERROR}.includes("The encoding of this file couldn't be detected.")`,
    "the unknown encoding panel",
  );
  await clickHostElement(
    `[...document.querySelectorAll('${SOURCE_AREA} [data-source-error] button')].find((button) => button.textContent === "Reopen with Encoding…")`,
  );
  await clickHost(`${SOURCE_AREA} [data-source-error] [data-encoding="windows-1252"]`);
  await sourceShowing(sourceIncludes("Café au lait"), "unknown.txt read as windows-1252");
  assert.ok((await evalHost<string>(SOURCE_STATUS)).includes("WINDOWS-1252"));
  pass(
    "binary and undetected files show their panels, and Reopen with windows-1252 shows the text",
  );

  // Markdown extension 的页面没有 CSP 报错，Extensions 页面没有被拦截的请求。No CSP errors in the Markdown extension's
  // pages and no blocked requests on the Extensions page.
  const cspErrors = consoleMessages.filter(
    (message) =>
      message.url.startsWith(`agw-extension://${EXTENSION_IDS.markdown}/`) &&
      /Content Security Policy/iu.test(message.message),
  );
  assert.deepEqual(cspErrors, []);
  await goToExtensions();
  await clickText(
    "Details",
    `document.querySelector('[data-extension-id="${EXTENSION_IDS.markdown}"]')`,
  );
  await untilHost(
    `Boolean(document.querySelector('[data-extension-id="${EXTENSION_IDS.markdown}"] [data-slot="collapsible-content"][data-state="open"]'))`,
    "the Markdown extension details",
  );
  assert.equal(
    await evalHost<string | null>(
      `document.querySelector('[data-extension-id="${EXTENSION_IDS.markdown}"] [data-testid="blocked-requests"]')?.textContent ?? null`,
    ),
    null,
  );
  await goToChat();
  pass(
    "the Markdown extension's pages have no CSP errors and the Extensions page shows no blocked requests",
  );
}

/**
 * Source 的冲突与刷新（设计文档 5.4、5.5 节）：冲突消息框以 "Agw Desktop" 为标题；没有未保存修改时再次显示会重新读取，
 * 有未保存修改时保留修改、不读取；切换文件前确认放弃 Source 的修改。
 * Source's conflicts and refreshes (design sections 5.4 and 5.5): the conflict message box is titled "Agw Desktop";
 * showing it again reads the file without unsaved changes and keeps them without reading otherwise; switching files
 * first confirms discarding Source's changes.
 */
async function conflictsAndRefresh(): Promise<void> {
  const appPath = projectPath("src/app.ts");
  const saved = await readFile(appPath, "utf8");
  await openFileInTree("src/app.ts");
  await sourceShowing(`(${SOURCE_TEXT}) === ${JSON.stringify(saved)}`, "app.ts in Source");

  // 1-3：磁盘被修改后保存显示冲突对话框，Cancel 保留修改。Saving after the disk changed shows the conflict dialog;
  // Cancel keeps the changes.
  moveSourceCursor("end");
  await typeInSource("// editor change");
  await untilHost(SOURCE_UNSAVED, "the unsaved status");
  const changedOnDisk = `${saved}// changed on disk\n`;
  await writeFile(appPath, changedOnDisk);
  saveInSource();
  await expectConflictDialog("Agw Desktop", "app.ts", null);
  await answerConfirmation("Cancel");
  assert.equal(await readFile(appPath, "utf8"), changedOnDisk);
  await untilHost(saveStatusIs("changed-on-disk"), "the external version warning after Cancel");
  assert.equal(await evalHost<string>(SOURCE_TEXT), `${saved}// editor change`);
  pass(
    "saving a file changed on disk shows the Agw Desktop conflict in the confirmation window, and Cancel keeps the changes",
  );

  // 4：Overwrite 写入编辑器内容。Overwrite writes the editor content.
  await untilHost(SOURCE_FOCUSED, "Source to keep focus");
  saveInSource();
  await expectConflictDialog("Agw Desktop", "app.ts", null);
  await answerConfirmation("Overwrite");
  await untilHost(saveStatusIs("saved"), "the saved status");
  const overwritten = `${saved}// editor change`;
  await untilFileText(appPath, overwritten, "the overwritten app.ts");
  pass("Overwrite writes the editor content and clears the unsaved status");

  // 5：Reload 显示磁盘上的内容。Reload shows the content on disk.
  moveSourceCursor("end");
  await typeInSource("\n// discarded");
  await untilHost(SOURCE_UNSAVED, "the unsaved status");
  const reloadedText = `${overwritten}\n// reloaded from disk\n`;
  await writeFile(appPath, reloadedText);
  saveInSource();
  await expectConflictDialog("Agw Desktop", "app.ts", null);
  await answerConfirmation("Reload");
  await untilHost(saveStatusIs("saved"), "the saved status");
  await untilHost(`(${SOURCE_TEXT}) === ${JSON.stringify(reloadedText)}`, "the reloaded content");
  assert.equal(await readFile(appPath, "utf8"), reloadedText);
  pass("Reload shows the content on disk and clears the unsaved status");

  // 6：没有修改时切到 Chat 再回到文件视图，Source 显示磁盘上的新内容。Without changes, Chat and back to the File view
  // shows the new disk content in Source.
  const appTab = await selectedWorkspaceTab("agw.file", workspaceTabWithTitle("app.ts"));
  await showChatTab();
  const refreshed = `${reloadedText}// refreshed\n`;
  await writeFile(appPath, refreshed);
  await activateWorkspaceTab(appTab, "agw.file");
  await untilHost(
    `${saveStatusIs("saved")} && (${SOURCE_TEXT}) === ${JSON.stringify(refreshed)}`,
    "the refreshed content",
  );
  pass("showing unchanged Source again reads the new content from disk");

  // 7：校验外部版本时保留编辑内容。Checking the external version preserves the draft.
  await untilHost(SOURCE_FOCUSED, "the focused Source editor");
  moveSourceCursor("end");
  await typeInSource("// kept");
  await untilHost(SOURCE_UNSAVED, "the unsaved status");
  await showChatTab();
  const changedAgain = `${refreshed}// changed again\n`;
  await writeFile(appPath, changedAgain);
  await activateWorkspaceTab(appTab, "agw.file");
  await untilHost(SOURCE_FOCUSED, "Source shown again");
  await untilHost(saveStatusIs("changed-on-disk"), "the changed file warning");
  assert.equal(await evalHost<string>(SOURCE_TEXT), `${refreshed}// kept`);
  pass("returning to Source preserves the draft and warns about the external change");

  const configTab = await openFileInTree("config.json");
  assert.equal(noConfirmation(), true);
  await activateWorkspaceTab(appTab, "agw.file");
  await closeWorkspaceTab(appTab);
  await expectConfirmation(
    "discard-unsaved",
    ["Discard unsaved changes?", "app.ts", "· Source"],
    "the discard confirmation before closing the Source tab",
  );
  await answerConfirmation("Cancel");
  assert.equal(await evalHost<boolean>(shownFileIs("app.ts")), true);
  assert.equal(await evalHost<boolean>(saveStatusIs("changed-on-disk")), true);
  await closeWorkspaceTab(appTab);
  await expectConfirmation(
    "discard-unsaved",
    ["app.ts", "· Source"],
    "the discard confirmation before closing the Source tab",
  );
  await answerConfirmation("Discard");
  await untilHost(`!document.querySelector('${workspaceTab(appTab)}')`, "app.ts to close");
  await selectedWorkspaceTab("agw.file", `document.querySelector('${workspaceTab(configTab)}')`);
  await untilHost(shownFileIs("config.json"), "config.json in the File view");
  await sourceShowing(sourceIncludes('"port": 8080'), "config.json in Source");
  assert.equal(await readFile(appPath, "utf8"), changedAgain);
  pass(
    "switching files keeps unsaved Source changes and closing the edited tab offers Cancel and Discard",
  );
}

async function largeSourceDecorations() {
  const large = await openFileInTree("large-source.ts", true);
  await sourceShowing(sourceIncludes("https://example.com/文档"), "the large TypeScript file");
  const small = await openFileInTree("config.json", true);
  await sourceShowing(sourceIncludes('"port": 8080'), "the small JSON file");
  await activateWorkspaceTab(large, "agw.file");
  await untilHost(SOURCE_FOCUSED, "the large Source editor to regain focus");
  await typeInSource("// edit");
  await untilHost(SOURCE_UNSAVED, "typing while Source decorations are pending");
  await untilHost(
    `[".detected-link", ".colorpicker-color-decoration", "[class*='bracket-highlighting-']"]
      .every(selector => document.querySelector('${SOURCE_AREA} .view-lines').querySelector(selector))`,
    "link, color and bracket decorations on the active large file",
  );
  // Monaco 将空格前后的输入作为两次撤销。Monaco separates undo groups at the space.
  pressHostKey("z", [MOD]);
  await untilHost(
    `${SOURCE_STATUS}.startsWith("Ln 1, Col 3") && ${SOURCE_UNSAVED}`,
    "undo the word",
  );
  pressHostKey("z", [MOD]);
  await untilHost(saveStatusIs("saved"), "undo after decorations are ready");
  await untilHost(
    `(${SOURCE_TEXT}).startsWith("// https://example.com/文档")`,
    "the original link",
  );
  await closeWorkspaceTab(large);
  await closeWorkspaceTab(small);
  pass("a large Source file restores decorations after switching tabs and preserves undo");
}

async function longTableNavigation() {
  const path = projectPath("long-tables.md");
  const original = await readFile(path, "utf8");
  const tab = await openFileInTree("long-tables.md");
  const mixed = await mixedShowing(
    `document.querySelectorAll(".ProseMirror table").length === 300`,
    "the long table document",
  );
  await placeCaret(mixed, mixedBlock("Section 0", "h1"));
  await pressKey(mixed, "f", [MOD]);
  await until(
    () => evalFrame<boolean>(mixed, findInputFocused("Find")),
    "Find in the table document",
  );
  await typeIn(mixed, "distant cell");
  await until(
    () => evalFrame<boolean>(mixed, currentMatchVisible(MIXED_CURRENT_MATCH, ".edit-scroll")),
    "the match in an offscreen cell",
    undefined,
    findDiagnostics(mixed, MIXED_CURRENT_MATCH),
  );
  await pressKey(mixed, "Escape");
  await clickInFrame(mixed, outlineItem("Section 110"));
  const heading = mixedBlock("Section 110", "h1");
  await until(
    () =>
      evalFrame<boolean>(
        mixed,
        `(() => {
      const target = ${heading};
      const top = target.getBoundingClientRect().top - document.querySelector(".edit-scroll").getBoundingClientRect().top;
      return target.contains(getSelection().anchorNode) && Math.abs(top - ${OUTLINE_JUMP_OFFSET}) <= 1;
    })()`,
      ),
    "the focused outline target after scrolling back through the tables",
  );
  const cell = `(${heading}).nextElementSibling.querySelector("td:last-child p")`;
  await placeCaret(mixed, cell);
  await typeIn(mixed, " edited");
  await untilHost(unsavedIn(MIXED_VIEWER), "the edited cell");
  await saveIn(mixed);
  await untilHost(savedIn(MIXED_VIEWER), "the saved cell");
  // 写回改动的表格时转义代码中的竖线，并在下一标题前加空行。
  // The writer escapes the pipe and separates the changed table from the next heading.
  const expected = original.replace("| `x|y` | 110 |\n", "| `x\\|y` | 110 edited |\n\n");
  await untilFileText(path, expected, "only the edited table on disk");
  await closeWorkspaceTab(tab);
  pass("Mixed finds an offscreen cell, follows a distant heading and saves only the edited table");
}

async function switchDuringComposition() {
  const tab = await openFileInTree("notes/plain.md");
  const paragraph = mixedBlock("First plain paragraph.", "p");
  const mixed = await mixedShowing(`Boolean(${paragraph})`, "a clean preview");
  await clickInFrame(mixed, paragraph);
  await placeCaret(mixed, paragraph);
  await evalFrame(
    mixed,
    `document.addEventListener("compositionstart", () => {
    window.__compositionStarted = true;
  }, { once: true }); true`,
  );
  await browserDebugger(mixed.contents).sendCommand("Input.imeSetComposition", {
    text: "中文",
    selectionStart: 2,
    selectionEnd: 2,
  });
  await until(
    () =>
      evalFrame<boolean>(
        mixed,
        `window.__compositionStarted && ${EDITOR}.textContent.includes("中文")`,
      ),
    "Chinese composition in Mixed",
  );
  const other = await openFileInTree("notes/edit.md");
  assert.notEqual(tab, other);
  await activateWorkspaceTab(tab, "agw.file");
  const restored = await untilViewerFrame(EXTENSION_IDS.markdown, "markdown");
  assert.equal(restored.frameId, mixed.frameId);
  await untilHost(unsavedIn(MIXED_VIEWER), "the unsaved IME draft");
  assert.equal(await evalFrame<boolean>(restored, `${EDITOR}.textContent.includes("中文")`), true);
  await closeWorkspaceTab(tab);
  await expectConfirmation("discard-unsaved", ["plain.md", "· Mixed"], "the composed draft");
  await answerConfirmation("Discard");
  await untilHost(`!document.querySelector('${workspaceTab(tab)}')`, "the IME draft to close");
  pass("switching previews during Chinese composition keeps the original draft and page");
}

async function concurrentEditors() {
  const id = await openFileInTree("concurrent.txt");
  await sourceShowing(sourceIncludes("original"), "the shared file");
  moveSourceCursor("end");
  await untilHost(`${SOURCE_STATUS}.startsWith("Ln 1, Col 9")`, "the first Desktop's end position");
  await typeInSource(" draft");
  await untilHost(SOURCE_UNSAVED, "the first Desktop's draft");
  const peer = spawn(process.execPath, [__filename, "--document-peer"], { stdio: "inherit" });
  const [exit] = await once(peer, "close");
  assert.equal(exit, 0);
  await readFile(join(__dirname, "documents-peer.complete"));
  app.focus({ steal: true });
  hooks.mainWindow()!.focus();
  await untilHost(saveStatusIs("changed-on-disk"), "a second Desktop's change");
  await focusSourceEditor();
  assert.equal(await evalHost<string>(SOURCE_TEXT), "original draft");
  saveInSource();
  await expectConflictDialog("Agw Desktop", "concurrent.txt", null);
  await answerConfirmation("Cancel");
  await untilFileText(projectPath("concurrent.txt"), "original peer", "the second Desktop's save");
  assert.equal(await evalHost<string>(SOURCE_TEXT), "original draft");
  await closeWorkspaceTab(id);
  await expectConfirmation("discard-unsaved", ["concurrent.txt", "· Source"], "the first draft");
  await answerConfirmation("Discard");
  await untilHost(`!document.querySelector('${workspaceTab(id)}')`, "the shared file to close");
  pass("two Desktop processes keep independent drafts and detect a concurrent save");
}

async function editDuringSave() {
  const path = projectPath("versions.txt");
  const id = await openFileInTree("versions.txt");
  await sourceShowing(sourceIncludes("original"), "the original file");
  moveSourceCursor("end");
  await untilHost(`${SOURCE_STATUS}.startsWith("Ln 1, Col 9")`, "the end of the original text");
  await typeInSource(" v10");
  await untilHost(SOURCE_UNSAVED, "version 10 before saving");
  const before = (await serviceState()).hub.files;
  saveInSource();
  await untilHost(saveStatusIs("saving"), "the in-flight save");
  await typeInSource(" v11");
  await untilHost(sourceIncludes("original v10 v11"), "version 11 in the editor");
  await untilFileText(path, "original v10", "only the submitted version on disk");
  await untilHost(SOURCE_UNSAVED, "version 11 remains unsaved after acknowledgement");
  assert.equal((await serviceState()).hub.files.writes, before.writes + 1);
  saveInSource();
  await untilHost(saveStatusIs("saved"), "the next save to use the confirmed baseline");
  await untilFileText(path, "original v10 v11", "the second snapshot");
  await typeInSource(" v12");
  await untilHost(SOURCE_UNSAVED, "the draft before deletion");
  await rm(path);
  await untilHost(saveStatusIs("changed-on-disk"), "the deletion warning");
  saveInSource();
  await expectConflictDialog("Agw Desktop", "versions.txt", null);
  await answerConfirmation("Overwrite");
  await untilHost(saveStatusIs("saved"), "the confirmed recreation");
  await untilFileText(path, "original v10 v11 v12", "the recreated file");
  await closeWorkspaceTab(id);
  pass(
    "200 ms RTT keeps later input unsaved, and a deleted file is recreated only after confirmation",
  );
}

/** 用 "Install from folder" 安装目录中的 extension。Installs the extension in a folder with "Install from folder". */
async function installFromFolder(directory: string, name: string): Promise<void> {
  await goToExtensions();
  await withPickedPath(directory, async () => {
    await chooseInstallSource("Install from folder");
    await expectConfirmation("install", [`Install ${name}?`], `the ${name} install approval`);
    await answerConfirmation("Install");
  });
}

async function todoEditorFixture(): Promise<void> {
  await installFromFolder(join(config.fixtures, EXTENSION_IDS.todoEditor), "Todo Editor");
  await untilHost(
    `Boolean(document.querySelector('[data-extension-id="${EXTENSION_IDS.todoEditor}"]'))`,
    "todo-editor in the list",
  );
  const dialogText = await enable(EXTENSION_IDS.todoEditor, "Todo Editor");
  assert.ok(dialogText.includes("fs.cloud.read") && dialogText.includes("fs.cloud.write"));
  await untilStatus(EXTENSION_IDS.todoEditor, "Active");
  pass(
    "the todo-editor fixture installs from a folder and activates with fs.cloud.read and fs.cloud.write",
  );

  // 1：*.todo 默认由 fixture 的编辑器打开。*.todo opens in the fixture's editor by default.
  const listPath = projectPath("list.todo");
  const TODO_VIEWER = `${EXTENSION_IDS.todoEditor}:editor`;
  await openFileInTree("list.todo");
  await untilHost(selectedViewerIs(TODO_VIEWER), "the todo-editor tab");
  assert.deepEqual(await evalHost<string[]>(FILE_VIEWER_TABS), [TODO_VIEWER, "source"]);
  const todo = await untilViewerFrame(EXTENSION_IDS.todoEditor, "editor");
  const area = `document.querySelector("#todo")`;
  await until(
    () =>
      evalFrame<boolean>(
        todo,
        `${area}.value === "- buy milk\\n- write tests\\n" && document.querySelector("#status").textContent === "clean"`,
      ),
    "list.todo in the fixture editor",
  );
  pass("list.todo opens in todo-editor by default, before Source, showing the file");

  // 2：输入出现 "●"，保存后消失并写入磁盘。Typing shows the marker; saving clears it and writes the file.
  const focusEnd = `(() => { const area = ${area}; area.focus(); area.setSelectionRange(area.value.length, area.value.length); return true; })()`;
  todo.view.webContents.focus();
  await evalFrame(todo, focusEnd);
  await typeIn(todo, "- ship it\n");
  await untilHost(unsavedIn(TODO_VIEWER), "the unsaved marker in todo-editor");
  await saveIn(todo);
  await untilHost(`!${unsavedIn(TODO_VIEWER)}`, "the unsaved marker to clear");
  await untilFileText(listPath, "- buy milk\n- write tests\n- ship it\n", "the saved list.todo");
  pass("typing in todo-editor shows the unsaved marker, and Cmd/Ctrl+S saves the file");

  // 3：冲突对话框的标题为 fixture 名称，Reload 显示磁盘内容。The conflict dialog is titled with the fixture name;
  // Reload shows the disk content.
  await writeFile(listPath, "- changed on disk\n");
  await evalFrame(todo, focusEnd);
  await typeIn(todo, "- more\n");
  await untilHost(unsavedIn(TODO_VIEWER), "the unsaved marker in todo-editor");
  await saveIn(todo);
  await expectConflictDialog("Todo Editor", "list.todo", todo);
  await answerConfirmation("Reload");
  await until(
    () => evalFrame<boolean>(todo, `${area}.value === "- changed on disk\\n"`),
    "the disk content in todo-editor",
  );
  await untilHost(`!${unsavedIn(TODO_VIEWER)}`, "the unsaved marker to clear");
  pass("todo-editor's conflict dialog is titled Todo Editor, and Reload shows the disk content");

  // 4：Outline 为 *.md 的可选查看器，排在 Markdown extension 的查看器之后（option 查看器按 extension id 排序），列出标题。
  // Outline is an option viewer for *.md after the Markdown extension's viewers (option viewers sort by extension id)
  // and lists the headings.
  const OUTLINE_VIEWER = `${EXTENSION_IDS.todoEditor}:outline`;
  await openFileInTree("notes/edit.md");
  await untilHost(selectedViewerIs(MIXED_VIEWER), "the Mixed tab");
  assert.deepEqual(await evalHost<string[]>(FILE_VIEWER_TABS), [
    MIXED_VIEWER,
    MARKDOWN_VIEWER,
    OUTLINE_VIEWER,
    "source",
  ]);
  await selectViewer(OUTLINE_VIEWER);
  const outline = await untilViewerFrame(EXTENSION_IDS.todoEditor, "outline");
  const headings = await until(async () => {
    const listed = await evalFrame<string[]>(
      outline,
      `[...document.querySelectorAll("#outline li")].map((item) => item.dataset.depth + " " + item.textContent)`,
    );
    return listed.length > 0 ? listed : null;
  }, "the outline");
  assert.deepEqual(headings, ["1 Mixed sample", "1 Setext heading", "2 New section"]);
  pass("todo-editor's Outline is an option viewer for Markdown and lists the document's headings");
}

/* ---------- 性能测试 Performance ---------- */

/** 测量宿主重载后，新文档从导航到可以输入的耗时。Measures time from navigation to readiness after a host reload. */
async function measureOpen(frame: FrameHandle, ready: string) {
  await chooseFileHeaderEntry("Reload view");
  await until(() => !runtime().registry.get(frame.frameId), "the previous viewer to close");
  const current = await untilViewerFrame(EXTENSION_IDS.markdown, "markdown");
  const time = await evalFrame<number>(
    current,
    `new Promise((resolve) => {
    const poll = () => {
      if (!(${ready})) return requestAnimationFrame(poll);
      document.body.getBoundingClientRect();
      resolve(performance.now());
    };
    poll();
  })`,
  );
  return { current, time };
}

/**
 * 在元素末尾按一个键，测量从 keydown 到该元素的文字在 DOM 中更新、布局完成的时间（毫秒）。
 * Presses one key at the end of an element and measures the milliseconds from keydown until the element's text is
 * updated in the DOM and laid out.
 */
async function measureKeystroke(frame: FrameHandle, element: string): Promise<number> {
  if (frame.embedded) browserDebugger(frame.contents);
  // 计时前将目标移到可见区域。Bring the target into view before timing the keystroke.
  await evalFrame(
    frame,
    `(() => {
      const target = ${element};
      const block = target.getBoundingClientRect().height > innerHeight ? "end" : "center";
      target.scrollIntoView({ block, inline: "nearest" });
      return ${NEXT_RENDERED_FRAME};
    })()`,
  );
  await until(async () => {
    // macOS 上窗口可能属于后台应用，先激活应用再放置光标。计时仍从按键开始。
    // A macOS window can belong to a background app. Activate it before placing the caret. Timing starts at keydown.
    if (!hooks.mainWindow()!.isFocused()) {
      app.focus({ steal: true });
      hooks.mainWindow()!.focus();
    }
    await placeCaret(frame, element);
    return evalFrame<boolean>(
      frame,
      `document.hasFocus() && document.activeElement === ${EDITOR} &&
        getSelection().isCollapsed && (${element}).contains(getSelection().anchorNode)`,
    );
  }, "the caret to settle in the measured element before timing");
  // 超长代码块的光标可能在编辑器获得焦点时离开视口。Focusing a tall block can scroll its caret out of view.
  await evalFrame(
    frame,
    `(() => {
    const caret = getSelection().getRangeAt(0).getBoundingClientRect();
    if (caret.top >= 0 && caret.bottom <= innerHeight) return true;
    document.querySelector(".edit-scroll").scrollTop += caret.top - innerHeight / 2;
    return ${NEXT_RENDERED_FRAME};
  })()`,
  );
  await evalFrame(
    frame,
    `(() => {
      const selection = getSelection();
      const caret = selection.rangeCount && selection.getRangeAt(0).getBoundingClientRect();
      if (!caret || caret.height === 0 || caret.top < 0 || caret.bottom > innerHeight) {
        throw new Error("The caret must be visible before measuring input: " + JSON.stringify({caret, innerHeight}));
      }
      let measuredElement = ${element};
      const target = () => {
        if (!measuredElement.isConnected) measuredElement = ${element};
        return measuredElement;
      };
      const before = target().textContent.length;
      window.__agwKeystroke = new Promise((resolve) => {
        let start = null;
        window.addEventListener("keydown", () => { start = performance.now(); }, { capture: true, once: true });
        const timeout = setTimeout(() => resolve({ start, before, after: target().textContent.length, active: document.activeElement?.outerHTML.slice(0, 120) ?? null }), 10000);
        const poll = () => {
          if (start !== null && target().textContent.length > before) {
            document.body.getBoundingClientRect();
            clearTimeout(timeout);
            resolve(performance.now() - start);
            return;
          }
          requestAnimationFrame(poll);
        };
        requestAnimationFrame(poll);
      });
      return true;
    })()`,
  );
  await pressKey(frame, "q");
  const result = await evalFrame<number | object>(frame, "window.__agwKeystroke");
  if (typeof result !== "number")
    throw new Error(`The keystroke was not shown: ${JSON.stringify(result)}`);
  return result;
}

// 虚拟机校时时，先后启动的渲染进程可能有不同的时钟原点。用往返时间约束偏移。
// A VM clock correction can shift time origins across renderers. Bound the offset with round trips.
async function viewerClock(frame: FrameHandle) {
  const now = "performance.timeOrigin + performance.now()";
  let lower = -Infinity;
  let upper = Infinity;
  for (let i = 0; i < 5; i++) {
    const before = await evalHost<number>(now);
    const viewer = await evalFrame<number>(frame, now);
    const after = await evalHost<number>(now);
    lower = Math.max(lower, viewer - after - 0.1);
    upper = Math.min(upper, viewer - before + 0.1);
  }
  assert.ok(lower <= upper, "renderer clocks must be stable during calibration");
  return { offset: (lower + upper) / 2, uncertainty: (upper - lower) / 2 };
}

/**
 * 按保存快捷键，测量从查看器中的 keydown 到宿主文件名后显示 "Saved" 的时间，以及其间查看器中最长的主线程任务（生成
 * 文本在一个任务中完成）。两个时刻在不同进程中记录，用 `performance.timeOrigin` 换算到同一时间轴。
 * Presses the save shortcut and measures the time from the keydown in the viewer until "Saved" shows after the host's
 * file name, plus the longest main-thread task in the viewer meanwhile (text generation runs in one task). The two
 * moments are recorded in different processes and put on one timeline with `performance.timeOrigin`.
 */
async function measureSave(frame: FrameHandle, viewerId: string, offset: number) {
  // 保存前宿主显示未保存。Before saving, the host shows unsaved changes.
  await untilHost(
    `${selectedViewerIs(viewerId)} && ${saveStatusIs("unsaved")}`,
    "the Unsaved changes status",
  );
  await untilHost(unsavedIn(viewerId), "the unsaved marker before saving");
  await evalFrame(
    frame,
    `(() => {
      window.__agwSaveTasks = [];
      window.__agwSaveObserver = new PerformanceObserver((list) => window.__agwSaveTasks.push(...list.getEntries()));
      window.__agwSaveObserver.observe({ type: "longtask" });
      window.__agwSaveStart = null;
      // SDK 可能在更早的监听器中同步生成文本。An earlier SDK listener may serialize synchronously.
      window.addEventListener("keydown", (event) => { window.__agwSaveStart = performance.timeOrigin + event.timeStamp; }, { capture: true, once: true });
      return true;
    })()`,
  );
  await evalHost(
    `(() => {
      window.__agwSaved = new Promise((resolve) => {
        window.__agwFeedback = null;
        const observer = new MutationObserver(() => {
          if (window.__agwFeedback === null && (${saveStatusIs("saving")} || ${savedIn(viewerId)})) {
            document.body.getBoundingClientRect();
            window.__agwFeedback = performance.timeOrigin + performance.now();
          }
          if (!(${savedIn(viewerId)})) return;
          document.body.getBoundingClientRect();
          const end = performance.timeOrigin + performance.now();
          observer.disconnect();
          clearTimeout(timeout);
          resolve(end);
        });
        const timeout = setTimeout(() => {
          observer.disconnect();
          resolve(null);
        }, 30000);
        observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
      });
      return true;
    })()`,
  );
  await saveIn(frame);
  const saved = await evalHost<number | null>("window.__agwSaved");
  const end = saved === null ? null : saved + offset;
  const result = await evalFrame<{
    start: number | null;
    longestTask: number;
    longTasks: number;
    serialize: number | null;
    write: number | null;
    confirmed: number | null;
  }>(
    frame,
    `(() => {
      window.__agwSaveObserver.disconnect();
      const start = window.__agwSaveStart;
      const end = ${JSON.stringify(end)} ?? Infinity;
      const durations = start === null ? [] : window.__agwSaveTasks
        .filter((task) => performance.timeOrigin + task.startTime >= start && performance.timeOrigin + task.startTime <= end)
        .map((task) => task.duration);
      const mark = (name) => performance.getEntriesByName(name).at(-1)?.startTime;
      const capture = mark("document-serialize-start");
      const serialized = mark("document-serialize-end");
      const written = mark("document-write-end");
      return {
        start, longestTask: Math.max(0, ...durations), longTasks: durations.length,
        serialize: serialized === undefined ? null : serialized - capture,
        write: written === undefined ? null : written - serialized,
        confirmed: written === undefined ? null : end - performance.timeOrigin - written,
      };
    })()`,
  );
  if (end === null || result.start === null) {
    const state = await evalHost(`(() => {
      const panel = document.querySelector('${ACTIVE_WORKSPACE}');
      return {
        status: panel?.querySelector('[data-file-save-status]')?.getAttribute('data-file-save-status'),
        viewer: document.querySelector('${FILE_ACTIONS} [data-file-viewer-tab][aria-selected="true"]')?.getAttribute('data-file-viewer-tab'),
        toasts: [...document.querySelectorAll('[data-sonner-toast]')].map((toast) => toast.textContent),
      };
    })()`);
    const url = frame.page.url;
    const errors = consoleMessages
      .filter((entry) => entry.url === url && entry.level === "error")
      .slice(-5);
    throw new Error(
      `The save did not finish: ${JSON.stringify({ end, ...result, state, errors })}`,
    );
  }
  const feedback = (await evalHost<number>("window.__agwFeedback")) + offset;
  assert.ok(feedback >= result.start, JSON.stringify({ ...result, end, feedback }));
  if (result.serialize !== null && result.write !== null && result.confirmed !== null) {
    const measured = result.serialize + result.write + result.confirmed;
    assert.ok(end - result.start + 1 >= measured, "save includes serialization and confirmation");
  }
  return {
    save: end - result.start,
    feedback: feedback - result.start,
    longestTask: result.longestTask,
    longTasks: result.longTasks,
    serialize: result.serialize,
    write: result.write,
    confirmed: result.confirmed,
  };
}

// 容器渲染之前表达式为 false，openProbe 的逐帧检查继续等待。Before the container renders the expression is false, so
// openProbe's per-frame check keeps waiting.
const MIXED_READY = `document.querySelector(".edit-scroll")?.hidden === false && document.querySelector(".ProseMirror")?.childElementCount > 0`;

/**
 * 从在文件树中点击 path 到 ready 成立（Source 显示它）的毫秒数，在宿主页面中逐帧检查；点击前文件视图显示另一个文件。
 * The milliseconds from clicking path in the file tree until ready holds (Source shows it), checked every frame in the
 * host page; the File view shows another file before the click.
 */
async function measureSourceOpen(path: string, ready: string): Promise<number> {
  await openFileInTree("config.json");
  await sourceShowing(sourceIncludes('"port": 8080'), "config.json in Source");
  const item = treeItem(basename(path));
  await untilHost(`Boolean(${item})`, `${path} in the file tree`);
  return evalHost<number>(`new Promise((resolve, reject) => {
    const start = performance.now();
    const timeout = setTimeout(() => reject(new Error("Source did not show ${path}.")), 120000);
    const check = () => {
      if (!(${ready})) return requestAnimationFrame(check);
      clearTimeout(timeout);
      resolve(performance.now() - start);
    };
    ${item}.click();
    requestAnimationFrame(check);
  })`);
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

function distribution(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b);
  const percentile = (p: number) => round(sorted[Math.ceil(p * sorted.length) - 1]);
  return { p50: percentile(0.5), p95: percentile(0.95) };
}

async function sourceClick(target: string, text: string) {
  return evalHost<number>(`new Promise((resolve, reject) => {
    const item = ${target};
    const timeout = setTimeout(() => reject(new Error("Source not ready")), 30000);
    const check = () => {
      if (!(${SOURCE_FOCUSED} && ${sourceIncludes(text)})) return requestAnimationFrame(check);
      document.body.getBoundingClientRect();
      clearTimeout(timeout);
      const elapsed = performance.now() - start;
      const editor = document.querySelector('${SOURCE_AREA} .monaco-editor').parentElement;
      if (!window.__sourceEditors.has(editor)) {
        window.__sourceEditors.add(editor);
        window.__editorCount++;
      }
      resolve(elapsed);
    };
    const start = performance.now();
    item.click();
    requestAnimationFrame(check);
  })`);
}

async function warmDocuments(inputs: NonNullable<typeof config.performance>) {
  const results: Record<string, unknown>[] = [];
  const record = async (name: string, runs: number[]) => {
    const result = {
      name,
      ...distribution(runs),
      runs,
      requests: (await serviceState()).hub.files,
    };
    console.log(`PERF ${JSON.stringify(result)}`);
    results.push(result);
  };
  await openFileInTree(inputs.sources[0]);
  await sourceShowing(sourceIncludes("// File 0."), "Source warm-up");
  await evalHost(`(() => {
    window.__sourceEditors = new WeakSet([document.querySelector('${SOURCE_AREA} .monaco-editor').parentElement]);
    window.__editorCount = 1;
    return true;
  })()`);
  const reads: number[] = [];
  for (let index = 1; index < inputs.sources.length; index++) {
    reads.push(await sourceClick(treeItem(basename(inputs.sources[index])), `// File ${index}.`));
  }
  await record("source-first-1024", reads);
  const reopen: number[] = [];
  for (let i = 0; i < 52; i++) {
    const index = 49 + (i % 2);
    const time = await sourceClick(treeItem(basename(inputs.sources[index])), `// File ${index}.`);
    if (i >= 2) reopen.push(time);
  }
  await record("source-cached-1024", reopen);
  const pinned = [
    await openFileInTree(inputs.sources[49], true),
    await openFileInTree(inputs.sources[50], true),
  ];
  const switches: number[] = [];
  let pinnedStart = 0;
  for (let i = 0; i < 52; i++) {
    if (i === 2) pinnedStart = (await serviceState()).hub.files.downloads;
    const time = await sourceClick(
      `document.querySelector('${workspaceTab(pinned[i % 2])}')`,
      `// File ${49 + (i % 2)}.`,
    );
    if (i >= 2) switches.push(time);
  }
  await record("source-pinned-1024", switches);
  const pinnedDownloads = (await serviceState()).hub.files.downloads - pinnedStart;
  const editorCount = await evalHost<number>("window.__editorCount");
  for (const id of pinned) await closeWorkspaceTab(id);
  const first: number[] = [];
  const framesCreated = new Set<string>();
  let lastTab: string | undefined;
  for (const [index, path] of inputs.mixed.entries()) {
    lastTab = await openFileInTree(path);
    const frame = await mixedShowing(
      `document.querySelector(".ProseMirror h1")?.textContent === "File ${index}."`,
      "Mixed sample",
    );
    framesCreated.add(frame.frameId);
    const timing = await mixedTimes(frame);
    if (index > 0) first.push(timing.editable);
  }
  await record("mixed-first-100", first);
  assert.ok(lastTab);
  await closeWorkspaceTab(lastTab);
  await until(
    () => !frames().some((frame) => frame.kind === "fileViewer"),
    "all file viewer pages to close",
  );
  await untilHost(
    '!document.querySelector(\'[data-tab-kind="file"], [data-code-view="source"]\')',
    "all Source editors and tabs to close",
  );
  pass(
    "102 distinct files close without keeping a file viewer page or Source editor in the workspace",
  );
  return { results, framesCreated: framesCreated.size, editorCount, pinnedDownloads };
}

async function mixedTimes(frame: FrameHandle) {
  const clock = await viewerClock(frame);
  const start = (await evalHost<number>("window.__fileClick")) + clock.offset;
  const times = await evalFrame<{ visible: number; editable: number }>(
    frame,
    `new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("No Mixed frame")), 15000);
    function check() {
      const mark = performance.getEntriesByName("mixed-visible").at(-1);
      const visible = mark && performance.timeOrigin + mark.startTime - ${start};
      if (!visible || visible < 0 || !document.querySelector(".ProseMirror")?.isContentEditable)
        return requestAnimationFrame(check);
      clearTimeout(timeout);
      resolve({visible, editable: visible});
    }
    check();
  })`,
  );
  return { ...times, clock };
}

/** 分开记录超长单个代码块的输入与高亮长任务。Measure input and long tasks for one large code block. */
async function longCodePhase() {
  await openFileInTree("long-code.md");
  const code = `document.querySelector(".ProseMirror .code-block code")`;
  const ready = `Boolean(${code}?.querySelector(".hljs-keyword"))`;
  const mixed = await mixedShowing(ready, "the highlighted TypeScript block");
  const size = await evalFrame<number>(mixed, `${code}.textContent.length`);
  assert.ok(size >= 64000);
  await measureKeystroke(mixed, code);
  await until(() => evalFrame<boolean>(mixed, ready), "highlighting after warm-up");
  await evalFrame(
    mixed,
    `(() => {
    window.__longTasks = [];
    window.__observer = new PerformanceObserver(list => {
      for (const task of list.getEntries()) window.__longTasks.push(task.duration);
    });
    window.__observer.observe({ type: "longtask" });
    return true;
  })()`,
  );
  const runs: number[] = [];
  for (let i = 0; i < 50; i++) {
    runs.push(await measureKeystroke(mixed, code));
    await until(() => evalFrame<boolean>(mixed, ready), "the updated highlighting");
  }
  await evalFrame(mixed, NEXT_RENDERED_FRAME);
  const tasks = await evalFrame<number[]>(
    mixed,
    "window.__observer.disconnect(); window.__longTasks",
  );
  const result = {
    size,
    input: distribution(runs),
    longestTask: Math.max(0, ...tasks),
    runs,
    tasks,
  };
  await writeFile(config.results, JSON.stringify(result));
  console.log(`PERF ${JSON.stringify(result)}`);
}

async function performancePhase(): Promise<void> {
  assert.equal(
    await evalHost<string>(`getComputedStyle(document.documentElement).fontSize`),
    "16px",
  );
  const inputs = config.performance!;
  if (inputs.cold !== null) {
    const sample = inputs.markdown[inputs.cold];
    const path = sample?.path ?? inputs.code;
    const ready = sourceIncludes("export interface Record0");
    await evalHost(`(() => {
      document.addEventListener("click", (event) => {
        if (event.target.textContent !== ${JSON.stringify(basename(path))}) return;
        const start = performance.now();
        let visible;
        const check = () => {
          if (${ready}) {
            visible ??= performance.now() - start;
            if (${SOURCE_FOCUSED}) {
              window.__ready = {visible, editable: performance.now() - start};
              return;
            }
          }
          requestAnimationFrame(check);
        };
        if (${!sample}) requestAnimationFrame(check);
      }, true);
      return true;
    })()`);
    await openFileInTree(path);
    let times: { visible: number; editable: number };
    if (sample) {
      const frame = await mixedShowing(MIXED_READY, "cold Mixed");
      times = await mixedTimes(frame);
    } else {
      await sourceShowing(ready, "cold Source");
      times = await until(() => evalHost<typeof times>("window.__ready"), "Source focus");
    }
    const result = {
      kind: sample?.kind ?? "source",
      kib: sample?.kib ?? 10240,
      ...times,
      requests: (await serviceState()).hub.files,
      memoryKiB: app.getAppMetrics().map((m) => m.memory.workingSetSize),
    };
    await writeFile(config.results, JSON.stringify(result));
    console.log(`COLD ${JSON.stringify(result)}`);
    return;
  }
  const warm = await warmDocuments(inputs);
  const results: Record<string, unknown>[] = [warm];
  await writeFile(config.results, JSON.stringify(results));
  const failures: string[] = [];
  const check = (label: string, value: number, limit: number) => {
    if (value > limit) failures.push(`${label}: ${round(value)} ms > ${limit} ms`);
  };
  for (const [index, limit] of [100, 50, 30, 150].entries()) {
    const result = warm.results[index];
    check(String(result.name), Number(result.p95), limit);
  }

  for (const input of inputs.markdown) {
    await openFileInTree(input.path);
    await untilHost(selectedViewerIs(MIXED_VIEWER), `the Mixed tab for ${input.path}`);
    let mixed = await mixedShowing("true", input.path);
    const opens: number[] = [];
    for (let run = -1; run < 50; run += 1) {
      const measured = await measureOpen(mixed, MIXED_READY);
      mixed = measured.current;
      if (run >= 0) opens.push(measured.time);
    }
    // 文档中间的 paragraph；表格组中 paragraph 都在单元格内。The paragraph in the middle of the document; in the tables
    // composition every paragraph is inside a cell.
    const paragraphs = input.kind === "tables" ? ".ProseMirror td" : ".ProseMirror > p";
    const count = await evalFrame<number>(
      mixed,
      `document.querySelectorAll("${paragraphs}").length`,
    );
    const middle = `document.querySelectorAll("${paragraphs}")[${Math.floor(count / 2)}]`;
    // 保存后的第一次按键（未保存状态随之出现），以及已有未保存修改时的按键。The first keystroke after a save (the
    // unsaved state appears with it) and keystrokes while changes are already unsaved.
    const keystrokes: number[] = [];
    const unsavedKeystrokes: number[] = [];
    const saves: Awaited<ReturnType<typeof measureSave>>[] = [];
    // 重新加载后先用鼠标激活新页面。Activate the new page with a click after reloading.
    await clickInFrame(mixed, `document.querySelector(".ProseMirror > :is(h1, h2)")`);
    await measureKeystroke(mixed, middle);
    const clock = await viewerClock(mixed);
    await measureSave(mixed, MIXED_VIEWER, clock.offset);
    for (let run = 0; run < 50; run += 1) {
      keystrokes.push(await measureKeystroke(mixed, middle));
      await untilHost(unsavedIn(MIXED_VIEWER), "the unsaved marker after a keystroke");
      unsavedKeystrokes.push(await measureKeystroke(mixed, middle));
      saves.push(await measureSave(mixed, MIXED_VIEWER, clock.offset));
    }
    const codeKeystrokes: number[] = [];
    if (input.kind === "spaced" && input.kib === 631) {
      const blocks = await evalFrame<number>(
        mixed,
        `document.querySelectorAll(".ProseMirror .code-block code").length`,
      );
      const block = `document.querySelectorAll(".ProseMirror .code-block code")[${Math.floor(blocks / 2)}]`;
      for (let run = -1; run < 50; run += 1) {
        const time = await measureKeystroke(mixed, block);
        if (run >= 0) codeKeystrokes.push(time);
        await measureSave(mixed, MIXED_VIEWER, clock.offset);
      }
    }
    const result = {
      viewer: "Mixed",
      clock,
      kind: input.kind,
      kib: input.kib,
      open: distribution(opens),
      keystroke: distribution(keystrokes),
      unsavedKeystroke: distribution(unsavedKeystrokes),
      save: distribution(saves.map((save) => save.save)),
      feedback: distribution(saves.map((save) => save.feedback)),
      longestSaveTask: Math.max(...saves.map((save) => save.longestTask)),
      codeBlockKeystroke: codeKeystrokes.length ? distribution(codeKeystrokes) : null,
      memoryKiB: app.getAppMetrics().map((m) => m.memory.workingSetSize),
      requests: (await serviceState()).hub.files,
      runs: {
        opens,
        keystrokes,
        unsavedKeystrokes,
        saves,
        codeKeystrokes,
      },
    };
    results.push(result);
    console.log(`PERF ${JSON.stringify(result)}`);
    await writeFile(config.results, JSON.stringify(results));
    check(`${input.kind} open`, result.open.p95, input.kib === 158 ? 1500 : 4000);
    if (input.kib === 631) {
      check(`${input.kind} keystroke`, result.keystroke.p95, input.kind === "tables" ? 50 : 16);
      if (result.codeBlockKeystroke) check("code input", result.codeBlockKeystroke.p95, 32);
      check(`${input.kind} save`, result.save.p95, 1000);
      check(`${input.kind} feedback`, result.feedback.p95, 16);
    }
  }

  // 预热 Monaco 后测量 10 MiB 文件。Measure the 10 MiB file after warming up Monaco.
  const firstLine = (await readFile(projectPath(inputs.code), "utf8"))
    .split("\n")
    .find((line) => line.trim() !== "")!
    .trim();
  const sourceReady = `${saveStatusIs("saved")} && ${SOURCE_FOCUSED} && ${sourceIncludes(firstLine)}`;
  await openFileInTree(inputs.code);
  await sourceShowing(sourceIncludes(firstLine), `${inputs.code} in Source`);
  const opens: number[] = [];
  for (let run = 0; run < 50; run += 1) {
    opens.push(await measureSourceOpen(inputs.code, sourceReady));
  }
  // 打开后可以输入；撤销后回到已保存状态。The editor accepts input after opening; undo returns to the saved status.
  await typeInSource("x");
  await untilHost(SOURCE_UNSAVED, "typing in the 10 MiB file");
  pressHostKey("z", [MOD]);
  await untilHost(saveStatusIs("saved"), "undo in the 10 MiB file");
  const sourceResult = {
    viewer: "Source",
    mib: 10,
    open: distribution(opens),
    runs: { opens },
  };
  results.push(sourceResult);
  console.log(`PERF ${JSON.stringify(sourceResult)}`);
  check("Source 10 MiB open", sourceResult.open.p95, 3000);

  await writeFile(config.results, `${JSON.stringify(results, null, 2)}\n`);
  assert.deepEqual(failures, []);
  pass("Mixed and Source meet the performance targets (results in performance.json)");
}

async function viewReloads(): Promise<void> {
  await goToChat();
  await openMainView(`${EXTENSION_IDS.sample}:app`);
  const main = await untilFrame(EXTENSION_IDS.sample, "mainView");
  const storageUri = await api<string>(main, "return api.context.get().extension.storageUri;");
  const watched = `${storageUri}/watched.json`;
  await api(main, `await api.fs.writeFile(${JSON.stringify(watched)}, "0");`);
  for (let round = 1; round <= 5; round += 1) {
    const hubBefore = (await serviceState()).hub.hubOpen;
    const previousPage = runtime().registry.get(main.frameId)!.pageId!;
    await api(
      main,
      `
      await window.openTrackedSession(${JSON.stringify(config.projectId)});
      window.watchEvents = [];
      await window.startWatching(${JSON.stringify(watched)});`,
    );
    await until(
      async () => (await serviceState()).hub.hubOpen > hubBefore,
      "the session connection",
    );
    void evalFrame(main, "location.reload()").catch(() => undefined);
    await until(() => {
      const pageId = runtime().registry.get(main.frameId)?.pageId;
      return pageId && pageId !== previousPage;
    }, "the reloaded page");
    await until(() => evalFrame<boolean>(main, "Boolean(window.api)"), "the reloaded page API");
    await until(
      async () => (await serviceState()).hub.hubOpen <= hubBefore,
      "the previous session connection to close",
    );
    assert.equal((await runtime().frameResources(main.frameId, previousPage)).watchers, 0);
  }
  await api(
    main,
    `window.watchEvents = []; await window.startWatching(${JSON.stringify(watched)});`,
  );
  await delay(300);
  await writeFile(join(storage(EXTENSION_IDS.sample), "watched.json"), "changed");
  await until(
    () => evalFrame<number>(main, "window.watchEvents.length"),
    "one event on the current page",
  );
  await delay(500);
  assert.equal((await runtime().frameResources(main.frameId)).watchers, 1);
  assert.equal(
    await errorCode(
      main,
      `const session = await api.execution.createSession({ projectId: ${JSON.stringify(config.projectId)} }); await session.dispose()`,
    ),
    "ok",
  );
  pass("reloading a view page releases the old page's sessions and watchers");
}

type WorkspaceTabsFixture = {
  firstFile: string;
  secondFile: string;
  chatTab: string;
  conversationId: string;
  secondProject: string;
  secondProjectPreviewTab: string;
};

const WORKSPACE_TAB_IDS = `[...document.querySelectorAll('${WORKSPACE_TABS} [role="tab"]')].map((tab) => tab.dataset.tabId)`;

function projectTabLink(projectId: string): string {
  return `[...document.querySelectorAll('[aria-label="Open projects"] .agw-project-tab a')].find((link) => new URL(link.href).searchParams.get("projectId") === ${JSON.stringify(projectId)})`;
}

async function untilWorkspaceProject(projectId: string): Promise<void> {
  await untilHost(
    `new URLSearchParams(location.search).get("projectId") === ${JSON.stringify(projectId)} && Boolean((${projectTabLink(projectId)})?.closest(".agw-project-tab.is-active"))`,
    `project ${projectId} to become active`,
  );
}

async function storedWorkspaceTabs() {
  const file = await readJson<WorkspaceTabsFileContent>(
    join(config.userData, "workspace-tabs.json"),
  );
  return file.servers[config.remoteProfile.id]?.[config.projectId];
}

async function workspaceTabs(): Promise<WorkspaceTabsFixture> {
  await goToChat();
  const repository = join(config.userData, "..", "workspace-tabs-repository");
  await mkdir(repository, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Agw Tests",
        "-c",
        "user.email=tests@agw.local",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: repository, stdio: "pipe" },
    );
  git("init", "-b", "trunk");
  await writeFile(join(repository, "repository-alpha.txt"), "Alpha repository file.\n");
  await writeFile(join(repository, "repository-beta.txt"), "Beta repository file.\n");
  git("add", ".");
  git("commit", "-m", "Add workspace tab fixtures");
  git("branch", "tab-fixture");

  await clickHost('button[aria-label="Open project"]');
  await clickHost('button[aria-label="Create project"]');
  await setInput("#desktop-project-name", "Workspace tabs repository");
  await setInput("#desktop-project-workspace", repository);
  await clickHost('form[aria-label="Create project"] button[type="submit"]');
  const newProject = `(() => {
    const id = new URLSearchParams(location.search).get("projectId");
    return id === ${JSON.stringify(config.projectId)} ? null : id;
  })()`;
  const secondProject = await until(
    () => evalHost<string | null>(newProject),
    "the repository fixture project to open",
  );
  await untilWorkspaceProject(secondProject);
  await untilHost(
    `Boolean(document.querySelector('${COMPOSER}')) && !document.querySelector('${WORKSPACE_TABS}')`,
    "the initial conversation composer without a tab strip",
  );
  await clickHostElement(projectTabLink(config.projectId));
  await untilWorkspaceProject(config.projectId);

  const previewOf = (id: string) =>
    `document.querySelector('${workspaceTab(id)}')?.classList.contains('is-preview')`;
  const firstPreview = await openFileInTree("tabs-alpha.md");
  assert.equal(await evalHost<boolean>(previewOf(firstPreview)), true);
  const secondFile = await openFileInTree("tabs-beta.md");
  await untilHost(
    `!document.querySelector('${workspaceTab(firstPreview)}')`,
    "the first preview to close",
  );
  assert.equal(await evalHost<boolean>(previewOf(secondFile)), true);
  assert.equal(await openFileInTree("tabs-beta.md", true), secondFile);
  await untilHost(`!${previewOf(secondFile)}`, "the second Markdown tab to pin");
  const secondFrame = await mixedShowing(
    `Boolean(${mixedBlock("Body beta.", "p")})`,
    "the beta Markdown page",
  );

  const firstFile = await openFileInTree("tabs-alpha.md", true);
  assert.notEqual(firstFile, firstPreview);
  await untilHost(`!${previewOf(firstFile)}`, "the first Markdown tab to pin");
  const firstFrame = await mixedShowing(
    `Boolean(${mixedBlock("Body alpha.", "p")})`,
    "the alpha Markdown page",
  );

  const thirdFile = await openFileInTree("tabs-gamma.md");
  assert.equal(await evalHost<boolean>(previewOf(thirdFile)), true);
  const thirdFrame = await mixedShowing(
    `Boolean(${mixedBlock("Body gamma.", "p")})`,
    "the gamma Markdown page",
  );
  const markdownFrames = [firstFrame, secondFrame, thirdFrame];
  assert.equal(new Set(markdownFrames.map(({ frameId }) => frameId)).size, 3);
  assert.ok(markdownFrames.every(({ frameId }) => runtime().registry.get(frameId)?.pageId));
  const tabOrder = await evalHost<string[]>(WORKSPACE_TAB_IDS);
  assert.ok([firstFile, secondFile, thirdFile].every((id) => tabOrder.includes(id)));

  const editText = "Unsaved workspace edit.";
  const editedParagraph = mixedBlock(editText, "p");
  await placeCaret(thirdFrame, mixedBlock("Body gamma.", "p"));
  await typeIn(thirdFrame, ` ${editText}`);
  await until(
    () => evalFrame<boolean>(thirdFrame, `Boolean(${editedParagraph})`),
    "the entered Markdown edit",
  );
  const dirty = `document.querySelector('${workspaceTab(thirdFile)}')?.getAttribute('aria-description') === 'Unsaved changes'`;
  await untilHost(
    `${dirty} && !${previewOf(thirdFile)}`,
    "the edited Markdown tab to pin and show unsaved changes",
  );
  await closeWorkspaceTab(thirdFile);
  await expectConfirmation(
    "discard-unsaved",
    ["tabs-gamma.md", "Markdown"],
    "closing the edited Markdown tab",
  );
  await answerConfirmation("Cancel");

  await clickHostElement(projectTabLink(secondProject));
  await untilWorkspaceProject(secondProject);
  await untilHost(`Boolean(document.querySelector('${ACTIVE_DRAFT}'))`, "the default draft panel");
  assert.equal(noConfirmation(), true);
  assert.ok((await evalHost<string[]>(WORKSPACE_TAB_IDS)).every((id) => !tabOrder.includes(id)));

  await showSidebarView(
    `${EXTENSION_IDS.bareRepository}:explorer`,
    `${EXTENSION_IDS.bareRepository}:repositories`,
  );
  const sidebar = await untilFrame(EXTENSION_IDS.bareRepository, "sidebarView");
  const fixtureBranch = `document.querySelector('button[data-branch="tab-fixture"]')`;
  await clickInFrame(sidebar, fixtureBranch);
  await until(
    () => evalFrame<boolean>(sidebar, `${fixtureBranch}?.getAttribute("aria-current") === "true"`),
    "the fixture branch to be selected",
  );
  await clickInFrame(
    sidebar,
    `[...document.querySelectorAll('[role="tab"]')].find((tab) => (tab.getAttribute('aria-label') ?? tab.textContent.trim()) === "Files")`,
  );
  await until(
    () =>
      evalFrame<boolean>(
        sidebar,
        `document.querySelector('.location')?.textContent.includes('Committed tree')`,
      ),
    "the unchecked-out repository branch",
  );
  const repositoryView = `${EXTENSION_IDS.bareRepository}:file`;
  const alpha = `document.querySelector('.tree-item[data-path="repository-alpha.txt"]')`;
  await clickInFrame(sidebar, alpha);
  const alphaTab = await selectedWorkspaceTab(
    repositoryView,
    workspaceTabWithTitle("repository-alpha.txt"),
  );
  await evalFrame(
    sidebar,
    `${alpha}.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 })); true`,
  );
  await untilHost(`!${previewOf(alphaTab)}`, "the first repository file tab to pin");
  const alphaFrame = await untilViewerFrame(EXTENSION_IDS.bareRepository, "file");
  await clickInFrame(
    sidebar,
    `document.querySelector('.tree-item[data-path="repository-beta.txt"]')`,
  );
  const betaTab = await selectedWorkspaceTab(
    repositoryView,
    workspaceTabWithTitle("repository-beta.txt"),
  );
  const betaFrame = await untilViewerFrame(EXTENSION_IDS.bareRepository, "file");
  assert.notEqual(alphaTab, betaTab);
  assert.notEqual(alphaFrame.frameId, betaFrame.frameId);
  await until(async () => !(await alphaFrame.visible()), "the repository file view to hide");
  await activateWorkspaceTab(alphaTab, repositoryView);
  const reopenedAlpha = await untilViewerFrame(EXTENSION_IDS.bareRepository, "file");
  assert.equal(reopenedAlpha.frameId, alphaFrame.frameId);
  await until(
    () =>
      evalFrame<boolean>(
        reopenedAlpha,
        'document.querySelector(".file-line .line")?.textContent === "Alpha repository file."',
      ),
    "the restored Alpha repository file",
  );
  await activateWorkspaceTab(betaTab, repositoryView);

  await clickHostElement(projectTabLink(config.projectId));
  await untilWorkspaceProject(config.projectId);
  assert.equal(await selectedWorkspaceTab("agw.file"), thirdFile);
  assert.deepEqual(await evalHost<string[]>(WORKSPACE_TAB_IDS), tabOrder);
  assert.equal(await evalHost<boolean>(dirty), true);
  const retained = await untilViewerFrame(EXTENSION_IDS.markdown, "markdown");
  assert.equal(retained.frameId, thirdFrame.frameId);
  await until(
    async () =>
      (await retained.visible()) &&
      evalFrame<boolean>(
        retained,
        `document.visibilityState === "visible" && Boolean(${editedParagraph})`,
      ),
    "the retained Markdown edit to be visible",
    undefined,
    () => overlayState(retained),
  );
  await placeCaret(retained, editedParagraph);
  // Mod+W 直接发送到此 WebContents。检查恢复后的视图中哪个元素处于活动状态。
  // Mod+W goes directly to this WebContents. Check the active element within the restored view.
  await until(
    () =>
      evalFrame<boolean>(
        retained,
        `document.activeElement === (${editedParagraph})?.closest('[contenteditable="true"]')`,
      ),
    "the restored Markdown editor to be the active element",
  );
  await pressKey(retained, "w", [MOD]);
  await expectConfirmation(
    "discard-unsaved",
    ["tabs-gamma.md"],
    "the Mod+W confirmation from Markdown",
  );
  await answerConfirmation("Discard");
  await untilHost(
    `!document.querySelector('${workspaceTab(thirdFile)}')`,
    "Mod+W to close the Markdown tab",
  );
  assert.match(
    await readFile(projectPath("tabs-gamma.md"), "utf8"),
    /^# Tabs gamma\n\nBody gamma\.\n$/u,
  );

  const chatTab = await openNewConversation();
  const tabStyles = await evalHost<{ height: number; cursors: string[] }[]>(
    `[...document.querySelectorAll('${WORKSPACE_TABS} .agw-workspace-tab')].map((tab) => ({
      height: tab.getBoundingClientRect().height,
      cursors: [tab, ...tab.querySelectorAll('button')].map((element) => getComputedStyle(element).cursor),
    }))`,
  );
  assert.ok(tabStyles.length >= 2);
  for (const { height, cursors } of tabStyles) {
    assert.equal(height, 30);
    assert.deepEqual(cursors, ["pointer", "pointer", "pointer"]);
  }
  const message = "workspace tab first message";
  await selectHostTarget("Echo");
  await setInput(COMPOSER, message);
  await untilHost(
    `document.querySelector('${SEND_BUTTON}')?.disabled === false`,
    "the first message to be ready",
  );
  await evalHost(
    `document.querySelector('${SEND_BUTTON}').click(); (${projectTabLink(secondProject)}).click(); true`,
  );
  await untilWorkspaceProject(secondProject);
  await selectedWorkspaceTab(repositoryView, workspaceTabWithTitle("repository-beta.txt"));
  await clickHostElement(projectTabLink(config.projectId));
  await untilWorkspaceProject(config.projectId);
  await selectedWorkspaceTab("agw.chat", `document.querySelector('${workspaceTab(chatTab)}')`);
  const conversationId = await until(
    () => evalHost<string | null>(ACTIVE_CONVERSATION_ID),
    "the draft to become a conversation",
  );
  await untilHost(
    `document.querySelector('${ACTIVE_WORKSPACE}')?.textContent.includes(${JSON.stringify(`Echo: ${message}`)})`,
    "the reply in the restored conversation tab",
  );
  await untilHost(
    `Array.from(document.querySelectorAll('${ACTIVE_WORKSPACE} .agw-msg-user')).some((item) => item.textContent.includes(${JSON.stringify(message)}))`,
    "the user's first message in the restored conversation tab",
  );
  await until(async () => {
    const tab = (await storedWorkspaceTabs())?.tabs.find((item) => item.id === chatTab);
    return (
      tab?.kind === "chat" &&
      tab.conversationId === conversationId &&
      tab.draftId === conversationId &&
      !tab.draftSubmitted
    );
  }, "the same tab and draft id committed as the accepted conversation");
  await untilHost(
    `${CONVERSATION_ITEMS}.filter((item) => item.textContent.includes(${JSON.stringify(message)})).length === 1`,
    "one row for the accepted conversation",
  );
  assert.deepEqual(
    (await listConversations())
      .filter((item) => item.title === message)
      .map((item) => item.conversationId),
    [conversationId],
  );
  assert.equal(
    await evalHost<boolean>('new URLSearchParams(location.search).has("conversationId")'),
    false,
  );
  await activateWorkspaceTab(secondFile, "agw.file");
  pass(
    "workspace tabs replace previews, keep independent editors and project state, confirm closure and retain the first conversation",
  );
  return {
    firstFile,
    secondFile,
    chatTab,
    conversationId,
    secondProject,
    secondProjectPreviewTab: betaTab,
  };
}

async function workspaceTabsRestore(fixture: WorkspaceTabsFixture): Promise<void> {
  const activeFileTab = `document.querySelector('${workspaceTab(fixture.secondFile)}')`;
  await selectedWorkspaceTab("agw.file", activeFileTab);
  const tabOrder = await evalHost<string[]>(WORKSPACE_TAB_IDS);
  await until(async () => {
    const group = await storedWorkspaceTabs();
    return (
      group?.activeTabId === fixture.secondFile &&
      isDeepStrictEqual(
        group.tabs.map((tab) => tab.id),
        tabOrder,
      )
    );
  }, "workspace-tabs.json to contain the tab order and active file");
  const oldHost = runtime().registry.hostInstanceId;
  host().reload();
  await until(
    () => runtime().registry.hostInstanceId && runtime().registry.hostInstanceId !== oldHost,
    "the renderer to reload",
    60_000,
  );
  await selectedWorkspaceTab("agw.file", activeFileTab);
  const active = await mixedShowing(
    `Boolean(${mixedBlock("Body beta.", "p")})`,
    "the restored active Markdown page",
  );
  assert.deepEqual(await evalHost<string[]>(WORKSPACE_TAB_IDS), tabOrder);
  const panels = `[...document.querySelectorAll('.agw-main-workspace [data-workspace-tab-panel]')].filter((panel) => panel.childElementCount > 0).map((panel) => panel.dataset.workspaceTabPanel)`;
  assert.deepEqual(await evalHost<string[]>(panels), [fixture.secondFile]);
  await activateWorkspaceTab(fixture.firstFile, "agw.file");
  const lazy = await mixedShowing(
    `Boolean(${mixedBlock("Body alpha.", "p")})`,
    "the inactive Markdown page to load on selection",
  );
  assert.notEqual(lazy.frameId, active.frameId);
  assert.ok(runtime().registry.get(active.frameId)?.pageId);
  await activateWorkspaceTab(fixture.chatTab, "agw.chat");
  await waitForConversation(fixture.conversationId);
  await untilHost(
    `document.querySelector('${ACTIVE_WORKSPACE}')?.textContent.includes("Echo: workspace tab first message")`,
    "the restored chat history",
  );
  pass("renderer reload restores workspace tabs and loads other pages on activation");

  for (const id of [fixture.firstFile, fixture.secondFile, fixture.chatTab]) {
    await closeWorkspaceTab(id);
    await untilHost(`!document.querySelector('${workspaceTab(id)}')`, `fixture tab ${id} to close`);
  }
  await hostSend(
    "DELETE",
    `/api/projects/${config.projectId}/conversations/${fixture.conversationId}`,
  );
  await clickHost(`button[aria-label="Close ${fixture.secondProject}"]`);
  await hostSend("DELETE", `/api/projects/${fixture.secondProject}`);
  await showSidebarView("agw.conversations", "agw.ribbon.conversations");
}

async function desktopConversationRangeDeletion(
  projectId: string,
  filePreviewTabId: string,
): Promise<void> {
  // 在 Desktop 的隔离项目中验证会话范围删除与标签清理。
  // Verify conversation range deletion and tab cleanup in an isolated Desktop project.
  const prefix = `issue-274-${Date.now()}`;
  const titles = ["alpha", "bravo", "charlie", "outside"].map((name) => `${prefix}-${name}`);
  const conversationTabIds = new Map<string, string>();
  const rowSelector = (title: string) =>
    `.agw-left-sidebar[data-view-id="agw.conversations"] button[data-conversation-row][aria-label=${JSON.stringify(title)}]`;
  const tabForTitle = (title: string) => workspaceTabWithTitle(title);
  const isPreviewTab = (id: string) =>
    `document.querySelector('${workspaceTab(id)}')?.classList.contains("is-preview")`;
  const projectConversations = async () =>
    (
      await hostApi<{ items: ConversationSummaryDto[] }>(
        `/api/projects/${projectId}/conversations?pageIndex=1&pageSize=50`,
      )
    ).items;
  const selectedCount = `document.querySelector('.agw-left-sidebar[data-view-id="agw.conversations"] [role="status"]')?.textContent.trim()`;
  const doubleClickRow = async (title: string) => {
    const dispatched = await evalHost<boolean>(`(() => {
      const row = document.querySelector(${JSON.stringify(rowSelector(title))});
      if (!row) return false;
      row.click();
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
      row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
      return true;
    })()`);
    assert.equal(dispatched, true, `The row for ${title} should be available`);
  };
  const shiftClickRow = async (title: string) => {
    const dispatched = await evalHost<boolean>(`(() => {
      const row = document.querySelector(${JSON.stringify(rowSelector(title))});
      if (!row) return false;
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }));
      return true;
    })()`);
    assert.equal(dispatched, true, `The row for ${title} should be available`);
  };

  await clickHostElement(projectTabLink(projectId));
  await untilWorkspaceProject(projectId);
  await showSidebarView("agw.conversations", "agw.ribbon.conversations");
  assert.deepEqual(await projectConversations(), []);

  for (const title of titles) {
    const tabId = await openNewConversation();
    await selectHostTarget("Echo");
    await hostSendAndWait(title);
    const conversationId = await until(
      () => evalHost<string | null>(ACTIVE_CONVERSATION_ID),
      `the ${title} conversation id`,
    );
    const saved = await until(
      async () =>
        (await projectConversations()).find((item) => item.conversationId === conversationId) ??
        null,
      `the ${title} conversation to be saved`,
    );
    assert.equal(saved.title, title);
    await closeWorkspaceTab(tabId);
    await untilHost(`!document.querySelector('${workspaceTab(tabId)}')`, `${title} tab to close`);
  }

  await untilHost(
    `${CONVERSATION_ITEMS}.length === ${titles.length}`,
    "the four isolated conversations in the list",
  );
  const conversations = await projectConversations();
  const byTitle = new Map(conversations.map((item) => [item.title, item]));
  const displayedTitles = await evalHost<string[]>(
    `${CONVERSATION_ITEMS}.map((row) => row.getAttribute("aria-label"))`,
  );
  const ordered = displayedTitles.map((title) => byTitle.get(title)!);
  const anchor = ordered[0]!;
  const firstEndpoint = ordered[1]!;
  const lastEndpoint = ordered[2]!;
  const survivor = ordered[3]!;
  await untilHost(
    `document.querySelector('${workspaceTab(filePreviewTabId)}')?.classList.contains("is-preview")`,
    "the repository file preview before opening a conversation",
  );

  await clickHost(rowSelector(anchor.title));
  await waitForConversation(anchor.conversationId);
  const anchorTabId = await selectedWorkspaceTab("agw.chat", tabForTitle(anchor.title));
  await untilHost(
    `${isPreviewTab(anchorTabId)} === true`,
    "a single click to open a conversation preview",
  );
  await untilHost(
    `!document.querySelector('${workspaceTab(filePreviewTabId)}')`,
    "the previous file preview to be replaced",
  );
  await doubleClickRow(anchor.title);
  await untilHost(
    `${isPreviewTab(anchorTabId)} === false`,
    "a double click to pin the conversation tab",
  );
  assert.equal(await selectedWorkspaceTab("agw.chat", tabForTitle(anchor.title)), anchorTabId);
  const retainedTabIds = (await evalHost<string[]>(WORKSPACE_TAB_IDS)).filter(
    (id) => id !== anchorTabId,
  );
  conversationTabIds.set(anchor.title, anchorTabId);

  for (const conversation of ordered.slice(1)) {
    await doubleClickRow(conversation.title);
    const tabId = await selectedWorkspaceTab("agw.chat", tabForTitle(conversation.title));
    conversationTabIds.set(conversation.title, tabId);
    await untilHost(`${isPreviewTab(tabId)} === false`, `${conversation.title} tab to pin`);
  }

  await clickHost(rowSelector(anchor.title));
  await waitForConversation(anchor.conversationId);
  await shiftClickRow(firstEndpoint.title);
  await untilHost(`${selectedCount} === "2 conversations selected"`, "the first selected range");
  assert.equal(await evalHost<string | null>(ACTIVE_CONVERSATION_ID), anchor.conversationId);

  await clickHostElement(projectTabLink(config.projectId));
  await untilWorkspaceProject(config.projectId);
  await clickHostElement(projectTabLink(projectId));
  await untilWorkspaceProject(projectId);
  await showSidebarView("agw.conversations", "agw.ribbon.conversations");
  await untilHost(
    `${selectedCount} === "0 conversations selected"`,
    "selection to reset after a project switch",
  );

  await clickHost(rowSelector(anchor.title));
  await waitForConversation(anchor.conversationId);
  await shiftClickRow(lastEndpoint.title);
  await untilHost(
    `${selectedCount} === "3 conversations selected"`,
    "the range containing the active tab",
  );
  assert.equal(await evalHost<string | null>(ACTIVE_CONVERSATION_ID), anchor.conversationId);
  assert.equal(
    await evalHost<string | null>(
      `document.querySelector(${JSON.stringify(rowSelector(anchor.title))})?.getAttribute("aria-current") ?? null`,
    ),
    "true",
  );

  const selected = ordered.slice(0, 3);
  const selectedTabIds = selected.map((item) => conversationTabIds.get(item.title)!);
  const survivorTabId = conversationTabIds.get(survivor.title)!;
  const menuOpened = await evalHost<boolean>(`(() => {
    const row = document.querySelector(${JSON.stringify(rowSelector(anchor.title))});
    if (!row) return false;
    const bounds = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      button: 2,
      clientX: bounds.left + 8,
      clientY: bounds.top + 8,
    }));
    return true;
  })()`);
  assert.equal(menuOpened, true);
  await untilHost(`Boolean(${OPEN_CONTEXT_MENU})`, "the selected conversation context menu");
  await clickText(`Delete ${selected.length} conversations`, OPEN_CONTEXT_MENU);
  await untilHost(
    `Boolean(${OPEN_DIALOG}) && ${OPEN_DIALOG}.textContent.includes("Delete ${selected.length} conversations")`,
    "the range deletion confirmation",
  );
  await clickText("Delete", OPEN_DIALOG);

  await until(async () => {
    const remainingIds = new Set((await projectConversations()).map((item) => item.conversationId));
    return selected.every((item) => !remainingIds.has(item.conversationId)) ? true : null;
  }, "the selected conversations to be deleted");
  await untilHost(
    selected
      .map((item) => `!document.querySelector(${JSON.stringify(rowSelector(item.title))})`)
      .join(" && "),
    "the selected conversation rows to leave the list",
  );
  await untilHost(
    selectedTabIds
      .map((id) => `!document.querySelector(${JSON.stringify(workspaceTab(id))})`)
      .concat(`Boolean(document.querySelector(${JSON.stringify(workspaceTab(survivorTabId))}))`)
      .join(" && "),
    "the matching tabs to close and the outside tab to remain",
  );
  assert.deepEqual(
    (await projectConversations())
      .filter((item) => titles.includes(item.title))
      .map((item) => item.conversationId),
    [survivor.conversationId],
  );
  for (const id of retainedTabIds) {
    assert.equal(
      await evalHost<boolean>(
        `Boolean(document.querySelector(${JSON.stringify(workspaceTab(id))}))`,
      ),
      true,
    );
  }

  await clickHostElement(projectTabLink(config.projectId));
  await untilWorkspaceProject(config.projectId);
  pass(
    "conversation rows preview and pin correctly, reset selection on project switch, and delete only the selected tabs",
  );
}

async function hostReloads(): Promise<void> {
  for (const trigger of ["tray", "crash"] as const) {
    await goToChat();
    await openMainView(`${EXTENSION_IDS.sample}:app`);
    const main = await untilFrame(EXTENSION_IDS.sample, "mainView");
    const storageUri = await api<string>(main, "return api.context.get().extension.storageUri;");
    await api(
      main,
      `window.watchEvents = []; await window.startWatching(${JSON.stringify(`${storageUri}/watched.json`)});`,
    );
    const before = await serviceState();
    const neverRequests = (state: typeof before) =>
      state.requests.filter((line) => line === "GET /never").length;
    void api(
      main,
      `return api.http.request({ url: ${JSON.stringify(`${config.testServiceUrl}/never`)} });`,
    ).catch(() => undefined);
    await until(
      async () => neverRequests(await serviceState()) > neverRequests(before),
      "the pending request",
    );
    const neverClosed = before.neverClosed;
    const previousFrames = frames();
    const oldViews = previousFrames.filter((frame) => !frame.embedded).map((frame) => frame.view);
    const oldIframes = previousFrames
      .filter((frame) => frame.embedded)
      .map((frame) => frame.frameId);
    const oldContents = oldViews.map((view) => view.webContents);
    const proxyPorts = runtime().egressProxyPorts();
    assert.ok(proxyPorts.length > 0, "there are extension proxies to close");
    if (trigger === "tray") await hooks.openChatFromTray();
    else host().forcefullyCrashRenderer();
    await until(
      () => oldContents.every((contents) => contents.isDestroyed()),
      "old extension WebContents to be destroyed",
    );
    await until(
      () => oldIframes.every((frameId) => !runtime().registry.get(frameId)),
      "old iframe registrations to be released",
    );
    const children = hooks.mainWindow()!.contentView.children;
    assert.ok(
      oldViews.every((view) => !children.includes(view)),
      "old extension views are detached",
    );
    await until(async () => {
      const closed = await Promise.all(
        proxyPorts.map(
          (port) =>
            new Promise<boolean>((resolve, reject) => {
              const socket = connect(port, "127.0.0.1");
              socket.once("connect", () => {
                socket.destroy();
                resolve(false);
              });
              socket.once("error", (error: NodeJS.ErrnoException) => {
                if (error.code === "ECONNREFUSED") resolve(true);
                else reject(error);
              });
            }),
        ),
      );
      return closed.every(Boolean);
    }, "old extension proxies to close");
    await until(
      async () => (await serviceState()).neverClosed > neverClosed,
      "the pending request to close",
    );
    await untilHost(
      "Boolean(document.querySelector('.agw-ribbon'))",
      "the recovered workspace",
      60_000,
    );
    // Ribbon 项在 extension 进入 active 时注册。Ribbon entries are registered when an extension becomes active.
    await untilHost(
      `["${EXTENSION_IDS.sample}:open", "${EXTENSION_IDS.reactTs}:open"].every((id) => document.querySelector(\`.agw-ribbon [data-entry-id="\${id}"]\`))`,
      "sample and react-ts to reactivate",
    );
    assert.equal(
      frames(EXTENSION_IDS.sample).filter((frame) => frame.kind === "background").length,
      1,
    );
    const hooksLog = await readJson<string[]>(join(storage(EXTENSION_IDS.sample), "hooks.json"));
    assert.equal(hooksLog.filter((entry) => entry.startsWith("onInstalled")).length, 2);
    pass(
      `host page ${trigger === "tray" ? "reloads from the tray" : "crashes"} clean up every extension resource and reactivate once`,
    );
  }
}

async function rejectedNavigation(): Promise<void> {
  await goToChat();
  await openMainView(`${EXTENSION_IDS.sample}:app`);
  const main = await untilFrame(EXTENSION_IDS.sample, "mainView");
  const before = frames().length;
  await evalHost(`location.href = "https://example.com/"; true`).catch(() => undefined);
  await delay(800);
  assert.equal(frames().length, before);
  assert.equal(
    (await api<number>(main, "return api.context.get().extension.version.length;")) > 0,
    true,
  );
  await openMainView(`${EXTENSION_IDS.undeclared}:app`);
  const page = await untilFrame(EXTENSION_IDS.undeclared, "mainView");
  const pageId = runtime().registry.get(page.frameId)!.pageId;
  await evalFrame(page, `location.href = "https://example.com/"; true`).catch(() => undefined);
  await delay(800);
  assert.equal(runtime().registry.get(page.frameId)!.pageId, pageId);
  const storageUri = await api<string>(page, "return api.context.get().extension.storageUri;");
  assert.equal(
    await errorCode(
      page,
      `const watch = await api.fs.watch(${JSON.stringify(storageUri)}, {}, () => {}); watch.dispose()`,
    ),
    "ok",
  );
  pass("rejected navigations leave extensions and their ports running");
}

async function safeMode(): Promise<void> {
  const appearance = await storedAppearance();
  const css = await evalHost<boolean>('Boolean(document.querySelector("style[data-agw-theme]"))');
  await hooks.reloadWithoutExtensions();
  assert.deepEqual(
    await storedAppearance(),
    css ? { ...appearance, theme: "default" } : appearance,
  );
  await untilHost(
    "Boolean(document.querySelector('.agw-ribbon'))",
    "the reloaded workspace",
    60_000,
  );
  await delay(1000);
  assert.equal(runtime().registry.all().length, 0);
  assert.equal(runtime().egressProxyPorts().length, 0);
  await goToExtensions();
  await untilHost(
    `Boolean(document.querySelector('[data-testid="safe-mode"]'))`,
    "the safe mode banner",
  );
  await clickText("Resume extensions");
  await untilStatus(EXTENSION_IDS.sample, "Active");
  assert.equal(
    frames(EXTENSION_IDS.sample).filter((frame) => frame.kind === "background").length,
    1,
  );
  pass("Reload without extensions enters safe mode, and Resume reactivates");
}

async function uninstallBundled(): Promise<void> {
  await goToExtensions();
  await clickHost(
    `[data-extension-id="${EXTENSION_IDS.excalidraw}"] button[aria-label="Uninstall"]`,
  );
  await clickHost("#extension-delete-data");
  await clickText("Uninstall", OPEN_DIALOG);
  await untilHost(
    `!document.querySelector('[data-extension-id="${EXTENSION_IDS.excalidraw}"]')`,
    "Excalidraw to leave the list",
  );
  assert.equal(existsSync(storage(EXTENSION_IDS.excalidraw)), false);
  assert.equal(frames(EXTENSION_IDS.excalidraw).length, 0);
  const settings = await readJson<SettingsFile>(join(config.userData, "settings.json"));
  assert.deepEqual(settings.removedBundledExtensions, [EXTENSION_IDS.excalidraw]);
  assert.equal(settings.extensions[EXTENSION_IDS.excalidraw], undefined);
  pass(
    "uninstalling a bundled extension with data removes it from the list and records the removal",
  );
}

async function restartPhase(): Promise<void> {
  // 重新启动后主题与 Mode 保持。The theme and mode persist across the restart.
  const restoredAppearance = await storedAppearance();
  assert.equal(restoredAppearance.theme, SOFT_THEME);
  assert.equal(restoredAppearance.mode, "dark");
  await untilHost(
    `document.documentElement.classList.contains("dark") && getComputedStyle(document.body).backgroundColor === "rgb(33, 33, 33)"`,
    "Soft dark after the restart",
  );
  await openAppearancePage();
  assert.equal(await evalHost<string>(`${THEME_SELECT}.value`), SOFT_THEME);
  assert.equal(
    await evalHost<string | null>(
      `document.querySelector('[data-appearance-mode="dark"]').getAttribute("aria-pressed")`,
    ),
    "true",
  );
  await goToChat();
  pass("after restarting Desktop, Soft and Dark stay applied and selected");

  // 重新启动后保存的字号仍然生效，Reset all 之后恢复默认。The saved sizes still apply after the restart; Reset all restores the defaults.
  assert.equal(
    await evalHost<string>(`getComputedStyle(document.documentElement).fontSize`),
    "18px",
  );
  assert.equal(await chatParagraphSize(), "15px");
  await openSettingsPage("/settings/appearance/");
  await untilHost(`Boolean(document.getElementById("appearance-base-font-size"))`, "Appearance");
  assert.equal(await eyebrowSize(), "13.5px");
  await saveAppearance(RESET_APPEARANCE, () => clickText("Reset all"));
  pass("after restarting Desktop, the saved sizes {18, 15} apply and Reset all restores 16px");

  // Markdown 设置在重新启动后保持：文档字号 20 与基础字号 16（重置后）和重启前的基础字号 18 都不同；最后恢复默认，
  // 供 performance 阶段使用。
  // The Markdown settings persist across the restart: document size 20 differs from the base size 16 (after the
  // reset) and from the base size 18 saved before the restart; the defaults are restored at the end for the
  // performance phase.
  assert.deepEqual(await readJson<unknown>(TEXT_EDITOR_SETTINGS_FILE), {
    ...TEXT_EDITOR_DEFAULTS,
    documentFontSize: 20,
  });
  const restored = await openedViewSizes();
  assert.equal(restored.mixed, "20px");
  assert.equal(restored.preview, "20px");
  // Source 的字号来自 Appearance（重置后基础字号 16），与 Markdown 设置无关。Source's size comes from Appearance (base 16
  // after the reset), independent of the Markdown settings.
  assert.equal(restored.source, "14px");
  const page = await openTextEditorSettings();
  assert.equal(
    await evalFrame<string>(
      page,
      `document.getElementById(${JSON.stringify(DOCUMENT_SIZE_SELECT)}).value`,
    ),
    "20",
  );
  await clickInFrame(page, settingsButton("Reset all"));
  await untilTextEditorSettings(
    TEXT_EDITOR_DEFAULTS,
    "Reset all in settings.json after the restart",
  );
  const defaults = await openedViewSizes();
  assert.equal(defaults.mixed, "16px");
  assert.equal(defaults.source, "14px");
  pass(
    "after restarting Desktop, the Markdown document size 20 applies to Mixed and Preview while Source keeps the Appearance size, and Reset all restores 16px",
  );

  await goToExtensions();
  await untilStatus(EXTENSION_IDS.markdown, "Active", 30_000);
  assert.equal(
    await evalHost<boolean>(
      `Boolean(document.querySelector('[data-extension-id="${EXTENSION_IDS.excalidraw}"]'))`,
    ),
    false,
  );
  await openFileInTree("diagram.excalidraw");
  // 卸载的 Excalidraw 不再提供查看器，文件只由 Source 打开，标题行没有切换按钮。The uninstalled Excalidraw contributes no
  // viewer, so only Source opens the file, without the switch in the title row.
  await sourceShowing(sourceIncludes('"elements"'), "diagram.excalidraw in Source");
  assert.deepEqual(await evalHost<string[]>(FILE_VIEWER_TABS), []);
  pass(
    "after restarting Desktop, the Markdown extension activates and the uninstalled Excalidraw stays absent, leaving Source alone",
  );

  await goToExtensions();
  await untilStatus(EXTENSION_IDS.sample, "Active", 30_000);
  assert.equal(
    frames(EXTENSION_IDS.sample).filter((frame) => frame.kind === "background").length,
    1,
  );
  const hooksLog = await readJson<string[]>(join(storage(EXTENSION_IDS.sample), "hooks.json"));
  assert.equal(hooksLog.at(-1), "activate");
  assert.equal(hooksLog.filter((entry) => entry.startsWith("onInstalled")).length, 2);
  pass("after restarting Desktop, sample activates once without onInstalled");

  await disable(EXTENSION_IDS.sample);
  await untilStatus(EXTENSION_IDS.sample, "Disabled", 10_000);
  await goToChat();
  assert.equal(
    await evalHost<boolean>(
      `Boolean(document.querySelector('.agw-ribbon [data-entry-id^="${EXTENSION_IDS.sample}:"]'))`,
    ),
    false,
  );
  assert.equal(frames(EXTENSION_IDS.sample).length, 0);
  await goToExtensions();
  await clickHost(`[data-extension-id="${EXTENSION_IDS.sample}"] button[aria-label="Uninstall"]`);
  await clickHost("#extension-delete-data");
  await clickText("Uninstall", OPEN_DIALOG);
  await until(
    () =>
      !existsSync(join(config.userData, "extensions", "packages", EXTENSION_IDS.sample)) &&
      !existsSync(storage(EXTENSION_IDS.sample)),
    "the install and data directories to be removed",
  );
  pass("disabling removes entries and frames, and uninstalling with data removes both directories");

  await enable(EXTENSION_IDS.bareRepository, "Git");
  await untilStatus(EXTENSION_IDS.bareRepository, "Active");
  await serverExtensionRestart();
}

async function serverExtensionLifecycle(): Promise<void> {
  await goToChat();
  await clickHostElement(projectTabLink(config.projectId));
  await untilWorkspaceProject(config.projectId);
  const { id, name, displayName, versionV1, releaseHashV1 } = config.serverExtension;
  assert.equal((await serverExtensionStatus()).isEnabled, false);
  const disabledCatalog = await serverExtensionRequest<{ extensions: { id: string }[] }>(
    "GET",
    "/api/extensions/catalog",
  );
  assert.equal(
    disabledCatalog.extensions.some((extension) => extension.id === id),
    false,
  );
  await setServerExtensionEnabled(true);
  const initial = await until(
    async () =>
      (await runtime().listExtensions()).find(
        (extension) => extension.id === id && extension.serverAvailable === true,
      ) ?? null,
    "the Server extension catalog entry",
    60_000,
  );
  assert.equal(initial.source, "server");
  assert.equal(initial.releaseHash, releaseHashV1);
  assert.equal(initial.manifest?.version, versionV1);
  assert.equal(initial.enabled, false);
  const syncMetricName = "agw.desktop.extensions.server_sync";
  const syncMetricExpression = `(() => {
    const entries = performance.getEntriesByName(${JSON.stringify(syncMetricName)});
    const success = entries.find((entry) => entry.detail?.result === "success");
    return success ? { result: success.detail.result, durationMs: success.duration, retained: entries.length } : null;
  })()`;
  await untilHost(`Boolean(${syncMetricExpression})`, "the successful Server sync measurement");
  const syncMetric = await evalHost<{
    result: string;
    durationMs: number;
    retained: number;
  }>(syncMetricExpression);
  assert.equal(syncMetric.result, "success");
  assert.ok(Number.isFinite(syncMetric.durationMs) && syncMetric.durationMs >= 0);
  assert.equal(syncMetric.retained, 1);

  const instanceId = initial.instanceId;
  if (!initial.enabled) await enable(instanceId, displayName, id);
  await until(
    async () =>
      (await runtime().listExtensions()).find((extension) => extension.id === id)?.enabled,
    "the Server extension to be enabled in Desktop",
  );
  await goToChat();
  const ribbonEntry = `.agw-ribbon [data-entry-id="${instanceId}:open"]`;
  await untilHost(
    `Boolean(document.querySelector(${JSON.stringify(ribbonEntry)}))`,
    "the Server extension ribbon entry",
  );
  await clickHost(ribbonEntry);
  const firstFrame = await untilFrame(id, "mainView");
  assert.equal(firstFrame.embedded, config.phase === "server-extension");
  assert.equal(await api<string>(firstFrame, "return api.manifest.version;"), versionV1);
  assert.deepEqual(
    await api(
      firstFrame,
      'return await api.server.request("echo", { method: "POST", body: { value: "desktop-v1" } });',
    ),
    { value: "desktop-v1" },
  );
  const storageUri = await api<string>(
    firstFrame,
    "return api.context.get().extension.storageUri;",
  );
  const stateFile = `${storageUri}/state.txt`;
  await api(
    firstFrame,
    `await api.fs.writeFile(${JSON.stringify(stateFile)}, new TextEncoder().encode("retained")); return true;`,
  );

  await setServerExtensionEnabled(false);
  const disabledStatus = await until(async () => {
    const status = await serverExtensionStatus();
    return status.isEnabled ? null : status;
  }, "shared Server extension enablement to be disabled");
  assert.equal(disabledStatus.isEnabled, false);
  await until(
    async () =>
      (await runtime().listExtensions()).find((extension) => extension.id === id)
        ?.serverAvailable === false,
    "the disabled Server extension catalog to reach Desktop",
  );
  await until(
    () => runtime().registry.get(firstFrame.frameId) === undefined,
    "the unavailable Server extension page to close",
  );
  await untilHost(
    `!document.querySelector(${JSON.stringify(ribbonEntry)})`,
    "the unavailable Server extension ribbon entry to be removed",
  );
  const disabledResponse = await fetch(new URL(`/api/ext/${name}/echo`, config.hostUrl), {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.firstToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ value: "disabled" }),
  });
  assert.equal(disabledResponse.ok, false);

  await setServerExtensionEnabled(true);
  const enabledStatus = await until(async () => {
    const status = await serverExtensionStatus();
    return status.isEnabled ? status : null;
  }, "shared Server extension enablement to be restored");
  assert.equal(enabledStatus.isEnabled, true);
  await until(
    async () =>
      (await runtime().listExtensions()).find((extension) => extension.id === id)
        ?.serverAvailable === true,
    "the enabled Server extension catalog to reach Desktop",
  );
  await untilHost(
    `Boolean(document.querySelector(${JSON.stringify(ribbonEntry)}))`,
    "the enabled Server extension ribbon entry",
  );
  await clickHost(ribbonEntry);
  const restoredFrame = await untilFrame(id, "mainView");
  assert.notEqual(restoredFrame.frameId, firstFrame.frameId);
  assert.deepEqual(
    await api(
      restoredFrame,
      'return await api.server.request("echo", { method: "POST", body: { value: "restored" } });',
    ),
    { value: "restored" },
  );
  assert.equal(
    await api<string>(
      restoredFrame,
      `return new TextDecoder().decode(await api.fs.readFile(${JSON.stringify(stateFile)}));`,
    ),
    "retained",
  );
  const hostInstanceId = runtime().registry.hostInstanceId;
  assert.ok(hostInstanceId);
  await evalHost(
    `window.agwDesktop.destroyExtensionFrame(${JSON.stringify(hostInstanceId)}, ${JSON.stringify(restoredFrame.frameId)}).then(() => true)`,
  );
  await until(
    () => runtime().registry.get(restoredFrame.frameId) === undefined,
    "the Server main view to close before opening its file viewer",
  );
  await openFileInTree("readme.md");
  const fileViewerId = `${instanceId}:viewer`;
  await selectViewer(fileViewerId);
  const dirtyFrame = await untilViewerFrame(id, "viewer");
  await api(
    dirtyFrame,
    'await api.workspace.setUnsavedChanges(true); window.floatingChatHandle = await api.chat.createFloatingChat({ context: { projectRelativePath: "readme.md" } }); return true;',
  );
  await untilHost(
    unsavedIn(fileViewerId),
    "the Server extension file viewer to report unsaved changes",
  );
  pass(
    "Server extension catalog sync, authenticated requests and data persistence use the production bridge",
  );
}

async function serverExtensionContextSwitchRace(): Promise<void> {
  const { id, releaseHashV1, releaseHashV2, versionV1 } = config.serverExtension;
  const dirtyFrame = await untilViewerFrame(id, "viewer");
  const dirtyFrameRegistration = runtime().registry.get(dirtyFrame.frameId);
  assert.ok(dirtyFrameRegistration);
  assert.equal(dirtyFrameRegistration.releaseHash, releaseHashV1);
  const fileViewerId = `${dirtyFrameRegistration.instanceId}:viewer`;
  await untilHost(
    unsavedIn(fileViewerId),
    "the old Server file viewer to remain dirty before the update",
  );

  const previousStages = new Set(await serverPackageStagingEntries());
  await setServerCatalogDelay(true);
  const switchResponse = await fetch(
    `${config.testServiceUrl}/__test/server-extension-version?version=1.0.1`,
    { method: "POST" },
  );
  assert.equal(switchResponse.status, 204);
  await evalHost("window.dispatchEvent(new Event('focus')); true");
  await until(
    async () => {
      const state = await serviceState();
      return state.hub.pendingCatalog > 0 ? state.hub : null;
    },
    "the updated Server catalog request to reach the proxy",
    60_000,
  );
  const pausePid =
    process.platform === "win32"
      ? null
      : await until(extensionHostPid, "the Extension Host that caches Server packages");
  await setServerCatalogDelay(false);
  const stagingEntry = await until(
    async () =>
      (await serverPackageStagingEntries()).find((entry) => !previousStages.has(entry)) ?? null,
    "the new Server release to enter the main-process cache",
    60_000,
  );

  // 暂停实际写入缓存的进程，直到配置切换完成。Pause the process writing the real cache until the profile switch completes.
  if (pausePid !== null) process.kill(pausePid, "SIGSTOP");
  try {
    await switchServerProfile("Local", "readme.md");
    assert.ok(
      (await serverPackageStagingEntries()).includes(stagingEntry),
      "the Server catalog application should still be in flight after the profile switch",
    );
  } finally {
    if (pausePid !== null) process.kill(pausePid, "SIGCONT");
  }
  const staleRelease = await until(
    async () => {
      const pendingStages = await serverPackageStagingEntries();
      const current = (await runtime().listExtensions()).find((extension) => extension.id === id);
      return !pendingStages.includes(stagingEntry) &&
        current?.releaseHash === releaseHashV2 &&
        current.serverAvailable === false
        ? current
        : null;
    },
    "the stale Server source to remain unavailable after the context switch",
    60_000,
  );
  assert.equal(staleRelease.manifest?.version, config.serverExtension.versionV2);
  assert.equal(await serverPackageCacheHas(releaseHashV2), true);
  assert.equal(runtime().registry.get(dirtyFrame.frameId)?.releaseHash, releaseHashV1);
  assert.equal(await api<string>(dirtyFrame, "return api.manifest.version;"), versionV1);
  assert.equal(await evalFrame<string | null>(dirtyFrame, "window.loadedFile"), "readme.md");
  await untilHost(
    `!${viewerTab(fileViewerId)}`,
    "the unavailable Server file viewer contribution to be withdrawn",
  );
  await untilHost(
    `!document.querySelector(${JSON.stringify(`.agw-ribbon [data-entry-id="${dirtyFrameRegistration.instanceId}:open"]`)})`,
    "the unavailable Server ribbon contribution to be withdrawn",
  );
  const contextError = /^ERR_(?:CONNECTION_CHANGED|EXTENSION_DISABLED)$/u;
  assert.match(
    await errorCode(dirtyFrame, 'await api.chat.composer.insertText("new Server")'),
    contextError,
  );
  assert.match(await errorCode(dirtyFrame, "await window.floatingChatHandle.open()"), contextError);
  await api(dirtyFrame, "await api.workspace.setUnsavedChanges(false); return true;");
  await goToChat();
  await until(
    () => runtime().registry.get(dirtyFrame.frameId) === undefined,
    "the discarded dirty Server frame to close",
  );

  await switchServerProfile(config.remoteProfile.name);
  const restored = await until(
    async () => {
      const current = (await runtime().listExtensions()).find((extension) => extension.id === id);
      return current?.serverAvailable === true && current.releaseHash === releaseHashV2
        ? current
        : null;
    },
    "the current Server profile to synchronize its extension after the switch",
    60_000,
  );
  assert.equal(restored.manifest?.version, config.serverExtension.versionV2);
  pass(
    "a profile change keeps the old dirty Server frame unavailable and blocks Chat capabilities",
  );
}

async function serverExtensionCacheRetry(frameId: string): Promise<void> {
  if (process.platform === "win32" || process.getuid?.() === 0) {
    console.log("SKIP cache write retry: directory permissions cannot block this process");
    return;
  }
  const { id, releaseHashV2 } = config.serverExtension;
  const hostInstanceId = runtime().registry.hostInstanceId;
  assert.ok(hostInstanceId);
  await evalHost(
    `window.agwDesktop.destroyExtensionFrame(${JSON.stringify(hostInstanceId)}, ${JSON.stringify(frameId)}).then(() => true)`,
  );
  await until(
    () => runtime().registry.get(frameId) === undefined,
    "the Server extension frame to close before retrying its package cache",
  );

  const packageDirectory = join(config.userData, "extensions", "server-packages");
  await rm(join(packageDirectory, releaseHashV2), { recursive: true, force: true });
  await setServerExtensionEnabled(false);
  await evalHost("window.dispatchEvent(new Event('focus')); true");
  await until(
    async () =>
      (await runtime().listExtensions()).find((extension) => extension.id === id)
        ?.serverAvailable === false,
    "the disabled catalog to reach Desktop before the package retry",
  );

  const catalogRequestCount = (await serviceState()).hub.catalogRequests.length;
  await chmod(packageDirectory, 0o555);
  try {
    await setServerExtensionEnabled(true);
    await evalHost("window.dispatchEvent(new Event('focus')); true");
    const failed = await until(
      async () => {
        const current = (await runtime().listExtensions()).find((extension) => extension.id === id);
        return current?.releaseHash === releaseHashV2 &&
          current.validation === "invalid" &&
          current.serverAvailable === false
          ? current
          : null;
      },
      "the main-process Server package cache failure to reach the extension catalog",
      60_000,
    );
    assert.ok(
      failed.errors.some((item) => /EACCES|permission denied/iu.test(item.message)),
      `Expected a cache permission error, got ${JSON.stringify(failed.errors)}`,
    );
  } finally {
    await chmod(packageDirectory, 0o755);
  }

  const failedRequests = (await serviceState()).hub.catalogRequests.slice(catalogRequestCount);
  assert.ok(failedRequests.some((request) => request.includes("afterRevision=")));
  const retryRequestCount = (await serviceState()).hub.catalogRequests.length;
  await delay(250);
  await evalHost("window.dispatchEvent(new Event('focus')); true");
  const recovered = await until(
    async () => {
      const current = (await runtime().listExtensions()).find((extension) => extension.id === id);
      return current?.releaseHash === releaseHashV2 && current.serverAvailable === true
        ? current
        : null;
    },
    "the next full catalog fetch to recover the cached Server release",
    60_000,
  );
  assert.equal(recovered.validation, "valid");
  const retryRequests = (await serviceState()).hub.catalogRequests.slice(retryRequestCount);
  assert.ok(retryRequests.length > 0, "a follow-up Server catalog request should be observed");
  assert.equal(retryRequests[0]?.includes("afterRevision="), false);
  pass("a failed Server package cache write retries from a full catalog and recovers");
}

async function serverExtensionRestart(): Promise<void> {
  await goToChat();
  const { id, displayName, versionV2, releaseHashV1, releaseHashV2 } = config.serverExtension;
  const cachedReleaseHash = config.phase === "restart" ? releaseHashV1 : releaseHashV2;
  await until(
    async () => {
      const state = await serviceState();
      return state.hub.pendingCatalog > 0 ? state.hub : null;
    },
    "the startup Server catalog request to wait in the proxy",
    60_000,
  );
  assert.equal(await serverPackageCacheHas(cachedReleaseHash), true);
  const hostInstanceId = runtime().registry.hostInstanceId;
  assert.ok(hostInstanceId);
  await showSidebarView(
    `${EXTENSION_IDS.bareRepository}:explorer`,
    `${EXTENSION_IDS.bareRepository}:repositories`,
  );
  const localFrame = await untilFrame(EXTENSION_IDS.bareRepository, "sidebarView");
  await evalHost(
    `window.agwDesktop.destroyExtensionFrame(${JSON.stringify(hostInstanceId)}, ${JSON.stringify(localFrame.frameId)}).then(() => true)`,
  );
  await until(
    () => runtime().registry.get(localFrame.frameId) === undefined,
    "the local extension frame to close through the Desktop bridge",
  );
  assert.equal(await serverPackageCacheHas(cachedReleaseHash), true);
  await evalHost(
    `window.agwDesktop.releaseExtensionResources(${JSON.stringify(hostInstanceId)}, ${JSON.stringify(EXTENSION_IDS.bareRepository)}).then(() => true)`,
  );
  assert.equal(await serverPackageCacheHas(cachedReleaseHash), true);
  await setServerCatalogDelay(false);

  const extension = await until(
    async () => {
      const current = (await runtime().listExtensions()).find((item) => item.id === id);
      return current?.serverAvailable === true && current.releaseHash === releaseHashV2
        ? current
        : null;
    },
    "the Server package discovered after Host restart",
    60_000,
  );
  assert.equal(extension.source, "server");
  assert.equal(extension.manifest?.version, versionV2);
  assert.equal(await serverPackageCacheHas(releaseHashV2), true);
  if (!extension.enabled) await enable(extension.instanceId, displayName, id);
  await until(
    async () => (await runtime().listExtensions()).find((item) => item.id === id)?.enabled ?? null,
    "the Server extension to be enabled in Desktop",
  );

  const ribbonEntry = `.agw-ribbon [data-entry-id="${extension.instanceId}:open"]`;
  await untilHost(
    `Boolean(document.querySelector(${JSON.stringify(ribbonEntry)}))`,
    "the restarted Server extension ribbon entry",
  );
  await clickHost(ribbonEntry);
  const frame = await untilFrame(id, "mainView");
  assert.equal(frame.embedded, config.phase === "server-restart");
  assert.equal(await api<string>(frame, "return api.manifest.version;"), versionV2);
  assert.deepEqual(
    await api(
      frame,
      'return await api.server.request("echo", { method: "POST", body: { value: "desktop-after-server-restart" } });',
    ),
    { value: "desktop-after-server-restart" },
  );
  await serverExtensionCacheRetry(frame.frameId);
  pass("Desktop syncs the startup-discovered extension package after the Server Host restarts");
}

async function localSkillsImport(): Promise<void> {
  type ServerSkill = {
    name: string;
    kind: "BuiltIn" | "Local" | "Remote";
    isBuiltIn: boolean;
    sourceDigest?: string | null;
  };
  function row(name: string): string {
    return `[...(${OPEN_DIALOG})?.querySelectorAll('tbody tr') ?? []].find((item) => item.cells[1]?.textContent.trim() === ${JSON.stringify(name)})`;
  }
  function shows(name: string, text: string): string {
    return `(${row(name)})?.textContent.includes(${JSON.stringify(text)})`;
  }
  function checkbox(name: string, enabledOnly = false): string {
    return `(${row(name)})?.querySelector('[role="checkbox"]${enabledOnly ? ":not(:disabled)" : ""}')`;
  }
  async function importTwo(): Promise<void> {
    await clickHostElement(
      `[...(${OPEN_DIALOG})?.querySelectorAll('button:not(:disabled)') ?? []].find((item) => item.textContent.trim() === 'Import (2)')`,
    );
  }
  await evalHost(`location.assign('/desktop/skills/'); true`);
  await clickText("Scan ~/.agents/skills");
  const scannedStates = [
    shows("alpha", "New"),
    shows("beta", "Changed"),
    shows("broken", "Invalid"),
    shows("remote-conflict", "Conflict"),
    shows("remote-conflict", "A remote skill already uses this name."),
  ].join(" && ");
  await untilHost(scannedStates, "the scanned local skill states");
  assert.equal(await evalHost(`${checkbox("alpha")}?.getAttribute('aria-checked')`), "true");
  assert.equal(await evalHost(`${checkbox("beta")}?.getAttribute('aria-checked')`), "false");
  assert.equal(await evalHost(shows("broken", "SKILL.md is missing.")), true);
  assert.equal(await evalHost(`${checkbox("broken")}?.disabled`), true);
  assert.equal(await evalHost(`${checkbox("remote-conflict")}?.disabled`), true);
  assert.equal(
    await evalHost(`${checkbox("remote-conflict")}?.getAttribute('aria-checked')`),
    "false",
  );
  const remoteSkill = (await hostApi<ServerSkill[]>("/api/skills")).find(
    ({ name }) => name === "remote-conflict",
  );
  assert.equal(remoteSkill?.kind, "Remote");
  assert.equal(remoteSkill?.isBuiltIn, false);
  pass(
    "The local skills dialog selects New, leaves Changed unchecked, and explains Conflict and Invalid",
  );

  const scan = await evalHost<LocalSkillScan>("window.agwDesktop.scanLocalSkills()");
  await clickHostElement(checkbox("beta", true));
  await importTwo();
  await untilHost(
    `${shows("alpha", "Imported")} && ${shows("beta", "Updated")} && ${shows("alpha", "Synced")} && ${shows("beta", "Synced")}`,
    "imported and updated skills to become Synced",
  );
  const serverSkills = await hostApi<ServerSkill[]>("/api/skills");
  for (const name of ["alpha", "beta"]) {
    const digest = scan.skills.find((skill) => skill.name === name)?.sourceDigest;
    assert.ok(digest);
    assert.equal(serverSkills.find((skill) => skill.name === name)?.sourceDigest, digest);
  }
  pass("The dialog imports alpha, updates beta, and displays both as Synced");

  for (const name of ["gamma", "zeta"]) {
    const directory = join(scan.directory, name);
    await mkdir(directory);
    await writeFile(
      join(directory, "SKILL.md"),
      `---\nname: ${name}\ndescription: Local ${name}.\n---\nLocal instructions.\n`,
    );
  }
  await clickText("Rescan", OPEN_DIALOG);
  await untilHost(`${shows("gamma", "New")} && ${shows("zeta", "New")}`, "new gamma and zeta");
  const gamma = await evalHost<LocalSkillPackage>(`window.agwDesktop.packLocalSkill('gamma')`);
  const form = new FormData();
  form.set("Name", gamma.name);
  form.set("Description", gamma.description);
  form.set("Kind", "Local");
  form.set("SourceDigest", gamma.sourceDigest);
  form.set("Archive", new Blob([new Uint8Array(gamma.bytes)]), gamma.fileName);
  await hostSend("POST", "/api/skills", form);

  await importTwo();
  await untilHost(
    `${shows("gamma", "Skill 'gamma' already exists.")} && ${shows("gamma", "Synced")} && ${shows("zeta", "New")}`,
    "the conflict result and the pending skill",
  );
  assert.equal(await evalHost(`(${row("zeta")})?.cells[5]?.textContent.trim()`), "");
  assert.equal(
    (await hostApi<ServerSkill[]>("/api/skills")).some(({ name }) => name === "zeta"),
    false,
  );
  pass("A concurrent import reports the gamma conflict and stops before processing zeta");
}

async function run(): Promise<void> {
  await boot();
  if (config.phase === "marketplace") {
    const catalogs = await Promise.all(Array.from({ length: 4 }, () => runtime().listExtensions()));
    for (const catalog of catalogs) {
      assert.ok(catalog.some((entry) => entry.id === EXTENSION_IDS.markdown));
    }
    pass("concurrent extension listings complete while the Server catalog synchronizes");
    await bundledDefaults();
    await installOptionalExtensions();
    return;
  }
  if (config.phase === "isolation") {
    await bundledDefaults();
    await sidebarFocusAndLayout();
    await enableSample();
    await utilityRecovery();
    await busyExtension();
    return;
  }
  if (config.phase === "local-skills") {
    await localSkillsImport();
    return;
  }
  if (config.phase === "themes") {
    await bundledDefaults();
    await installOptionalExtensions();
    await enableSample();
    await hostScaling();
    await themeSelection();
    await cssThemes();
    await enable(EXTENSION_IDS.cssTheme, "CSS Themes");
    await untilStatus(EXTENSION_IDS.cssTheme, "Active");
    await goToChat();
    await applyAppearanceInPlace({ theme: `${EXTENSION_IDS.cssTheme}:cover` });
    await untilHost(
      'getComputedStyle(document.querySelector(".agw-ribbon-item")).visibility === "hidden"',
      "the cover theme to hide the Ribbon buttons",
    );
    await safeMode();
    await untilAppearanceApplied({ theme: "default" });
    await goToChat();
    assert.equal(
      await hostStyle('document.querySelector(".agw-ribbon-item")', "visibility"),
      "visible",
    );
    pass("Reload without extensions restores usable controls after a CSS theme hides them");
    return;
  }
  if (config.phase === "workspace-menu") {
    await bundledDefaults();
    await bareRepositoryWorkflow();
    return;
  }
  if (config.phase === "iframe-editors") {
    await textCodecBridge();
    await bundledDefaults();
    await installOptionalExtensions();
    await filesView();
    await monacoDiffAndComments();
    await imageViewer();
    await excalidrawEditor();
    await markdownMedia();
    await textEditorPreview();
    await textEditorMarkdown();
    await mixedEncodingInfo();
    await mixedInteractions();
    await markdownOutline();
    await markdownSearch();
    await markdownOutlineResize();
    await sourceEditing();
    await conflictsAndRefresh();
    await todoEditorFixture();
    return;
  }
  if (config.phase === "server-extension") {
    await serverExtensionLifecycle();
    await serverExtensionContextSwitchRace();
    return;
  }
  if (config.phase === "server-restart") {
    await serverExtensionRestart();
    return;
  }
  if (config.phase === "frame-visibility") {
    await bundledDefaults();
    await sidebarFocusAndLayout();
    await enableSample();
    await processIsolation();
    await viewsAndLayout();
    await unresponsiveIframe();
    await bareRepositoryWorkflow();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const settings = await openTextEditorSettings();
      await chooseInSettings(settings, DOCUMENT_SIZE_SELECT, "20");
      await clickInFrame(settings, settingsButton("Reset document font size"));
      await untilTextEditorSettings(TEXT_EDITOR_DEFAULTS, "the reset document size");
      await goToChat();
      await openFileInTree("src/app.ts");
      await sourceShowing(sourceIncludes("function"), "app.ts after closing Settings");
    }
    pass("Source renders after repeated Settings changes and native confirmation windows");
    return;
  }
  if (config.phase === "restart") {
    await restartPhase();
    return;
  }
  if (config.phase === "documents-peer") {
    await openFileInTree("concurrent.txt");
    await sourceShowing(sourceIncludes("original"), "the second Desktop's copy");
    moveSourceCursor("end");
    await untilHost(
      `${SOURCE_STATUS}.startsWith("Ln 1, Col 9")`,
      "the second Desktop's end position",
    );
    await typeInSource(" peer");
    await untilHost(SOURCE_UNSAVED, "the second Desktop's edit");
    saveInSource();
    await untilHost(saveStatusIs("saved"), "the second Desktop's save");
    return;
  }
  if (config.phase === "documents") {
    await goToExtensions();
    await untilStatus(EXTENSION_IDS.markdown, "Active");
    await goToChat();
    await openFileInTree("notes/edit.md");
    const first = await mixedShowing(
      `Boolean(${mixedBlock("Second paragraph", "p")})`,
      "the first document",
    );
    const original = await serviceState();
    await openFileInTree("notes/plain.md");
    await mixedShowing(
      `!Boolean(${mixedBlock("Second paragraph", "p")}) && ${MIXED_READY}`,
      "the second document",
    );
    await openFileInTree("notes/edit.md");
    const again = await mixedShowing(
      `Boolean(${mixedBlock("Second paragraph", "p")})`,
      "the restored document",
    );
    assert.equal(again.frameId, first.frameId);
    await selectViewer(MARKDOWN_VIEWER);
    const preview = await untilViewerFrame(EXTENSION_IDS.markdown, "preview");
    await until(
      () =>
        evalFrame<boolean>(
          preview,
          `document.querySelector("article.markdown-body h1")?.textContent === "Mixed sample"`,
        ),
      "the shared document in Preview",
    );
    await selectViewer("source");
    await sourceShowing(sourceIncludes("Mixed sample"), "a shared Markdown file in Source");
    const current = await serviceState();
    assert.equal(current.hub.files.downloads - original.hub.files.downloads, 1);
    pass("A → B → A reuses the Mixed page and shares saved content with Preview and Source");
    await sharedMarkdownDraft();
    await concurrentEditors();
    await switchDuringComposition();
    await largeSourceDecorations();
    await longTableNavigation();
    for (let i = 0; i < 20; i++) {
      await evalHost(`${treeItem("folder-" + i)}.click(); true`);
      await untilHost(`Boolean(${treeItem("child-" + i + ".txt")})`, "the newly expanded folder");
    }
    await textEditorMarkdown();
    await conflictsAndRefresh();
    await editDuringSave();
    await evalHost(`(() => {
      const directory = ${treeItem("many-files")};
      directory.scrollIntoView({block:"center"});
      directory.click();
      return true;
    })()`);
    const rows = `document.querySelectorAll('.agw-file-tree [data-file-path]')`;
    const treeState = () =>
      evalHost<string>(`JSON.stringify({
      count: ${rows}.length, first: ${rows}[0]?.getAttribute("data-file-path"),
      last: ${rows}[${rows}.length-1]?.getAttribute("data-file-path"),
      focused: document.activeElement?.getAttribute("data-file-path"),
      offset: document.querySelector('.agw-file-scroll')?.scrollTop,
      height: document.querySelector('.agw-file-scroll')?.scrollHeight,
    })`);
    await until(
      () => evalHost<boolean>(`Boolean(document.querySelector('[data-file-path^="many-files/"]'))`),
      "a virtualized file",
      5000,
      treeState,
    );
    assert.ok(await evalHost<boolean>(`${rows}.length < 100`));
    await evalHost(`${rows}[0].focus(); true`);
    pressHostKey("End");
    await until(
      () => evalHost<boolean>(`document.activeElement === ${rows}[${rows}.length - 1]`),
      "keyboard focus on the final file",
      5000,
      treeState,
    );
    pressHostKey("Home");
    await until(
      () =>
        evalHost<boolean>(
          `document.activeElement === ${rows}[0] && document.querySelector('.agw-file-scroll').scrollTop < 10`,
        ),
      "keyboard focus on the first file",
      5000,
      treeState,
    );
    pass("20 expanded folders survive saves, and Home and End focus virtualized rows");
    return;
  }
  if (config.phase === "performance" || config.phase === "long-code") {
    await goToExtensions();
    await untilStatus(EXTENSION_IDS.markdown, "Active");
    await goToChat();
    if (config.phase === "long-code") await longCodePhase();
    else await performancePhase();
    return;
  }
  await beforeEnabling();
  await textCodecBridge();
  await bundledDefaults();
  await installOptionalExtensions();
  const workspaceTabsFixture = await workspaceTabs();
  await desktopConversationRangeDeletion(
    workspaceTabsFixture.secondProject,
    workspaceTabsFixture.secondProjectPreviewTab,
  );
  await workspaceTabsRestore(workspaceTabsFixture);
  await bareRepositoryWorkflow();
  await enableSample();
  await processIsolation();
  await viewsAndLayout();
  await eventsViewLayout();
  await hostOverlays();
  await leaveChatRoute();
  await contextAndFiles();
  const executionTabId = await execution();
  await a2aAndHttp();
  await chatContributions(executionTabId);
  await checkFloatingChat();
  await chatMarkdown();
  await chatObserve();
  await hostConversationReadOnly();
  await undeclaredExtension();
  await hookOrderAndReload();
  await failureModes();
  await otherExtensionReadOnly();
  await badView();
  await closeReasons();
  await otherStacks();
  await zipInstall();
  await connectionChanges();
  await filesView();
  await monacoDiffAndComments();
  await markdownMedia();
  await textEditorPreview();
  await viewerOrderAndDefaults();
  await textEditorMarkdown();
  await mixedEncodingInfo();
  await mixedInteractions();
  await textEditorTypography();
  await dragHandleFirstLine();
  await markdownOutline();
  await markdownSearch();
  await markdownOutlineResize();
  await hostScaling();
  await appearanceSettings();
  await themeSelection();
  await warmMinimalismTheme();
  await markdownOutlineBackdrop();
  await sidebarThemes();
  await imagePreviewThemes();
  await memoryPreviewThemes();
  await darkModeAndExtensionViews();
  await cssThemes();
  await agentflowEdgeThemes();
  await textEditorSettings();
  await sourceEditing();
  await sourceThemeFont();
  await conflictsAndRefresh();
  await excalidrawEditor();
  await excalidrawThemes();
  await imageViewer();
  await todoEditorFixture();
  await viewReloads();
  await hostReloads();
  await rejectedNavigation();
  await safeMode();
  await uninstallBundled();
  await themeExtensionRemoval();
  await themeBeforeRestart();
  await serverExtensionLifecycle();
}

void run()
  .then(async () => {
    const marker = join(__dirname, `${config.phase}.complete`);
    if (config.phase === "marketplace") {
      // 首次读取完成时，后续扫描仍在队列中。Quit with more scans queued behind the first read.
      const reads = Array.from({ length: 4 }, () => runtime().listExtensions());
      await reads[0];
      app.quit();
      for (const catalog of await Promise.all(reads)) {
        assert.ok(catalog.some((entry) => entry.id === EXTENSION_IDS.excalidraw));
      }
      pass("pending catalog reads complete before the extension host exits");
      writeFileSync(marker, "");
      return;
    }
    await writeFile(marker, "");
    app.exit(0);
  })
  .catch((error: unknown) => {
    console.error(error);
    app.exit(1);
  });
