import assert from "node:assert/strict";
import test from "node:test";
import { installLayoutMetrics, setupDomEnvironment } from "@agw/test-harness";
import { createUserMessage } from "@agw/chat-core";

import type { ChatProps } from "./chat";

const { React, fireEvent, render, screen, window, observers } = await setupDomEnvironment();
installLayoutMetrics(window);
const { QueryClient, QueryClientProvider } = await import("@agw/components/query");
const { Chat } = await import("./chat.tsx");

test("a hidden chat stops measuring and displays the latest history when shown again", (t) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  t.after(() => client.clear());
  function chat(visible: boolean, revision: number) {
    return React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(Chat, {
        visible,
        target: null,
        projectId: null,
        conversationId: "tab",
        keepLiveDuringRecovery: true,
        sessionSeed: {
          revision,
          conversationId: "tab",
          messages: Array.from({ length: revision }, (_, index) => ({
            ...createUserMessage(`Question ${index}`, []),
            messageId: `input-${index}`,
            additionalProperties: { turnId: `turn-${index}` },
          })),
          historyTurns: [],
          olderMessagesCursor: null,
          hasOlderMessages: false,
          agentMode: null,
        },
      }),
    );
  }
  const view = render(chat(true, 1));
  const scroll = view.container.querySelector(".agw-chat-scroll")!;
  const measuring = () =>
    observers.resize.some(({ target }) => target === scroll.firstElementChild);
  assert.ok(measuring());
  assert.ok(screen.getByText("Question 0"));
  const input = view.container.querySelector("textarea")!;
  fireEvent.change(input, { target: { value: "unsent" } });
  view.rerender(chat(false, 1));
  assert.equal(measuring(), false);
  view.rerender(chat(true, 1));
  assert.equal(view.container.querySelector("textarea"), input);
  assert.equal(input.value, "unsent");
  view.rerender(chat(false, 2));
  view.rerender(chat(false, 3));
  assert.equal(measuring(), false);
  assert.equal(screen.queryByText("Question 1"), null);
  assert.equal(screen.queryByText("Question 2"), null);
  view.rerender(chat(true, 3));
  assert.ok(measuring());
  assert.ok(screen.getByText("Question 1"));
  assert.ok(screen.getByText("Question 2"));
});

for (const [name, previousId, nextId] of [
  ["new chat", "conversation-a", null],
  ["another new chat", null, null],
  ["new session", "conversation-a", "conversation-a"],
  ["another conversation", "conversation-a", "conversation-b"],
] as const) {
  test(`${name} starts collapsed and allows the user to expand again`, (t) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    t.after(() => client.clear());
    const chat = (conversationId: string | null, revision: number) => {
      const props: ChatProps = {
        target: null,
        projectId: null,
        conversationId,
        sessionSeed: {
          revision,
          conversationId,
          messages: [],
          historyTurns: [],
          olderMessagesCursor: null,
          hasOlderMessages: false,
          agentMode: null,
        },
      };
      return React.createElement(QueryClientProvider, { client }, React.createElement(Chat, props));
    };
    const view = render(chat(previousId, 1));
    const textarea = screen.getByRole("combobox", {
      name: "",
    }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "previous draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Expand input" }));

    view.rerender(chat(nextId, 2));

    assert.equal(view.container.querySelector("textarea"), textarea);
    assert.equal(textarea.value, "");
    assert.ok(screen.getByRole("button", { name: "Expand input" }));
    fireEvent.click(screen.getByRole("button", { name: "Expand input" }));
    assert.ok(screen.getByRole("button", { name: "Collapse input" }));
  });
}
