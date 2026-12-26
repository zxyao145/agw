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

async function open(t: TestContext, search = "") {
  const { page, errors } = await fixture.newPage();
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  await page.goto(fixture.origin + search);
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

test("DesktopToaster_LongNotice_GrowsWithoutScrollingAndCanBeDismissed", async (t) => {
  const page = await open(t);
  const viewport = { width: 980, height: 680 };
  await page.setViewportSize(viewport);
  await page.getByRole("button", { name: "Long message" }).click();
  const toast = page.locator(activeToast);
  const content = toast.locator("[data-content]");
  await waitForToast(page);
  const bounds = (await toast.boundingBox())!;
  assert.equal(bounds.y, 100);
  assert.ok(bounds.height > 32);
  assert.ok(bounds.y + bounds.height <= viewport.height);
  assert.ok(
    await content.evaluate(
      (element) =>
        element.scrollHeight <= element.clientHeight && element.scrollWidth <= element.clientWidth,
    ),
  );
  assert.equal(
    await toast.locator("..").evaluate((element) => getComputedStyle(element).clipPath),
    "none",
  );
  await toast.getByRole("button", { name: "Close toast" }).click();
  await toast.waitFor({ state: "detached" });
});

test("DesktopToaster_NoticeWithAnAction_KeepsTheActionClickable", async (t) => {
  const page = await open(t);
  await page.getByRole("button", { name: "Message with action" }).click();
  await page.getByRole("button", { name: "Open project from toast" }).click();
  assert.equal(await page.getByLabel("Project opens").textContent(), "1");
});

for (const mode of ["page", "native"]) {
  test(`DesktopToaster_${mode}_KeepsFocusClicksAndScrolling`, async (t) => {
    const page = await open(t, mode === "native" ? "?native" : "");
    const input = page.getByLabel("Rule name");
    await input.press("Enter");
    await waitForToast(page);
    await page.keyboard.type("next");
    assert.equal(await input.inputValue(), "next");

    const editor = page.getByRole("region", { name: "Editor" });
    const toast = page.locator(activeToast);
    const bounds = (await toast.boundingBox())!;
    if (mode === "native") {
      assert.equal(await editor.getAttribute("data-obscured"), "false");
      assert.ok(bounds.y + bounds.height <= (await editor.boundingBox())!.y);
    }
    const button = (await page.getByRole("button", { name: "Open from editor" }).boundingBox())!;
    await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
    assert.equal(await page.getByLabel("Project opens").textContent(), "1");
    await page.mouse.wheel(0, 200);
    await page.waitForFunction(
      () => document.querySelector("section[aria-label='Editor']")!.scrollTop > 0,
    );
    await toast.getByRole("button", { name: "Close toast" }).click();
    await toast.waitFor({ state: "detached" });
  });
}

test("DesktopToaster_LongNoticeAboveNativeView_KeepsAllTextReachable", async (t) => {
  const page = await open(t, "?native");
  await page.getByRole("button", { name: "Long message" }).click();
  await waitForToast(page);
  const toast = page.locator(activeToast);
  const bounds = (await toast.boundingBox())!;
  const editor = page.getByRole("region", { name: "Editor" });
  assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= (await editor.boundingBox())!.y);
  await toast.locator("[data-content]").hover();
  await page.mouse.wheel(0, 2000);
  await page.waitForFunction(() => {
    const content = document.querySelector("[data-sonner-toast] [data-content]")!;
    return (
      content.scrollTop > 0 && content.scrollHeight - content.clientHeight - content.scrollTop <= 1
    );
  });
  await toast.getByRole("button", { name: "Close toast" }).click();
  await toast.waitFor({ state: "detached" });
});
