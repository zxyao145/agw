import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "@playwright/test";

import { readApiResult, standaloneHostTest } from "./standalone-host";

const questionTitle = "Review deployment";
const logTitle = "Build log available";
const total = 15;

standaloneHostTest(
  "Notifications_ResponsiveInbox_FiltersReadsAndAnswers",
  async ({ page, standaloneHost }, testInfo) => {
    const { root, origin } = standaloneHost;
    const { userId } = await readApiResult<{ userId: string }>(
      await page.request.get(`${origin}/api/auth/session`),
    );
    seedNotifications(root, userId);
    await page.goto("/notifications/");

    const mobile = testInfo.project.name === "mobile-chromium";
    const list = page.getByRole("region", { name: "Notification list" });
    const details = page.getByRole("region", { name: "Notification details" });
    const handle = page.getByRole("separator", { name: "Resize notification panels" });
    const search = list.getByRole("searchbox", { name: "Search notifications" });
    const filter = list.getByRole("combobox", { name: /^Filter notifications/ });
    const refresh = list.getByRole("button", { name: "Refresh notifications" });
    const menu = page.getByRole("listbox");
    const inbox = menu.getByRole("option", { name: "Inbox", exact: true });
    const unread = (count: number) =>
      menu.getByRole("option", { name: `Unread ${count}`, exact: true });
    const entries = list.getByRole("listitem");
    const back = details.getByRole("button", { name: "Back to notifications" });

    await expect(entries).toHaveCount(total);
    if (mobile) {
      await expect(details).toBeHidden();
      await expect(handle).toBeHidden();
    } else {
      const [listBox, detailBox] = await Promise.all([list.boundingBox(), details.boundingBox()]);
      if (!listBox || !detailBox) throw new Error("Inbox panels are not rendered.");
      expect(listBox.x + listBox.width).toBeLessThan(detailBox.x);
      expect(detailBox.width).toBeGreaterThan(listBox.width);

      const transparent = "rgba(0, 0, 0, 0)";
      const listWidth = () => list.evaluate((element) => element.getBoundingClientRect().width);
      const dragFrom = async (offset: number, distance: number) => {
        const box = await handle.boundingBox();
        if (!box) throw new Error("The resize handle is not rendered.");
        const x = box.x + box.width / 2 + offset;
        const y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        await expect(handle).not.toHaveCSS("background-color", transparent);
        await page.mouse.down();
        await page.mouse.move(x + distance, y, { steps: 6 });
        await page.mouse.up();
      };

      await expect(handle).toHaveCSS("width", "1px");
      await expect(handle).toHaveCSS("background-color", transparent);
      await dragFrom(-2, 96);
      await expect.poll(listWidth).toBeGreaterThan(listBox.width + 60);
      await expect
        .poll(() => details.evaluate((element) => element.getBoundingClientRect().width))
        .toBeLessThan(detailBox.width - 60);
      const draggedWidth = await listWidth();
      await dragFrom(2, -32);
      await expect.poll(listWidth).toBeLessThan(draggedWidth - 24);

      await page.mouse.move(listBox.x + 24, listBox.y + 24);
      await expect(handle).toHaveCSS("background-color", transparent);
      const beforeKeyboard = await listWidth();
      await handle.press("ArrowLeft");
      await expect.poll(listWidth).toBeLessThan(beforeKeyboard);

      const adjustedWidth = await listWidth();
      await page.getByRole("link", { name: "Projects", exact: true }).click();
      await expect(page).toHaveURL(/\/projects\/?$/);
      await expect(handle).toBeHidden();
      await page.getByRole("link", { name: /^Notifications/ }).click();
      await expect(handle).toBeVisible();
      await expect.poll(listWidth).toBeCloseTo(adjustedWidth, 0);
      await page.reload();
      await expect(handle).toBeVisible();
      await expect.poll(listWidth).toBeCloseTo(adjustedWidth, 0);

      const desktopViewport = page.viewportSize()!;
      await page.setViewportSize({ width: 640, height: 760 });
      await expect(handle).toBeHidden();
      await expect(details).toBeHidden();
      await page.setViewportSize(desktopViewport);
      await expect(handle).toBeVisible();
      await expect.poll(listWidth).toBeCloseTo(adjustedWidth, 0);

      await page.setViewportSize({ width: 1000, height: 760 });
      await expect(handle).toBeVisible();
      await expect(details).toBeVisible();
    }

    const [searchBox, filterBox, refreshBox] = await Promise.all([
      search.boundingBox(),
      filter.boundingBox(),
      refresh.boundingBox(),
    ]);
    if (!searchBox || !filterBox || !refreshBox) throw new Error("Inbox toolbar is not rendered.");
    expect(searchBox.x + searchBox.width).toBeLessThan(filterBox.x);
    expect(filterBox.y).toBe(searchBox.y);
    expect(filterBox.x + filterBox.width).toBeLessThan(refreshBox.x);
    await expect(filter.locator("svg:visible")).toHaveCount(1);

    const scrollArea = list.getByRole("list").locator("..");
    await expect(scrollArea).toHaveCSS("scrollbar-width", "thin");
    const { clientHeight, scrollHeight } = await scrollArea.evaluate((element) => ({
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
    }));
    expect(scrollHeight).toBeGreaterThan(clientHeight);
    await entries.last().scrollIntoViewIfNeeded();
    await expect(search).toBeInViewport();

    await filter.press("Enter");
    await expect(inbox).toHaveAttribute("data-state", "checked");
    await unread(2).click();
    await expect(entries).toHaveCount(2);
    await expect(filter).toHaveAccessibleName("Filter notifications (Unread)");
    await filter.click();
    await expect(unread(2)).toHaveAttribute("data-state", "checked");
    await inbox.click();
    await list.getByRole("button", { name: new RegExp(questionTitle) }).press("Enter");
    const questionHeading = details.getByRole("heading", { name: questionTitle });
    await expect(questionHeading).toBeVisible();
    if (mobile) {
      await expect(list).toBeHidden();
      await expect(back).toBeFocused();
    }
    await expect(details.getByText("Read", { exact: true })).toBeVisible();
    await expect(details.getByText(`2 of ${total}`, { exact: true })).toBeVisible();

    await details.getByRole("button", { name: "Next notification" }).click();
    await expect(details.getByRole("heading", { name: logTitle })).toBeVisible();
    await expect(details.getByRole("article").locator("..")).toHaveCSS("scrollbar-width", "thin");
    await expect(details.getByText("Read", { exact: true })).toBeVisible();
    await expect(details.getByText(`3 of ${total}`, { exact: true })).toBeVisible();
    await details.getByRole("heading", { name: "Delivery" }).scrollIntoViewIfNeeded();
    await expect(back).toBeInViewport();
    await details.getByRole("button", { name: "Previous notification" }).click();
    await expect(questionHeading).toBeInViewport();

    await expect(details.getByRole("radio", { name: "Proceed" })).toBeChecked();
    await details.getByRole("radio", { name: "Postpone" }).click();
    await details.getByLabel("Additional details").fill("Check the rollout tomorrow.");
    await details.getByRole("button", { name: "Submit answer" }).click();
    await expect(details.getByText("Choice: Postpone")).toBeVisible();
    await expect(details.getByText("Details: Check the rollout tomorrow.")).toBeVisible();

    await back.click();
    await expect(search).toBeFocused();
    await filter.click();
    await unread(0).click();
    await expect(list.getByText("You’re all caught up.")).toBeVisible();
    await filter.click();
    await inbox.click();
    await search.fill("  ROLLOUT DECISION  ");
    await expect(entries).toHaveCount(1);
    await expect(entries.first()).toContainText(questionTitle);
    await search.fill("other results");
    await expect(list.getByText("No matching notifications.")).toBeVisible();
  },
);

