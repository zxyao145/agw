import assert from "node:assert/strict";
import test from "node:test";
import { setupDomEnvironment } from "@agw/test-harness";

import type { AiMessage } from "@agw/api";
import {
  buildConversationRenderModel,
  createUserTextMessage,
  getMessageCopyText,
  presentMessage,
  type PresentedContent,
  type PresentedMessage,
} from "@agw/chat-core";
import { mergeStreamingMessage } from "@agw/execution-core";
import { buildChatContextPrompt } from "../../../lib/chat/chat-context-prompt";

const { React, fireEvent, observers, render, screen } = await setupDomEnvironment();
const { PresentedMessageComponent } = await import("./presented-message.tsx");

const IMAGE_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function presented(
  contents: PresentedContent[],
  source: Partial<AiMessage> = {},
  overrides: Partial<PresentedMessage> = {},
): PresentedMessage {
  return {
    source: { messageId: "message-1", role: "assistant", contents: [], ...source },
    identity: "message-1",
    alignment: "left",
    width: "normal",
    meta: null,
    contents,
    ...overrides,
  };
}

function renderMessage(message: PresentedMessage, streaming = false) {
  return render(React.createElement(PresentedMessageComponent, { message, streaming }));
}

// jsdom 不做排版：给滚动区域设定 320px 可见高度和内容高度，按浏览器规则限制 scrollTop，并投递尺寸变化通知。
// jsdom performs no layout: give the scroll area a 320px visible height and a content height, clamp
// scrollTop the way a browser does, and deliver resize notifications.
function scrollArea(container: HTMLElement) {
  const element = container.querySelector<HTMLElement>(".max-h-80");
  assert.ok(element);
  const clientHeight = 320;
  let contentHeight = 0;
  let scrollTop = 0;
  const scrollHeight = () => Math.max(contentHeight, clientHeight);
  Object.defineProperties(element, {
    clientHeight: { configurable: true, value: clientHeight },
    scrollHeight: { configurable: true, get: scrollHeight },
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.min(Math.max(value, 0), scrollHeight() - clientHeight);
      },
    },
  });

  return {
    element,
    grow(height: number) {
      contentHeight = height;
      for (const entry of observers.resize.filter(
        (observed) => observed.target === element.firstElementChild,
      )) {
        entry.callback([], null);
      }
    },
    scroll(top: number) {
      element.scrollTop = top;
      fireEvent.scroll(element);
    },
  };
}

test("markdown content renders through the shared Markdown renderer", () => {
  renderMessage(
    presented([{ type: "markdown", markdown: "# Review complete", sourceType: "TextContent" }]),
  );

  assert.ok(screen.getByRole("heading", { name: "Review complete", level: 1 }));
});

test("Mermaid is enabled in message text, plan and expanded reasoning, excluding tools", () => {
  const markdown = "~~~mermaid\n" + "x".repeat(50_001) + "\n~~~";
  const contents: PresentedContent[] = [
    { type: "markdown", sourceType: "TextContent", markdown },
    { type: "markdown", sourceType: "FunctionCallContent", markdown },
    { type: "markdown", sourceType: "FunctionResultContent", markdown },
    { type: "plan", markdown, leadingMarkdown: "", trailingMarkdown: "", isClosed: true },
    { type: "reasoning", markdown: "Reasoning\n\n" + markdown, preview: "Reasoning" },
  ];
  const view = renderMessage(presented(contents));
  assert.equal(getMessageCopyText(contents.slice(0, 1)), markdown);
  const warning = "Mermaid diagrams support up to 50,000 characters";
  assert.equal(screen.getAllByText(warning).length, 2);
  assert.equal(view.container.querySelectorAll("pre code").length, 4);
  fireEvent.click(screen.getByRole("button", { name: "Expand reasoning" }));
  assert.equal(screen.getAllByText(warning).length, 3);
  assert.equal(view.container.querySelectorAll("pre code").length, 5);
  assert.equal(view.container.querySelector("iframe"), null);
});

test("plain content renders as literal text", () => {
  renderMessage(presented([{ type: "plain", text: "# not a heading", sourceType: "TextContent" }]));

  assert.equal(screen.queryByRole("heading"), null);
  assert.ok(screen.getByText("# not a heading"));
});

