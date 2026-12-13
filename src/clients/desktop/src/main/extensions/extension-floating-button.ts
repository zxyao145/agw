import { BrowserWindow, Menu, screen, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { z } from "zod";

import {
  EXTENSION_FLOATING_BUTTON_CHANNEL,
  EXTENSION_FLOATING_BUTTON_SWITCH,
  type FloatingChatButtonDrag,
  type FloatingChatButtonViewState,
} from "../../shared/contracts/floating-chat";
import { isLocalId } from "../../shared/extension-manifest";
import {
  isFloatingChatButtonDrag,
  prepareFloatingChatSession,
} from "../floating-chat/floating-chat-button";
import {
  FLOATING_CHAT_BUTTON_VIEW_SIZE,
  positionForDrag,
  type FloatingChatDragStart,
} from "../floating-chat/floating-chat-geometry";
import { FLOATING_CHAT_PAGE_URL } from "../floating-chat/floating-chat-protocol";
import { ExtensionOperationError } from "./extension-ipc-result";

const buttonAction = z.strictObject({
  label: z.string().trim().min(1).max(80),
  command: z.string().max(64).refine(isLocalId, "Expected an extension command ID."),
});
const buttonBase = buttonAction.omit({ command: true }).extend({
  size: z
    .strictObject({ width: z.number().int().min(2), height: z.number().int().min(2) })
    .optional(),
  appearance: z
    .strictObject({
      icon: z.literal("Languages"),
      text: z.string().trim().min(1).max(16).optional(),
    })
    .optional(),
  menuItems: z.array(buttonAction).max(20).optional(),
  revealDesktop: z.boolean().default(false),
});
const BUTTON_VIEW_PADDING = 16;
export const FLOATING_POPUP_MIN_SIZE = { width: 280, height: 220 };

export type FloatingPopupTarget = {
  anchor: BrowserWindow;
  title: string;
  width: number;
  height: number;
  resizable: boolean;
};

export function createFloatingPopupWindow(
  target: FloatingPopupTarget,
  color: string,
  webPreferences?: Electron.WebPreferences,
) {
  const { anchor, width, height, resizable, title } = target;
  const bounds = floatingPopupBounds(anchor, width, height);
  const window = new BrowserWindow({
    ...bounds,
    title,
    show: false,
    frame: false,
    transparent: !resizable,
    backgroundColor: resizable ? color : "#00000000",
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable,
    fullscreenable: false,
    ...(resizable && {
      maximizable: false,
      minWidth: Math.min(bounds.width, FLOATING_POPUP_MIN_SIZE.width),
      minHeight: Math.min(bounds.height, FLOATING_POPUP_MIN_SIZE.height),
    }),
    webPreferences,
  });
  let anchoredBounds: Electron.Rectangle | null = null;
  const position = () => {
    if (anchor.isDestroyed() || window.isDestroyed()) return;
    const current = window.getBounds();
    if (
      resizable &&
      anchoredBounds &&
      (current.x !== anchoredBounds.x ||
        current.y !== anchoredBounds.y ||
        current.width !== anchoredBounds.width ||
        current.height !== anchoredBounds.height)
    )
      return;
    const next = floatingPopupBounds(anchor, width, height);
    if (current.width === next.width && current.height === next.height)
      window.setPosition(next.x, next.y);
    else window.setBounds(next);
    anchoredBounds = window.getBounds();
  };
  const followAnchor = () => {
    if (window.isVisible()) position();
  };
  let dragStart: FloatingChatDragStart | null = null;
  const drag = ({ phase, screenX, screenY }: FloatingChatButtonDrag) => {
    if (window.isDestroyed() || !window.isVisible()) return;
    if (phase === "start") {
      const { x, y } = window.getBounds();
      dragStart = { x, y, screenX, screenY };
      return;
    }
    if (dragStart && phase !== "cancel") {
      const area = screen.getDisplayNearestPoint({
        x: Math.round(screenX),
        y: Math.round(screenY),
      }).workArea;
      const start = { ...dragStart, x: dragStart.x - area.x, y: dragStart.y - area.y };
      const next = positionForDrag(start, screenX, screenY, area, window.getBounds());
      window.setPosition(area.x + next.x, area.y + next.y);
    }
    if (phase !== "move") dragStart = null;
  };
  window.on("blur", () => (dragStart = null));
  anchor.on("move", followAnchor);
  window.on("show", () => setFloatingButtonExpanded(anchor, true));
  window.once("closed", () => {
    anchor.off("move", followAnchor);
    setFloatingButtonExpanded(anchor, false);
  });
  return { window, anchor, position, drag };
}
const popupOptions = z.strictObject({
  view: buttonAction.shape.command,
  width: z.number().int().min(FLOATING_POPUP_MIN_SIZE.width).max(720).default(440),
  height: z.number().int().min(FLOATING_POPUP_MIN_SIZE.height).max(720).default(320),
  resizable: z.boolean().default(false),
});
const buttonOptions = z.union([
  buttonBase.extend({ command: buttonAction.shape.command }),
  buttonBase.extend({ popup: popupOptions }),
]);

export type FloatingPopup = z.infer<typeof popupOptions>;

export type ExtensionFloatingButtonWindowOptions = {
  preloadPath: string;
  pageDirectory: string;
};

export function parseFloatingButtonOptions(request: unknown): z.infer<typeof buttonOptions> {
  const parsed = buttonOptions.safeParse(request);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const field = issue.path.length ? `${issue.path.join(".")}: ` : "";
    throw new ExtensionOperationError("ERR_INVALID_ARGUMENT", `${field}${issue.message}`);
  }
  return parsed.data;
}

