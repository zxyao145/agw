import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { HubConnectionBuilder, HttpTransportType, LogLevel } from "@microsoft/signalr";
import WebSocket, { type RawData } from "ws";
import { expect, type Locator, type Page } from "@playwright/test";

import { readApiResult, standaloneHostTest as test } from "./standalone-host";
import { dragSelectText } from "./text-selection-helpers";

type ProjectConversation = { conversationId: string; title: string };
type ConversationPage = { items: ProjectConversation[]; total: number };

test.skip(
  () => test.info().project.name !== "desktop-chromium",
  "Each test sets its own viewport.",
);

for (const colorScheme of ["light", "dark"] as const) {
  test(`current and range-selected conversations share the highlight in ${colorScheme} mode`, async ({
    page,
    standaloneHost,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ colorScheme });
    const { projectId } = await createConversationFixture(page, standaloneHost, [
      "Highlight conversation one",
      "Highlight conversation two",
      "Highlight conversation three",
      "Highlight conversation four",
    ]);
    await proxyExecutionHub(page, standaloneHost.origin);
    const { items } = await getConversations(page, standaloneHost.origin, projectId);
    expect(items).toHaveLength(4);
    const [outside, endpoint, , anchor] = items;
    const outsideButton = conversationButton(page, outside!.title);
    const endpointButton = conversationButton(page, endpoint!.title);
    const anchorButton = conversationButton(page, anchor!.title);
    const rangeButtons = items
      .slice(1)
      .map((conversation) => conversationButton(page, conversation.title));
    const transparent = "rgba(0, 0, 0, 0)";

    await page.goto(`/chat/?projectId=${projectId}`);
    await expect(page.locator(`html.${colorScheme}`)).toBeVisible();
    const heading = page.getByRole("heading", { name: "Conversations", exact: true });
    await anchorButton.click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("conversationId"))
      .toBe(anchor!.conversationId);
    await expect(anchorButton).toHaveAttribute("aria-current", "true");
    await heading.hover();
    const activeBackground = await anchorButton.locator("..").evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished));
      return getComputedStyle(element).backgroundColor;
    });
    expect(activeBackground).not.toBe(transparent);
    const currentUrl = page.url();

    async function expectHighlightedRange() {
      await expect(selectionStatus(page)).toHaveText("3 conversations selected");
      await expect(page).toHaveURL(currentUrl);
      await expect(anchorButton).toHaveAttribute("aria-current", "true");
      for (const button of rangeButtons) {
        await expect(button).toHaveAccessibleDescription("Selected");
        await expect(button.locator("svg.lucide-check")).toBeVisible();
        const row = button.locator("..");
        await expect(row).toHaveCSS("background-color", activeBackground);
        await expect(row).toHaveCSS("box-shadow", "none");
        await expect(row).toHaveCSS("border-width", "0px");
      }
      await expect(outsideButton).toHaveAccessibleDescription("");
      await expect(outsideButton.locator("..")).toHaveCSS("background-color", transparent);
    }

    await endpointButton.click({ modifiers: ["Shift"] });
    await heading.hover();
    await expectHighlightedRange();

    await anchorButton.click();
    await expect(selectionStatus(page)).toHaveText("0 conversations selected");
    await heading.hover();
    await endpointButton.press("Shift+Enter");
    await expectHighlightedRange();
    await expect(endpointButton).toBeFocused();
    await expect(endpointButton).toHaveCSS("outline-style", "solid");
    await expect(endpointButton).toHaveCSS("outline-width", "2px");

    await outsideButton.click();
    await heading.hover();
    await expect(selectionStatus(page)).toHaveText("0 conversations selected");
    await expect
      .poll(() => new URL(page.url()).searchParams.get("conversationId"))
      .toBe(outside!.conversationId);
    await expect(outsideButton).toHaveAttribute("aria-current", "true");
    await expect(outsideButton.locator("..")).toHaveCSS("background-color", activeBackground);
    for (const button of rangeButtons) {
      await expect(button).toHaveAccessibleDescription("");
      await expect(button.locator("..")).toHaveCSS("background-color", transparent);
    }
  });
}

