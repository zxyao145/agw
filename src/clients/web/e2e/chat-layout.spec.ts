import { expect, test, type Page } from "@playwright/test";

import { conversationId, mockChatApi, projectId } from "./chat-api";
import { standaloneHostTest } from "./standalone-host";

// 在同一次浏览器执行中测量三个区域。Measure the three regions in a single browser evaluation.
async function chatBoxes(page: Page) {
  return page.evaluate(() => {
    function measure(selector: string) {
      const elements = document.querySelectorAll(selector);
      const box = elements[0]?.getBoundingClientRect();
      if (elements.length !== 1 || !box?.width || !box.height) {
        throw new Error(`Expected one layout box for ${selector}`);
      }
      return { y: box.y, height: box.height };
    }

    return {
      area: measure(".agw-chat-column-area"),
      column: measure(".agw-chat-column"),
      composer: measure(".agw-chat-composer"),
    };
  });
}

test("a new chat shows only the composer in the middle of the chat area", async ({ page }) => {
  await mockChatApi(page);
  await page.goto(`/chat/?projectId=${projectId}`);
  await expect(page.locator(".agw-chat-composer textarea")).toBeVisible();

  await expect(async () => {
    const { area, column, composer } = await chatBoxes(page);
    expect(Math.abs(column.y - composer.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(column.height - composer.height)).toBeLessThanOrEqual(1);
    const center = (box: { y: number; height: number }) => box.y + box.height / 2;
    expect(Math.abs(center(composer) - center(area))).toBeLessThanOrEqual(1);
  }).toPass({ timeout: 15_000 });
  await expect(page.getByRole("list", { name: "Conversation messages" })).toHaveCount(0);
});

test("a conversation with messages keeps the composer at the bottom", async ({ page }) => {
  await mockChatApi(page);
  await page.goto(`/chat/?projectId=${projectId}&conversationId=${conversationId}`);
  await expect(page.getByText("Body with")).toBeVisible();

  await expect(async () => {
    const { column, composer } = await chatBoxes(page);
    expect(Math.abs(column.y + column.height - (composer.y + composer.height))).toBeLessThanOrEqual(
      1,
    );
  }).toPass({ timeout: 15_000 });
});

standaloneHostTest(
  "a completed Agentflow conversation lists its nodes below Token usage and hides Todo",
  async ({ page, standaloneHost: _standaloneHost }, testInfo) => {
    const isMobile = testInfo.project.name === "mobile-chromium";
    if (!isMobile) await page.setViewportSize({ width: 1728, height: 900 });
    await mockChatApi(page, { withAgentflow: true });
    await page.goto(`/chat/?projectId=${projectId}&conversationId=${conversationId}`);
    const card = page.getByLabel("Agentflow nodes");
    await expect(card.locator("ol > li")).toHaveCount(40);
    if (isMobile) {
      await expect(card).toBeHidden();
      return;
    }

    await expect(card).toBeVisible();
    await expect(card.locator("ol > li").first()).toHaveText("Input");
    const tokenUsage = page.getByText("Token usage", { exact: true }).locator("..");
    await expect(page.getByText("Body with")).toBeVisible();
    await expect(page.getByLabel("Current turn todos")).toHaveCount(0);
    const [tokenBox, cardBox] = await Promise.all([tokenUsage.boundingBox(), card.boundingBox()]);
    if (!tokenBox || !cardBox) throw new Error("The conversation sidebar is not rendered.");
    expect(cardBox.y).toBeGreaterThanOrEqual(tokenBox.y + tokenBox.height);

    const list = card.locator("ol").locator("..");
    const { clientHeight, scrollHeight } = await list.evaluate((element) => ({
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
    }));
    expect(clientHeight).toBeLessThanOrEqual(448);
    expect(scrollHeight).toBeGreaterThan(clientHeight);
  },
);
