import type { Locator, Page } from "@playwright/test";

export async function dragSelectText(page: Page, target: Locator, reverse = false) {
  await target.hover();
  const bounds = await target.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const rect = range.getBoundingClientRect();
    return {
      startX: rect.left + 0.5,
      endX: rect.right - 0.5,
      y: rect.top + rect.height / 2,
    };
  });
  const startX = reverse ? bounds.endX : bounds.startX;
  const endX = reverse ? bounds.startX : bounds.endX;
  await page.mouse.move(startX, bounds.y);
  await page.mouse.down();
  await page.mouse.move(endX, bounds.y, { steps: 8 });
  await page.mouse.up();
}

export async function dragSelectTextPrefix(page: Page, target: Locator, length: number) {
  await target.hover();
  const bounds = await target.evaluate((element, textLength) => {
    const text = element.firstChild;
    if (!text || text.nodeType !== Node.TEXT_NODE) {
      throw new Error("The text target must have a direct text node.");
    }
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, Math.min(textLength, text.textContent?.length ?? 0));
    const rect = range.getBoundingClientRect();
    return { startX: rect.left + 0.5, endX: rect.right - 0.5, y: rect.top + rect.height / 2 };
  }, length);
  await page.mouse.move(bounds.startX, bounds.y);
  await page.mouse.down();
  await page.mouse.move(bounds.endX, bounds.y, { steps: 8 });
  await page.mouse.up();
}