test("conversation ranges keep the current route and delete only selected conversations", async ({
  page,
  standaloneHost,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  const fixture = await createConversationFixture(page, standaloneHost, [
    "Range conversation one",
    "Range conversation two",
    "Range conversation three",
    "Outside conversation",
    "Another outside conversation",
  ]);
  await proxyExecutionHub(page, standaloneHost.origin);

  const initialPage = await getConversations(page, standaloneHost.origin, fixture.projectId);
  expect(initialPage.items).toHaveLength(5);
  const outside = initialPage.items.slice(0, 2);
  const range = initialPage.items.slice(2, 5);
  const anchor = range[2]!;
  const endpoint = range[0]!;

  await page.goto(
    `/chat/?projectId=${fixture.projectId}&conversationId=${initialPage.items[0]!.conversationId}`,
  );
  await expect(page.getByRole("heading", { name: "Conversations", exact: true })).toBeVisible();

  const anchorButton = conversationButton(page, anchor.title);
  const endpointButton = conversationButton(page, endpoint.title);
  const blankButton = conversationButton(page, outside[1]!.title);
  await blankButton.click({ position: { x: 6, y: 12 } });
  await expect
    .poll(() => new URL(page.url()).searchParams.get("conversationId"))
    .toBe(outside[1]!.conversationId);
  await expect(blankButton).toHaveAttribute("aria-current", "true");

  await anchorButton.click();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("conversationId"))
    .toBe(anchor.conversationId);
  await expect(anchorButton).toHaveAttribute("aria-current", "true");

  const routeBeforeSelection = page.url();
  await dragSelectText(page, endpointButton.locator("[data-selectable-text]"), true);
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ""))
    .toBe(endpoint.title);
  await expect.poll(() => page.url()).toBe(routeBeforeSelection);
  await expect
    .poll(() => new URL(page.url()).searchParams.get("conversationId"))
    .toBe(anchor.conversationId);
  await expect(anchorButton).toHaveAttribute("aria-current", "true");
  await expect(selectionStatus(page)).toHaveText("0 conversations selected");

  await endpointButton.click();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("conversationId"))
    .toBe(endpoint.conversationId);
  await expect(endpointButton).toHaveAttribute("aria-current", "true");
  await endpointButton.dblclick();
  await expect(selectionStatus(page)).toHaveText("0 conversations selected");

  await anchorButton.click();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("conversationId"))
    .toBe(anchor.conversationId);
  await expect(anchorButton).toHaveAttribute("aria-current", "true");
  const routeBeforeRange = page.url();
  await endpointButton.click({ modifiers: ["Shift"] });

  await expect(selectionStatus(page)).toHaveText("3 conversations selected");
  await expect.poll(() => page.url()).toBe(routeBeforeRange);
  await expect(anchorButton).toHaveAttribute("aria-current", "true");
  for (const conversation of range) {
    await expect(conversationButton(page, conversation.title)).toHaveAccessibleDescription(
      "Selected",
    );
  }

  await conversationButton(page, outside[0]!.title).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete conversation", exact: true }).click();
  const outsideDialog = page.getByRole("dialog", { name: "Delete conversation", exact: true });
  await expect(outsideDialog).toBeVisible();
  await expect(outsideDialog).toContainText(`This will permanently delete "${outside[0]!.title}"`);
  await outsideDialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(selectionStatus(page)).toHaveText("0 conversations selected");
  await expect
    .poll(async () =>
      (await getConversations(page, standaloneHost.origin, fixture.projectId)).items.map(
        (item) => item.conversationId,
      ),
    )
    .toEqual(initialPage.items.map((item) => item.conversationId));

  await endpointButton.focus();
  await endpointButton.press("Shift+Enter");
  await expect(selectionStatus(page)).toHaveText("3 conversations selected");

  await endpointButton.focus();
  await endpointButton.press("Shift+F10");
  await expect(
    page.getByRole("menuitem", { name: "Delete 3 conversations", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(endpointButton).toBeFocused();

  await endpointButton.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete 3 conversations", exact: true }).click();
  const rangeDialog = page.getByRole("dialog", { name: "Delete 3 conversations", exact: true });
  await expect(rangeDialog).toBeVisible();
  const cancel = rangeDialog.getByRole("button", { name: "Cancel", exact: true });
  await expect(cancel).toBeFocused();
  await cancel.click();
  await expect(endpointButton).toBeFocused();
  await expect(selectionStatus(page)).toHaveText("3 conversations selected");

  await endpointButton.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete 3 conversations", exact: true }).click();
  const confirmation = page.getByRole("dialog", { name: "Delete 3 conversations", exact: true });
  const alreadyMissing = range[1]!;
  const missingResponse = await page.request.delete(
    `${standaloneHost.origin}/api/projects/${fixture.projectId}/conversations/${alreadyMissing.conversationId}`,
    { headers: fixture.headers },
  );
  expect(missingResponse.ok()).toBe(true);

  await confirmation.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(
    page.getByText("Deleted 2. Already missing 1. Failed 0. Not attempted 0.", { exact: true }),
  ).toBeVisible();
  await expect
    .poll(async () =>
      (await getConversations(page, standaloneHost.origin, fixture.projectId)).items.map(
        (item) => item.conversationId,
      ),
    )
    .toEqual(outside.map((conversation) => conversation.conversationId));
  await expect(conversationButton(page, outside[0]!.title)).toBeVisible();
  await expect(conversationButton(page, outside[0]!.title)).toBeFocused();
  for (const conversation of range) {
    await expect(conversationButton(page, conversation.title)).toHaveCount(0);
  }
  expect(new URL(page.url()).searchParams.get("conversationId")).toBeNull();

  await conversationButton(page, outside[0]!.title).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete conversation", exact: true }).click();
  const singleDeleteDialog = page.getByRole("dialog", {
    name: "Delete conversation",
    exact: true,
  });
  await expect(singleDeleteDialog).toContainText(
    `This will permanently delete "${outside[0]!.title}"`,
  );
  await singleDeleteDialog.getByRole("button", { name: "Delete", exact: true }).click();
  await expect
    .poll(async () =>
      (await getConversations(page, standaloneHost.origin, fixture.projectId)).items.map(
        (item) => item.conversationId,
      ),
    )
    .toEqual([outside[1]!.conversationId]);
  await expect(conversationButton(page, outside[1]!.title)).toBeFocused();
});

test("the narrow history drawer keeps the range anchor when reopened", async ({
  page,
  standaloneHost,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { projectId } = await createConversationFixture(page, standaloneHost, [
    "Drawer start",
    "Drawer middle",
    "Drawer end",
  ]);
  await proxyExecutionHub(page, standaloneHost.origin);
  const { items } = await getConversations(page, standaloneHost.origin, projectId);
  const [first, , last] = items;
  expect(items).toHaveLength(3);

  await page.goto(`/chat/?projectId=${projectId}`);
  const openHistory = page.getByRole("button", { name: "Open chat history", exact: true });
  const history = page.getByRole("dialog", { name: "Chat History", exact: true });
  await openHistory.click();
  await conversationButton(page, first!.title).click();
  await expect(history).toBeHidden();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("conversationId"))
    .toBe(first!.conversationId);

  await openHistory.click();
  await conversationButton(page, last!.title).click({ modifiers: ["Shift"] });
  await expect(selectionStatus(page)).toHaveText("3 conversations selected");
  await expect(conversationButton(page, first!.title)).toHaveAttribute("aria-current", "true");
});

test("deleting the current conversation in the narrow drawer focuses New conversation", async ({
  page,
  standaloneHost,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await createConversationFixture(page, standaloneHost, ["Drawer conversation"]);
  await proxyExecutionHub(page, standaloneHost.origin);
  const conversation = (await getConversations(page, standaloneHost.origin, fixture.projectId))
    .items[0]!;

  await page.goto(`/chat/?projectId=${fixture.projectId}`);
  await page.getByRole("button", { name: "Open chat history", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Chat History", exact: true })).toBeVisible();
  const row = conversationButton(page, conversation.title);
  await expect(row).toBeVisible();
  await row.click();
  const history = page.getByRole("dialog", { name: "Chat History", exact: true });
  await expect(history).toBeHidden();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("conversationId"))
    .toBe(conversation.conversationId);
  await page.getByRole("button", { name: "Open chat history", exact: true }).click();
  await expect(row).toHaveAttribute("aria-current", "true");
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete conversation", exact: true }).click();
  const menuConfirmation = page.getByRole("dialog", { name: "Delete conversation", exact: true });
  await expect(menuConfirmation).toContainText(
    'This will permanently delete "Drawer conversation"',
  );
  await menuConfirmation.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(row).toBeVisible();

  await row.focus();
  const deleteEntry = page.getByRole("button", { name: "Delete conversation", exact: true });
  await expect(deleteEntry).toBeVisible();
  await deleteEntry.click();

  const confirmation = page.getByRole("dialog", { name: "Delete conversation", exact: true });
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole("button", { name: "Delete", exact: true }).click();
  await expect
    .poll(
      async () => (await getConversations(page, standaloneHost.origin, fixture.projectId)).items,
    )
    .toEqual([]);
  await expect.poll(() => new URL(page.url()).searchParams.get("conversationId")).toBeNull();
  await expect(history).toHaveAttribute("data-state", "open");
  await expect(
    history.getByRole("button", { name: "New conversation", exact: true }),
  ).toBeFocused();
});

test("ChatAside token usage heading and total can be selected and copied", async ({
  page,
  standaloneHost,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1920, height: 1000 });
  const { projectId } = await createConversationFixture(page, standaloneHost, ["Token usage copy"]);
  await proxyExecutionHub(page, standaloneHost.origin);
  const { items } = await getConversations(page, standaloneHost.origin, projectId);
  expect(items).toHaveLength(1);
  await page.goto(`/chat/?projectId=${projectId}&conversationId=${items[0]!.conversationId}`);

  const aside = page.getByRole("complementary", { name: "Current conversation details" });
  const heading = aside.getByRole("heading", { name: "Token usage", exact: true });
  const total = aside.getByText("Total", { exact: true }).locator("..").locator("dd");
  await expect(heading).toBeVisible();
  await expect(total).toHaveText(/^\d+$/u);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: new URL(page.url()).origin,
  });
  await expectSelectedAndCopied(page, heading, "Token usage");
  await expectSelectedAndCopied(page, total, (await total.textContent())!.trim());
});

