import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow } from "electron";

import { FLOATING_CHAT_PAGE_URL } from "./floating-chat/floating-chat-protocol";

const extensionId = "01a173b5-526c-74d8-864c-b89171be84ac";
const label = "Extension shortcut";
const userData = join(__dirname, "user-data");
const storage = join(userData, "extensions", "data", extensionId);

async function until<T>(read: () => T | Promise<T>, description: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

async function run(): Promise<void> {
  const extension = join(__dirname, "resources", "extensions", extensionId);
  mkdirSync(extension, { recursive: true });
  mkdirSync(userData, { recursive: true });
  writeFileSync(
    join(extension, "manifest.json"),
    JSON.stringify({
      manifestVersion: 1,
      id: extensionId,
      name: "Floating Button Test",
      version: "1.0.0",
      background: "background.js",
      permissions: ["ui.floatingButton"],
    }),
  );
  writeFileSync(
    join(extension, "background.js"),
    `
    import { defineBackground } from "/__agw/sdk.js";
    let button;
    let clicks = 0;
    const save = (api, file, text) =>
      api.fs.writeFile(api.context.get().extension.storageUri + "/" + file, text, { overwrite: true });
    defineBackground({
      async activate(api) {
        button = await api.ui.createFloatingButton({
          label: ${JSON.stringify(label)},
          size: { width: 72, height: 44 },
          command: "primary",
          menuItems: [{ label: "Run menu command", command: "menu" }],
        });
      },
      commands: {
        primary: (_, api) => save(api, "click.txt", String(++clicks)),
        async menu(_, api) {
          await save(api, "menu.txt", "executed");
          await button.dispose();
        },
      },
    });
  `,
  );
  app.setPath("userData", userData);
  const { integrationTestHooks } = require(
    join(__dirname, "dist/main/index.js"),
  ) as typeof import("./index");
  const hooks = integrationTestHooks();
  const window = await until(hooks.mainWindow, "the Desktop main window");
  const buttonWindow = (name: string) =>
    BrowserWindow.getAllWindows().find(
      (candidate) =>
        candidate.isVisible() &&
        candidate.webContents.getURL().startsWith(`${FLOATING_CHAT_PAGE_URL}?`) &&
        new URL(candidate.webContents.getURL()).searchParams.get("label") === name,
    );
  const button = await until(() => buttonWindow(label), "the system floating button");
  const translator = await until(() => buttonWindow("翻译"), "the translator button");
  assert.deepEqual(
    await button.webContents.executeJavaScript(`(() => {
    const {width, height} = document.querySelector('button').getBoundingClientRect();
    return {width, height};
  })()`),
    { width: 72, height: 44 },
  );
  assert.deepEqual(button.getContentSize(), [88, 60]);
  assert.equal(button.isAlwaysOnTop(), true);
  assert.equal(button.getParentWindow(), null);
  await until(() => window.isVisible(), "the Desktop main window to show");
  window.close();
  assert.equal(window.isDestroyed(), false);
  assert.equal(window.isVisible(), false);
  assert.equal(button.isVisible(), true);

  const driver = spawn(join(__dirname, "native-mouse"), [], { stdio: ["pipe", "pipe", "inherit"] });
  const driverClosed = once(driver, "exit");
  const responses = createInterface({ input: driver.stdout })[Symbol.asyncIterator]();
  const input = async (type: string, x = 0, y = 0, keyCode?: number) => {
    driver.stdin.write(`${JSON.stringify({ type, x, y, keyCode })}\n`);
    const response = await responses.next();
    assert.ok(!response.done, "The native input driver is running.");
    return JSON.parse(response.value) as { x: number; y: number };
  };
  const focusInput = async (target: BrowserWindow, contents = target.webContents) => {
    app.focus({ steal: true });
    target.moveTop();
    target.focus();
    contents.focus();
    await until(
      async () => target.isFocused() && (await contents.executeJavaScript("document.hasFocus()")),
      `${target.getTitle()} to receive native input`,
    );
  };
  const click = async (x: number, y: number) => {
    await input("move", x, y);
    await input("down", x, y);
    await input("up", x, y);
  };
  const clickButton = async (target: BrowserWindow) => {
    await focusInput(target);
    const { x, y, width, height } = target.getContentBounds();
    await click(x + width / 2, y + height / 2);
  };
  const cursor = await input("position");
  try {
    const clickFile = join(storage, "click.txt");
    // 覆盖窗口复现原生点击的窗口重叠场景。An overlapping window exercises native click targeting.
    const overlap = new BrowserWindow({
      ...button.getBounds(),
      frame: false,
      show: false,
      alwaysOnTop: true,
      skipTaskbar: true,
    });
    try {
      await overlap.loadURL("data:text/html,<title>Overlapping test window</title>");
      overlap.show();
      await focusInput(overlap);
      assert.deepEqual(overlap.getBounds(), button.getBounds());
      await clickButton(button);
      await until(() => existsSync(clickFile), "the primary command to write through the SDK");
    } finally {
      overlap.destroy();
    }
    assert.equal(window.isVisible(), false);

    await focusInput(button);
    const bounds = button.getBounds();
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    await input("move", x, y);
    await input("down", x, y);
    for (const offset of [16, 32, 64, 96]) {
      await input("drag", x - offset, y - offset);
      await delay(32);
    }
    await input("up", x - 96, y - 96);
    await until(
      () => Math.abs(button.getBounds().x - (bounds.x - 96)) <= 1,
      "the button to move across the desktop",
    );
    assert.equal(await readFile(clickFile, "utf8"), "1");

    await focusInput(button);
    const movedButton = button.getContentBounds();
    const menuX = movedButton.x + movedButton.width / 2;
    const menuY = movedButton.y + movedButton.height / 2;
    await input("move", menuX, menuY);
    await input("rightDown", menuX, menuY);
    await input("rightUp", menuX, menuY);
    await delay(250);
    // macOS 的下方向键与 Return 选择菜单项。Arrow Down and Return select the menu item on macOS.
    await input("key", 0, 0, 125);
    await input("key", 0, 0, 36);
    await until(() => button.isDestroyed(), "the menu command to dispose the button");
    assert.equal(await readFile(join(storage, "menu.txt"), "utf8"), "executed");
    assert.equal(window.isVisible(), false);

    const iconButton = await translator.webContents.executeJavaScript(`(() => {
      const button = document.querySelector('button');
      const {x, y, width, height} = button.getBoundingClientRect();
      const icon = button.querySelector(':scope > svg[aria-hidden=true]')?.getBoundingClientRect();
      return {name: button.getAttribute('aria-label'), text: button.textContent.trim(),
        children: button.childElementCount, width, height,
        centered: !!icon && icon.x + icon.width / 2 === x + width / 2 && icon.y + icon.height / 2 === y + height / 2};
    })()`);
    assert.deepEqual(iconButton, {
      name: "翻译",
      text: "",
      children: 1,
      width: 38,
      height: 38,
      centered: true,
    });
    const popupFrame = () =>
      hooks
        .extensionRuntime()
        .views.list()
        .find((frame) => frame.popup?.anchor === translator);
    const waitExpanded = (expanded: boolean) =>
      until(
        () =>
          translator.webContents.executeJavaScript(
            `document.querySelector('button')?.getAttribute('aria-expanded') === ${JSON.stringify(String(expanded))}`,
          ),
        `the translator button to report expanded=${expanded}`,
      );
    await waitExpanded(false);
    await clickButton(translator);
    await waitExpanded(true);
    const frame = await until(popupFrame, "the translation popup frame");
    const popup = frame.popup!.window;
    assert.equal(popup.getParentWindow(), null);
    await focusInput(translator);
    const before = popup.getBounds();
    const anchor = translator.getBounds();
    const startX = anchor.x + anchor.width / 2;
    const startY = anchor.y + anchor.height / 2;
    await input("move", startX, startY);
    await input("down", startX, startY);
    try {
      await input("drag", startX - 24, startY - 24);
      await until(() => {
        const after = popup.getBounds();
        const moved = translator.getBounds();
        return (
          Math.hypot(moved.x - anchor.x, moved.y - anchor.y) > 8 &&
          Math.abs(after.x - before.x - (moved.x - anchor.x)) <= 1 &&
          Math.abs(after.y - before.y - (moved.y - anchor.y)) <= 1
        );
      }, "the popup to follow while the button is held");
    } finally {
      const pointer = await input("position");
      await input("up", pointer.x, pointer.y);
    }
    assert.equal(popup.isVisible(), true);
    assert.equal(window.isVisible(), false);

    const contents = frame.view.webContents;
    await focusInput(popup, contents);
    const dragPopup = async (
      x: number,
      y: number,
      dx: number,
      dy: number,
      expected: Electron.Rectangle,
    ) => {
      await input("move", x, y);
      await delay(75);
      await input("down", x, y);
      try {
        await input("drag", x + dx / 2, y + dy / 2);
        await delay(50);
        await input("drag", x + dx, y + dy);
        await until(
          () => {
            const bounds = popup.getBounds();
            return (
              Math.abs(bounds.x - expected.x) <= 1 &&
              Math.abs(bounds.y - expected.y) <= 1 &&
              Math.abs(bounds.width - expected.width) <= 1 &&
              Math.abs(bounds.height - expected.height) <= 1
            );
          },
          `popup bounds ${JSON.stringify(expected)} after dragging from (${x}, ${y})`,
        );
      } finally {
        await input("up", x + dx, y + dy);
      }
    };
    const initialPopup = popup.getBounds();
    await dragPopup(initialPopup.x + initialPopup.width - 60, initialPopup.y + 24, -80, -80, {
      ...initialPopup,
      x: initialPopup.x - 80,
      y: initialPopup.y - 80,
    });

    for (const [horizontal, vertical] of [
      [0, -1],
      [1, 0],
      [0, 1],
      [-1, 0],
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ]) {
      const { x, y, width, height } = popup.getBounds();
      const resizeX = x + (horizontal < 0 ? -1 : horizontal > 0 ? width + 1 : width / 2);
      const resizeY = y + (vertical < 0 ? -1 : vertical > 0 ? height + 1 : height / 2);
      await dragPopup(resizeX, resizeY, horizontal * 18, vertical * 16, {
        x: x + Math.min(0, horizontal) * 18,
        y: y + Math.min(0, vertical) * 16,
        width: width + Math.abs(horizontal) * 18,
        height: height + Math.abs(vertical) * 16,
      });
    }

    const grownPopup = popup.getBounds();
    const [minWidth, minHeight] = popup.getMinimumSize();
    await dragPopup(
      grownPopup.x + grownPopup.width + 1,
      grownPopup.y + grownPopup.height + 1,
      minWidth - grownPopup.width - 32,
      minHeight - grownPopup.height - 32,
      { ...grownPopup, width: minWidth, height: minHeight },
    );

    const adjustedPopup = popup.getBounds();
    assert.deepEqual(frame.view.getBounds(), {
      x: 0,
      y: 0,
      width: adjustedPopup.width,
      height: adjustedPopup.height,
    });
    const buttonMove = once(translator, "move");
    const buttonPosition = translator.getBounds();
    translator.setPosition(buttonPosition.x - 16, buttonPosition.y - 16);
    await buttonMove;
    hooks.extensionRuntime().views.focus(frame.frameId);
    assert.deepEqual(popup.getBounds(), adjustedPopup);

    const openLanguages = async () => {
      await focusInput(popup, contents);
      const center = await contents.executeJavaScript(`(() => {
        const { x, y, width, height } = document.querySelector('#translation-language').getBoundingClientRect();
        return { x: x + width / 2, y: y + height / 2 };
      })()`);
      const { x, y } = popup.getContentBounds();
      await click(x + center.x, y + center.y);
      await until(
        () =>
          contents.executeJavaScript(
            "document.hasFocus() && document.activeElement?.getAttribute('aria-label') === '搜索语言'",
          ),
        "the language search field to have keyboard focus",
      );
    };
    await openLanguages();
    const options = (): Promise<string[]> =>
      contents.executeJavaScript(
        "Array.from(document.querySelectorAll('[data-slot=combobox-item]'), (item) => item.textContent.trim())",
      );
    await until(async () => (await options()).length === 10, "all ten translation languages");
    assert.deepEqual(await options(), [
      "简体中文",
      "繁体中文-香港",
      "繁体中文-台湾",
      "英语",
      "日语",
      "韩语",
      "法语",
      "德语",
      "泰语",
      "俄语",
    ]);
    const searchLanguage = (query: string) =>
      contents.executeJavaScript(`(() => {
      const field = document.querySelector('[aria-label="搜索语言"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(query)});
      field.dispatchEvent(new InputEvent('input', { bubbles: true }));
    })()`);
    await searchLanguage("繁体中文");
    await until(async () => (await options()).length === 2, "both Traditional Chinese options");
    await searchLanguage("zh-HK");
    await until(async () => (await options()).join() === "繁体中文-香港", "the Hong Kong variant");
    await input("key", 0, 0, 125);
    await until(
      () =>
        contents.executeJavaScript(
          "Boolean(document.querySelector('[data-slot=combobox-item][data-highlighted]'))",
        ),
      "the filtered language to be highlighted",
    );
    await input("key", 0, 0, 36);
    await until(
      () =>
        contents.executeJavaScript(
          "document.querySelector('#translation-language').textContent.trim() === '繁体中文-香港'",
        ),
      "keyboard selection of the filtered language",
    );
    await openLanguages();
    await until(async () => (await options()).length === 10, "the language search to reset");
    await searchLanguage("俄罗斯");
    await until(async () => (await options()).join() === "俄语", "the Russian search alias");
    await clickButton(translator);
    await waitExpanded(false);
    await until(() => popup.isDestroyed() && !popupFrame(), "the second click to close the popup");
    await clickButton(translator);
    await waitExpanded(true);
    const reopened = await until(popupFrame, "the popup to reopen");
    const reopenedBounds = reopened.popup!.window.getBounds();
    const movedAnchor = translator.getBounds();
    assert.equal(reopenedBounds.width, before.width);
    assert.equal(reopenedBounds.height, before.height);
    assert.ok(Math.abs(reopenedBounds.x - before.x - (movedAnchor.x - anchor.x)) <= 1);
    assert.ok(Math.abs(reopenedBounds.y - before.y - (movedAnchor.y - anchor.y)) <= 1);
    const closeButton = await reopened.view.webContents.executeJavaScript(`(() => {
      const { x, y, width, height } = document.querySelector('header > button').getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    })()`);
    await click(reopenedBounds.x + closeButton.x, reopenedBounds.y + closeButton.y);
    await waitExpanded(false);
    assert.equal(window.isVisible(), false);
    console.log(
      "PASS translator popup follows its button, moves from the header, resizes on all sides and corners, and keeps its controls usable",
    );
  } finally {
    await input("move", cursor.x, cursor.y);
    driver.stdin.end();
    await driverClosed;
  }

  window.webContents.reload();
  const recreated = await until(
    () => buttonWindow(label),
    "the button to register after Desktop reload",
  );
  await window.webContents.executeJavaScript(
    `window.agwDesktop.setExtensionEnabled(${JSON.stringify(extensionId)}, false)`,
  );
  await until(() => recreated.isDestroyed(), "disabling the extension to close its button");
  console.log(
    "PASS system floating button survives tray close, drags, runs both commands, and closes on disposal or disable",
  );
}

void run().then(
  () => app.quit(),
  (error: unknown) => {
    console.error(error);
    app.exit(1);
  },
);
