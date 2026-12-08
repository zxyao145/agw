import { expect, type Locator, type Page } from "@playwright/test";

import { standaloneHostTest as test } from "./standalone-host";
import { dragSelectText } from "./text-selection-helpers";

test("project page description text can be selected and copied", async ({
  page,
  standaloneHost: _standaloneHost,
}) => {
  await openProjects(page);
  const pageDescription = page.getByText("Manage projects and their ordered tasks.", {
    exact: true,
  });
  await expect(pageDescription).toBeVisible();
  await dragSelectText(page, pageDescription);
  await expectCopiedSelection(page, "Manage projects and their ordered tasks.", () =>
    page.evaluate(() => window.getSelection()?.toString() ?? ""),
  );
});

test("Create project Description remains selectable and focuses its textarea", async ({
  page,
  standaloneHost: _standaloneHost,
}) => {
  const dialog = await openCreateProjectDialog(page);
  const descriptionLabel = dialog.getByText("Description", { exact: true });
  const descriptionField = dialog.getByRole("textbox", { name: "Description" });
  await dragSelectText(page, descriptionLabel);
  await expect(dialog).toBeVisible();
  await expectCopiedSelection(page, "Description", () =>
    page.evaluate(() => window.getSelection()?.toString() ?? ""),
  );

  await descriptionLabel.click();
  await expect(descriptionField).toBeFocused();
  await page.keyboard.type("Description input after label selection");
  await expect(descriptionField).toHaveValue("Description input after label selection");
});

test("Create project primary directory value can be selected and copied", async ({
  page,
  standaloneHost: _standaloneHost,
}) => {
  const dialog = await openCreateProjectDialog(page);
  const path = "/workspace/selection-demo";
  const pathField = dialog.getByRole("textbox", { name: "Primary directory (optional)" });
  await pathField.fill(path);
  await dragSelectInputValue(page, pathField);
  await expectCopiedSelection(page, path, () =>
    pathField.evaluate((element) => {
      const input = element as HTMLInputElement;
      return input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0);
    }),
  );
});

async function openProjects(page: Page) {
  await page.goto("/projects/");
  await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
  await grantClipboardPermissions(page);
}

async function openCreateProjectDialog(page: Page) {
  await openProjects(page);
  await page.getByRole("button", { name: "Create", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create project", exact: true });
  await expect(dialog).toBeVisible();
  await dialog.evaluate(async (element) => {
    const animations = element
      .getAnimations({ subtree: true })
      .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.all(animations.map((animation) => animation.finished));
  });
  return dialog;
}

async function grantClipboardPermissions(page: Page) {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: new URL(page.url()).origin,
  });
}

async function expectCopiedSelection(
  page: Page,
  expected: string,
  readSelection: () => Promise<string>,
) {
  await expect.poll(readSelection).toBe(expected);
  await page.keyboard.press("ControlOrMeta+c");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
}

async function dragSelectInputValue(page: Page, input: Locator) {
  await input.hover();
  const bounds = await input.evaluate((element) => {
    const field = element as HTMLInputElement;
    const rect = field.getBoundingClientRect();
    const style = getComputedStyle(field);
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas text measurement is unavailable.");
    context.font = style.font;
    const width = context.measureText(field.value).width;
    const startX = rect.left + Number.parseFloat(style.paddingLeft);
    return { startX: startX + 0.5, endX: startX + width + 1, y: rect.top + rect.height / 2 };
  });
  await page.mouse.move(bounds.startX, bounds.y);
  await page.mouse.down();
  await page.mouse.move(bounds.endX, bounds.y, { steps: 8 });
  await page.mouse.up();
}
