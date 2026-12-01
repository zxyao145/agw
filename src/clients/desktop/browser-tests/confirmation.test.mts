import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { startBrowserFixture, type BrowserFixture } from "@agw/test-harness/browser";

/** 与确认窗口相同的宽度。The confirmation window's width. */
const WINDOW_WIDTH = 460;

let fixture: BrowserFixture;

before(async () => {
  fixture = await startBrowserFixture({
    root: resolve("browser-tests/confirmation-fixture"),
    outDir: resolve(".scratch/confirmation-browser"),
  });
});

after(async () => {
  await fixture?.close();
});

async function open(t: TestContext, view: string, colorScheme: "light" | "dark") {
  const { page, errors } = await fixture.newPage();
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  await page.setViewportSize({ width: WINDOW_WIDTH, height: 400 });
  await page.emulateMedia({ colorScheme });
  await page.goto(`${fixture.origin}/?view=${view}`);
  await page.locator("footer button").first().waitFor();
  return page;
}

test("MessageBox_ExtensionWarning_PutsTheMessageInABoxBelowTheTitleAndSource", async (t) => {
  const page = await open(t, "delete-feature", "light");
  const layout = await page.evaluate(() => {
    const title = getComputedStyle(document.querySelector("h1")!);
    const source = document.querySelector(".source")!;
    const message = document.querySelector(".message")!;
    const messageStyle = getComputedStyle(message);
    const icon = document.querySelector(".message-icon")!.getBoundingClientRect();
    const firstLineCentre =
      message.getBoundingClientRect().top + Number.parseFloat(messageStyle.lineHeight) / 2;
    return {
      title: [title.fontSize, title.fontWeight],
      source: [getComputedStyle(source).fontSize, source.textContent],
      message: [messageStyle.fontSize, messageStyle.fontWeight],
      detail: getComputedStyle(document.querySelector(".detail")!).fontSize,
      icon: [icon.width, icon.height],
      iconOffset: icon.top + icon.height / 2 - firstLineCentre,
      hiddenWidth: document.documentElement.scrollWidth - innerWidth,
    };
  });
  assert.deepEqual(layout.title, ["16px", "600"]);
  assert.deepEqual(layout.source, ["12px", "Extension ID 019a3c78-3400-70a0-8000-92e2e6c877bd"]);
  assert.deepEqual(layout.message, ["14px", "600"]);
  assert.equal(layout.detail, "14px");
  assert.deepEqual(layout.icon, [18, 18]);
  // 图标与消息的第一行居中对齐。The icon centres on the message's first line.
  assert.ok(Math.abs(layout.iconOffset) <= 1, JSON.stringify(layout));
  assert.equal(layout.hiddenWidth, 0);
});

test("MessageBox_DefaultButton_IsFilledFocusedAndRightAligned", async (t) => {
  const page = await open(t, "delete-feature", "light");
  const buttons = await page.locator("footer button").evaluateAll((nodes) =>
    nodes.map((node) => {
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return {
        text: node.textContent,
        height: rect.height,
        right: rect.right,
        fontSize: style.fontSize,
        background: style.backgroundColor,
        color: style.color,
        focused: document.activeElement === node,
      };
    }),
  );
  assert.deepEqual(
    buttons.map(({ text, height, fontSize, focused }) => [text, height, fontSize, focused]),
    [
      ["Cancel", 32, "14px", true],
      ["Delete feature", 32, "14px", false],
    ],
  );
  assert.deepEqual(
    [buttons[0]!.background, buttons[0]!.color],
    ["rgb(24, 24, 27)", "rgb(250, 250, 250)"],
  );
  assert.deepEqual(
    [buttons[1]!.background, buttons[1]!.color],
    ["rgb(255, 255, 255)", "rgb(24, 24, 27)"],
  );
  assert.equal(buttons[1]!.right, WINDOW_WIDTH - 20);
});

test("MessageBox_DarkScheme_UsesTheDarkSurfaceAndInvertsTheDefaultButton", async (t) => {
  const page = await open(t, "delete-feature", "dark");
  const colors = await page.evaluate(() => {
    const cancel = getComputedStyle(document.querySelector("footer button")!);
    return {
      surface: getComputedStyle(document.documentElement).backgroundColor,
      text: getComputedStyle(document.querySelector("h1")!).color,
      cancel: [cancel.backgroundColor, cancel.color],
      box: getComputedStyle(document.querySelector(".message-box")!).backgroundColor,
    };
  });
  // 与确认窗口在深色模式下的 backgroundColor 相同。Matches the window's dark backgroundColor.
  assert.equal(colors.surface, "rgb(31, 31, 31)");
  assert.equal(colors.text, "rgb(250, 250, 250)");
  assert.deepEqual(colors.cancel, ["rgb(250, 250, 250)", "rgb(24, 24, 27)"]);
  assert.notEqual(colors.box, colors.surface);
});
