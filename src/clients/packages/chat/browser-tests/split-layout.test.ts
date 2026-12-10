import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { startBrowserFixture, type BrowserFixture } from "@agw/test-harness/browser";
import type { Locator, Page } from "playwright";

let fixture: BrowserFixture;

before(async () => {
  fixture = await startBrowserFixture({
    root: resolve("browser-tests/split-layout-fixture"),
    outDir: resolve(".scratch/split-layout-browser"),
  });
});

after(async () => {
  await fixture?.close();
});

async function open(t: TestContext) {
  const { page, errors } = await fixture.newPage();
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  await page.addInitScript(() => {
    document.addEventListener(
      "pointerdown",
      (event) => {
        const target = event.target;
        if (!(target instanceof Element)) return;
        const handle = target.closest('[data-testid="split-resize-handle"]');
        if (handle)
          handle.setAttribute("data-pointer-id", String((event as PointerEvent).pointerId));
      },
      true,
    );
  });
  await page.goto(fixture.origin);
  await page.getByTestId("split-resize-handle").waitFor();
  return page;
}

async function beginResize(page: Page) {
  const handle = page.getByTestId("split-resize-handle");
  const box = (await handle.boundingBox())!;
  const x = box.x + box.width - 0.5;
  const y = box.y + 50;

  await page.mouse.move(x, y);
  await page.mouse.down();

  const pointerIdText = await handle.getAttribute("data-pointer-id");
  assert.notEqual(pointerIdText, null);
  const pointerId = Number(pointerIdText);
  await page.waitForFunction((id) => {
    const element = document.querySelector(
      '[data-testid="split-resize-handle"]',
    ) as HTMLElement | null;
    const split = document.querySelector("#root > div");
    return (
      element?.hasPointerCapture(id) === true &&
      element.classList.contains("before:bg-primary/30") &&
      split?.classList.contains("select-none") === true
    );
  }, pointerId);

  return { handle, pointerId, x, y };
}

async function panelWidth(page: Page) {
  return (await page.getByTestId("left-content").locator("..").boundingBox())!.width;
}

async function assertResizeStopped(page: Page) {
  await page.waitForFunction(() => {
    const element = document.querySelector(
      '[data-testid="split-resize-handle"]',
    ) as HTMLElement | null;
    const split = document.querySelector("#root > div");
    return (
      (!element || !element.classList.contains("before:bg-primary/30")) &&
      split?.classList.contains("select-none") !== true
    );
  });
}

async function assertBodyStyles(page: Page) {
  assert.deepEqual(
    await page.evaluate(() => ({
      cursor: document.body.style.cursor,
      userSelect: document.body.style.userSelect,
    })),
    { cursor: "wait", userSelect: "text" },
  );
}

async function selectChatText(page: Page) {
  const box = (await page.getByTestId("selection-target").boundingBox())!;
  await page.mouse.move(box.x + 6, box.y + 12);
  await page.mouse.down();
  await page.mouse.move(box.x + 130, box.y + 12, { steps: 4 });
  await page.mouse.up();
  assert.notEqual(await page.evaluate(() => window.getSelection()?.toString() ?? ""), "");
}

async function selectDialogLabel(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new Event("split-layout:open-dialog")));
  const target = page.getByTestId("dialog-selection-target");
  await target.waitFor();
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + 1, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width + 1, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
  assert.match(await page.evaluate(() => window.getSelection()?.toString() ?? ""), /description/);
  await page.evaluate(() => window.dispatchEvent(new Event("split-layout:close-dialog")));
  await target.waitFor({ state: "detached" });
}

async function assertCanResizeAgain(page: Page) {
  const before = await panelWidth(page);
  const { x, y } = await beginResize(page);
  await page.mouse.move(x + 20, y, { steps: 2 });
  await page.mouse.up();
  await assertResizeStopped(page);
  assert.equal(await panelWidth(page), before + 20);
}

test("ColResizeSplit_Handle_ShowsOnePixelLineAndGrabsTwoPixelsOnEachSide", async (t) => {
  const page = await open(t);
  const geometry = await page.getByTestId("split-resize-handle").evaluate((handle) => {
    const box = handle.getBoundingClientRect();
    const left = document.querySelector('[data-testid="left-content"]')!.parentElement!;
    const right = document.querySelector('[data-testid="right-content"]')!.parentElement!;
    const y = box.top + 50;
    return {
      width: box.width,
      lineWidth: getComputedStyle(handle, "::before").width,
      cursor: getComputedStyle(handle).cursor,
      leftPanelRight: left.getBoundingClientRect().right,
      handleLeft: box.left,
      handleRight: box.right,
      rightPanelLeft: right.getBoundingClientRect().left,
      grabsLeftEdge: handle.contains(document.elementFromPoint(box.left + 0.5, y)),
      grabsRightEdge: handle.contains(document.elementFromPoint(box.right - 0.5, y)),
    };
  });

  assert.equal(geometry.width, 5);
  assert.equal(geometry.lineWidth, "1px");
  assert.equal(geometry.cursor, "col-resize");
  assert.equal(geometry.leftPanelRight, geometry.handleLeft);
  assert.equal(geometry.rightPanelLeft, geometry.handleRight);
  assert.equal(geometry.grabsLeftEdge, true);
  assert.equal(geometry.grabsRightEdge, true);
});