async function createConversationFixture(
  page: Page,
  standaloneHost: { root: string; origin: string },
  titles: string[],
) {
  const { origin, root } = standaloneHost;
  const { requestToken } = await readApiResult<{ requestToken: string }>(
    await page.request.get(`${origin}/api/auth/antiforgery`),
  );
  const headers = { "X-CSRF-TOKEN": requestToken };
  const project = await readApiResult<{ id: string }>(
    await page.request.post(`${origin}/api/projects`, {
      headers,
      data: { name: `Conversation selection ${randomUUID()}`, workspace: root },
    }),
  );
  const model = await startModelServer();

  try {
    const provider = await readApiResult<{ id: string }>(
      await page.request.post(`${origin}/api/providers`, {
        headers,
        data: {
          name: `Conversation selection provider ${randomUUID()}`,
          providerType: "OpenAIChatCompletions",
          endpoint: model.endpoint,
          authConfigs: [{ authType: "ApiKey", apiKey: "test-key", enable: true }],
        },
      }),
    );
    const modelDefinition = await readApiResult<{ id: string }>(
      await page.request.post(`${origin}/api/models`, {
        headers,
        data: {
          name: `Conversation selection model ${randomUUID()}`,
          maxContextWindowTokens: 8192,
          maxOutputTokens: 512,
        },
      }),
    );
    const modelProvider = await readApiResult<{ id: string }>(
      await page.request.post(`${origin}/api/model-providers`, {
        headers,
        data: {
          providerId: provider.id,
          modelId: modelDefinition.id,
          inputPrice: 0,
          outputPrice: 0,
          cacheRead: 0,
          cacheWrite: 0,
          rpsLimit: 0,
        },
      }),
    );
    const agent = await readApiResult<{ id: string }>(
      await page.request.post(`${origin}/api/agents`, {
        headers,
        data: {
          name: `conversation-selection-agent-${randomUUID()}`,
          displayName: "Conversation selection agent",
          description: "Agent for conversation selection e2e coverage.",
          systemPrompt: "Reply briefly to the user.",
          type: 0,
          modelProviderId: modelProvider.id,
          tools: [],
        },
      }),
    );
    const { token } = await readApiResult<{ token: string }>(
      await page.request.post(`${origin}/api/auth/tokens`, {
        headers,
        data: { name: `conversation-selection-${randomUUID()}` },
      }),
    );

    for (const title of titles) {
      const conversationId = await createConversation(origin, project.id, agent.id, token);
      await readApiResult(
        await page.request.put(
          `${origin}/api/projects/${project.id}/conversations/${conversationId}/title`,
          { headers, data: { title } },
        ),
      );
    }
  } finally {
    await model.close();
  }

  return { projectId: project.id, headers };
}