function buttonState(expanded?: boolean): FloatingChatButtonViewState {
  return {
    background: "Canvas",
    foreground: "CanvasText",
    border: "ButtonBorder",
    x: 0,
    y: 0,
    dragging: false,
    expanded,
  };
}

export function setFloatingButtonExpanded(window: BrowserWindow, expanded: boolean): void {
  if (!window.isDestroyed())
    window.webContents.send(`${EXTENSION_FLOATING_BUTTON_CHANNEL}:state`, buttonState(expanded));
}

/** 主进程托管的系统悬浮按钮。A system floating button owned by the main process. */
export function createExtensionFloatingButtonWindow(
  config: ExtensionFloatingButtonWindowOptions,
  options: z.infer<typeof buttonOptions>,
  anchor: Electron.Rectangle,
  actions: {
    runCommand(command: string, revealDesktop: boolean): void;
    togglePopup(view: string): void;
  },
): { window: BrowserWindow; load(): Promise<void> } {
  const { label, appearance, menuItems, revealDesktop } = options;
  const page = new URL(FLOATING_CHAT_PAGE_URL);
  page.searchParams.set("label", label);
  if (appearance) {
    page.searchParams.set("icon", appearance.icon);
    if (appearance.text !== undefined) page.searchParams.set("text", appearance.text);
  }
  const url = page.href;
  const defaultIconSize = appearance ? 38 : FLOATING_CHAT_BUTTON_VIEW_SIZE - BUTTON_VIEW_PADDING;
  const size =
    options.size ??
    (appearance?.text === undefined
      ? { width: defaultIconSize, height: defaultIconSize }
      : { width: 60, height: 30 });
  const width = size.width + BUTTON_VIEW_PADDING;
  const height = size.height + BUTTON_VIEW_PADDING;
  const area = screen.getDisplayMatching(anchor).workArea;
  if (width > area.width || height > area.height) {
    throw new ExtensionOperationError(
      "ERR_INVALID_ARGUMENT",
      "The floating button size must fit the display work area.",
    );
  }
  const session = prepareFloatingChatSession(config.pageDirectory);
  const x = area.x + Math.max(0, area.width - width - 12);
  let y = area.y + Math.max(0, area.height - height - 12);
  const occupied = BrowserWindow.getAllWindows()
    .filter((other) => other.webContents.session === session)
    .map((other) => other.getBounds());
  while (
    y - height >= area.y &&
    occupied.some(
      (bounds) =>
        x < bounds.x + bounds.width &&
        bounds.x < x + width &&
        y < bounds.y + bounds.height &&
        bounds.y < y + height,
    )
  ) {
    y -= height;
  }

  const window = new BrowserWindow({
    x,
    y,
    width,
    height,
    title: label,
    show: false,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    hasShadow: false,
    acceptFirstMouse: true,
    webPreferences: {
      session,
      preload: config.preloadPath,
      additionalArguments: [EXTENSION_FLOATING_BUTTON_SWITCH],
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.on("will-redirect", (event) => event.preventDefault());
  contents.once("render-process-gone", () => window.destroy());

  function assertButtonPage(event: IpcMainEvent | IpcMainInvokeEvent): void {
    if (event.senderFrame?.url !== url || event.senderFrame !== contents.mainFrame) {
      throw new Error("Floating button IPC is only available to its main frame.");
    }
  }

  contents.ipc.handle(`${EXTENSION_FLOATING_BUTTON_CHANNEL}:get-state`, (event) => {
    assertButtonPage(event);
    return { ...buttonState("popup" in options ? false : undefined), size };
  });
  contents.ipc.once(`${EXTENSION_FLOATING_BUTTON_CHANNEL}:ready`, (event) => {
    assertButtonPage(event);
    window.showInactive();
  });
  contents.ipc.on(`${EXTENSION_FLOATING_BUTTON_CHANNEL}:open`, (event) => {
    assertButtonPage(event);
    if ("popup" in options) actions.togglePopup(options.popup.view);
    else actions.runCommand(options.command, revealDesktop);
  });

  let start: FloatingChatDragStart | null = null;
  contents.ipc.on(`${EXTENSION_FLOATING_BUTTON_CHANNEL}:drag`, (event, drag: unknown) => {
    assertButtonPage(event);
    if (!isFloatingChatButtonDrag(drag)) throw new Error("Invalid floating button drag.");
    const { phase, screenX, screenY } = drag;
    if (phase === "start") {
      const { x, y } = window.getBounds();
      start = { x, y, screenX, screenY };
    } else if (phase === "move" && start !== null) {
      const point = { x: Math.round(screenX), y: Math.round(screenY) };
      const area = screen.getDisplayNearestPoint(point).workArea;
      const relativeStart = { ...start, x: start.x - area.x, y: start.y - area.y };
      const position = positionForDrag(relativeStart, screenX, screenY, area, { width, height });
      window.setPosition(area.x + position.x, area.y + position.y);
    } else if (phase === "end" || phase === "cancel") {
      start = null;
    }
  });

  if (menuItems?.length) {
    const menu = Menu.buildFromTemplate(
      menuItems.map((item) => ({
        label: item.label,
        click: () => actions.runCommand(item.command, revealDesktop),
      })),
    );
    contents.on("context-menu", () => menu.popup({ window }));
  }

  return { window, load: () => window.loadURL(url) };
}

/** 小窗靠近按钮并保持在屏幕的可用区域。Positions the popup near the button within the display work area. */
export function floatingPopupBounds(
  anchor: BrowserWindow,
  requestedWidth: number,
  requestedHeight: number,
): Electron.Rectangle {
  const button = anchor.getBounds();
  const area = screen.getDisplayMatching(button).workArea;
  const gap = 8;
  const width = Math.min(requestedWidth, area.width - 2 * gap);
  const above = button.y - area.y - 2 * gap;
  const below = area.y + area.height - button.y - button.height - 2 * gap;
  const placeAbove = above >= Math.min(requestedHeight, below);
  const height = Math.max(1, Math.min(requestedHeight, placeAbove ? above : below));
  const x = Math.max(
    area.x + gap,
    Math.min(button.x + button.width - width, area.x + area.width - width - gap),
  );
  const y = placeAbove ? button.y - height - gap : button.y + button.height + gap;
  return { x, y, width, height };
}
