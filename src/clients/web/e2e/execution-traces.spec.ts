import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "@playwright/test";

import { readApiResult, standaloneHostTest } from "./standalone-host";

const projectId = "11111111-1111-1111-1111-000000000001";
const conversationId = "20000000-0000-7000-8000-000000000001";
const turnId = "30000000-0000-7000-8000-000000000001";
const targetId = "40000000-0000-7000-8000-000000000001";
const traceId = "5b8efff798038103d269b633813fc700";
const rootSpanId = "eee19b7ec3c1b100";
const stepSpanId = "0000000000000002";
const toolSpanId = "0000000000000003";
const segmentSpanId = "0000000000000005";
const startedAt = "2026-11-28T10:20:08.000Z";

const test = standaloneHostTest.extend({
  // oxlint-disable-next-line no-empty-pattern -- Playwright fixture has no dependencies / Playwright fixture 无依赖
  standaloneServerArgs: async ({}, use) => {
    const server = createServer((request, response) => {
      const tracePath = `/api/v2/traces/${traceId}?span_pruning=false`;
      if (request.url !== tracePath) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" }).end(tempoTrace());
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("Tempo test port is unavailable.");
      await use([`--ExecutionTraces:Tempo:Endpoint=http://127.0.0.1:${address.port}`]);
    } finally {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
  },
});

test.use({ timezoneId: "Asia/Singapore" });

standaloneHostTest(
  "filters execution traces by searching for a project",
  async ({ page, standaloneHost }) => {
    const { root, origin } = standaloneHost;
    const { userId } = await readApiResult<{ userId: string }>(
      await page.request.get(`${origin}/api/auth/session`),
    );
    seedTurnPage(root, userId);
    const { requestToken } = await readApiResult<{ requestToken: string }>(
      await page.request.get(`${origin}/api/auth/antiforgery`),
    );
    const { id, name } = await readApiResult<{ id: string; name: string }>(
      await page.request.post(`${origin}/api/projects`, {
        headers: { "X-CSRF-TOKEN": requestToken },
        data: { name: "Project without traces", workspace: root },
      }),
    );

    await page.goto("/traces/?pageIndex=2");
    const project = page.getByRole("combobox", { name: "Project", exact: true });
    await expect(project).toHaveText("All projects");
    await expect(project).toHaveCSS("cursor", "pointer");
    await expect(page.getByText("Showing 21–21 of 21")).toBeVisible();

    await project.press("Enter");
    const projectSearch = page.getByRole("combobox", { name: "Search projects", exact: true });
    const options = page.getByRole("listbox", { name: "Project", exact: true }).getByRole("option");
    await expect(projectSearch).toBeFocused();
    await projectSearch.fill("WITHOUT");
    await expect(options).toHaveText([name]);
    await projectSearch.fill(id);
    await expect(options).toHaveText([name]);
    await expect(options).toHaveCSS("cursor", "pointer");
    await projectSearch.press("ArrowDown");
    await projectSearch.press("Enter");
    await expect(project).toHaveText(name);
    await expect(page.getByText("Showing 21–21 of 21")).toBeVisible();
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page.getByText("No execution traces match these filters.")).toBeVisible();
    expect(new URL(page.url()).searchParams.get("projectId")).toBe(id);
    await expect(page.getByText("Page 1 of 1")).toBeVisible();

    await page.reload();
    await expect(project).toHaveText(name);
    await page.getByRole("button", { name: "Reset", exact: true }).click();
    await expect(project).toHaveText("All projects");
    await expect(page.getByText("Showing 1–20 of 21")).toBeVisible();
    expect(new URL(page.url()).searchParams.get("projectId")).toBeNull();
  },
);

test("trace deep link restores a keyboard-selected tool and the filtered list page", async ({
  page,
  standaloneHost,
}, testInfo) => {
  const { root, origin } = standaloneHost;
  const { userId } = await readApiResult<{ userId: string }>(
    await page.request.get(`${origin}/api/auth/session`),
  );
  seedTurnPage(root, userId);
  const listSearch = new URLSearchParams({
    conversationId,
    targetType: "agent",
    fromUtc: startedAt,
    pageIndex: "2",
  });
  await page.goto(`/traces/?${listSearch}`);
  await expect(page.getByRole("button", { name: "From", exact: true })).toHaveText(
    "2026-11-28 18:20:08",
  );
  await expect(page.getByRole("button", { name: "To", exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: "2026-11-28 18:20:08", exact: true })).toBeVisible();
  await expect(page.getByText("Showing 21–21 of 21")).toBeVisible();
  const traceLink = page.getByRole("link", { name: `Open execution trace ${traceId}` });
  await traceLink.press("Enter");
  await expect(page.getByText(`Trace ID: ${traceId}`)).toBeVisible();

  const expand = page.getByRole("button", { name: "Expand Step 1" });
  const collapse = page.getByRole("button", { name: "Collapse Step 1" });
  const step = page.getByRole("button", { name: "Select Step 1" });
  const tool = page.getByRole("button", { name: "Select inspect_order" });
  await expect(step).toHaveAttribute("aria-current", "true");
  await collapse.press("Space");
  await expect(tool).toBeHidden();
  await expect(step).toHaveAttribute("aria-current", "true");
  await expand.press("Enter");
  await collapse.press("Tab");
  await expect(step).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(tool).toBeFocused();
  await expect(tool).toHaveCSS("cursor", "pointer");
  await expect(tool).toHaveCSS("box-shadow", /^(?!none$).+/);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`[?&]node=tool%3A${toolSpanId}(?:&|$)`));
  await expect(page.getByRole("heading", { name: "inspect_order" })).toBeVisible();
  await expect(page.getByText("Content not recorded", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "inspect_order" })).toBeVisible();

  if (testInfo.project.name === "mobile-chromium") {
    await expect(page.getByRole("tab", { name: "Details" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(tool).toBeHidden();
    await page.getByRole("tab", { name: "Steps" }).press("Enter");
  }
  await expect(tool).toHaveAttribute("aria-current", "true");
  await page.getByRole("link", { name: "Back to traces" }).press("Enter");
  await expect(page.getByText("Showing 21–21 of 21")).toBeVisible();
  await expect(traceLink).toBeFocused();
  expect(new URL(page.url()).searchParams.get("conversationId")).toBe(conversationId);
  expect(new URL(page.url()).searchParams.get("fromUtc")).toBe(startedAt);
});

function seedTurnPage(root: string, owner: string) {
  const database = new DatabaseSync(resolve(root, "agw.db"));
  try {
    database
      .prepare(
        `INSERT INTO project_conversation (id, project_id, context_id, create_time, create_by)
       VALUES (?, ?, ?, ?, ?)`,
      )
      .run(conversationId, projectId, "traces-e2e", startedAt, owner);
    const insert = database.prepare(
      `INSERT INTO project_conversation_turn
         (id, project_conversation_id, target_id, runtime_type, status, input_message_id,
          first_sequence, step_count, started_at, finished_at, trace_parent)
       VALUES (?, ?, ?, 'agent', 'completed', ?, ?, 1, ?, ?, ?)`,
    );
    for (let index = 0; index <= 20; index++) {
      const start = new Date(Date.parse(startedAt) + index * 1000).toISOString();
      const finish = new Date(Date.parse(start) + 1000).toISOString();
      const id = index === 0 ? turnId : randomUUID();
      const trace = index === 0 ? traceId : randomUUID().replaceAll("-", "");
      insert.run(
        id,
        conversationId,
        targetId,
        randomUUID(),
        index + 1,
        start,
        finish,
        `00-${trace}-${rootSpanId}-01`,
      );
    }
  } finally {
    database.close();
  }
}

function tempoTrace() {
  const span = {
    traceId,
    startTimeUnixNano: "1795861208000000000",
    endTimeUnixNano: "1795861209000000000",
  };
  const attribute = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  return JSON.stringify({
    trace: {
      resourceSpans: [
        {
          scopeSpans: [
            {
              scope: { name: "Agw.Execution" },
              spans: [
                {
                  ...span,
                  spanId: rootSpanId,
                  name: "turn",
                  attributes: [
                    attribute("agw.turn.id", turnId),
                    attribute("agw.project.id", projectId),
                  ],
                },
                {
                  ...span,
                  spanId: segmentSpanId,
                  parentSpanId: rootSpanId,
                  name: "invoke_agent",
                  attributes: [{ key: "agw.turn.segment.index", value: { intValue: "1" } }],
                },
                { ...span, spanId: stepSpanId, parentSpanId: segmentSpanId, name: "step 1" },
                {
                  ...span,
                  spanId: toolSpanId,
                  parentSpanId: stepSpanId,
                  name: "execute_tool inspect_order",
                  attributes: [attribute("gen_ai.tool.call.result", '{"ok":true}')],
                },
                {
                  ...span,
                  spanId: "0000000000000004",
                  parentSpanId: rootSpanId,
                  name: "turn.finish",
                },
              ],
            },
          ],
        },
      ],
    },
  });
}