async function createConversation(
  origin: string,
  projectId: string,
  agentId: string,
  token: string,
) {
  const conversationId = randomUUID();
  const turnId = randomUUID();
  const hub = new HubConnectionBuilder()
    .withUrl(`${origin}/api/hubs/exec`, {
      skipNegotiation: true,
      transport: HttpTransportType.WebSockets,
      accessTokenFactory: () => token,
    })
    .configureLogging(LogLevel.None)
    .build();
  let finishedStatus: string | undefined;
  hub.on("ReceiveMessage", (message: { additionalProperties?: Record<string, unknown> }) => {
    const event = message.additionalProperties;
    if (event?.type === "agw-turn-finished" && event.turnId === turnId) {
      finishedStatus = typeof event.status === "string" ? event.status : undefined;
    }
  });

  try {
    await hub.start();
    await hub.invoke("DispatchCommand", {
      type: "SettingCommand",
      projectId,
      conversationId,
      permissionMode: "fullAccess",
    });
    await hub.invoke("DispatchCommand", {
      type: "ExecCommand",
      turnId,
      conversationId,
      agentId,
      agentType: 0,
      stream: true,
      input: {
        messageId: randomUUID(),
        contents: [
          { type: "TextContent", content: "Create a conversation for the selection test." },
        ],
      },
    });
    await expect.poll(() => finishedStatus, { timeout: 45_000 }).toBe("completed");
  } finally {
    await hub.stop();
  }

  return conversationId;
}

