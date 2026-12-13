import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { startBrowserFixture, type BrowserFixture } from "@agw/test-harness/browser";

const activeToast =
  '[data-sonner-toast][data-visible="true"][data-mounted="true"][data-removed="false"]';
let fixture: BrowserFixture;

before(async () => {
  fixture = await startBrowserFixture({
    root: resolve("browser-tests/desktop-toaster-fixture"),
    outDir: resolve(".scratch/desktop-toaster-browser"),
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
  return page;
}

async function waitForToast(page: Awaited<ReturnType<typeof open>>) {
  await page.waitForFunction(
    (selector) => document.querySelector(selector)?.getAnimations().length === 0,
    activeToast,
  );
}

test("DesktopToaster_NotificationTypes_Start100PixelsBelowTheWindowTop", async (t) => {
  const page = await open(t);
  const toast = page.locator(activeToast);
  const project = page.getByRole("button", { name: "Open project", exact: true });

  for (const [index, name] of ["Message", "Success", "Info", "Warning", "Error"].entries()) {
    await page.getByRole("button", { name, exact: true }).click();
    await toast.getByText(`${name} notification`).waitFor();
    await waitForToast(page);
    const bounds = await toast.boundingBox();
    const button = await project.boundingBox();
    assert.ok(bounds && button);
    assert.equal(bounds.y, 100);
    assert.ok(button.y + button.height <= bounds.y);
    await project.click({ timeout: 1_000 });
    assert.equal(await page.getByLabel("Project opens").textContent(), String(index + 1));
    await toast.getByRole("button", { name: "Close toast" }).click();
    await toast.waitFor({ state: "detached" });
  }
});

test("DesktopToaster_NarrowWindow_KeepsTheTopOffset", async (t) => {
  const page = await open(t);
  await page.setViewportSize({ width: 560, height: 400 });
  await page.getByRole("button", { name: "Error", exact: true }).click();
  await waitForToast(page);
  assert.equal((await page.locator(activeToast).boundingBox())?.y, 100);
});

test("DesktopToaster_LongNotice_ScrollsAndCanBeDismissed", async (t) => {
  const page = await open(t);
  await page.getByRole("button", { name: "Long message" }).click();
  const toast = page.locator(activeToast);
  const content = toast.locator("[data-content]");
  await waitForToast(page);
  const bounds = await content.boundingBox();
  assert.ok(bounds);
  await page.mouse.move(bounds.x + 10, bounds.y + bounds.height / 2);
  await page.mouse.wheel(0, 2_000);
  await page.waitForFunction((selector) => {
    const content = document.querySelector(`${selector} [data-content]`);
    return (
      content &&
      content.scrollTop > 0 &&
      content.scrollTop >= content.scrollHeight - content.clientHeight - 1
    );
  }, activeToast);
  await toast.getByRole("button", { name: "Close toast" }).click();
  await toast.waitFor({ state: "detached" });
});

test("DesktopToaster_NoticeWithAnAction_KeepsTheActionClickable", async (t) => {
  const page = await open(t);
  await page.getByRole("button", { name: "Message with action" }).click();
  await page.getByRole("button", { name: "Open project from toast" }).click();
  assert.equal(await page.getByLabel("Project opens").textContent(), "1");
});
