import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "@playwright/test";

import { executionTraceServices } from "./execution-trace-services";
import { readApiResult, standaloneHostTest } from "./standalone-host";

const projectId = "11111111-1111-1111-1111-000000000001";
const conversationId = "20000000-0000-7000-8000-000000000001";
const turnId = "30000000-0000-7000-8000-000000000001";
const targetId = "40000000-0000-7000-8000-000000000001";
const rootSpanId = "eee19b7ec3c1b100";
const stepSpanId = "0000000000000002";
const toolSpanId = "0000000000000003";
const segmentSpanId = "0000000000000005";
const firstModelSpanId = "0000000000000006";
const secondModelSpanId = "0000000000000007";
const failedToolSpanId = "0000000000000008";
const startedAt = "2026-11-28T10:20:08.000Z";
const partialTraceTitle = "Trace data is partial.";
const toolResult = JSON.stringify({ details: "x".repeat(3_072) });
const systemInstructions = "# Review\n  Keep the original order.";
const longReply = Array.from({ length: 8 }, (_, index) => `Second reply line ${index + 1}`).join(
  "\n",
);

const test = standaloneHostTest.extend({
  standaloneServerArgs: [
    "--Traces:Provider=Tempo",
    `--Traces:Tempo:Endpoint=${executionTraceServices.tempo.query}`,
    `--OpenTelemetry:OtlpEndpoint=${executionTraceServices.tempo.grpc}`,
  ],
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
  const traceId = randomUUID().replaceAll("-", "");
  seedTurnPage(root, userId, traceId);
  await exportTempoTrace(traceId);
  await expect
    .poll(async () => {
      const detail = await readApiResult<{ traceDataState: string }>(
        await page.request.get(`${origin}/api/execution-traces/detail?turnId=${turnId}`),
      );
      return detail.traceDataState;
    })
    .toBe("available");
  const stepDetail = await readApiResult(
    await page.request.get(
      `${origin}/api/execution-traces/node?turnId=${turnId}&detailKey=step:${stepSpanId}`,
    ),
  );
  expect(stepDetail).toMatchObject({
    toolCalls: [{ response: { recorded: true, value: toolResult } }],
  });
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
  await expect(page.getByText(partialTraceTitle, { exact: true })).toBeHidden();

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
  const expandContent = page.getByRole("button", { name: "Expand full content", exact: true });
  await expect(expandContent).toHaveCSS("cursor", "pointer");
  await expandContent.press("Enter");
  await expect(page.getByRole("button", { name: "Hide full content", exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "inspect_order" })).toBeVisible();

  if (testInfo.project.name === "mobile-chromium") {
    await expect(page.getByRole("tab", { name: "Details" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(tool).toBeHidden();
    const steps = page.getByRole("tab", { name: "Steps" });
    await expect(steps).toHaveCSS("cursor", "pointer");
    await steps.press("Enter");
  }
  await expect(tool).toHaveAttribute("aria-current", "true");
  await page.getByRole("link", { name: "Back to traces" }).press("Enter");
  await expect(page.getByText("Showing 21–21 of 21")).toBeVisible();
  await expect(traceLink).toBeFocused();
  expect(new URL(page.url()).searchParams.get("conversationId")).toBe(conversationId);
  expect(new URL(page.url()).searchParams.get("fromUtc")).toBe(startedAt);
});

test("paired call rows locate the selected reply and keep the step available", async ({
  page,
  standaloneHost,
}, testInfo) => {
  const { root, origin } = standaloneHost;
  const { userId } = await readApiResult<{ userId: string }>(
    await page.request.get(`${origin}/api/auth/session`),
  );
  const traceId = randomUUID().replaceAll("-", "");
  seedTurnPage(root, userId, traceId);
  await exportTempoTrace(traceId, true, true);
  await expect
    .poll(async () => {
      const detail = await readApiResult<{ nodes: { key: string }[] }>(
        await page.request.get(`${origin}/api/execution-traces/detail?turnId=${turnId}`),
      );
      return detail.nodes.some((node) => node.key === `model-response:${secondModelSpanId}`);
    })
    .toBe(true);

  await page.goto(`/traces/detail/?turnId=${turnId}`);
  const secondInput = page.getByRole("button", { name: "Call 02 Input", exact: true });
  const secondResponse = page.getByRole("button", { name: "Call 02 Response", exact: true });
  const secondCall = page
    .getByRole("listitem")
    .filter({ has: secondResponse })
    .filter({ has: page.getByText("Call 02", { exact: true }) })
    .last();
  const input = page.locator(`[id="trace-content-model-input:${secondModelSpanId}"]`);
  const response = page.locator(`[id="trace-content-model-response:${secondModelSpanId}"]`);
  const stepsTab = page.getByRole("tab", { name: "Steps", exact: true });
  const detailsTab = page.getByRole("tab", { name: "Details", exact: true });
  const isNarrow = testInfo.project.name === "mobile-chromium";

  await expect(secondCall.getByRole("button")).toHaveCount(2);
  await expect(secondCall).toHaveCSS("height", "32px");
  await secondInput.press("Enter");
  await expect(input.getByText("User message for second call", { exact: true })).toBeInViewport();
  const systemPrompt = input.getByRole("button", { name: "System prompt", exact: true });
  await expect(systemPrompt).toHaveAttribute("aria-expanded", "false");
  await systemPrompt.press("Space");
  await expect(input.getByText("# Review Keep the original order.", { exact: true })).toBeVisible();
  if (isNarrow) {
    await expect(detailsTab).toHaveAttribute("aria-selected", "true");
    await stepsTab.press("Enter");
  }

  await secondResponse.press("Enter");
  await expect(page).toHaveURL(new RegExp(`[?&]node=model-response%3A${secondModelSpanId}(?:&|$)`));
  const show = response.getByRole("button", { name: "Expand full content", exact: true });
  await expect(show).toBeInViewport();
  const payload = response.locator(`[id="${await show.getAttribute("aria-controls")}"]`);
  await expect(payload).toContainText("Second reply line 1");
  await expect(payload).toHaveCSS("max-height", "80px");
  await expect(payload).toHaveCSS("overflow-y", "clip");
  await expect(payload).toHaveCSS("font-size", "14px");
  await expect
    .poll(() =>
      response.evaluate((element) => {
        const viewport = element.closest('[aria-label="Trace content"]')!;
        return Math.abs(element.getBoundingClientRect().top - viewport.getBoundingClientRect().top);
      }),
    )
    .toBeLessThanOrEqual(1);

  await show.press("Enter");
  await expect(payload).toHaveCSS("max-height", "none");
  await expect(payload).toContainText("Second reply line 8");
  await expect(response.getByText(longReply, { exact: true })).toHaveCount(1);
  await page.getByRole("button", { name: "JSON", exact: true }).press("Enter");
  await expect(payload).toContainText('"role":"assistant"');
  await expect(payload).toHaveCSS("font-size", "12px");
  await page.getByRole("button", { name: "Text", exact: true }).press("Enter");
  await expect(payload).toContainText("Second reply line 1");

  await page.reload();
  await expect(response.getByText(longReply, { exact: true })).toBeInViewport();
  await expect(page.getByRole("heading", { name: "Call 01", exact: true })).toHaveCount(1);
  if (isNarrow) await stepsTab.press("Enter");
  await expect(secondResponse).toHaveAttribute("aria-current", "true");

  const tools = page.getByRole("button", { name: "Select inspect_order", exact: true });
  await expect(tools).toHaveCount(2);
  const failedTool = tools.filter({ hasText: "Failed" });
  await expect(failedTool).toContainText("200 ms");
  await failedTool.press("Enter");
  const failure = page.locator(`[id="trace-content-tool:${failedToolSpanId}"]`);
  await expect(failure).toHaveCSS("padding-top", "24px");
  await expect(response.locator("..")).toHaveCSS("padding-bottom", "24px");
  await expect(failure.getByText("Order lookup failed", { exact: true })).toBeInViewport();
  await expect(failure.getByText("Call ID: check-order-second", { exact: true })).toBeVisible();
  await expect(failure.getByText("Error code: ORDER_NOT_FOUND", { exact: true })).toBeVisible();
  await expect(failure.getByText("No response recorded", { exact: true })).toBeVisible();
});

for (const colorScheme of ["light", "dark"] as const) {
  test.describe(`partial trace in the ${colorScheme} theme`, () => {
    test.use({ colorScheme });

    test("keeps the status title and reason readable", async ({ page, standaloneHost }) => {
      const { root, origin } = standaloneHost;
      const { userId } = await readApiResult<{ userId: string }>(
        await page.request.get(`${origin}/api/auth/session`),
      );
      const traceId = randomUUID().replaceAll("-", "");
      seedTurnPage(root, userId, traceId);
      await exportTempoTrace(traceId, false);
      await expect
        .poll(async () =>
          readApiResult<{ traceDataState: string; reason: string }>(
            await page.request.get(`${origin}/api/execution-traces/detail?turnId=${turnId}`),
          ),
        )
        .toMatchObject({ traceDataState: "partial", reason: "incompleteSpans" });

      const [response] = await Promise.all([
        page.waitForResponse((response) => {
          const url = new URL(response.url());
          return (
            url.pathname === "/api/execution-traces/detail" &&
            url.searchParams.get("turnId") === turnId
          );
        }),
        page.goto(`/traces/detail/?turnId=${turnId}`),
      ]);
      const detail = await readApiResult<{ traceDataState: string; reason: string }>(response);
      expect(detail).toMatchObject({ traceDataState: "partial", reason: "incompleteSpans" });
      await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${colorScheme}\\b`));

      const status = page.getByRole("status").filter({ hasText: partialTraceTitle });
      for (const text of [partialTraceTitle, "Some spans are missing or disconnected."]) {
        const message = status.getByText(text, { exact: true });
        await expect(message).toBeVisible();
        expect(await message.evaluate(textContrast), text).toBeGreaterThanOrEqual(4.5);
      }
    });
  });
}

function textContrast(element: HTMLElement) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { colorSpace: "srgb", willReadFrequently: true });
  if (!context) throw new Error("Could not create a canvas for measuring text contrast.");

  const backgrounds: string[] = [];
  for (let current: HTMLElement | null = element; current; current = current.parentElement) {
    backgrounds.push(getComputedStyle(current).backgroundColor);
  }
  // 在 sRGB canvas 上合成背景。Composite the background layers on an sRGB canvas.
  for (const background of backgrounds.reverse()) {
    context.fillStyle = background;
    context.fillRect(0, 0, 1, 1);
  }

  const background = context.getImageData(0, 0, 1, 1).data;
  if (background[3] !== 255) throw new Error("Expected an opaque page background.");
  context.fillStyle = getComputedStyle(element).color;
  context.fillRect(0, 0, 1, 1);
  const foreground = context.getImageData(0, 0, 1, 1).data;

  const luminance = (color: Uint8ClampedArray) =>
    [0.2126, 0.7152, 0.0722].reduce((total, weight, index) => {
      const channel = color[index]! / 255;
      const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      return total + weight * linear;
    }, 0);
  const textLuminance = luminance(foreground);
  const backgroundLuminance = luminance(background);
  return (
    (Math.max(textLuminance, backgroundLuminance) + 0.05) /
    (Math.min(textLuminance, backgroundLuminance) + 0.05)
  );
}

function seedTurnPage(root: string, owner: string, traceId = randomUUID().replaceAll("-", "")) {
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

async function exportTempoTrace(
  traceId: string,
  includeFinishSpan = true,
  includeModelCalls = false,
) {
  const result = await fetch(`${executionTraceServices.tempo.http}/v1/traces`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(tempoTrace(traceId, includeFinishSpan, includeModelCalls)),
  });
  expect(result.ok, await result.text()).toBe(true);
}

function tempoTrace(traceId: string, includeFinishSpan: boolean, includeModelCalls: boolean) {
  const endTime = Date.now();
  const span = {
    traceId,
    startTimeUnixNano: `${endTime - 1000}000000`,
    endTimeUnixNano: `${endTime}000000`,
  };
  const attribute = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  return {
    resourceSpans: [
      {
        resource: { attributes: [attribute("service.name", "agw-web-trace-e2e")] },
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
                startTimeUnixNano: `${endTime - 700}000000`,
                attributes: [attribute("gen_ai.tool.call.result", toolResult)],
              },
              ...(includeModelCalls
                ? [
                    {
                      ...span,
                      spanId: failedToolSpanId,
                      parentSpanId: stepSpanId,
                      name: "execute_tool inspect_order",
                      startTimeUnixNano: `${endTime - 200}000000`,
                      status: { code: 2, message: "Order lookup failed" },
                      attributes: [
                        attribute("gen_ai.tool.call.id", "check-order-second"),
                        attribute("gen_ai.tool.call.arguments", '{"id":"missing"}'),
                        attribute("error.type", "ORDER_NOT_FOUND"),
                      ],
                    },
                  ]
                : []),
              ...(includeFinishSpan
                ? [
                    {
                      ...span,
                      spanId: "0000000000000004",
                      parentSpanId: rootSpanId,
                      name: "turn.finish",
                    },
                  ]
                : []),
            ],
          },
          ...(includeModelCalls
            ? [
                {
                  scope: { name: "Agw.GenAI" },
                  spans: [
                    {
                      spanId: firstModelSpanId,
                      start: 950,
                      input: "User message for first call",
                      reply: "First call reply",
                    },
                    {
                      spanId: secondModelSpanId,
                      start: 500,
                      input: "User message for second call",
                      reply: longReply,
                    },
                  ].map(({ spanId, start, input, reply }) => ({
                    ...span,
                    spanId,
                    parentSpanId: stepSpanId,
                    name: "chat",
                    startTimeUnixNano: `${endTime - start}000000`,
                    attributes: [
                      attribute("gen_ai.response.model", "trace-test-model"),
                      attribute(
                        "gen_ai.system_instructions",
                        JSON.stringify([{ type: "text", content: systemInstructions }]),
                      ),
                      attribute(
                        "gen_ai.input.messages",
                        JSON.stringify([
                          { role: "user", parts: [{ type: "text", content: input }] },
                        ]),
                      ),
                      attribute(
                        "gen_ai.output.messages",
                        JSON.stringify([
                          { role: "assistant", parts: [{ type: "text", content: reply }] },
                        ]),
                      ),
                    ],
                  })),
                },
              ]
            : []),
        ],
      },
    ],
  };
}
