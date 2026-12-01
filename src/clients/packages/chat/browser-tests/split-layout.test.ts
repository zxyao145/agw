import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { startBrowserFixture, type BrowserFixture } from "@agw/test-harness/browser";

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
  await page.goto(fixture.origin);
  await page.locator(".cursor-col-resize").waitFor();
  return page;
}

test("ColResizeSplit_Handle_ShowsOnePixelLineAndGrabsTwoPixelsOnEachSide", async (t) => {
  const page = await open(t);
  const geometry = await page.locator(".cursor-col-resize").evaluate((handle) => {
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

test("ColResizeSplit_DragFromHandleEdge_MovesThePanelEdgeByThePointerDistance", async (t) => {
  const page = await open(t);
  const leftPanel = page.getByTestId("left-content").locator("..");
  const before = (await leftPanel.boundingBox())!.width;
  const handle = (await page.locator(".cursor-col-resize").boundingBox())!;
  const x = handle.x + handle.width - 0.5;
  const y = handle.y + 100;

  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 60, y, { steps: 4 });
  await page.mouse.up();

  assert.equal((await leftPanel.boundingBox())!.width, before + 60);
});