function seedNotifications(root: string, userId: string) {
  const database = new DatabaseSync(resolve(root, "agw.db"));
  try {
    database.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;");
    const insert = database.prepare(`
      INSERT INTO notification
        (id, kind, title, text, caller_key, idempotency_key, correlation_key, hops, state,
         read_at, changed_at, version, create_time, create_by)
      VALUES (?, ?, ?, ?, 'notifications-e2e', ?, ?, 0, 0, ?, ?, 1, ?, ?)
    `);
    const recent = ["Delivery summary", questionTitle, logTitle];
    const newestUtcTicks = BigInt("639028224000000000");
    for (let index = 0; index < total; index++) {
      const id = randomUUID().toUpperCase();
      const changedAtUtcTicks = newestUtcTicks - BigInt(index * 10_000_000);
      const title = recent[index] ?? `Earlier notification ${index + 1}`;
      const text =
        index === 1 ? "We need a rollout decision." : "Build completed successfully.\n".repeat(100);
      const readAt = index === 1 || index === 2 ? null : changedAtUtcTicks;
      insert.run(
        id,
        index === 1 ? 1 : 0,
        title,
        text,
        id,
        id,
        readAt,
        changedAtUtcTicks,
        changedAtUtcTicks,
        userId,
      );
      if (index === 1) {
        database
          .prepare(
            "INSERT INTO notification_question (notification_id, options_json, recommend, allow_text) VALUES (?, ?, 0, 1)",
          )
          .run(
            id,
            JSON.stringify([
              { label: "Proceed", value: "proceed" },
              { label: "Postpone", value: "postpone" },
            ]),
          );
      }
    }
    database.exec("COMMIT");
  } finally {
    database.close();
  }
}
