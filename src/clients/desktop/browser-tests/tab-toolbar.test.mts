import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { startBrowserFixture, type BrowserFixture } from "@agw/test-harness/browser";

let fixture: BrowserFixture;
before(async () => {
  fixture = await startBrowserFixture({
    root: resolve("browser-tests/tab-toolbar-fixture"),
    outDir: resolve(".scratch/tab-toolbar-browser"),
  });
});
after(async () => fixture?.close());

async function open(t: TestContext, query = "") {
  const { page, errors } = await fixture.newPage();
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  await page.goto(fixture.origin + "/" + query);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button(query === "?actions" ? "Refresh" : "History").waitFor();
  return { page, button, last: page.getByLabel("Last action") };
}

test("Tab Toolbar uses icon buttons, tooltips and controlled view selection", async (t) => {
  const { page, button, last } = await open(t);
  assert.equal(await button("History").textContent(), "");
  await button("History").hover();
  await page.getByRole("tooltip", { name: "History" }).waitFor();
  await button("Graph").click();
  assert.equal(await button("Graph").getAttribute("aria-pressed"), "true");
  assert.equal(await button("History").getAttribute("aria-pressed"), "false");
  assert.equal(await button("Upload").getAttribute("aria-busy"), "true");
  assert.ok(await button("Upload").isDisabled());
  await button("Refresh").press("Enter");
  assert.equal(await last.textContent(), "refresh");
  await button("More").click();
  assert.ok(await page.getByRole("menuitem", { name: "Remove" }).isDisabled());
  await page.getByRole("menuitem", { name: "Export" }).click();
  assert.equal(await last.textContent(), "export");
});

test("narrow tab rows move later actions into More and restore them when widened", async (t) => {
  const { page, button, last } = await open(t);
  await page.setViewportSize({ width: 310, height: 500 });
  await button("Upload").waitFor({ state: "detached" });
  assert.ok(await button("Refresh").isVisible());
  await button("More").click();
  assert.ok(await page.getByRole("menuitem", { name: "Upload" }).isDisabled());
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 210, height: 500 });
  await button("Graph").waitFor({ state: "detached" });
  await button("More").click();
  await page.getByRole("menuitemradio", { name: "Graph" }).click();
  assert.equal(await last.textContent(), "graph");
  assert.equal((await page.locator(".agw-workspace-toolbar").boundingBox())?.height, 38);
  await page.setViewportSize({ width: 900, height: 500 });
  await button("Upload").waitFor();
  assert.equal(await button("Graph").getAttribute("aria-pressed"), "true");
});

test("quick actions only use More while the row is too narrow", async (t) => {
  const { page, button, last } = await open(t, "?actions");
  assert.equal(await button("More").count(), 0);
  await page.setViewportSize({ width: 150, height: 400 });
  await button("More").click();
  await page.getByRole("menuitem", { name: "Refresh" }).click();
  assert.equal(await last.textContent(), "refresh");
  await page.setViewportSize({ width: 800, height: 400 });
  await button("Refresh").waitFor();
  assert.equal(await button("More").count(), 0);
});

test("the active file viewer shares More with existing commands and hides its actions in Source", async (t) => {
  const { page, button, last } = await open(t, "?file");
  await page.setViewportSize({ width: 320, height: 500 });
  await button("Refresh").waitFor({ state: "detached" });
  await button("More").click();
  await page.getByRole("menuitem", { name: "Reload view" }).waitFor();
  await page.getByRole("menuitem", { name: "Export" }).waitFor();
  await page.getByRole("menuitem", { name: "Encoding" }).click();
  assert.equal(await last.textContent(), "encoding");
  await button("More").click();
  await page.getByRole("menuitem", { name: "Refresh" }).click();
  assert.equal(await last.textContent(), "refresh");
  await page.getByRole("tab", { name: "Source" }).click();
  assert.equal(await page.getByRole("group", { name: "Tab Toolbar" }).count(), 0);
  await page.getByRole("tab", { name: "Notes viewer" }).click();
  await button("More").click();
  await page.getByRole("menuitem", { name: "Export" }).waitFor();
});