test("a user prompt keeps its Markdown and collapses file context without changing copy text", () => {
  const path = "post/IoT/物模型——Thing Model（融合稿）.md";
  const projectId = "01a02fa0-9be2-7428-be13-e3e90a170067";
  const prompt = buildChatContextPrompt("Review **this**", {
    projectId,
    projectRelativePath: path,
  });
  const message = presentMessage(createUserTextMessage(prompt))!;
  const view = renderMessage(message);

  const toggle = screen.getByRole("button", { name: "Context 物模型——Thing Model（融合稿）.md" });
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(screen.getByText("this").tagName, "STRONG");
  assert.doesNotMatch(view.container.textContent!, /chat_context|projectRelativePath|01a02fa0/);

  fireEvent.click(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.deepEqual(
    Array.from(view.container.querySelectorAll("dt"), (el) => el.textContent),
    ["File", "Project ID"],
  );
  assert.ok(screen.getByText(path));
  assert.ok(screen.getByText(projectId));
  assert.ok(screen.getByRole("button", { name: "Copy file path" }));
  fireEvent.click(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(screen.queryByText(projectId), null);
  assert.equal(getMessageCopyText(message.contents), prompt);
  assert.equal(message.source.contents[0].content, prompt);
});

test("context without a file shows the directory and preserves extension fields", () => {
  const prompt = buildChatContextPrompt("", {
    directoryName: "notes",
    directoryId: "directory-1",
    branch: "docs/review",
  });
  renderMessage(presentMessage(createUserTextMessage(prompt))!);
  fireEvent.click(screen.getByRole("button", { name: "Context notes" }));
  assert.ok(screen.getByText("Directory Name"));
  assert.ok(screen.getByText("Directory ID"));
  assert.ok(screen.getByText("directory-1"));
  assert.ok(screen.getByText("branch"));
  assert.ok(screen.getByText("docs/review"));
  assert.equal(screen.queryByRole("button", { name: "Copy file path" }), null);
});

test("assistant text and fenced examples keep literal context blocks", () => {
  const block = buildChatContextPrompt("", { projectId: "example-id" });
  const assistant = renderMessage(
    presented([{ type: "markdown", markdown: block, sourceType: "TextContent" }]),
  );
  assert.match(assistant.container.textContent!, /example-id/);
  assert.equal(screen.queryByRole("button", { name: /Context/ }), null);
  assistant.unmount();

  const prompt = ["```xml", block, "```"].join("\n");
  const user = renderMessage(presentMessage(createUserTextMessage(prompt))!);
  assert.match(user.container.querySelector("code")!.textContent!, /<chat_context>/);
  assert.equal(screen.queryByRole("button", { name: /Context/ }), null);
});

test("structured result content keeps its JSON formatting", () => {
  const view = renderMessage(presented([{ type: "json", text: '{\n  "approved": false\n}' }]));

  assert.equal(view.container.querySelector("pre")?.textContent, '{\n  "approved": false\n}');
});

test("error content renders the failure text", () => {
  renderMessage(presented([{ type: "error", text: "Execution failed: timeout" }]));

  assert.ok(screen.getByText("Execution failed: timeout"));
});

test("reasoning content starts collapsed and expands on request", () => {
  const reasoning = "step ".repeat(60).trim();
  renderMessage(presented([{ type: "reasoning", markdown: reasoning, preview: "step step" }]));

  const toggle = screen.getByRole("button", { name: "Expand reasoning" });
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  const collapsedLength = screen.getByText(/step/).textContent?.length ?? 0;
  assert.ok(collapsedLength < reasoning.length);

  fireEvent.click(toggle);

  assert.ok(screen.getByRole("button", { name: "Collapse reasoning" }));
  assert.equal(screen.getByText(/step/).textContent, reasoning);
});

test("image content renders the attachment with its name as alternative text", () => {
  const view = renderMessage(
    presented([{ type: "image", uri: IMAGE_DATA_URL, name: "screen.png" }]),
  );
  const image = view.container.querySelector("img");

  assert.equal(image?.getAttribute("src"), IMAGE_DATA_URL);
  assert.equal(image?.getAttribute("alt"), "screen.png");
});

test("a Codex DataContent item reaches the image renderer with its recorded name", () => {
  const items = buildConversationRenderModel([
    {
      messageId: "codex-image",
      role: "assistant",
      author: "codex",
      additionalProperties: { threadId: "thread-1", turnId: "turn-1", itemId: "codex-image" },
      contents: [
        {
          type: "DataContent",
          uri: IMAGE_DATA_URL,
          name: "generated.png",
          additionalProperties: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "codex-image",
            contentIndex: 0,
          },
        },
      ],
    },
  ]);
  const item = items[0];

  assert.equal(item?.type, "message");
  if (item?.type !== "message") throw new Error("Expected a Codex image message");
  const view = render(React.createElement(PresentedMessageComponent, { message: item.message }));
  const image = view.container.querySelector("img");

  assert.equal(image?.getAttribute("src"), IMAGE_DATA_URL);
  assert.equal(image?.getAttribute("alt"), "generated.png");
});

test("an unsupported image payload renders nothing", () => {
  const view = renderMessage(
    presented([{ type: "image", uri: "data:text/plain;base64,QUJD", name: null }]),
  );

  assert.equal(view.container.querySelector("img"), null);
});

test("plan content renders the Plan Card", () => {
  renderMessage(
    presented([
      {
        type: "plan",
        leadingMarkdown: "",
        markdown: "# Rollout",
        trailingMarkdown: "",
        isClosed: true,
      },
    ]),
  );

  assert.ok(screen.getByRole("heading", { name: "Plan", level: 2 }));
  assert.ok(screen.getByRole("heading", { name: "Rollout", level: 1 }));
});

test("a streaming Result renders the Plan Card as soon as its opening tag arrives", () => {
  let messages: AiMessage[] = [];
  function append(content: string, streaming: boolean) {
    messages = mergeStreamingMessage(messages, {
      messageId: "plan-result",
      role: "assistant",
      additionalProperties: { type: "result", resultFormat: "markdown" },
      contents: [{ type: "TextContent", content }],
    });
    const [item] = buildConversationRenderModel(messages);
    assert.ok(item?.type === "result");
    return React.createElement(PresentedMessageComponent, { message: item.message, streaming });
  }

  const view = render(append("<proposed_plan>", true));
  assert.ok(screen.getByText("Result"));
  const card = screen.getByRole("region", { name: "Plan" });
  assert.doesNotMatch(view.container.textContent ?? "", /proposed_plan/);

  view.rerender(append("\n# Rollout\n</proposed_", true));
  assert.ok(card.contains(screen.getByRole("heading", { name: "Rollout", level: 1 })));
  assert.doesNotMatch(card.textContent ?? "", /proposed_/);

  view.rerender(append("plan>\nFollow-up", false));
  assert.equal(screen.getByRole("region", { name: "Plan" }), card);
  assert.equal(card.contains(screen.getByText("Follow-up")), false);
  assert.doesNotMatch(view.container.textContent ?? "", /proposed_plan/);
});

test("a result message is titled", () => {
  renderMessage(
    presented(
      [{ type: "markdown", markdown: "Done", sourceType: "TextContent" }],
      { additionalProperties: { type: "result" } },
      { width: "full" },
    ),
  );

  assert.ok(screen.getByText("Result"));
});

test("an ordinary agent message carries no title", () => {
  renderMessage(presented([{ type: "markdown", markdown: "Working", sourceType: "TextContent" }]));

  assert.equal(screen.queryByText("Result"), null);
});

test("an ordinary agent message spans the full conversation width", () => {
  const view = renderMessage(
    presented([{ type: "markdown", markdown: "Working", sourceType: "TextContent" }]),
  );

  assert.ok(view.container.firstElementChild?.classList.contains("w-full"));
  assert.equal(view.container.querySelector('[class*="max-w-[80%]"]'), null);
});

test("tool use and tool result messages are titled by their direction", () => {
  const view = renderMessage(
    presented([{ type: "json", text: "{}" }], {
      contents: [{ type: "FunctionCallContent", content: "{}" }],
    }),
  );
  assert.ok(screen.getByText("Tool use"));
  view.unmount();

  renderMessage(
    presented([{ type: "json", text: "{}" }], {
      role: "tool",
      contents: [{ type: "FunctionResultContent", content: "{}" }],
    }),
  );
  assert.ok(screen.getByText("Tool result"));
});

test("several contents render in order inside one message", () => {
  const view = renderMessage(
    presented([
      { type: "plain", text: "first", sourceType: "TextContent" },
      { type: "plain", text: "second", sourceType: "TextContent" },
    ]),
  );
  const html = view.container.innerHTML;

  assert.ok(html.indexOf("first") < html.indexOf("second"));
});

test("a user message scrolls its content under the height cap", () => {
  const view = renderMessage(
    presented(
      [{ type: "plain", text: "long question", sourceType: "TextContent" }],
      { role: "user" },
      { alignment: "right" },
    ),
  );
  const area = view.container.querySelector(".max-h-80");

  assert.ok(area);
  assert.ok(area.contains(screen.getByText("long question")));
});

test("a result message renders without the height cap", () => {
  const view = renderMessage(
    presented(
      [{ type: "markdown", markdown: "Done", sourceType: "TextContent" }],
      { additionalProperties: { type: "result" } },
      { width: "full" },
    ),
  );

  assert.equal(view.container.querySelector(".max-h-80"), null);
});

test("a streaming message stays at the bottom as it grows until the user scrolls up, and resumes at the bottom", () => {
  const view = renderMessage(
    presented([{ type: "markdown", markdown: "Streaming", sourceType: "TextContent" }]),
    true,
  );
  const area = scrollArea(view.container);

  area.grow(800);
  assert.equal(area.element.scrollTop, 480);

  area.scroll(100);
  area.grow(1200);
  assert.equal(area.element.scrollTop, 100);

  area.scroll(880);
  area.grow(1500);
  assert.equal(area.element.scrollTop, 1180);
});

test("a message outside the streaming turn keeps its scroll position as it grows", () => {
  const view = renderMessage(
    presented([{ type: "markdown", markdown: "History", sourceType: "TextContent" }]),
  );
  const area = scrollArea(view.container);

  area.grow(800);

  assert.equal(area.element.scrollTop, 0);
});

test("a user message in the streaming turn keeps its scroll position as it grows", () => {
  const view = renderMessage(
    presented(
      [{ type: "plain", text: "question", sourceType: "TextContent" }],
      { role: "user" },
      { alignment: "right" },
    ),
    true,
  );
  const area = scrollArea(view.container);

  area.grow(800);

  assert.equal(area.element.scrollTop, 0);
});

function renderResult(message: AiMessage) {
  const item = buildConversationRenderModel([message], {
    activeAgentId: "agent",
    agentResultFormats: [{ id: "agent", resultFormat: "json" }],
  })[0]!;
  assert.equal(item.type, "result");
  if (item.type !== "result") return null;
  return render(React.createElement(PresentedMessageComponent, { message: item.message }));
}

test("structured Result renders JSON as literal text without a Markdown code block", () => {
  const text = '[{"text":"**literal** <script>alert(1)</script>","id":9007199254740993}]';
  const view = renderResult({
    messageId: "result",
    role: "assistant",
    author: "$agw-server",
    additionalProperties: { type: "result", resultFormat: "json" },
    contents: [{ type: "TextContent", content: `\`\`\`json\n${text}\n\`\`\`\n小结：完成。` }],
  })!;
  const pre = view.container.querySelector("pre");

  assert.ok(pre);
  assert.match(pre.textContent ?? "", /"text": "\*\*literal\*\* <script>alert\(1\)<\/script>"/);
  assert.match(pre.textContent ?? "", /"id": 9007199254740993/);
  assert.match(pre.textContent ?? "", /\*\*literal\*\*/);
  assert.equal(view.container.querySelector("script"), null);
  assert.equal(view.container.querySelector("strong"), null);
  assert.equal(view.container.querySelector(".msg-content-md"), null);
  assert.equal(view.container.textContent?.includes("小结"), false);
});

test("a Markdown Result renders published CloudEvents as a JSON code block", () => {
  const code = '[{"specversion":"1.0","chainid":"0194b9d6-ebd0-71bf-be37-f0407ba93544","hops":1}]';
  const view = renderResult({
    messageId: "publish-events-result",
    role: "assistant",
    author: "$agw-server",
    additionalProperties: { type: "result", resultFormat: "markdown" },
    contents: [{ type: "TextContent", content: ["```json", code, "```"].join("\n") }],
  })!;

  assert.equal(
    view.container.querySelector(".msg-content-md-code-block code")?.textContent?.trimEnd(),
    code,
  );
  assert.ok(screen.getByText("json"));
  assert.ok(screen.getByRole("button", { name: "Copy code" }));
});

test("Claude Code native Result renders indented JSON without an Agw resultFormat marker", () => {
  const view = renderResult({
    messageId: "claude-result",
    role: "assistant",
    author: "claude-code",
    additionalProperties: { type: "result", subtype: "success", totalCostUsd: 0.01 },
    contents: [
      { type: "TextContent", content: '{"approved":false,"issues":[{"line":3}]}' },
      { type: "UsageContent", content: { totalTokenCount: 10 } },
    ],
  })!;
  const pre = view.container.querySelector("pre");

  assert.ok(pre);
  assert.match(pre.textContent ?? "", /\{\n  "approved": false,/);
  assert.match(pre.textContent ?? "", /\n  "issues": \[\n    \{\n      "line": 3/);
  assert.equal(view.container.querySelector(".msg-content-md"), null);
});

test("a delivered Steer user message carries a Steered marker and an ordinary user message does not", () => {
  const user = (source: Partial<AiMessage>) =>
    presented(
      [{ type: "markdown", markdown: "use the other file", sourceType: "TextContent" }],
      { messageId: "steer-1", role: "user", ...source },
      { alignment: "right" },
    );

  const steered = renderMessage(user({ additionalProperties: { steerId: "steer-1" } }));
  assert.ok(steered.getByText("Steered"));
  steered.unmount();

  renderMessage(user({}));
  assert.equal(screen.queryByText("Steered"), null);
});