test("ColResizeSplit_DragUsesPointerCaptureAndClampsThePanelWidth", async (t) => {
  const page = await open(t);
  const before = await panelWidth(page);
  const { handle, pointerId, x, y } = await beginResize(page);

  await handle.dispatchEvent("pointermove", {
    pointerId: pointerId + 1,
    clientX: x + 60,
    clientY: y,
    bubbles: true,
  });
  assert.equal(await panelWidth(page), before);

  await page.mouse.move(x + 60, y, { steps: 4 });
  assert.equal(await panelWidth(page), before + 60);
  await page.mouse.move(1000, y, { steps: 4 });
  assert.equal(await panelWidth(page), 420);
  await page.mouse.move(0, y, { steps: 4 });
  assert.equal(await panelWidth(page), 240);
  await page.mouse.up();
  await assertResizeStopped(page);

  const settledWidth = await panelWidth(page);
  await page.mouse.move(x + 100, y);
  assert.equal(await panelWidth(page), settledWidth);
});

test("ColResizeSplit_RejectsRightMouseButton", async (t) => {
  const page = await open(t);
  const handle = page.getByTestId("split-resize-handle");
  const box = (await handle.boundingBox())!;
  const x = box.x + box.width - 0.5;
  const y = box.y + 50;
  const before = await panelWidth(page);

  await page.mouse.move(x, y);
  await page.mouse.down({ button: "right" });
  const pointerIdText = await handle.getAttribute("data-pointer-id");
  assert.notEqual(pointerIdText, null);
  const pointerId = Number(pointerIdText);
  assert.equal(
    await handle.evaluate((element, id) => element.hasPointerCapture(id), pointerId),
    false,
  );
  await page.mouse.move(x + 60, y, { steps: 4 });
  assert.equal(await panelWidth(page), before);
  await page.mouse.up({ button: "right" });
  await assertResizeStopped(page);
});

const cleanupCases: Array<
  [string, (page: Page, handle: Locator, pointerId: number) => Promise<void>]
> = [
  [
    "pointercancel",
    async (_page, handle, pointerId) => {
      await handle.dispatchEvent("pointercancel", { pointerId, bubbles: true });
    },
  ],
  [
    "lostpointercapture",
    async (page, handle, pointerId) => {
      const width = await panelWidth(page);
      await handle.evaluate(
        (element, id) => (element as HTMLElement).releasePointerCapture(id),
        pointerId,
      );
      // 浏览器在下一次指针事件前处理捕获释放。The browser processes capture release before the next pointer event.
      await page.mouse.move(0, 0);
      assert.equal(await panelWidth(page), width);
    },
  ],
  [
    "window blur",
    async (page) => {
      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    },
  ],
  [
    "collapse",
    async (page) => {
      await page.evaluate(() => window.dispatchEvent(new Event("split-layout:collapse")));
      await page.getByTestId("split-resize-handle").waitFor({ state: "detached" });
      await page.evaluate(() => window.dispatchEvent(new Event("split-layout:expand")));
      await page.getByTestId("split-resize-handle").waitFor();
    },
  ],
  [
    "left slot removal",
    async (page) => {
      await page.evaluate(() => window.dispatchEvent(new Event("split-layout:remove-left")));
      await page.getByTestId("split-resize-handle").waitFor({ state: "detached" });
      await page.evaluate(() => window.dispatchEvent(new Event("split-layout:restore-left")));
      await page.getByTestId("split-resize-handle").waitFor();
    },
  ],
  [
    "unmount",
    async (page) => {
      await page.evaluate(() => window.dispatchEvent(new Event("split-layout:unmount")));
      await page.getByTestId("split-resize-handle").waitFor({ state: "detached" });
      await page.evaluate(() => window.dispatchEvent(new Event("split-layout:mount")));
      await page.getByTestId("split-resize-handle").waitFor();
    },
  ],
];

for (const [name, triggerCleanup] of cleanupCases) {
  test(`ColResizeSplit_${name}_EndsTheDragAndRestoresTextSelection`, async (t) => {
    const page = await open(t);
    await page.evaluate(() => {
      document.body.style.cursor = "wait";
      document.body.style.userSelect = "text";
    });

    const { handle, pointerId, x, y } = await beginResize(page);
    const widthBefore = await panelWidth(page);
    await page.mouse.move(x + 40, y, { steps: 3 });
    await assertBodyStyles(page);
    assert.equal(await panelWidth(page), widthBefore + 40);

    await triggerCleanup(page, handle, pointerId);
    await assertResizeStopped(page);
    await assertBodyStyles(page);
    const widthAfterCleanup = await panelWidth(page);

    await page.mouse.move(x + 100, y, { steps: 3 });
    assert.equal(await panelWidth(page), widthAfterCleanup);
    await page.mouse.up();

    await selectChatText(page);
    await selectDialogLabel(page);
    await assertBodyStyles(page);
    await assertCanResizeAgain(page);
  });
}