async function getConversations(page: Page, origin: string, projectId: string) {
  return readApiResult<ConversationPage>(
    await page.request.get(
      `${origin}/api/projects/${projectId}/conversations?pageIndex=1&pageSize=20`,
    ),
  );
}

function conversationButton(page: Page, title: string) {
  return page.getByRole("button", { name: title, exact: true });
}

function selectionStatus(page: Page) {
  return page.getByRole("status");
}

async function expectSelectedAndCopied(page: Page, target: Locator, expected: string) {
  await dragSelectText(page, target);
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ""))
    .toBe(expected);
  await page.keyboard.press("ControlOrMeta+c");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
}

async function startModelServer() {
  const server = createServer((request, response) => {
    void handleModelRequest(request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("The model fixture address is unavailable.");
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    close: () => closeServer(server),
  };
}

async function handleModelRequest(request: IncomingMessage, response: ServerResponse) {
  if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
    response.writeHead(404).end();
    return;
  }
  const body = JSON.parse(await readRequestBody(request)) as { model?: string };
  if (!body.model) throw new Error("The model request omitted its model name.");
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.end(
    `data: ${JSON.stringify({
      id: randomUUID(),
      object: "chat.completion.chunk",
      created: 1,
      model: body.model,
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: "Conversation created." },
          finish_reason: "stop",
        },
      ],
    })}\n\ndata: [DONE]\n\n`,
  );
}

async function readRequestBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function closeServer(server: ReturnType<typeof createServer>) {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function proxyExecutionHub(page: Page, origin: string) {
  await page.routeWebSocket("**/api/hubs/exec", async (route) => {
    const source = new URL(route.url());
    const upstreamUrl = new URL(source.pathname + source.search, origin);
    upstreamUrl.protocol = upstreamUrl.protocol === "https:" ? "wss:" : "ws:";
    const cookies = await page.context().cookies(origin);
    const cookieHeader = cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
    const upstream = new WebSocket(upstreamUrl, route.protocols(), {
      origin,
      ...(cookieHeader ? { headers: { Cookie: cookieHeader } } : {}),
    });
    const pendingMessages: (string | Buffer)[] = [];
    route.onMessage((message) => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(message);
      else pendingMessages.push(message);
    });
    upstream.on("open", () => {
      for (const message of pendingMessages) upstream.send(message);
      pendingMessages.length = 0;
    });
    upstream.on("message", (message: RawData, isBinary: boolean) =>
      route.send(isBinary ? toBuffer(message) : toBuffer(message).toString("utf8")),
    );
    upstream.on("close", (code, reason) => {
      void route.close({ code, reason: reason.toString() });
    });
    upstream.on("error", () => {
      void route.close({ code: 1011, reason: "Upstream WebSocket failed." });
    });
    route.onClose((code, reason) => {
      if (upstream.readyState === WebSocket.OPEN) {
        if (code === undefined) upstream.close();
        else upstream.close(code, reason);
      } else {
        upstream.terminate();
      }
    });
  });
}

function toBuffer(message: RawData): Buffer {
  if (Array.isArray(message)) return Buffer.concat(message);
  if (Buffer.isBuffer(message)) return message;
  return Buffer.from(new Uint8Array(message));
}
